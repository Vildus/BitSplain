/**
 * JpegFileModel: the container parsed eagerly (markers, tables, frame),
 * with lazy per-scan decoding. Opening a scan decodes its MCUs into a
 * step log spliced after the container steps; once every scan is
 * decoded, the pixel pipeline runs — libjpeg's islow IDCT, fancy
 * upsampling and YCbCr conversion — producing byte-exact RGBA.
 */
import { replayOutput } from '../model'
import type { DecodeStep } from '../steps'
import { parseJpegContainer, type JpegContainer } from './markers'
import { decodeJpegScanSteps, type JpegScanResult } from './scan'
import { idctIslow } from './idct'
import { upsamplePlane, yccToRgba } from './upsample'

/** Scans kept decoded (step logs + planes are heavy). */
const SCAN_CACHE_MAX = 4

export interface JpegScanModel {
  kind: 'jpegScan'
  index: number
  /** scopeBlocks keys are "memberIndex:index" — always member 0. */
  memberIndex: number
  stepStart: number
  stepEnd: number
  steps: DecodeStep[]
  planes: Map<number, Int16Array>
  /** The serialized coefficient planes (Int16 LE) — the scan's output. */
  serialized: Uint8Array
  mcuCount: number
  truncated: boolean
  componentCount: number
}

export interface JpegFileModel {
  kind: 'jpeg'
  fileName: string
  fileSize: number
  /** Container steps: markers, tables, frame, scan headers. */
  steps: DecodeStep[]
  container: JpegContainer
  /** Cached decoded scans (bounded). */
  scans: Map<number, JpegScanModel>
  /** RGBA pixels — computed once every scan is decoded. */
  pixels: Uint8Array | null
  /** Post-IDCT sample planes per component (native resolution). */
  componentPlanes: Uint8Array[]
  /** Upsampled full-resolution planes (channel views use componentPlanes). */
  fullPlanes: Uint8Array[]
  error?: string
}

/** Parse the container eagerly; scans decode on demand. */
export function decodeJpeg(bytes: Uint8Array, fileName: string): JpegFileModel {
  const steps: DecodeStep[] = []
  let container: JpegContainer | null = null
  let globalError: string | undefined
  try {
    const gen = parseJpegContainer(bytes)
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
      stage: 'jpeg container',
      message: globalError,
      description: `JPEG decode error: ${globalError}`,
    })
  }

  return {
    kind: 'jpeg',
    fileName,
    fileSize: bytes.length,
    steps,
    container:
      container ?? {
        width: 0,
        height: 0,
        precision: 8,
        components: [],
        quantTables: new Map(),
        huffmanTables: new Map(),
        restartInterval: 0,
        scans: [],
        jfif: null,
        comments: [],
        eoiOffset: 0,
      },
    scans: new Map(),
    pixels: null,
    componentPlanes: [],
    fullPlanes: [],
    error: globalError,
  }
}

/**
 * Decode (or fetch from cache) the given scan, splicing its steps
 * after the container steps. Mutates the model's scan cache (bounded).
 */
export function openJpegScan(
  bytes: Uint8Array,
  model: JpegFileModel,
  scanIndex: number,
): JpegScanModel | null {
  if (model.container.scans.length === 0) return null
  const clamped = Math.max(0, Math.min(scanIndex, model.container.scans.length - 1))
  const cached = model.scans.get(clamped)
  if (cached) return cached

  const steps: DecodeStep[] = []
  let result: JpegScanResult
  const gen = decodeJpegScanSteps(bytes, model.container, clamped)
  let next = gen.next()
  while (!next.done) {
    steps.push(next.value)
    next = gen.next()
  }
  result = next.value

  // Single source of truth: the coefficient planes must rebuild from
  // this scan's step log alone.
  const replayed = replayOutput(bytes, steps)
  const offsets = serializePlaneOffsets(model.container)
  for (const [compIndex, plane] of result.planes) {
    const { base } = offsets.get(compIndex)!
    for (let i = 0; i < plane.length; i++) {
      const at = base + i * 2
      const want = plane[i]!
      const got = replayed[at]! | (replayed[at + 1]! << 8)
      const signed = got >= 0x8000 ? got - 0x10000 : got
      if (signed !== want) {
        throw new Error(`scan ${clamped}: step-log replay disagrees at coefficient ${i} of component ${compIndex}`)
      }
    }
  }

  const stepStart = model.steps.length
  const scanModel: JpegScanModel = {
    kind: 'jpegScan',
    index: clamped,
    memberIndex: 0,
    stepStart,
    stepEnd: stepStart + steps.length,
    steps,
    planes: result.planes,
    serialized: replayed,
    mcuCount: result.mcuCount,
    truncated: result.truncated,
    componentCount: model.container.scans[clamped]!.components.length,
  }

  model.scans.set(clamped, scanModel)
  while (model.scans.size > SCAN_CACHE_MAX) {
    const oldest = model.scans.keys().next().value as number | undefined
    if (oldest === undefined) break
    model.scans.delete(oldest)
  }

  // When every scan is decoded, run the pixel pipeline.
  let allDecoded = true
  for (let i = 0; i < model.container.scans.length; i++) {
    if (!model.scans.has(i)) {
      allDecoded = false
      break
    }
  }
  if (allDecoded) {
    try {
      const built = buildPixels(model)
      model.pixels = built.rgba
      model.componentPlanes = built.planes
      model.fullPlanes = built.fullPlanes
    } catch (error) {
      model.error = error instanceof Error ? error.message : String(error)
    }
  }
  return scanModel
}

function serializePlaneOffsets(container: JpegContainer): Map<number, { base: number; stride: number }> {
  const offsets = new Map<number, { base: number; stride: number }>()
  let at = 0
  for (const comp of container.components) {
    const stride = comp.blocksWide * comp.blocksHigh * 64 * 2
    offsets.set(comp.index, { base: at, stride })
    at += stride
  }
  return offsets
}

/** The pixel pipeline: IDCT every block, upsample chroma, convert to
 * RGBA — byte-exact with libjpeg (islow IDCT, fancy upsampling).
 * Returns the RGBA pixels and the per-component post-IDCT sample
 * planes (for the channel views). */
function buildPixels(model: JpegFileModel): {
  rgba: Uint8Array
  planes: Uint8Array[]
  fullPlanes: Uint8Array[]
} {
  const container = model.container
  const W = container.width
  const H = container.height
  const pixelCount = W * H
  const rgba = new Uint8Array(pixelCount * 4)

  // Gather the merged coefficient planes: for multi-scan files each
  // component is owned by exactly one scan.
  const merged = new Map<number, Int16Array>()
  for (const scan of model.scans.values()) {
    for (const [compIndex, plane] of scan.planes) {
      const comp = container.components[compIndex]!
      const expected = comp.blocksWide * comp.blocksHigh * 64
      if (plane.length === expected) {
        merged.set(compIndex, plane)
      }
    }
  }

  const maxH = Math.max(...container.components.map((c) => c.h))
  const maxV = Math.max(...container.components.map((c) => c.v))

  // Per component: IDCT → sample plane → upsample to full resolution.
  const samplePlanes: Uint8Array[] = [] // post-IDCT, native resolution
  const fullPlanes: Uint8Array[] = // post-upsampling, full resolution
    []
  for (const comp of container.components) {
    const plane = merged.get(comp.index)
    const quant = container.quantTables.get(comp.tq)
    if (!plane) throw new Error(`component ${comp.index} has no decoded coefficients`)
    if (!quant) throw new Error(`component ${comp.index} references missing DQT ${comp.tq}`)

    const samplePlane = new Uint8Array(comp.blocksWide * 8 * comp.blocksHigh * 8)
    const block = new Int16Array(64)
    const out8 = new Uint8Array(64)
    const blockCount = comp.blocksWide * comp.blocksHigh
    for (let b = 0; b < blockCount; b++) {
      block.set(plane.subarray(b * 64, b * 64 + 64))
      idctIslow(block, quant.values, out8)
      const blockRow = Math.floor(b / comp.blocksWide)
      const blockCol = b % comp.blocksWide
      const dstBase = (blockRow * comp.blocksWide * 8 + blockCol) * 8
      const stride = comp.blocksWide * 8
      for (let y = 0; y < 8; y++) {
        samplePlane.set(out8.subarray(y * 8, y * 8 + 8), dstBase + y * stride)
      }
    }

    const hExpand = Math.max(1, Math.round(maxH / comp.h))
    const vExpand = Math.max(1, Math.round(maxV / comp.v))
    samplePlanes.push(samplePlane)
    fullPlanes.push(
      upsamplePlane(
        samplePlane,
        comp.blocksWide * 8,
        comp.downsampledWidth,
        comp.downsampledHeight,
        hExpand,
        vExpand,
        W,
      ),
    )
  }

  if (container.components.length === 1) {
    // Grayscale: replicate Y.
    const y = fullPlanes[0]!
    for (let i = 0; i < pixelCount; i++) {
      rgba[i * 4] = y[i]!
      rgba[i * 4 + 1] = y[i]!
      rgba[i * 4 + 2] = y[i]!
      rgba[i * 4 + 3] = 255
    }
  } else {
    yccToRgba(fullPlanes[0]!, fullPlanes[1]!, fullPlanes[2]!, W, pixelCount, rgba)
  }
  return { rgba, planes: samplePlanes, fullPlanes }
}
