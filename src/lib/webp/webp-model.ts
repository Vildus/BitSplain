/**
 * WebpFileModel: the whole file decodes eagerly (like PNG). The output
 * tab shows the entropy-decoded residual stream (replayed from the step
 * log — the single source of truth), and the inverse transforms rebuild
 * the final RGBA pixels. The prefix code groups are the selectable
 * "blocks" of the Blocks & Codes tab.
 */
import { replayOutput } from '../model'
import type { DecodeStep, WebpCodeWhich, WebpImageRole } from '../steps'
import { decodeWebpSteps, type WebpAnimFrameEntry, type WebpAnimInfo, type WebpDecodeResult, type WebpMetaPrefixInfo, type WebpTransformInfo } from './decode-vp8l'
import {
  animIsKeyFrame,
  compositeFrame,
  decodeFrameSteps,
  frameRgba,
  type WebpFrameData,
} from './anim'
import type { Vp8FrameHeader } from './vp8/frame-header'
import type { Vp8KeyframeResult } from './vp8/mb-modes'
import type { Vp8Mb, Vp8RowSnapshot } from './vp8/mb-modes'
import type { Vp8MbData } from './vp8/tokens'
import type { Vp8Planes } from './vp8/reconstruct'
import { applyInverseTransforms, argbToRgba, type TransformRecord } from './transforms'

/** Whether a WebP is an animation (VP8X with the animation flag) — a
 *  bounded header peek. Its frames decode lazily, so it does not opt
 *  into the eager size limit. */
export function isAnimatedWebp(bytes: Uint8Array): boolean {
  // RIFF....WEBP then the VP8X chunk (animated files always carry it
  // first): type at 12+4, flags at its payload start (20).
  return (
    bytes.length >= 21 &&
    bytes[12] === 0x56 && bytes[13] === 0x50 && bytes[14] === 0x38 && bytes[15] === 0x58 &&
    (bytes[20]! & 0x02) !== 0
  )
}

/** One macroblock with its step indices (lossy WebP): the mode
 *  read, the coefficient tokens, and its row's reconstruction. */
export interface WebpVp8MbModel extends Vp8Mb {
  modeStepIndex: number
  tokenStepIndex: number
  rowStepIndex: number
}

/** The macroblock the timeline cursor is on: during the mode phase
 *  (before the first token step) the last vp8:mb read, during the
 *  token phase the macroblock whose vp8:tokens step was last read
 *  (the mode steps all precede the token steps in the log). Returns
 *  −1 before any macroblock. */
/** Populate roleWidth for a VP8L stream's map roles (the row
 *  tracking's geometry). Shared by the main image and the alpha
 *  sub-image's own stream. */
function setRoleWidths(
  roleWidth: Map<string, number>,
  transforms: WebpTransformInfo[],
  metaPrefix: WebpMetaPrefixInfo,
): void {
  for (const t of transforms) {
    if (t.type === 'predictor' || t.type === 'cross-color') {
      roleWidth.set(t.type === 'predictor' ? 'predictor' : 'color', t.mapWidth ?? 1)
    }
    if (t.type === 'color-indexing') roleWidth.set('palette', t.colorTableSize ?? 1)
  }
  if (metaPrefix.present) roleWidth.set('entropy', metaPrefix.mapWidth)
}

/** Build a stream's sub-image views (the maps its transforms carry,
 *  plus its entropy image). Shared by the main image and the alpha
 *  sub-image's own stream — the geometry math is identical. */
function buildSubImages(
  transforms: WebpTransformInfo[],
  metaPrefix: WebpMetaPrefixInfo,
  roleRows: Map<string, { rowIndex: number; stepIndex: number }[]>,
): WebpSubImageView[] {
  const views: WebpSubImageView[] = []
  // A map read after the color-indexing transform lives in packed
  // columns — its cells then cover 2^widthBits FINAL pixels each.
  let widthFactor = 1
  for (const t of transforms) {
    if (t.type === 'predictor' || t.type === 'cross-color') {
      const block = 1 << (t.sizeBits ?? 2)
      views.push({
        role: t.type === 'predictor' ? 'predictor' : 'color',
        label: t.type === 'predictor' ? 'predictor map' : 'color map',
        width: t.mapWidth ?? 1,
        height: t.mapHeight ?? 1,
        argb: t.map!,
        rows: roleRows.get(t.type === 'predictor' ? 'predictor' : 'color') ?? [],
        blockW: block * widthFactor,
        blockH: block,
      })
    }
    if (t.type === 'color-indexing' && t.palette) {
      views.push({
        role: 'palette',
        label: 'palette',
        width: t.colorTableSize ?? t.palette.length,
        height: 1,
        argb: t.palette,
        rows: roleRows.get('palette') ?? [],
        blockW: 1,
        blockH: 1,
      })
      widthFactor *= 1 << (t.widthBits ?? 0)
    }
  }
  if (metaPrefix.present && metaPrefix.map) {
    const block = 1 << metaPrefix.prefixBits
    views.push({
      role: 'entropy',
      label: 'entropy image',
      width: metaPrefix.mapWidth,
      height: metaPrefix.mapHeight,
      argb: metaPrefix.map,
      rows: roleRows.get('entropy') ?? [],
      blockW: block * widthFactor,
      blockH: block,
    })
  }
  return views
}

export function vp8MbAtCursor(mbs: readonly WebpVp8MbModel[], current: number): number {
  if (mbs.length === 0) return -1
  const search = (key: (mb: WebpVp8MbModel) => number): number => {
    let lo = 0
    let hi = mbs.length - 1
    let found = -1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      if (key(mbs[mid]!) <= current) {
        found = mid
        lo = mid + 1
      } else hi = mid - 1
    }
    return found
  }
  const byToken = search((mb) => mb.tokenStepIndex)
  if (byToken >= 0) return byToken
  return search((mb) => mb.modeStepIndex)
}

/** Build the lossy-VP8 view from a decoded frame's step log — the
 *  step-index bookkeeping (which step read this MB's modes, its first
 *  token step, its row's reconstruction) the Macroblocks/DCT/EC
 *  panels jump with. Shared by the WebP container decode AND the
 *  MKV/WebM video scope (the same frame decoder serves both). */
export function vp8ModelFromSteps(steps: DecodeStep[], kf: Vp8KeyframeResult): WebpVp8Model {
  const modeSteps: number[] = []
  const rowSteps = new Map<number, number>()
  /** The FIRST token step per macroblock, raster order. */
  const firstToken: number[] = []
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]!
    if (s.type === 'vp8:mb') modeSteps.push(i)
    else if (s.type === 'vp8:row') rowSteps.set(s.mbRow, i)
  }
  const mbW = (kf.header.width + 15) >> 4
  const mbH = (kf.header.height + 15) >> 4
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]!
    if (s.type !== 'vp8:token') continue
    const idx = s.mbRow * mbW + s.mbCol
    if (firstToken[idx] === undefined) firstToken[idx] = i
  }
  /** A skipped macroblock has no token steps: its "tokens read"
   *  state resolves at the NEXT macroblock's first token (the
   *  binary-search-preserving monotonic fill), or past the last
   *  one for trailing skipped macroblocks. */
  let next = steps.length
  for (let i = mbW * mbH - 1; i >= 0; i--) {
    if (firstToken[i] !== undefined) next = firstToken[i]!
    else firstToken[i] = next
  }
  return {
    header: kf.header,
    mbW,
    mbH,
    mbs: kf.mbs.map((mb, i) => ({
      ...mb,
      modeStepIndex: modeSteps[i] ?? 0,
      tokenStepIndex: firstToken[i] ?? steps.length,
      rowStepIndex: rowSteps.get(mb.mbRow) ?? 0,
    })),
    residuals: kf.residuals,
    planes: kf.planes,
    preFilter: kf.preFilter,
    rowSnapshots: kf.rowSnapshots,
  }
}

/** The lossy (VP8) view of the file: everything the Macroblocks and
 *  DCT panels walk. */
export interface WebpVp8Model {
  header: Vp8FrameHeader
  mbW: number
  mbH: number
  /** The macroblocks, raster order. */
  mbs: WebpVp8MbModel[]
  /** Per-MB residual data (the dequantized coefficients), raster
   *  order — null where the skip bit spared the macroblock. */
  residuals: (Vp8MbData | null)[]
  /** The reconstructed planes (post loop filter). */
  planes: Vp8Planes
  /** The reconstruction output BEFORE the loop filter (the exact
   *  prediction inputs — the block pipeline views' ground truth). */
  preFilter: Vp8Planes
  /** Per-row EC replay snapshots (the EC tab re-derives token bools). */
  rowSnapshots: Vp8RowSnapshot[]
}

export interface WebpChunkModel {
  fourCC: string
  size: number
  byteStart: number
  padded: boolean
  stepIndex: number
}

export interface WebpTransformModel extends WebpTransformInfo {
  stepIndex: number
}

/** One prefix code group — the Blocks & Codes unit. The main image has
 *  one per meta-huffman entry; every sub-image (transform maps, the
 *  entropy image, the palette) has exactly one of its own, decoded
 *  before the main image's. `memberIndex` encodes WHICH image (the
 *  block key member:index stays unique): main = 0, predictor = 1,
 *  color = 2, entropy = 3, palette = 4. */
export interface WebpGroupModel {
  kind: 'webpGroup'
  memberIndex: number
  index: number
  /** The image whose pixels these codes decode. */
  image: WebpImageRole
  /** Step log range of the group's five code reads [stepStart, stepEnd). */
  stepStart: number
  stepEnd: number
  /** Step indices of the five webp:code-table steps. */
  tableSteps: Partial<Record<WebpCodeWhich, number>>
  /** The image's color cache bits (sizes the green alphabet). */
  cacheBits: number
  /** The code-length-code reads per code of this group (the Blocks &
   *  Codes tab's cl stage — precomputed, so it never re-scans the
   *  step range; the last group's spans the whole pixel data). */
  clReads: Partial<Record<WebpCodeWhich, { total: number; lastReadStep: number }>>
}

export interface WebpRowModel {
  rowIndex: number
  residualStart: number
  residualEnd: number
  stepIndex: number
}

/** A decodable sub-image view: a transform's block map, the entropy
 *  image, or the palette. The ARGB pixels are raw — the view colors
 *  them per role (predictor modes, group indices, …). */
export interface WebpSubImageView {
  role: 'predictor' | 'color' | 'entropy' | 'palette'
  label: string
  width: number
  height: number
  argb: Uint32Array
  /** The step index at which each row completed decoding. */
  rows: { rowIndex: number; stepIndex: number }[]
  /** How many FINAL-image pixels one map cell covers (for overlays):
   *  the block size, scaled by the color-indexing width factor when the
   *  map was read after the palette transform. 1 for the palette. */
  blockW: number
  blockH: number
}

export interface WebpFileModel {
  kind: 'webp'
  fileName: string
  fileSize: number
  steps: DecodeStep[]
  chunks: WebpChunkModel[]
  width: number
  height: number
  alphaIsUsed: boolean
  /** VP8L payload byte range. */
  byteStart: number
  byteEnd: number
  /** Transform records (bitstream order), with their steps. */
  transforms: WebpTransformModel[]
  metaPrefix: {
    present: boolean
    prefixBits: number
    mapWidth: number
    mapHeight: number
    numGroups: number
    map?: Uint32Array
  }
  colorCacheBits: number
  groups: WebpGroupModel[]
  /** Final RGBA pixels (post inverse transforms). */
  pixels: Uint8Array
  /** The residual image as RGBA (pre-transform), for the Image tab. */
  residual: Uint8Array
  /** The residual image's width (palette-packed when color-indexing). */
  residualWidth: number
  rows: WebpRowModel[]
  /** The sub-image views (transform maps, entropy image, palette). */
  subImages: WebpSubImageView[]
  /** The entropy-decoded pixel stream (BGRA per pixel). */
  output: Uint8Array
  /** The pre-transform ARGB residual stream (the transforms' input —
   *  the prediction view replays them with zeroed residuals). */
  residualArgb: Uint32Array
  /** The ALPH chunk's decoded W×H alpha plane (lossy + alpha files). */
  alphaPlane?: Uint8Array
  /** The alpha decode's row completions (residual-space rows, 1:1
   *  with display rows vertically) — gates the alpha view's reveal. */
  alphaRows: { rowIndex: number; stepIndex: number }[]
  /** The alpha sub-image's reconstructed ARGB (green = the stored,
   *  pre-unfilter bytes) — the hover's prediction math input. */
  alphaArgb: Uint32Array
  /** The alpha sub-image's own transforms (the predictor map for
   *  the hover's mode lookup). */
  alphaTransforms: WebpTransformInfo[]
  /** The ALPH header's spatial filter id (0..3). */
  alphaFilter: number
  /** The bytes the spatial filter unfilters — the hover's
   *  filter-stage math. */
  alphaStored: Uint8Array
  /** The alpha sub-image's pixel-loop width (packed when its
   *  color-indexing bundles columns). */
  alphaResidualWidth: number
  /** The alpha stream's meta-prefix (its entropy image). */
  alphaMetaPrefix: WebpMetaPrefixInfo
  /** The alpha's PRE-transform residual stream — the residual and
   *  prediction views' input. */
  alphaResidualArgb: Uint32Array
  /** True for a lossy (VP8) file — fully decoded, pixels included. */
  lossy: boolean
  /** The lossy view (macroblocks, coefficients, planes). */
  vp8?: WebpVp8Model
  /** True for an animated file (this model is then either the
   *  container — no image — or one OPEN frame). */
  animated: boolean
  /** The animation's ANIM info (background, loop count). */
  anim?: WebpAnimInfo
  /** The animation's frames (container-level records). */
  animFrames?: WebpAnimFrameEntry[]
  /** The open frame's context (placement, compositing flags, the
   *  compositor's canvas states). Absent on the container model. */
  frameContext?: WebpFrameContext
  /** The bounded cache of decoded frames (lives on the container
   *  model, mutated as frames open — GIF pattern). */
  animFrameCache?: Map<number, WebpFrameData>
  error?: string
}

/** Options for a FRAME model (an open animation frame): the animation
 *  context, the placement, and the compositor's canvas states. */
export interface WebpFrameContext {
  anim: WebpAnimInfo
  animFrames: WebpAnimFrameEntry[]
  frameIndex: number
  isKey: boolean
  /** Where the frame's OWN steps begin in the spliced log (after the
   *  container's) — the player's jump target. */
  stepStart: number
  /** The animation canvas's size (the frame may be smaller). */
  canvasWidth: number
  canvasHeight: number
  /** The canvas while this frame is shown (canvas-sized RGBA). */
  canvasShown: Uint8Array
  /** The canvas after this frame's disposal (the next frame's input). */
  canvasAfter: Uint8Array
  /** The canvas before this frame composited (the reveal backdrop). */
  canvasBefore: Uint8Array
}

export function decodeWebp(bytes: Uint8Array, fileName: string): WebpFileModel {
  const steps: DecodeStep[] = []
  let result: WebpDecodeResult | null = null
  let globalError: string | undefined
  try {
    const gen = decodeWebpSteps(bytes)
    let next = gen.next()
    while (!next.done) {
      steps.push(next.value)
      next = gen.next()
    }
    result = next.value
  } catch (error) {
    globalError = error instanceof Error ? error.message : String(error)
    steps.push({
      type: 'decode:error',
      category: 'error',
      bitStart: 0,
      bitEnd: 0,
      stage: 'webp decode',
      message: globalError,
      description: `webp decode error: ${globalError}`,
    })
  }
  return buildWebpModel(bytes, fileName, steps, result, undefined, globalError)
}

/** The bounded frame cache (GIF's caps). */
const FRAME_CACHE_MAX = 8

/** Open (decode + composite + build the model for) the animation
 *  frame with the given index. The frame cache lives on the
 *  container model; the canvas replays from the nearest cached
 *  ancestor. Returns the FRAME's model — the store makes it the
 *  scope, so every panel works per-frame unchanged. */
export function openWebpFrame(
  container: WebpFileModel,
  bytes: Uint8Array,
  frameIndex: number,
): WebpFileModel {
  const frames = container.animFrames!
  if (frameIndex < 0 || frameIndex >= frames.length) {
    throw new Error(`frame ${frameIndex} does not exist (${frames.length} frames)`)
  }
  const canvasW = container.width
  const canvasH = container.height
  if (!container.animFrameCache) container.animFrameCache = new Map()
  const cache = container.animFrameCache

  // Replay the canvas from the nearest cached ancestor.
  let canvas: Uint8Array = new Uint8Array(canvasW * canvasH * 4)
  let start = 0
  for (let k = frameIndex - 1; k >= 0; k--) {
    const ancestor = cache.get(k)
    if (ancestor) {
      canvas = ancestor.canvasAfter.slice()
      start = k + 1
      break
    }
  }
  let opened: WebpFrameData | null = null
  for (let k = start; k <= frameIndex; k++) {
    let data = cache.get(k)
    if (!data) {
      const f = frames[k]!
      const steps: DecodeStep[] = []
      const gen = decodeFrameSteps(bytes, f)
      let next = gen.next()
      while (!next.done) {
        steps.push(next.value)
        next = gen.next()
      }
      const result = next.value
      const isKey = animIsKeyFrame(frames, k, canvasW, canvasH)
      const composite = compositeFrame(canvas, f, frameRgba(result), isKey, frames, canvasW, canvasH)
      // The canvas-level record: what the compositor did with this
      // frame (the last step of the frame's own log).
      steps.push({
        type: 'webp:frame',
        category: 'webpContainer',
        bitStart: f.image.byteEnd * 8,
        bitEnd: f.image.byteEnd * 8,
        frameIndex: k,
        x: f.x,
        y: f.y,
        width: f.width,
        height: f.height,
        disposeBackground: f.disposeBackground,
        noBlend: f.noBlend,
        isKey,
        description:
          `Composite frame ${k} onto the canvas: ${f.width}×${f.height} at (${f.x},${f.y}) — ` +
          (isKey
            ? 'a KEY FRAME (starts fresh, never blends)'
            : f.noBlend
              ? 'overwritten (no blending)'
              : 'alpha-blended over the backdrop') +
          (f.disposeBackground
            ? `, then disposed to transparent after ${f.durationMs} ms`
            : `, kept after ${f.durationMs} ms`),
      })
      data = {
        index: k,
        steps,
        result,
        canvasShown: composite.canvasShown,
        canvasAfter: composite.canvasAfter,
        canvasBefore: composite.canvasBefore,
        isKey,
      }
      cache.set(k, data)
      if (cache.size > FRAME_CACHE_MAX) {
        let farthest = -1
        let dist = -1
        for (const key of cache.keys()) {
          const d = Math.abs(key - frameIndex)
          if (d > dist) {
            dist = d
            farthest = key
          }
        }
        if (farthest >= 0) cache.delete(farthest)
      }
      canvas = composite.canvasAfter
    } else {
      canvas = data.canvasAfter.slice()
    }
    if (k === frameIndex) opened = data
  }
  if (!opened) throw new Error(`could not open frame ${frameIndex}`)

  // The frame's model: the container's steps + this frame's own.
  const frameContext: WebpFrameContext = {
    anim: container.anim!,
    animFrames: frames,
    frameIndex,
    isKey: opened.isKey,
    stepStart: container.steps.length,
    canvasWidth: canvasW,
    canvasHeight: canvasH,
    canvasShown: opened.canvasShown,
    canvasAfter: opened.canvasAfter,
    canvasBefore: opened.canvasBefore,
  }
  return buildWebpModel(
    bytes,
    container.fileName,
    [...container.steps, ...opened.steps],
    opened.result,
    frameContext,
  )
}

/** Build the file model from a completed walk — shared by stills and
 *  open animation frames (a frame's steps = the container's + its
 *  own; the builder is position-based, so both work unchanged). */
function buildWebpModel(
  bytes: Uint8Array,
  fileName: string,
  steps: DecodeStep[],
  result: WebpDecodeResult | null,
  frame?: WebpFrameContext,
  walkError?: string,
): WebpFileModel {
  let globalError: string | undefined = walkError
  void bytes

  const chunks: WebpChunkModel[] = []
  const transforms: WebpTransformModel[] = []
  // The lossy rows' token byte ranges (per macroblock row).
  const pictureHeight = result?.height ?? 0
  const lossyRowBytes = new Map<number, { start: number; end: number }>()
  if (result?.vp8) {
    for (const step of steps) {
      if (step.type === 'vp8:token') {
        const r = lossyRowBytes.get(step.mbRow) ?? { start: step.bitStart / 8, end: step.bitStart / 8 }
        r.start = Math.min(r.start, step.bitStart / 8)
        r.end = Math.max(r.end, step.bitEnd / 8)
        lossyRowBytes.set(step.mbRow, r)
      }
    }
  }
  const rows: WebpRowModel[] = []
  const groups: WebpGroupModel[] = []
  // Code-reading steps, bucketed per (image, group). Sub-images have a
  // single group each; the main image has one per meta-huffman entry.
  const groupFirst = new Map<string, number>()
  const groupLast = new Map<string, number>()
  const tableSteps = new Map<string, number>()
  // The code-length-code reads per (image, group, which code).
  const clReads = new Map<string, { total: number; lastReadStep: number }>()
  // memberIndex encodes which image a group belongs to.
  const IMAGE_ORDINAL: Record<string, number> = {
    main: 0,
    predictor: 1,
    color: 2,
    entropy: 3,
    palette: 4,
    alpha: 5,
  }
  // The color-cache size of each image role (sizes the green alphabet);
  // the cache step precedes its image's code steps in the log.
  const imageCacheBits = new Map<string, number>()

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!
    switch (step.type) {
      case 'webp:chunk':
        chunks.push({
          fourCC: step.fourCC,
          size: step.size,
          byteStart: step.byteStart,
          padded: step.padded,
          stepIndex: i,
        })
        break
      case 'webp:transform': {
        const record = result?.transforms[step.index]
        if (record) {
          transforms.push({ ...record, stepIndex: i })
        }
        break
      }
      case 'webp:scanline':
        rows.push({
          rowIndex: step.rowIndex,
          residualStart: step.residualStart,
          residualEnd: step.residualEnd,
          stepIndex: i,
        })
        break
      case 'vp8:row':
        // A reconstructed macroblock row paints its 16 pixel rows,
        // anchored to the DCT-partition bytes the row's tokens
        // came from (the pre-scan below gathers them).
        {
          const range = lossyRowBytes.get(step.mbRow)
          for (let j = 0; j < 16 && step.mbRow * 16 + j < pictureHeight; j++) {
            rows.push({
              rowIndex: step.mbRow * 16 + j,
              residualStart: range?.start ?? 0,
              residualEnd: range?.end ?? 0,
              stepIndex: i,
            })
          }
        }
        break
        break
      case 'webp:color-cache':
        imageCacheBits.set(step.image, step.bits ?? 0)
        break
      case 'webp:simple-code':
      case 'webp:cl-length':
      case 'webp:code-length':
      case 'webp:code-length-repeat':
      case 'webp:code-table': {
        const key = `${step.image}:${step.groupIndex}`
        groupFirst.set(key, Math.min(groupFirst.get(key) ?? i, i))
        groupLast.set(key, Math.max(groupLast.get(key) ?? i, i))
        if (step.type === 'webp:code-table') {
          tableSteps.set(`${key}:${step.which}`, i)
        }
        // Precomputed for the Blocks & Codes tab's cl stage: the
        // read count and last read per code. Without this, the
        // panel re-scanned the group's whole step range per timeline
        // step — and the LAST main group's range extends over the
        // entire pixel data (O(all steps) per step).
        if (step.type === 'webp:cl-length') {
          const clKey = `${key}:${step.which}`
          const rec = clReads.get(clKey) ?? { total: 0, lastReadStep: i }
          rec.total++
          rec.lastReadStep = i
          clReads.set(clKey, rec)
        }
        break
      }
    }
  }
  for (const key of groupFirst.keys()) {
    const [image, indexStr] = key.split(':') as [WebpImageRole, string]
    const index = Number(indexStr)
    groups.push({
      kind: 'webpGroup',
      memberIndex: IMAGE_ORDINAL[image] ?? 0,
      index,
      image,
      stepStart: groupFirst.get(key)!,
      stepEnd: groupLast.get(key)! + 1,
      tableSteps: {
        green: tableSteps.get(`${key}:green`),
        red: tableSteps.get(`${key}:red`),
        blue: tableSteps.get(`${key}:blue`),
        alpha: tableSteps.get(`${key}:alpha`),
        dist: tableSteps.get(`${key}:dist`),
      },
      cacheBits: imageCacheBits.get(image) ?? 0,
      clReads: {
        green: clReads.get(`${key}:green`),
        red: clReads.get(`${key}:red`),
        blue: clReads.get(`${key}:blue`),
        alpha: clReads.get(`${key}:alpha`),
        dist: clReads.get(`${key}:dist`),
      },
    })
  }
  // Partition the whole log between the groups (sorted by first step):
  // each group extends over its own image's pixel steps until the next
  // group's codes begin, and the last (a main-image group) extends over
  // the main pixel data — the Blocks & Codes tab keeps its selection
  // instead of going blank once the image data starts.
  groups.sort((a, b) => a.stepStart - b.stepStart)
  for (let i = 0; i < groups.length; i++) {
    groups[i]!.stepEnd =
      i + 1 < groups.length ? Math.max(groups[i]!.stepEnd, groups[i + 1]!.stepStart) : steps.length
  }

  // Sub-image views: per-role row completion, reconstructed from the
  // sub-image pixel steps (positions grow strictly in scan-line order).
  const roleWidth = new Map<string, number>()
  if (result) {
    for (const t of result.transforms) {
      if (t.type === 'predictor' || t.type === 'cross-color') {
        roleWidth.set(t.type === 'predictor' ? 'predictor' : 'color', t.mapWidth ?? 1)
      }
    }
    if (result.metaPrefix.present) roleWidth.set('entropy', result.metaPrefix.mapWidth)
    const paletteT = result.transforms.find((t) => t.type === 'color-indexing')
    if (paletteT) roleWidth.set('palette', paletteT.colorTableSize ?? 1)
    // The ALPH sub-image (lossy files): its own pixel-loop width...
    if (result.alphaResidualWidth > 0) roleWidth.set('alpha', result.alphaResidualWidth)
    // ...and its own transforms' map roles (a lossy file's only VP8L
    // stream is the alpha's, so the role names never collide with a
    // main image's).
    if (result.vp8 && result.alphaTransforms.length > 0) {
      setRoleWidths(roleWidth, result.alphaTransforms, result.alphaMetaPrefix)
    }
  }
  const roleRows = new Map<string, { rowIndex: number; stepIndex: number }[]>()
  const roleCursor = new Map<string, number>()
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!
    if (
      step.type !== 'webp:pixel:literal' &&
      step.type !== 'webp:pixel:cache' &&
      step.type !== 'webp:pixel:copy'
    ) {
      continue
    }
    if (step.image === 'main') continue
    const w = roleWidth.get(step.image)
    if (!w) continue
    const posStart = step.y * w + step.x
    const posEnd = posStart + (step.type === 'webp:pixel:copy' ? step.length : 1)
    // A row is complete only once its END is reached (posEnd ≥ (r+1)·w),
    // mirroring the decoder's own emission for the main image — a step
    // that merely lands in row r must not complete it.
    const completeRows = Math.floor(posEnd / w)
    const rows = roleRows.get(step.image) ?? (roleRows.set(step.image, []), roleRows.get(step.image)!)
    let cursor = roleCursor.get(step.image) ?? 0
    while (cursor < completeRows) {
      rows.push({ rowIndex: cursor, stepIndex: i })
      cursor++
    }
    roleCursor.set(step.image, cursor)
  }

  // Sub-image views: the main image's maps (lossless files)...
  const subImages: WebpSubImageView[] = result
    ? buildSubImages(result.transforms, result.metaPrefix, roleRows)
    : []
  // ...and, for a lossy+alpha file, the ALPHA stream's own maps —
  // decoded before the VP8 keyframe, listed after the alpha chip.
  if (result?.vp8 && result.alphaTransforms.length > 0) {
    subImages.push(...buildSubImages(result.alphaTransforms, result.alphaMetaPrefix, roleRows))
  }

  // Replay the residual stream from the step log, then verify it matches
  // what the decoder itself produced (the single-source-of-truth check).
  let output: Uint8Array = new Uint8Array(0)
  let pixels: Uint8Array = new Uint8Array(0)
  let residual: Uint8Array = new Uint8Array(0)
  if (result?.vp8) {
    // A lossy keyframe: the decoder already produced the RGBA —
    // the ALPH-composited one when the file has alpha.
    pixels = result.pixelsOverride ?? result.vp8.pixels
  } else if (result) {
    output = replayOutput(bytes, steps)
    const expected = new Uint8Array(result.pixels.length * 4)
    for (let i = 0; i < result.pixels.length; i++) {
      const px = result.pixels[i]!
      expected[i * 4] = px & 0xff
      expected[i * 4 + 1] = (px >>> 8) & 0xff
      expected[i * 4 + 2] = (px >>> 16) & 0xff
      expected[i * 4 + 3] = (px >>> 24) & 0xff
    }
    if (output.length !== expected.length || !output.every((b, i) => b === expected[i])) {
      globalError = `internal: step-log replay does not match the decoded pixels (${output.length} vs ${expected.length} bytes)`
    }
    const final = applyInverseTransforms(
      result.pixels,
      result.transforms as TransformRecord[],
      result.height,
    )
    pixels = argbToRgba(final, result.width, result.height)
    residual = argbToRgba(result.pixels, result.residualWidth, result.height)
  }

  // The lossy view: MB info with the step indices each panel jumps to.
  let vp8: WebpVp8Model | undefined
  if (result?.vp8) {
    vp8 = vp8ModelFromSteps(steps, result.vp8)
  }

  return {
    kind: 'webp',
    fileName,
    fileSize: bytes.length,
    steps,
    chunks,
    width: result?.width ?? 0,
    height: result?.height ?? 0,
    alphaIsUsed: result?.alphaIsUsed ?? false,
    byteStart: result?.byteStart ?? 0,
    byteEnd: result?.byteEnd ?? 0,
    transforms: result ? transforms : [],
    metaPrefix:
      result?.metaPrefix ?? { present: false, prefixBits: 0, mapWidth: 0, mapHeight: 0, numGroups: 1 },
    colorCacheBits: result?.colorCacheBits ?? 0,
    groups,
    pixels,
    residual,
    residualWidth: result?.residualWidth ?? 0,
    rows,
    subImages,
    output,
    residualArgb: result && !result.vp8 ? result.pixels : new Uint32Array(0),
    alphaPlane: result?.alphaPlane,
    alphaRows: roleRows.get('alpha') ?? [],
    alphaArgb: result?.alphaArgb ?? new Uint32Array(0),
    alphaTransforms: result?.alphaTransforms ?? [],
    alphaFilter: result?.alphaFilter ?? 0,
    alphaStored: result?.alphaStored ?? new Uint8Array(0),
    alphaResidualWidth: result?.alphaResidualWidth ?? 0,
    alphaMetaPrefix:
      result?.alphaMetaPrefix ?? { present: false, prefixBits: 0, mapWidth: 0, mapHeight: 0, numGroups: 1 },
    alphaResidualArgb: result?.alphaResidualArgb ?? new Uint32Array(0),
    lossy: result?.vp8 !== undefined,
    vp8,
    error: globalError,
    animated: !!frame || !!result?.anim,
    anim: frame?.anim ?? result?.anim,
    animFrames: frame?.animFrames ?? result?.animFrames,
    frameContext: frame,
  }
}
