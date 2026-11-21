/**
 * GifFileModel: the container parsed eagerly (screen, color tables,
 * extensions, frame index), with lazy per-frame LZW decoding — the FLAC
 * pattern. Opening a frame also composites it onto the canvas, walking
 * back to the nearest cached ancestor for the canvas state.
 */
import { replayOutput } from '../model'
import type { DecodeStep } from '../steps'
import { parseGifContainer, decodeGifFrameSteps, decodeGifFrameIndices, type GifContainer } from './decode-gif'
import { compositeGifFrame } from './composite'

/** Frames kept decoded (step logs + canvases are heavy). */
const FRAME_CACHE_MAX = 8
/** Total cached pixel memory cap. */
const FRAME_CACHE_BYTES = 64 * 1024 * 1024

export interface GifFrameModel {
  kind: 'gifFrame'
  /** Frame index (global). */
  index: number
  /** scopeBlocks keys are "memberIndex:index" — always member 0. */
  memberIndex: number
  stepStart: number
  stepEnd: number
  byteStart: number
  byteEnd: number
  left: number
  top: number
  width: number
  height: number
  interlaced: boolean
  minCodeSize: number
  codeCount: number
  delayCs: number
  disposal: number
  transparentIndex: number | null
  /** RGB triples resolved (local ?? global). */
  palette: Uint8Array
  /** Raster-order palette indices, replayed from the step log. */
  indices: Uint8Array
  /** The canvas while this frame is shown (RGBA, screen-sized). */
  canvasShown: Uint8Array
  /** The canvas after this frame's disposal (the next frame's input). */
  canvasAfter: Uint8Array
  /** This frame's steps (appended after the container steps). */
  steps: DecodeStep[]
  outputStart: number
  outputEnd: number
  bitStart: number
  bitEnd: number
}

export interface GifFileModel {
  kind: 'gif'
  fileName: string
  fileSize: number
  /** Container steps (signature → trailer) — always in scope. */
  steps: DecodeStep[]
  container: GifContainer
  /** Cached decoded frames (bounded). */
  frames: Map<number, GifFrameModel>
  error?: string
}

/** Parse the container eagerly; frames decode on demand. */
export function decodeGif(bytes: Uint8Array, fileName: string): GifFileModel {
  const steps: DecodeStep[] = []
  let container: GifContainer | null = null
  let globalError: string | undefined
  try {
    const gen = parseGifContainer(bytes)
    let next = gen.next()
    while (!next.done) {
      steps.push(next.value)
      next = gen.next()
    }
    container = next.value
  } catch (error) {
    globalError = error instanceof Error ? error.message : String(error)
    steps.push({
      type: 'decode:error',
      category: 'error',
      bitStart: 0,
      bitEnd: 0,
      stage: 'gif container',
      message: globalError,
      description: `GIF decode error: ${globalError}`,
    })
  }

  return {
    kind: 'gif',
    fileName,
    fileSize: bytes.length,
    steps,
    container:
      container ?? {
        version: '89a',
        width: 0,
        height: 0,
        backgroundIndex: 0,
        globalColorTable: null,
        frames: [],
        loopCount: null,
        comments: [],
        trailerOffset: 0,
      },
    frames: new Map(),
    error: globalError,
  }
}

function frameMemory(frame: GifFrameModel): number {
  return frame.indices.length + frame.canvasShown.length + frame.canvasAfter.length + frame.steps.length * 64
}

/**
 * Decode (or fetch from cache) the frame with the given index, splicing
 * its steps after the container steps and compositing it onto the
 * canvas. Mutates the model's frame cache (bounded).
 */
export function openGifFrame(model: GifFileModel, frameIndex: number): GifFrameModel | null {
  const entries = model.container.frames
  if (entries.length === 0) return null
  const clamped = Math.max(0, Math.min(frameIndex, entries.length - 1))
  const cached = model.frames.get(clamped)
  if (cached) return cached
  const entry = entries[clamped]!
  const palette = entry.localColorTable ?? model.container.globalColorTable
  if (!palette) throw new Error(`frame ${clamped} has no color table (neither local nor global)`)

  // Walk back to the nearest cached ancestor for the canvas state.
  let canvasBefore: Uint8Array | null = null
  let chainStart = 0
  for (let i = clamped - 1; i >= 0; i--) {
    const c = model.frames.get(i)
    if (c) {
      canvasBefore = c.canvasAfter
      chainStart = i + 1
      break
    }
  }
  if (!canvasBefore) {
    // PIL's canvas init: the transparency color at alpha 0 when the
    // first frame declares one, else palette index 0, opaque.
    canvasBefore = new Uint8Array(model.container.width * model.container.height * 4)
    const first = entries[0]!
    const firstPalette = first.localColorTable ?? model.container.globalColorTable ?? palette
    const firstTransparent = first.gce?.transparency ? first.gce.transparentIndex : null
    const fillIndex =
      firstTransparent !== null && firstTransparent !== undefined
        ? Math.min(firstTransparent * 3, firstPalette.length - 3)
        : 0
    const alpha = firstTransparent !== null && firstTransparent !== undefined ? 0 : 255
    for (let at = 0; at < canvasBefore.length; at += 4) {
      canvasBefore[at] = firstPalette[fillIndex]!
      canvasBefore[at + 1] = firstPalette[fillIndex + 1]!
      canvasBefore[at + 2] = firstPalette[fillIndex + 2]!
      canvasBefore[at + 3] = alpha
    }
    chainStart = 0
  }
  const firstTransparentIndex = (() => {
    const g = entries[0]!.gce
    return g?.transparency ? g.transparentIndex : null
  })()
  // Composite forward from the ancestor through any uncached frames
  // (lightweight path: indices only, no step logs).
  for (let i = chainStart; i < clamped; i++) {
    const iEntry = entries[i]!
    const cachedI = model.frames.get(i)
    const indices = cachedI ? cachedI.indices : decodeGifFrameIndices(model.container, i)
    const iPalette = iEntry.localColorTable ?? model.container.globalColorTable
    if (!iPalette) throw new Error(`frame ${i} has no color table`)
    const result = compositeGifFrame({
      canvasBefore,
      screenWidth: model.container.width,
      screenHeight: model.container.height,
      left: iEntry.left,
      top: iEntry.top,
      width: iEntry.width,
      height: iEntry.height,
      indices,
      palette: iPalette,
      transparentIndex: iEntry.gce?.transparentIndex ?? null,
      disposal: iEntry.gce?.disposal ?? 0,
      backgroundIndex: model.container.backgroundIndex,
      firstTransparentIndex,
      isFirstFrame: i === 0,
    })
    canvasBefore = result.after
  }

  // Decode the target frame with its full step log.
  const steps: DecodeStep[] = []
  let result: { indices: Uint8Array; codeCount: number }
  const gen = decodeGifFrameSteps(model.container, clamped)
  let next = gen.next()
  while (!next.done) {
    steps.push(next.value)
    next = gen.next()
  }
  result = next.value

  // Composite the target frame itself.
  const composite = compositeGifFrame({
    canvasBefore,
    screenWidth: model.container.width,
    screenHeight: model.container.height,
    left: entry.left,
    top: entry.top,
    width: entry.width,
    height: entry.height,
    indices: result.indices,
    palette,
    transparentIndex: entry.gce?.transparentIndex ?? null,
    disposal: entry.gce?.disposal ?? 0,
    backgroundIndex: model.container.backgroundIndex,
    firstTransparentIndex,
    isFirstFrame: clamped === 0,
  })

  const stepStart = model.steps.length
  const frame: GifFrameModel = {
    kind: 'gifFrame',
    index: clamped,
    memberIndex: 0,
    stepStart,
    stepEnd: stepStart + steps.length,
    byteStart: entry.byteStart,
    byteEnd: entry.byteEnd,
    left: entry.left,
    top: entry.top,
    width: entry.width,
    height: entry.height,
    interlaced: entry.interlaced,
    minCodeSize: entry.minCodeSize,
    codeCount: result.codeCount,
    delayCs: entry.gce?.delayCs ?? 0,
    disposal: entry.gce?.disposal ?? 0,
    transparentIndex: entry.gce?.transparentIndex ?? null,
    palette,
    indices: result.indices,
    canvasShown: composite.shown,
    canvasAfter: composite.after,
    steps,
    outputStart: 0,
    outputEnd: entry.width * entry.height,
    bitStart: entry.byteStart * 8,
    bitEnd: entry.byteEnd * 8,
  }

  // The indices must be rebuildable purely from the step log (single
  // source of truth) — verify and store the replayed copy.
  const replayed = replayOutput(new Uint8Array(0), [...model.steps, ...steps])
  const n = entry.width * entry.height
  if (
    replayed.length < n ||
    !replayed.subarray(0, n).every((v, i) => v === result.indices[i])
  ) {
    throw new Error(`frame ${clamped}: step-log replay disagrees with the decoder`)
  }
  frame.indices = replayed.slice(0, n)

  model.frames.set(clamped, frame)
  boundCache(model)
  return frame
}

function boundCache(model: GifFileModel): void {
  let total = 0
  for (const frame of model.frames.values()) total += frameMemory(frame)
  while ((model.frames.size > FRAME_CACHE_MAX || total > FRAME_CACHE_BYTES) && model.frames.size > 1) {
    const oldest = model.frames.keys().next().value as number | undefined
    if (oldest === undefined) break
    const evicted = model.frames.get(oldest)
    model.frames.delete(oldest)
    if (evicted) total -= frameMemory(evicted)
  }
}

/** The palette (RGB triples) a frame resolves to, for display. */
export function framePalette(model: GifFileModel, frameIndex: number): Uint8Array | null {
  const entry = model.container.frames[frameIndex]
  if (!entry) return null
  return entry.localColorTable ?? model.container.globalColorTable
}
