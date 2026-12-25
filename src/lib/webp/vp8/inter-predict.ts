/**
 * VP8 inter prediction (RFC 6386 §12.5 / §18): the reference-frame
 * sub-pixel interpolation. Luma uses the 6-tap bicubic filter (the
 * version-0 reconstruction filter) or the 2-tap bilinear filter
 * (versions 1–3); chroma uses the same machinery at its own
 * resolution. References are read with edge clamping — the decoder's
 * border extension is an edge-replicated copy, so clamping the
 * sample coordinate is exactly equivalent.
 *
 * The filters are the RFC's tables (GENERATED into inter-tables.ts).
 * Rounding matches libvpx's filter.c: the six-tap's horizontal pass
 * clips to 0..255 before the vertical pass (both passes add 64 and
 * shift 7); the bilinear passes keep full precision (no clip) because
 * their taps sum to 128.
 */
import type { Vp8Planes } from './reconstruct'
import { VP8_BILINEAR_FILTERS, VP8_SUB_PEL_FILTERS } from './inter-tables'

export interface Vp8RefPlane {
  data: Uint8Array
  stride: number
  /** The visible plane size (the border extension clamps to it). */
  width: number
  height: number
}

export interface Vp8RefFrame {
  planes: Vp8Planes
  /** The visible picture size (the border extension clamps to it). */
  width: number
  height: number
}

export interface Vp8InterMbInfo {
  /** False for an intra MB inside an inter frame (the intra
   *  prediction path handles it). */
  isInter: boolean
  /** 1 = last, 2 = golden, 3 = alt-ref. */
  refFrame: number
  /** The 16 luma sub-block MVs (1/8 px, raster order). Non-split
   *  modes repeat the one MV; SPLITMV carries the real per-block
   *  vectors. */
  mvs: { row: number; col: number }[]
  /** Chroma MVs (1/8 px): one per 8×8 (non-split) or four per 4×4
   *  (SPLITMV). */
  uvMvs: { row: number; col: number }[]
  /** The MV may cross the UMV border; libvpx clamps it to the
   *  border's tap window (the same values edge replication gives). */
  needClamp: boolean
}

export interface Vp8InterReconstruct {
  refs: Record<number, Vp8RefFrame>
  mbs: (Vp8InterMbInfo | null)[]
  /** The frame tag's version (bit 0 = bilinear, version 3 = chroma
   *  full-pel). */
  version: number
  fullPixel: boolean
}

function sample(plane: Uint8Array, stride: number, w: number, h: number, x: number, y: number): number {
  const cx = x < 0 ? 0 : x >= w ? w - 1 : x
  const cy = y < 0 ? 0 : y >= h ? h - 1 : y
  return plane[cy * stride + cx]!
}

/** The 6-tap (bicubic) interpolation of one block. */
function sixTapBlock(
  dst: Uint8Array,
  dstOff: number,
  dstStride: number,
  ref: Vp8RefPlane,
  x0: number,
  y0: number,
  w: number,
  h: number,
  fx: number,
  fy: number,
): void {
  const hf = VP8_SUB_PEL_FILTERS[fx]!
  const vf = VP8_SUB_PEL_FILTERS[fy]!
  const { data, stride, width, height } = ref
  // Horizontal pass: h+5 rows starting two above, each row w pixels
  // starting two left. The intermediate is clipped (libvpx's first
  // pass normalizes to 0..255).
  const tmp = new Int32Array((h + 5) * w)
  for (let r = -2; r <= h + 2; r++) {
    for (let c = 0; c < w; c++) {
      let sum = 64
      for (let k = 0; k < 6; k++) {
        sum += sample(data, stride, width, height, x0 + c + k - 2, y0 + r) * hf[k]!
      }
      let v = sum >> 7
      if (v < 0) v = 0
      else if (v > 255) v = 255
      tmp[(r + 2) * w + c] = v
    }
  }
  // Vertical pass: taps tmp rows r..r+5 with coeff[2] at the
  // output row.
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      let sum = 64
      for (let k = 0; k < 6; k++) {
        sum += tmp[(r + k) * w + c]! * vf[k]!
      }
      let v = sum >> 7
      if (v < 0) v = 0
      else if (v > 255) v = 255
      dst[dstOff + r * dstStride + c] = v
    }
  }
}

/** The 2-tap bilinear interpolation of one block (versions 1-3). */
function bilinearBlock(
  dst: Uint8Array,
  dstOff: number,
  dstStride: number,
  ref: Vp8RefPlane,
  x0: number,
  y0: number,
  w: number,
  h: number,
  fx: number,
  fy: number,
): void {
  const hf = VP8_BILINEAR_FILTERS[fx]!
  const vf = VP8_BILINEAR_FILTERS[fy]!
  const { data, stride, width, height } = ref
  // The 2-tap filter's support starts AT the integer sample: the
  // horizontal pass uses x and x+1 (rows y..y+h), and the vertical
  // pass uses rows y and y+1. libvpx's filter_block2d_bil reads
  // Height+1 rows with no negative offset — unlike the 6-tap, which
  // is centered (taps from −2). The old code read rows y−1..y+h−1,
  // shifting every bilinear prediction by one row.
  const tmp = new Int32Array((h + 1) * w)
  for (let r = 0; r <= h; r++) {
    for (let c = 0; c < w; c++) {
      tmp[r * w + c] =
        (sample(data, stride, width, height, x0 + c, y0 + r) * hf[0]! +
          sample(data, stride, width, height, x0 + c + 1, y0 + r) * hf[1]! +
          64) >>
        7
    }
  }
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      dst[dstOff + r * dstStride + c] =
        (tmp[r * w + c]! * vf[0]! + tmp[(r + 1) * w + c]! * vf[1]! + 64) >> 7
    }
  }
}

function predictBlock(
  dst: Uint8Array,
  dstOff: number,
  dstStride: number,
  ref: Vp8RefPlane,
  mbPxX: number,
  mbPxY: number,
  w: number,
  h: number,
  mv: { row: number; col: number },
  version: number,
): void {
  const x0 = mbPxX + (mv.col >> 3)
  const y0 = mbPxY + (mv.row >> 3)
  const fx = mv.col & 7
  const fy = mv.row & 7
  if (fx === 0 && fy === 0) {
    for (let r = 0; r < h; r++) {
      for (let c = 0; c < w; c++) {
        dst[dstOff + r * dstStride + c] = sample(
          ref.data,
          ref.stride,
          ref.width,
          ref.height,
          x0 + c,
          y0 + r,
        )
      }
    }
    return
  }
  if ((version & 1) === 1) bilinearBlock(dst, dstOff, dstStride, ref, x0, y0, w, h, fx, fy)
  else sixTapBlock(dst, dstOff, dstStride, ref, x0, y0, w, h, fx, fy)
}

/** The luma plane of a reference frame. */
function lumaPlane(ref: Vp8RefFrame): Vp8RefPlane {
  return { data: ref.planes.y, stride: ref.planes.yStride, width: ref.width, height: ref.height }
}

/** One chroma plane of a reference frame (dimensions are the
 *  chroma resolution — half the luma's, rounded up). */
function chromaPlane(ref: Vp8RefFrame, which: 'u' | 'v'): Vp8RefPlane {
  return {
    data: which === 'u' ? ref.planes.u : ref.planes.v,
    stride: ref.planes.uvStride,
    width: (ref.width + 1) >> 1,
    height: (ref.height + 1) >> 1,
  }
}

/** Luma prediction for one MB (the 16×16 mode or 16 sub-blocks of
 *  a SPLITMV). */
function predictLuma(
  dst: Uint8Array,
  yOff: number,
  dstStride: number,
  mbX: number,
  mbY: number,
  info: Vp8InterMbInfo,
  refs: Record<number, Vp8RefFrame>,
  version: number,
): void {
  const ref = lumaPlane(refs[info.refFrame]!)
  if (!info.mvs || info.mvs.length === 0) return
  if (info.mvs.length === 1) {
    predictBlock(dst, yOff, dstStride, ref, mbX * 16, mbY * 16, 16, 16, info.mvs[0]!, version)
    return
  }
  for (let b = 0; b < 16; b++) {
    const bx = mbX * 16 + (b % 4) * 4
    const by = mbY * 16 + Math.floor(b / 4) * 4
    predictBlock(
      dst,
      yOff + Math.floor(b / 4) * 4 * dstStride + (b % 4) * 4,
      dstStride,
      ref,
      bx,
      by,
      4,
      4,
      info.mvs[b]!,
      version,
    )
  }
}

/** Chroma prediction for one MB (8×8, or four 4×4 blocks when the
 *  MVs differ per sub-block). */
function predictChroma(
  dst: Uint8Array,
  off: number,
  dstStride: number,
  mbX: number,
  mbY: number,
  info: Vp8InterMbInfo,
  refs: Record<number, Vp8RefFrame>,
  version: number,
  fullPixel: boolean,
  which: 'u' | 'v',
): void {
  const refFrame = refs[info.refFrame]!
  const ref = chromaPlane(refFrame, which)
  if (!info.uvMvs || info.uvMvs.length === 0) return
  if (info.uvMvs.length === 1) {
    const mv = fullPixel ? { row: info.uvMvs[0]!.row & ~7, col: info.uvMvs[0]!.col & ~7 } : info.uvMvs[0]!
    predictBlock(dst, off, dstStride, ref, mbX * 8, mbY * 8, 8, 8, mv, version)
    return
  }
  for (let b = 0; b < 4; b++) {
    let mv = info.uvMvs[b]!
    if (fullPixel) mv = { row: mv.row & ~7, col: mv.col & ~7 }
    predictBlock(
      dst,
      off + Math.floor(b / 2) * 4 * dstStride + (b % 2) * 4,
      dstStride,
      ref,
      mbX * 8 + (b % 2) * 4,
      mbY * 8 + Math.floor(b / 2) * 4,
      4,
      4,
      mv,
      version,
    )
  }
}

/** Write one inter MB's prediction into the row-reconstruction
 *  buffer (luma at yOff, chroma at uOff/vOff). */
export function predictInterMb(
  yuvB: Uint8Array,
  yOff: number,
  uOff: number,
  vOff: number,
  cacheStride: number,
  mbX: number,
  mbY: number,
  info: Vp8InterMbInfo,
  refs: Record<number, Vp8RefFrame>,
  version: number,
  fullPixel: boolean,
): void {
  predictLuma(yuvB, yOff, cacheStride, mbX, mbY, info, refs, version)
  predictChroma(yuvB, uOff, cacheStride, mbX, mbY, info, refs, version, fullPixel, 'u')
  predictChroma(yuvB, vOff, cacheStride, mbX, mbY, info, refs, version, fullPixel, 'v')
}

export interface Vp8TraceTap {
  /** Reference-plane sample coordinates (clamped at the edges). */
  x: number
  y: number
  /** The raw reference sample value. */
  value: number
  /** The filter coefficient applied to it. */
  weight: number
}

export interface Vp8TraceRow {
  taps: Vp8TraceTap[]
  /** The horizontal weighted sum including the +64 rounding bias. */
  weighted: number
  /** weighted >> 7, clipped to 0..255 (the value the vertical pass
   *  reads; libvpx clips the 6-tap's first pass). */
  value: number
}

export interface Vp8PredictionTrace {
  kind: 'copy' | 'bilinear' | 'sixtap'
  refFrame: number
  /** The luma block's raster index (0–15). */
  block: number
  mbX: number
  mbY: number
  mv: { row: number; col: number }
  /** 1/8-pel phase (0–7). */
  fx: number
  fy: number
  /** The integer sample the block's top-left lands on. */
  refX: number
  refY: number
  /** Whole-sample copy: the reference sample; otherwise the final
   *  filtered prediction (the value predictInterBlock returns). */
  result: number
  /** Horizontal pass rows: 2 for bilinear, 6 for the 6-tap. */
  rows: Vp8TraceRow[]
  /** Vertical taps: the row `value`s (bilinear) or the clipped row
   *  intermediates (6-tap), with the vertical filter weights. */
  vertical: Vp8TraceTap[]
  /** Vertical weighted sum including +64, before the final shift. */
  verticalWeighted: number
}

/** The exact derivation of one luma block's TOP-LEFT prediction
 *  sample — the Motion tab's interpolation view. It runs the SAME
 *  filter tables, rounding, clipping and edge clamping as
 *  predictBlock, and a unit test pins every trace's result against
 *  predictInterBlock for versions 0/1/3, SPLITMV sub-blocks and
 *  edge-clamped samples. Luma only (chroma's derived-MV view is the
 *  Motion tab's documented scope, as AVC's is). */
export function traceInterLumaSample(
  info: Vp8InterMbInfo,
  refs: Record<number, Vp8RefFrame>,
  mbX: number,
  mbY: number,
  block: number,
  version: number,
): Vp8PredictionTrace {
  const refFrame = refs[info.refFrame]
  if (!refFrame) throw new Error(`VP8 interpolation references missing frame ${info.refFrame}`)
  const ref = lumaPlane(refFrame)
  const mv = info.mvs.length === 16 ? info.mvs[block]! : info.mvs[0]!
  const blockX = mbX * 16 + (block % 4) * 4
  const blockY = mbY * 16 + Math.floor(block / 4) * 4
  const x0 = blockX + (mv.col >> 3)
  const y0 = blockY + (mv.row >> 3)
  const fx = mv.col & 7
  const fy = mv.row & 7
  if (fx === 0 && fy === 0) {
    return {
      kind: 'copy',
      refFrame: info.refFrame,
      block,
      mbX,
      mbY,
      mv: { row: mv.row, col: mv.col },
      fx,
      fy,
      refX: x0,
      refY: y0,
      result: sample(ref.data, ref.stride, ref.width, ref.height, x0, y0),
      rows: [],
      vertical: [],
      verticalWeighted: 0,
    }
  }
  if ((version & 1) === 1) {
    const hf = VP8_BILINEAR_FILTERS[fx]!
    const vf = VP8_BILINEAR_FILTERS[fy]!
    const rows: Vp8TraceRow[] = []
    for (let r = 0; r <= 1; r++) {
      const taps: Vp8TraceTap[] = [
        { x: x0, y: y0 + r, value: sample(ref.data, ref.stride, ref.width, ref.height, x0, y0 + r), weight: hf[0]! },
        { x: x0 + 1, y: y0 + r, value: sample(ref.data, ref.stride, ref.width, ref.height, x0 + 1, y0 + r), weight: hf[1]! },
      ]
      const weighted = taps[0]!.value * hf[0]! + taps[1]!.value * hf[1]! + 64
      rows.push({ taps, weighted, value: weighted >> 7 })
    }
    const vertical: Vp8TraceTap[] = [
      { x: x0, y: y0, value: rows[0]!.value, weight: vf[0]! },
      { x: x0, y: y0 + 1, value: rows[1]!.value, weight: vf[1]! },
    ]
    const verticalWeighted = rows[0]!.value * vf[0]! + rows[1]!.value * vf[1]! + 64
    return {
      kind: 'bilinear',
      refFrame: info.refFrame,
      block,
      mbX,
      mbY,
      mv: { row: mv.row, col: mv.col },
      fx,
      fy,
      refX: x0,
      refY: y0,
      result: verticalWeighted >> 7,
      rows,
      vertical,
      verticalWeighted,
    }
  }
  const hf = VP8_SUB_PEL_FILTERS[fx]!
  const vf = VP8_SUB_PEL_FILTERS[fy]!
  const rows: Vp8TraceRow[] = []
  for (let r = -2; r <= 3; r++) {
    const taps: Vp8TraceTap[] = []
    let weighted = 64
    for (let k = 0; k < 6; k++) {
      const x = x0 + k - 2
      const y = y0 + r
      const value = sample(ref.data, ref.stride, ref.width, ref.height, x, y)
      taps.push({ x, y, value, weight: hf[k]! })
      weighted += value * hf[k]!
    }
    let v = weighted >> 7
    if (v < 0) v = 0
    else if (v > 255) v = 255
    rows.push({ taps, weighted, value: v })
  }
  const vertical: Vp8TraceTap[] = []
  let verticalWeighted = 64
  for (let k = 0; k < 6; k++) {
    const row = rows[k]!
    vertical.push({ x: x0, y: y0 - 2 + k, value: row.value, weight: vf[k]! })
    verticalWeighted += row.value * vf[k]!
  }
  let result = verticalWeighted >> 7
  if (result < 0) result = 0
  else if (result > 255) result = 255
  return {
    kind: 'sixtap',
    refFrame: info.refFrame,
    block,
    mbX,
    mbY,
    mv: { row: mv.row, col: mv.col },
    fx,
    fy,
    refX: x0,
    refY: y0,
    result,
    rows,
    vertical,
    verticalWeighted,
  }
}

/** One 4×4 block's inter prediction (the DCT tab's block pipeline):
 *  the same predictBlock the reconstructor runs, for the block's own
 *  luma sub-MV or chroma MV. `plane` 0 = Y, 1 = U, 2 = V; `block` is
 *  the luma raster index (0–15) or chroma quadrant (0–3). */
export function predictInterBlock(
  info: Vp8InterMbInfo,
  refs: Record<number, Vp8RefFrame>,
  mbX: number,
  mbY: number,
  plane: 0 | 1 | 2,
  block: number,
  version: number,
  fullPixel: boolean,
): number[] {
  const refFrame = refs[info.refFrame]
  if (!refFrame) throw new Error(`VP8 block prediction references missing frame ${info.refFrame}`)
  const out = new Uint8Array(16)
  if (plane === 0) {
    const mv = info.mvs.length === 16 ? info.mvs[block]! : info.mvs[0]!
    const bx = mbX * 16 + (block % 4) * 4
    const by = mbY * 16 + Math.floor(block / 4) * 4
    predictBlock(out, 0, 4, lumaPlane(refFrame), bx, by, 4, 4, mv, version)
  } else {
    let mv = info.uvMvs.length === 4 ? info.uvMvs[block]! : info.uvMvs[0]!
    if (fullPixel) mv = { row: mv.row & ~7, col: mv.col & ~7 }
    const bx = mbX * 8 + (block % 2) * 4
    const by = mbY * 8 + Math.floor(block / 2) * 4
    predictBlock(out, 0, 4, chromaPlane(refFrame, plane === 1 ? 'u' : 'v'), bx, by, 4, 4, mv, version)
  }
  return Array.from(out)
}

/** Predict one inter MB into full frame planes (the Image tab's
 *  lazy prediction view). Same math as the reconstruction's row
 *  cache, with the planes' real strides. */
export function predictInterMbPlanes(
  dst: Vp8Planes,
  mbX: number,
  mbY: number,
  info: Vp8InterMbInfo,
  refs: Record<number, Vp8RefFrame>,
  version: number,
  fullPixel: boolean,
): void {
  const yOff = mbY * 16 * dst.yStride + mbX * 16
  const uOff = mbY * 8 * dst.uvStride + mbX * 8
  const vOff = mbY * 8 * dst.uvStride + mbX * 8
  predictLuma(dst.y, yOff, dst.yStride, mbX, mbY, info, refs, version)
  predictChroma(dst.u, uOff, dst.uvStride, mbX, mbY, info, refs, version, fullPixel, 'u')
  predictChroma(dst.v, vOff, dst.uvStride, mbX, mbY, info, refs, version, fullPixel, 'v')
}

/** The chroma MV for a 16×16 inter MB: luma MV ÷ 2 with libvpx's
 *  round-half-toward-+infinity (C's truncating division). */
export function interChromaMv(mv: { row: number; col: number }): { row: number; col: number } {
  return {
    row: Math.trunc((mv.row + (mv.row < 0 ? -1 : 1)) / 2),
    col: Math.trunc((mv.col + (mv.col < 0 ? -1 : 1)) / 2),
  }
}

/** The chroma MV for one 8×8 chroma block of a SPLITMV macroblock:
 *  the mean of its four luma sub-MVs, with libvpx's
 *  `temp += 4 + ((temp >> 31) * 8); temp / 8` rounding. */
export function splitChromaMv(mvs: { row: number; col: number }[]): { row: number; col: number } {
  const mean = (pick: (mv: { row: number; col: number }) => number): number => {
    const sum = pick(mvs[0]!) + pick(mvs[1]!) + pick(mvs[2]!) + pick(mvs[3]!)
    const t = sum + 4 + (sum < 0 ? -8 : 0)
    return Math.trunc(t / 8)
  }
  return { row: mean((mv) => mv.row), col: mean((mv) => mv.col) }
}
