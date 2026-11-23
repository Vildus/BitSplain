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
  /** Progressive: the accumulated planes this scan started from. */
  initialPlanes: Map<number, Int16Array> | null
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
  /** Progressive: accumulated coefficients after the last decoded scan. */
  accumulated: { afterScan: number; planes: Map<number, Int16Array> } | null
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
        progressive: false,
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
    accumulated: null,
    pixels: null,
    componentPlanes: [],
    fullPlanes: [],
    error: globalError,
  }
}

/**
 * Progressive scans refine the same coefficient planes, so scan N
 * starts from the accumulated planes of scans 0..N-1. This keeps the
 * latest accumulated state (independent of the bounded scan cache)
 * and decodes earlier scans without step logs when needed. Going
 * backward re-decodes from scratch (rare; scans are cheap without
 * step retention).
 */
function ensurePlanesAfter(
  bytes: Uint8Array,
  model: JpegFileModel,
  scanIndex: number,
): Map<number, Int16Array> {
  const acc = model.accumulated
  let start: number
  let planes: Map<number, Int16Array>
  if (!acc || acc.afterScan > scanIndex) {
    start = 0
    planes = new Map()
  } else {
    start = acc.afterScan + 1
    planes = acc.planes
  }
  for (let i = start; i <= scanIndex; i++) {
    const gen = decodeJpegScanSteps(
      bytes,
      model.container,
      i,
      i === 0 ? undefined : planes,
    )
    let next = gen.next()
    while (!next.done) {
      next = gen.next() // steps discarded — only the planes matter
    }
    planes = next.value.planes
  }
  model.accumulated = { afterScan: scanIndex, planes }
  return planes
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
  if (cached) {
    // Progressive: the image follows the ACTIVE scan — re-render even
    // on a cache hit (another scan's pixels may be showing).
    if (model.container.progressive) {
      try {
        const built = buildPixels(model, cached.planes)
        model.pixels = built.rgba
        model.componentPlanes = built.planes
        model.fullPlanes = built.fullPlanes
      } catch (error) {
        model.error = error instanceof Error ? error.message : String(error)
      }
    }
    return cached
  }

  const progressive = model.container.progressive
  const initialPlanes =
    progressive && clamped > 0
      ? new Map(
          [...ensurePlanesAfter(bytes, model, clamped - 1)].map(([k, v]) => [
            k,
            new Int16Array(v),
          ] as const),
        )
      : undefined

  const steps: DecodeStep[] = []
  let result: JpegScanResult
  const gen = decodeJpegScanSteps(bytes, model.container, clamped, initialPlanes)
  let next = gen.next()
  while (!next.done) {
    steps.push(next.value)
    next = gen.next()
  }
  result = next.value

  const offsets = serializePlaneOffsets(model.container)
  let serialized: Uint8Array
  if (progressive) {
    // Single source of truth: the steps (which carry absolute
    // coefficient values) applied onto the initial planes must rebuild
    // the result — the deltas and the absolute values agree.
    const check = new Map<number, Int16Array>()
    for (const [compIndex, plane] of result.planes) {
      const copy = new Int16Array(plane.length)
      if (initialPlanes) {
        const init = initialPlanes.get(compIndex)
        if (init) copy.set(init)
      }
      check.set(compIndex, copy)
    }
    for (const step of steps) {
      if (
        (step.type === 'jpeg:dc' ||
          step.type === 'jpeg:ac' ||
          step.type === 'jpeg:refine-dc' ||
          step.type === 'jpeg:refine-bit') &&
        step.coefficientAt >= 0
      ) {
        let compIndex = 0
        let coefficient = 0
        for (const [ci, { base }] of offsets) {
          if (step.coefficientAt >= base) {
            compIndex = ci
            coefficient = (step.coefficientAt - base) / 2
          }
        }
        check.get(compIndex)![coefficient] = step.value
      }
    }
    for (const [compIndex, plane] of result.planes) {
      const copy = check.get(compIndex)!
      for (let i = 0; i < plane.length; i++) {
        if (copy[i] !== plane[i]) {
          throw new Error(
            `scan ${clamped}: step-log replay disagrees at coefficient ${i} of component ${compIndex}`,
          )
        }
      }
    }
    serialized = new Uint8Array(result.planeBytes)
    for (const [compIndex, plane] of result.planes) {
      const { base } = offsets.get(compIndex)!
      for (let i = 0; i < plane.length; i++) {
        const v = plane[i]!
        serialized[base + i * 2] = v & 0xff
        serialized[base + i * 2 + 1] = (v >> 8) & 0xff
      }
    }
    model.accumulated = { afterScan: clamped, planes: result.planes }
  } else {
    // Sequential: the planes rebuild from this scan's step log alone.
    const replayed = replayOutput(bytes, steps)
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
    serialized = replayed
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
    initialPlanes: initialPlanes ?? null,
    serialized,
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

  // Progressive: EVERY scan open renders the image so far (the scan's
  // cumulative planes) — the Image tab shows the progressive versions.
  // Sequential: only when every scan is in the cache (each component
  // is owned by exactly one scan).
  const lastScan = model.container.scans.length - 1
  const complete = progressive || (() => {
    for (let i = 0; i <= lastScan; i++) {
      if (!model.scans.has(i)) return false
    }
    return true
  })()
  if (complete) {
    try {
      const merged = progressive
        ? result.planes
        : gatherSequentialPlanes(model)
      const built = buildPixels(model, merged)
      model.pixels = built.rgba
      model.componentPlanes = built.planes
      model.fullPlanes = built.fullPlanes
    } catch (error) {
      model.error = error instanceof Error ? error.message : String(error)
    }
  }
  return scanModel
}

/** Sequential files: each component's plane comes from its owning scan. */
function gatherSequentialPlanes(model: JpegFileModel): Map<number, Int16Array> {
  const merged = new Map<number, Int16Array>()
  for (const scan of model.scans.values()) {
    for (const [compIndex, plane] of scan.planes) {
      const comp = model.container.components[compIndex]!
      const expected = comp.blocksWide * comp.blocksHigh * 64
      if (plane.length === expected) {
        merged.set(compIndex, plane)
      }
    }
  }
  return merged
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
 * planes (for the channel views).
 *
 * PROGRESSIVE: called after EVERY scan open with that scan's
 * cumulative planes — the Image tab shows the progressive versions
 * (a DC-first image is the classic blocky blur; refinement scans
 * sharpen it), exactly like a browser rendering scan by scan.
 */
function buildPixels(
  model: JpegFileModel,
  planes: Map<number, Int16Array>,
): {
  rgba: Uint8Array
  planes: Uint8Array[]
  fullPlanes: Uint8Array[]
} {
  const container = model.container
  const W = container.width
  const H = container.height
  const pixelCount = W * H
  const rgba = new Uint8Array(pixelCount * 4)
  const merged = planes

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
