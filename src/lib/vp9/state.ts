/** The VP9 decoder state a video scope carries across frames.
 *
 * VP9 is not a sequence of self-contained pictures: inter frames name
 * three of eight reference slots, four frame contexts carry the
 * adapted probabilities, and the loop-filter/segmentation deltas
 * persist until reset. This module defines that state and its
 * defaults; decoding one frame produces a NEW state (the immutable
 * reference planes are shared, so caching states stays cheap). */
import {
  VP9_DEFAULT_NMV_CONTEXT,
  VP9_DEFAULT_COEF_PROBS_4X4,
  VP9_DEFAULT_COEF_PROBS_8X8,
  VP9_DEFAULT_COEF_PROBS_16X16,
  VP9_DEFAULT_COEF_PROBS_32X32,
  DEFAULT_TX_PROBS,
  DEFAULT_IF_Y_PROBS,
  DEFAULT_IF_UV_PROBS,
  DEFAULT_PARTITION_PROBS,
  DEFAULT_INTER_MODE_PROBS,
  DEFAULT_SKIP_PROBS,
  DEFAULT_SWITCHABLE_INTERP_PROB,
  DEFAULT_INTRA_INTER_P,
  DEFAULT_COMP_INTER_P,
  DEFAULT_COMP_REF_P,
  DEFAULT_SINGLE_REF_P,
} from './tables'

/** Tight-packed 8-bit YUV 4:2:0 planes. Chroma is ceil(w/2)×ceil(h/2). */
export interface Vp9Planes {
  width: number
  height: number
  y: Uint8Array
  u: Uint8Array
  v: Uint8Array
}

export function chromaWidth(width: number): number {
  return (width + 1) >> 1
}
export function chromaHeight(height: number): number {
  return (height + 1) >> 1
}

export function copyPlanes(p: Vp9Planes): Vp9Planes {
  return {
    width: p.width,
    height: p.height,
    y: new Uint8Array(p.y),
    u: new Uint8Array(p.u),
    v: new Uint8Array(p.v),
  }
}

export interface Vp9Mv {
  row: number
  col: number
}

/** One block's decoded mode info, on the frame's 8×8 MI grid. A
 *  sub-8×8 block has four entries (the MI grid is 8×8; modes/MVs are
 *  per 4×4 inside it). */
export interface Vp9MiCell {
  miRow: number
  miCol: number
  bsize: number
  segmentId: number
  skip: boolean
  txSize: number
  txType: number
  isInter: boolean
  refFrame: number
  refFrame2?: number
  mode: number
  uvMode?: number
  subModes?: number[]
  /** 1/8-pel MV (or 1/16-pel when allow_high_precision_mv and the
   *  frame's use_hp bit say so). The UI labels the unit. */
  mv: Vp9Mv
  mv2?: Vp9Mv
  interpolationFilter: number
  /** The block's index in decode order (the steps/model link). */
  blockIndex: number
}

export type Vp9CoefProbs = number[][][][][] // [plane][ref][band][ctx][node]
export type Vp9TxProbs = {
  p32x32: number[][]
  p16x16: number[][]
  p8x8: number[][]
}
export interface Vp9NmvComponent {
  sign: number
  classes: number[]
  class0: number[]
  bits: number[]
  class0Fp: number[][]
  fp: number[]
  class0Hp: number
  hp: number
}
export interface Vp9NmvContext {
  joints: number[]
  comps: [Vp9NmvComponent, Vp9NmvComponent]
}

/** One of the four adaptive probability contexts. */
export interface Vp9FrameContext {
  yModeProbs: number[][]
  uvModeProbs: number[][]
  partitionProbs: number[][]
  coefProbs: Vp9CoefProbs[]
  switchableInterpProb: number[][]
  interModeProbs: number[][]
  intraInterProb: number[]
  compInterProb: number[]
  singleRefProb: number[][]
  compRefProb: number[]
  txProbs: Vp9TxProbs
  skipProbs: number[]
  nmv: Vp9NmvContext
}

function clone(value: unknown): any {
  if (Array.isArray(value)) return value.map((v) => clone(v))
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value)) out[key] = clone(child)
    return out
  }
  return value
}

function defaultNmv(): Vp9NmvContext {
  const [joints, comps] = VP9_DEFAULT_NMV_CONTEXT
  const make = (c: readonly unknown[]): Vp9NmvComponent => {
    const [sign, classes, class0, bits, class0Fp, fp, class0Hp, hp] = c as [
      number, number[], number[], number[], number[][], number[], number, number,
    ]
    return {
      sign,
      classes: [...classes],
      class0: [...class0],
      bits: [...bits],
      class0Fp: class0Fp.map((r) => [...r]),
      fp: [...fp],
      class0Hp,
      hp,
    }
  }
  return { joints: [...joints], comps: [make(comps[0]), make(comps[1])] }
}

/** A fresh frame context (libvpx's frame_context defaults). All
 *  four contexts start identical; inter frames adapt the one their
 *  header selects and save it back when refresh_frame_context is set. */
export function defaultVp9FrameContext(): Vp9FrameContext {
  return {
    yModeProbs: clone(DEFAULT_IF_Y_PROBS),
    uvModeProbs: clone(DEFAULT_IF_UV_PROBS),
    partitionProbs: clone(DEFAULT_PARTITION_PROBS),
    coefProbs: [
      clone(VP9_DEFAULT_COEF_PROBS_4X4),
      clone(VP9_DEFAULT_COEF_PROBS_8X8),
      clone(VP9_DEFAULT_COEF_PROBS_16X16),
      clone(VP9_DEFAULT_COEF_PROBS_32X32),
    ],
    switchableInterpProb: clone(DEFAULT_SWITCHABLE_INTERP_PROB),
    interModeProbs: clone(DEFAULT_INTER_MODE_PROBS),
    intraInterProb: [...DEFAULT_INTRA_INTER_P],
    compInterProb: [...DEFAULT_COMP_INTER_P],
    singleRefProb: clone(DEFAULT_SINGLE_REF_P),
    compRefProb: [...DEFAULT_COMP_REF_P],
    // The C initializer order is p32x32, p16x16, p8x8 (the struct
    // declares them in reverse) — keep the named fields straight.
    txProbs: {
      p32x32: clone(DEFAULT_TX_PROBS[0]),
      p16x16: clone(DEFAULT_TX_PROBS[1]),
      p8x8: clone(DEFAULT_TX_PROBS[2]),
    },
    skipProbs: [...DEFAULT_SKIP_PROBS],
    nmv: defaultNmv(),
  }
}

export function cloneVp9FrameContext(c: Vp9FrameContext): Vp9FrameContext {
  return clone(c)
}

/** One of the eight reference slots after a frame refreshes it. The
 *  planes and segment map are immutable once stored; state copies
 *  share them (the VP8 reference-cache precedent). */
export interface Vp9ReferenceSlot {
  width: number
  height: number
  miRows: number
  miCols: number
  planes: Vp9Planes
  /** The 8×8 segment-id map (temporal prediction reads it). */
  segmentMap: Uint8Array
  /** The frame's own sample index in the container (UI provenance). */
  sampleIndex: number | null
  /** The frame context index the frame used (frame contexts belong
   *  to frames, so a reference's saved context can be refreshed). */
  frameContextIdx: number
}

export interface Vp9SegmentationState {
  /** Feature data/masks persist across frames; only update_data
   *  rewrites them, and keyframes/intra-only/error-resilient frames
   *  clear them. */
  featureData: number[][]
  featureMask: number[][]
  absDelta: boolean
  treeProbs: number[]
  predProbs: number[]
  temporalUpdate: boolean
}

export interface Vp9LoopFilterState {
  refDeltas: number[]
  modeDeltas: number[]
  /** The last frame's filter level (show_existing zeroes it for the
   *  displayed frame, but the decoder's own next-frame state keeps
   *  the stored value — libvpx restores it on the next header). */
  filterLevel: number
}

export interface Vp9PrevMvRef {
  refFrame: [number, number]
  mv: [Vp9Mv, Vp9Mv]
}

export interface Vp9DecoderState {
  width: number
  height: number
  miRows: number
  miCols: number
  profile: number
  bitDepth: number
  subsamplingX: number
  subsamplingY: number
  colorSpace: number
  colorRange: number
  renderWidth: number
  renderHeight: number
  frameContexts: Vp9FrameContext[]
  /** The ref slot each of LAST/GOLDEN/ALTREF resolves to for the NEXT
   *  frame's refs — not needed: the header names slots directly. */
  refs: (Vp9ReferenceSlot | null)[]
  /** The frame context index the last non-intra frame selected; the
   *  next frame uses it unless its own header says otherwise. */
  frameContextIdx: number
  /** Sign bias per reference frame (LAST/GOLDEN/ALTREF) from the
   *  last inter header; compound/sign-bias semantics read it. */
  refSignBias: [number, number, number]
  lf: Vp9LoopFilterState
  segmentation: Vp9SegmentationState
  /** The frame type seen before this one (keyframe reset rules). */
  lastFrameType: 'key' | 'inter'
  lastIntraOnly: boolean
  /** Whether the previous frame was lossless (the WHT path). */
  lastLossless: boolean
  lastShowFrame: boolean
  lastWidth: number
  lastHeight: number
  /** The previous frame's segment map (temporal prediction). */
  lastSegmentMap: Uint8Array | null
  /** The previous frame's per-MI motion references (the optional
   *  use_prev_frame_mvs MV-reference source). */
  prevFrameMvs: Vp9PrevMvRef[] | null
  /** libvpx's use_prev_frame_mvs gate for the NEXT frame. */
  usePrevFrameMvs: boolean
}

export function emptyVp9DecoderState(): Vp9DecoderState {
  return {
    width: 0,
    height: 0,
    miRows: 0,
    miCols: 0,
    profile: 0,
    bitDepth: 8,
    subsamplingX: 1,
    subsamplingY: 1,
    colorSpace: 1,
    colorRange: 0,
    renderWidth: 0,
    renderHeight: 0,
    frameContexts: Array.from({ length: 4 }, () => defaultVp9FrameContext()),
    refs: Array.from({ length: 8 }, () => null),
    frameContextIdx: 0,
    refSignBias: [0, 0, 0],
    lf: { refDeltas: [0, 0, 0, 0], modeDeltas: [0, 0, 0, 0], filterLevel: 0 },
    segmentation: {
      featureData: Array.from({ length: 8 }, () => [0, 0, 0, 0]),
      featureMask: Array.from({ length: 8 }, () => [0, 0, 0, 0]),
      absDelta: false,
      treeProbs: [255, 255, 255, 255, 255, 255, 255],
      predProbs: [255, 255, 255],
      temporalUpdate: false,
    },
    lastFrameType: 'inter',
    lastIntraOnly: false,
    lastLossless: false,
    lastShowFrame: false,
    lastWidth: 0,
    lastHeight: 0,
    lastSegmentMap: null,
    prevFrameMvs: null,
    usePrevFrameMvs: false,
  }
}

/** The setup_past_independence equivalent: keyframe / intra-only /
 *  error-resilient frames reset frame contexts, loop-filter deltas
 *  and the segment map baseline. (Frame context 0..3 all reset.) */
export function resetVp9PastIndependence(state: Vp9DecoderState): void {
  state.frameContexts = Array.from({ length: 4 }, () => defaultVp9FrameContext())
  state.lf.refDeltas = [0, 0, 0, 0]
  state.lf.modeDeltas = [0, 0, 0, 0]
  state.lf.filterLevel = 0
  state.segmentation.featureData = Array.from({ length: 8 }, () => [0, 0, 0, 0])
  state.segmentation.featureMask = Array.from({ length: 8 }, () => [0, 0, 0, 0])
  state.segmentation.absDelta = false
}

/** Align a luma dimension up to a whole 8×8 MI block. */
export function alignVp9Dim(value: number): number {
  return (value + 7) & ~7
}

/** Crop a (possibly MI-padded) plane set to the visible frame size. */
export function cropVp9Planes(
  planes: Vp9Planes,
  width: number,
  height: number,
): Vp9Planes {
  const cw = chromaWidth(width)
  const ch = chromaHeight(height)
  const out: Vp9Planes = {
    width,
    height,
    y: new Uint8Array(width * height),
    u: new Uint8Array(cw * ch),
    v: new Uint8Array(cw * ch),
  }
  const srcCw = chromaWidth(planes.width)
  for (let y = 0; y < height; y++) {
    out.y.set(planes.y.subarray(y * planes.width, y * planes.width + width), y * width)
  }
  for (let y = 0; y < ch; y++) {
    out.u.set(planes.u.subarray(y * srcCw, y * srcCw + cw), y * cw)
    out.v.set(planes.v.subarray(y * srcCw, y * srcCw + cw), y * cw)
  }
  return out
}

/** MI dimensions (8×8 units, rounded up — libvpx's mi_cols/mi_rows). */
export function miColsFor(width: number): number {
  return (width + 7) >> 3
}
export function miRowsFor(height: number): number {
  return (height + 7) >> 3
}

/** MI dimensions rounded to 64×64 superblocks (8 MI units). */
export function alignMiToSb(mi: number): number {
  return (mi + 7) & ~7
}