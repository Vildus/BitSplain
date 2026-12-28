/**
 * APNG frame decode + compositing (the animated PNG extension).
 *
 * The container (chunks, acTL/fcTL/fdAT metadata, the IDAT default image)
 * decodes once in decode-png.ts. fdAT frames decode lazily here, reusing the
 * same zlib/DEFLATE/unfilter path as a static PNG. Each frame is composited
 * onto the animation canvas with its dispose/blend operations, and the
 * resulting canvas states are cached (bounded) for random access.
 */
import { buildBlocksFromSteps } from '../model'
import type { DecodeStep } from '../steps'
import {
  buildIdatBitMapper,
  concatBytes,
  decodeIdatStream,
  type PngDecodeResult,
} from './decode-png'
import type { ApngFrameEntry, PngFrameModel } from './apng-types'
import type { PngFileModel } from './png-model'

const FRAME_CACHE_MAX = 8
const FRAME_CACHE_BYTES = 64 * 1024 * 1024

/** Cheap, bounded APNG probe: scan chunk headers before IDAT only. The
 *  acTL chunk must precede IDAT, so the media payload is never walked. */
export function isApng(bytes: Uint8Array): boolean {
  if (bytes.length < 8) return false
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  for (let i = 0; i < 8; i++) if (bytes[i] !== signature[i]) return false
  let at = 8
  while (at + 12 <= bytes.length) {
    const length = (
      (bytes[at]! << 24) |
      (bytes[at + 1]! << 16) |
      (bytes[at + 2]! << 8) |
      bytes[at + 3]!
    ) >>> 0
    const type = String.fromCharCode(
      bytes[at + 4]!,
      bytes[at + 5]!,
      bytes[at + 6]!,
      bytes[at + 7]!,
    )
    if (type === 'acTL') return true
    if (type === 'IDAT' || type === 'IEND') return false
    const next = at + 12 + length
    if (next > bytes.length) return false
    at = next
  }
  return false
}

export function apngDelayMs(entry: ApngFrameEntry): number {
  return (entry.delayNum * 1000) / (entry.delayDen === 0 ? 100 : entry.delayDen)
}

export function apngDisposeName(op: number): string {
  return ['none (keep)', 'background', 'previous'][op] ?? `unknown (${op})`
}

export function apngBlendName(op: number): string {
  return ['source', 'over'][op] ?? `unknown (${op})`
}

/** The separate IDAT default image, presented as a frame-like record. */
export function openApngDefaultFrame(model: PngFileModel): PngFrameModel {
  if (model.defaultFrame) return model.defaultFrame
  if (!model.animation) throw new Error('not an APNG file')
  const entry = model.animation.defaultImage
  const frame: PngFrameModel = {
    kind: 'pngFrame',
    index: -1,
    memberIndex: 0,
    stepStart: model.idatStepStart,
    stepEnd: model.idatStepEnd,
    appended: false,
    byteStart: entry.byteStart,
    byteEnd: entry.byteEnd,
    width: entry.width,
    height: entry.height,
    x: 0,
    y: 0,
    delayNum: 0,
    delayDen: 0,
    delayMs: 0,
    disposeOp: 0,
    blendOp: 0,
    rawPixels: model.pixels,
    filtered: model.filtered,
    scanlines: model.scanlines,
    blocks: model.blocks,
    canvasBefore: new Uint8Array(0),
    canvasShown: new Uint8Array(0),
    canvasAfter: new Uint8Array(0),
    steps: [],
  }
  model.defaultFrame = frame
  return frame
}

/** Decode (or fetch from cache) an animation frame, compositing it over the
 *  canvas state produced by all preceding frames. */
export function openApngFrame(model: PngFileModel, frameIndex: number): PngFrameModel {
  const animation = model.animation
  if (!animation) throw new Error('not an APNG file')
  if (animation.frames.length === 0) throw new Error('APNG declares no frames')
  if (frameIndex < 0) return openApngDefaultFrame(model)
  const clamped = Math.max(0, Math.min(frameIndex, animation.frames.length - 1))
  const cached = model.frames.get(clamped)
  if (cached) return cached

  // Walk forward from the nearest cached ancestor (or a transparent canvas).
  let canvasBefore: Uint8Array | null = null
  let chainStart = 0
  for (let i = clamped - 1; i >= 0; i--) {
    const ancestor = model.frames.get(i)
    if (ancestor) {
      canvasBefore = ancestor.canvasAfter
      chainStart = i + 1
      break
    }
  }
  if (!canvasBefore) {
    canvasBefore = new Uint8Array(model.info.width * model.info.height * 4)
    chainStart = 0
  }
  for (let i = chainStart; i < clamped; i++) {
    const entry = animation.frames[i]!
    const raw = rawFramePixels(model, entry)
    canvasBefore = compositeApngFrame(
      canvasBefore,
      model.info.width,
      model.info.height,
      entry,
      raw,
    ).canvasAfter
  }

  const entry = animation.frames[clamped]!
  const isIdatFrame = clamped === 0 && animation.defaultImageIsFrame0
  let rawPixels: Uint8Array
  let filtered: Uint8Array
  let scanlines: PngFrameModel['scanlines']
  let blocks: PngFrameModel['blocks']
  let steps: DecodeStep[]
  let appended: boolean
  let stepStart: number
  let stepEnd: number

  if (isIdatFrame) {
    // IDAT was already decoded in the container steps — reuse it rather
    // than emitting a duplicate decode log.
    rawPixels = model.pixels
    filtered = model.filtered
    scanlines = model.scanlines
    blocks = model.blocks
    steps = []
    appended = false
    stepStart = model.idatStepStart
    stepEnd = model.idatStepEnd
  } else {
    const decoded = decodeApngFrameData(model, entry, true)
    rawPixels = decoded.result.pixels
    filtered = decoded.result.filtered
    scanlines = decoded.scanlines
    blocks = decoded.blocks
    steps = decoded.steps
    appended = true
    stepStart = model.steps.length
    stepEnd = stepStart + steps.length
  }

  const composite = compositeApngFrame(
    canvasBefore,
    model.info.width,
    model.info.height,
    entry,
    rawPixels,
  )
  const frame: PngFrameModel = {
    kind: 'pngFrame',
    index: clamped,
    memberIndex: 0,
    stepStart,
    stepEnd,
    appended,
    byteStart: entry.byteStart,
    byteEnd: entry.byteEnd,
    width: entry.width,
    height: entry.height,
    x: entry.x,
    y: entry.y,
    delayNum: entry.delayNum,
    delayDen: entry.delayDen,
    delayMs: apngDelayMs(entry),
    disposeOp: entry.disposeOp,
    blendOp: entry.blendOp,
    rawPixels,
    filtered,
    scanlines,
    blocks,
    canvasBefore,
    canvasShown: composite.canvasShown,
    canvasAfter: composite.canvasAfter,
    steps,
  }
  model.frames.set(clamped, frame)
  boundFrameCache(model)
  return frame
}

function rawFramePixels(model: PngFileModel, entry: ApngFrameEntry): Uint8Array {
  if (entry.index === 0 && model.animation?.defaultImageIsFrame0) return model.pixels
  return decodeApngFrameData(model, entry, false).result.pixels
}

interface ApngFrameDecode {
  result: PngDecodeResult
  steps: DecodeStep[]
  scanlines: PngFrameModel['scanlines']
  blocks: PngFrameModel['blocks']
}

function decodeApngFrameData(
  model: PngFileModel,
  entry: ApngFrameEntry,
  withSteps: boolean,
): ApngFrameDecode {
  const info = { ...model.info, width: entry.width, height: entry.height }
  const zlibBytes = concatBytes(entry.dataParts.map((part) => part.data))
  const gen = decodeIdatStream(zlibBytes, info, model.palette, model.trns, [], entry.index)
  const rawSteps: DecodeStep[] = []
  let next = gen.next()
  while (!next.done) {
    if (withSteps) rawSteps.push(next.value)
    next = gen.next()
  }
  const result = next.value
  if (!withSteps) {
    return { result, steps: [], scanlines: [], blocks: [] }
  }

  const mapBit = buildIdatBitMapper(entry.dataParts)
  const frameStart: DecodeStep = {
    type: 'png:frame-start',
    category: 'pngContainer',
    bitStart: entry.byteStart * 8,
    bitEnd: entry.byteStart * 8,
    frameIndex: entry.index,
    width: entry.width,
    height: entry.height,
    x: entry.x,
    y: entry.y,
    delayNum: entry.delayNum,
    delayDen: entry.delayDen,
    disposeOp: entry.disposeOp,
    blendOp: entry.blendOp,
    description: `APNG frame ${entry.index}: ${entry.width}×${entry.height} at (${entry.x},${entry.y}) — ${
      apngDelayMs(entry).toFixed(1)
    } ms, dispose ${apngDisposeName(entry.disposeOp)}, blend ${apngBlendName(entry.blendOp)}`,
  }
  const steps: DecodeStep[] = [frameStart]
  for (const step of rawSteps) {
    const length = step.bitEnd - step.bitStart
    const bitStart = mapBit(step.bitStart)
    const bitFields = step.bitFields?.map((field) => {
      const fieldLength = field.bitEnd - field.bitStart
      const fieldStart = mapBit(field.bitStart)
      return { ...field, bitStart: fieldStart, bitEnd: fieldStart + fieldLength }
    })
    steps.push({
      ...step,
      bitStart,
      bitEnd: bitStart + length,
      ...(bitFields ? { bitFields } : {}),
    })
  }

  const stepBase = model.steps.length
  const scanlineStepIndices: number[] = []
  for (let i = 0; i < steps.length; i++) {
    if (steps[i]!.type === 'png:scanline') scanlineStepIndices.push(stepBase + i)
  }
  const scanlines = result.scanlines.map((scanline, i) => ({
    ...scanline,
    stepIndex: scanlineStepIndices[i] ?? stepBase,
  }))
  const blocks = buildBlocksFromSteps(steps).map((block) => ({
    ...block,
    stepStart: block.stepStart + stepBase,
    stepEnd: block.stepEnd + stepBase,
  }))
  return { result, steps, scanlines, blocks }
}

// ---- compositing ----------------------------------------------------------

/** W3C non-premultiplied source-over with the same integer rounding as
 *  Pillow's AlphaComposite.c (PRECISION_BITS = 7) and ffmpeg's APNG
 *  blender. The corpus is verified byte-exact against ffmpeg. */
function shiftForDiv255(a: number): number {
  return ((a >> 8) + a) >> 8
}
function blendOver(dst: Uint8Array, dstAt: number, src: Uint8Array, srcAt: number): void {
  const sa = src[srcAt + 3]!
  if (sa === 0) return // destination unchanged
  if (sa === 255) {
    dst[dstAt] = src[srcAt]!
    dst[dstAt + 1] = src[srcAt + 1]!
    dst[dstAt + 2] = src[srcAt + 2]!
    dst[dstAt + 3] = 255
    return
  }
  const da = dst[dstAt + 3]!
  const blend = da * (255 - sa)
  const outa255 = sa * 255 + blend
  const coef1 = Math.floor((sa * 255 * 255 * (1 << 7)) / outa255)
  const coef2 = 255 * (1 << 7) - coef1
  const tmpr = src[srcAt]! * coef1 + dst[dstAt]! * coef2
  const tmpg = src[srcAt + 1]! * coef1 + dst[dstAt + 1]! * coef2
  const tmpb = src[srcAt + 2]! * coef1 + dst[dstAt + 2]! * coef2
  dst[dstAt] = shiftForDiv255(tmpr + (0x80 << 7)) >> 7
  dst[dstAt + 1] = shiftForDiv255(tmpg + (0x80 << 7)) >> 7
  dst[dstAt + 2] = shiftForDiv255(tmpb + (0x80 << 7)) >> 7
  dst[dstAt + 3] = shiftForDiv255(outa255 + 0x80)
}

export function compositeApngFrame(
  canvasBefore: Uint8Array,
  canvasWidth: number,
  canvasHeight: number,
  entry: ApngFrameEntry,
  rawPixels: Uint8Array,
): { canvasShown: Uint8Array; canvasAfter: Uint8Array } {
  const canvasShown = canvasBefore.slice()
  for (let fy = 0; fy < entry.height; fy++) {
    const y = entry.y + fy
    if (y < 0 || y >= canvasHeight) continue
    for (let fx = 0; fx < entry.width; fx++) {
      const x = entry.x + fx
      if (x < 0 || x >= canvasWidth) continue
      const srcAt = (fy * entry.width + fx) * 4
      const dstAt = (y * canvasWidth + x) * 4
      if (entry.blendOp === 0) {
        canvasShown[dstAt] = rawPixels[srcAt]!
        canvasShown[dstAt + 1] = rawPixels[srcAt + 1]!
        canvasShown[dstAt + 2] = rawPixels[srcAt + 2]!
        canvasShown[dstAt + 3] = rawPixels[srcAt + 3]!
      } else {
        blendOver(canvasShown, dstAt, rawPixels, srcAt)
      }
    }
  }

  const canvasAfter = canvasShown.slice()
  if (entry.disposeOp === 1) {
    // Clear the frame's rectangle to transparent black.
    for (let fy = 0; fy < entry.height; fy++) {
      const y = entry.y + fy
      if (y < 0 || y >= canvasHeight) continue
      const from = (y * canvasWidth + entry.x) * 4
      canvasAfter.fill(0, from, from + entry.width * 4)
    }
  } else if (entry.disposeOp === 2) {
    // Restore the frame's rectangle to the canvas before this frame.
    for (let fy = 0; fy < entry.height; fy++) {
      const y = entry.y + fy
      if (y < 0 || y >= canvasHeight) continue
      const from = (y * canvasWidth + entry.x) * 4
      canvasAfter.set(canvasBefore.subarray(from, from + entry.width * 4), from)
    }
  }
  return { canvasShown, canvasAfter }
}

function frameMemory(frame: PngFrameModel): number {
  return (
    frame.rawPixels.length +
    frame.filtered.length +
    frame.canvasBefore.length +
    frame.canvasShown.length +
    frame.canvasAfter.length +
    frame.steps.length * 64
  )
}

function boundFrameCache(model: PngFileModel): void {
  let total = 0
  for (const frame of model.frames.values()) total += frameMemory(frame)
  while (
    (model.frames.size > FRAME_CACHE_MAX || total > FRAME_CACHE_BYTES) &&
    model.frames.size > 1
  ) {
    const oldest = model.frames.keys().next().value as number | undefined
    if (oldest === undefined) break
    const evicted = model.frames.get(oldest)
    model.frames.delete(oldest)
    if (evicted) total -= frameMemory(evicted)
  }
}