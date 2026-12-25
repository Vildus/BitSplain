/**
 * The inter-prediction machinery (H.264 §8.4/§8.5, P-slices): the
 * picture-wide motion fields, the scan8 neighbor-cache model the MVP
 * derivation reads (ffmpeg's h264_mvpred.h structure — the reference
 * the oracle corpus uses), and the motion compensation itself (the
 * six-tap Wiener half-pel / bilinear quarter-pel luma interpolation
 * and the bilinear chroma, per the JM reference model's exact
 * derivation: j from UNCLIPPED two-stage filtering with the (+512)>>10
 * double shift; quarter samples averaged from their two nearest
 * half-grid neighbors).
 *
 * The scan8 cache (§6.4.9's neighbor derivation): an 8-wide linear
 * grid where the macroblock's 4×4 blocks sit at rows 1–4, cols 4–7 —
 * scan8[n] maps the 8×8-GROUPED block index n (the residual read
 * order: group g covers rasters {0,1,4,5}/{2,3,6,7}/… by quadrant)
 * to its slot. The left neighbor column is col 3, the top row is row
 * 0, the top-right MB's block sits at slot (0,8)=8, and the diagonal
 * D (the top-left MB's bottom-right) at slot 3. The wrapped slots
 * (r,8) below row 0 are never filled — they read as reference 0
 * with a zero motion vector (the reference decoders' zero-initialized
 * caches; observable, so replicated exactly).
 */

import type { AvcDecodedFrame } from './reconstruct'

// ---------------------------------------------------------------------------
// The macroblock-type flags (ffmpeg's mpegutils.h values — one shared
// vocabulary for the walk, the reconstruction and the deblocking).
// ---------------------------------------------------------------------------

export const MB_INTRA4x4 = 1 << 0
export const MB_INTRA16x16 = 1 << 1
export const MB_INTRA_PCM = 1 << 2
export const MB_16x16 = 1 << 3
export const MB_16x8 = 1 << 4
export const MB_8x16 = 1 << 5
export const MB_8x8 = 1 << 6
export const MB_DIRECT2 = 1 << 8
export const MB_P0L0 = 1 << 12
export const MB_P1L0 = 1 << 13
export const MB_P0L1 = 1 << 14
export const MB_P1L1 = 1 << 15
export const MB_SKIP = 1 << 17
export const MB_L0 = MB_P0L0 | MB_P1L0
export const MB_L1 = MB_P0L1 | MB_P1L1

export const isIntra = (t: number): boolean => (t & 7) !== 0
export const isSkip = (t: number): boolean => (t & MB_SKIP) !== 0
export const isDirect = (t: number): boolean => (t & MB_DIRECT2) !== 0
export const usesList = (t: number, list: 0 | 1): boolean => (t & (MB_L0 << (2 * list))) !== 0

// ---------------------------------------------------------------------------
// The picture-wide motion fields: per-4×4-block (raster) motion
// vectors, per-8×8 reference indices, per-block mvd magnitudes, the
// macroblock-type flags and the CBP. One instance per decoded
// picture; the neighbor caches fill from these between macroblocks.
// ---------------------------------------------------------------------------

/** Reset the per-4×4 reference/direct fields for one macroblock
 *  before its partitions write them. */
export function clearMotionField4(field: MotionField, mbIndex: number): void {
  const base = mbIndex * 16
  field.refIdx4[0].fill(-1, base, base + 16)
  field.refIdx4[1].fill(-1, base, base + 16)
  field.direct4.fill(0, base, base + 16)
}

/** ref-cache sentinel: the neighbor MB does not exist / other slice. */
export const PART_NOT_AVAILABLE = -2
/** ref-cache sentinel: the neighbor MB exists but doesn't use this list. */
export const LIST_NOT_USED = -1

export class MotionField {
  readonly mbW: number
  readonly mbH: number
  /** ffmpeg's mb_type flags per MB. */
  readonly mbType: Int32Array
  /** Motion per 4×4 block (raster within the MB), quarter-pel units. */
  readonly mvX: [Int16Array, Int16Array]
  readonly mvY: [Int16Array, Int16Array]
  /** Reference index per 8×8 block (raster within the MB: 0,1,4,5 /
   *  2,3,6,7 / 8,9,12,13 / 10,11,14,15 — the quadrant order), −1 =
   *  none. Per list. */
  readonly refIdx: [Int8Array, Int8Array]
  /** Reference index per 4×4 block (raster within the MB). The 8×8
   *  `refIdx` above cannot represent direct_8x8_inference_flag = 0
   *  (each 4×4 direct block may use a different reference), so the
   *  per-4×4 truth lives here for the direct/colocated paths. */
  readonly refIdx4: [Int8Array, Int8Array]
  /** Direct-predicted marker per 4×4 block (the per-4×4 companion of
   *  `direct`; only meaningful for direct_8x8_inference = 0). */
  readonly direct4: Uint8Array
  /** The per-4×4-block |mvd| magnitudes (the amvd context of mvd
   *  bins) — the partition's value replicated over its blocks. */
  readonly mvdAbsX: [Uint8Array, Uint8Array]
  readonly mvdAbsY: [Uint8Array, Uint8Array]
  /** The CBP per MB (luma bits 0–3, chroma bits 4–5). */
  readonly cbp: Int16Array
  /** Direct-predicted marker per 8×8 quadrant (B slices — ffmpeg's
   *  direct_table): a B_8x8's direct SUBS mark only their quadrant,
   *  and the next MB's ref_idx context excludes those refs. */
  readonly direct: Uint8Array
  /** The slice id per MB (cross-slice neighbors are unavailable). */
  readonly sliceId: Int32Array

  constructor(mbW: number, mbH: number) {
    this.mbW = mbW
    this.mbH = mbH
    const mbs = mbW * mbH
    const blocks = mbs * 16
    this.mbType = new Int32Array(mbs)
    this.mvX = [new Int16Array(blocks), new Int16Array(blocks)]
    this.mvY = [new Int16Array(blocks), new Int16Array(blocks)]
    this.refIdx = [new Int8Array(mbs * 4).fill(-1), new Int8Array(mbs * 4).fill(-1)]
    this.refIdx4 = [new Int8Array(blocks).fill(-1), new Int8Array(blocks).fill(-1)]
    this.direct4 = new Uint8Array(blocks)
    this.mvdAbsX = [new Uint8Array(blocks), new Uint8Array(blocks)]
    this.mvdAbsY = [new Uint8Array(blocks), new Uint8Array(blocks)]
    this.cbp = new Int16Array(mbs)
    this.direct = new Uint8Array(mbs * 4)
    this.sliceId = new Int32Array(mbs).fill(-1)
  }
}

// ---------------------------------------------------------------------------
// The scan8 cache model.
// ---------------------------------------------------------------------------

/** The 16 4×4 block positions: scan8[n] for the 8×8-GROUPED index n
 *  (group g = n >> 2 by quadrant, sub s = n & 3 within the 8×8 as
 *  (0,0),(0,1),(1,0),(1,1)). */
export const SCAN8: readonly number[] = [
  4 + 1 * 8, 5 + 1 * 8, 4 + 2 * 8, 5 + 2 * 8,
  6 + 1 * 8, 7 + 1 * 8, 6 + 2 * 8, 7 + 2 * 8,
  4 + 3 * 8, 5 + 3 * 8, 4 + 4 * 8, 5 + 4 * 8,
  6 + 3 * 8, 7 + 3 * 8, 6 + 4 * 8, 7 + 4 * 8,
]

/** The raster index of 8×8-grouped block n (the geometric 4×4 block
 *  within the MB: row-major). */
export const GROUPED_TO_RASTER: readonly number[] = [
  0, 1, 4, 5, // 8x8 block 0 (top-left)
  2, 3, 6, 7, // 8x8 block 1 (top-right)
  8, 9, 12, 13, // 8x8 block 2 (bottom-left)
  10, 11, 14, 15, // 8x8 block 3 (bottom-right)
]

/** The per-MB neighbor caches (per list; the walk fills them before
 *  each MB and replicates the decoded partitions into them). */
export interface MotionCache {
  mvX: [Int16Array, Int16Array]
  mvY: [Int16Array, Int16Array]
  /** ref-cache: per 4×4 slot, sentinels PART_NOT_AVAILABLE /
   *  LIST_NOT_USED. */
  ref: [Int8Array, Int8Array]
  /** The per-slot |mvd| magnitudes (both axes — packed per axis). */
  mvdAbsX: [Uint8Array, Uint8Array]
  mvdAbsY: [Uint8Array, Uint8Array]
  /** Direct-predicted marker per slot (the B ref_idx context rule:
   *  a DIRECT-predicted neighbor's ref does not count toward the
   *  context — ffmpeg's direct_cache / MB_TYPE_DIRECT2). */
  direct: Uint8Array
}

export function newMotionCache(): MotionCache {
  const pair16 = (): [Int16Array, Int16Array] => [new Int16Array(48), new Int16Array(48)]
  const pair8 = (): [Uint8Array, Uint8Array] => [new Uint8Array(48), new Uint8Array(48)]
  return {
    mvX: pair16(),
    mvY: pair16(),
    ref: [new Int8Array(48).fill(PART_NOT_AVAILABLE), new Int8Array(48).fill(PART_NOT_AVAILABLE)],
    mvdAbsX: pair8(),
    mvdAbsY: pair8(),
    direct: new Uint8Array(48),
  }
}

/**
 * Fill the neighbor caches for the MB at mbIndex from the
 * picture-wide fields — ffmpeg's fill_decode_caches inter part:
 * the left column (rasters 3, 7, 11, 15 of the left MB), the top
 * row (rasters 12–15 of the top MB), the top-right MB's bottom-left
 * block, and the diagonal D (the top-left MB's raster 15) when the
 * top or top-right refs are unavailable. `mbType` is the CURRENT
 * MB's type (the fill only happens for the lists it uses; skip and
 * direct macroblocks skip the mvd part).
 */
export function fillMotionCaches(
  field: MotionField,
  cache: MotionCache,
  mbIndex: number,
  mbType: number,
): void {
  const mbW = field.mbW
  const mbRow = Math.floor(mbIndex / mbW)
  const mbCol = mbIndex % mbW
  const slice = field.sliceId[mbIndex]!
  /** Same-slice neighbor flags (0 = unavailable). */
  const typeOf = (mb: number): number => {
    if (mb < 0 || mb >= mbW * field.mbH) return 0
    if (field.sliceId[mb]! !== slice) return 0
    return field.mbType[mb]!
  }
  const left = mbCol > 0 ? mbIndex - 1 : -1
  const top = mbRow > 0 ? mbIndex - mbW : -1
  const topleft = top >= 0 && mbCol > 0 ? top - 1 : -1
  // §6.4.9: the top-right MB is right of the top neighbor; at the
  // picture's right edge it does not exist (the C falls back to D).
  const topright = top >= 0 && mbCol < mbW - 1 ? top + 1 : -1

  const leftType = typeOf(left)
  const topType = typeOf(top)
  const tlType = typeOf(topleft)
  const trType = typeOf(topright)

  for (const list of [0, 1] as const) {
    if (!usesList(mbType, list)) continue
    const mvX = cache.mvX[list]!
    const mvY = cache.mvY[list]!
    const ref = cache.ref[list]!
    const mvdX = cache.mvdAbsX[list]!
    const mvdY = cache.mvdAbsY[list]!
    // Reset the whole cache region to "unavailable".
    ref.fill(PART_NOT_AVAILABLE)

    // ---- The top row: rasters 12..15 of the top MB (cache slots
    //      4..7 — raster r at slot 4 + (r − 12)). ALWAYS written —
    //      an unwritten slot would leak the previous macroblock's
    //      values (ffmpeg's fill zeroes the unavailable row).
    if (topType !== 0 && usesList(topType, list)) {
      const base = top * 16
      for (let i = 0; i < 4; i++) {
        mvX[4 + i] = field.mvX[list]![base + 12 + i]!
        mvY[4 + i] = field.mvY[list]![base + 12 + i]!
        mvdX[4 + i] = field.mvdAbsX[list]![base + 12 + i]!
        mvdY[4 + i] = field.mvdAbsY[list]![base + 12 + i]!
      }
      // The ref per 8×8: rasters 12,13 = the top MB's b8 2; 14,15 = b8 3.
      const rb = top * 4
      ref[4] = ref[5] = field.refIdx[list]![rb + 2]!
      ref[6] = ref[7] = field.refIdx[list]![rb + 3]!
    } else {
      for (let i = 0; i < 4; i++) {
        mvX[4 + i] = 0
        mvY[4 + i] = 0
        mvdX[4 + i] = 0
        mvdY[4 + i] = 0
        ref[4 + i] = topType !== 0 ? LIST_NOT_USED : PART_NOT_AVAILABLE
      }
    }

    // ---- The top-right MB's bottom-left 4×4 (cache slot 8 —
    //      "row 0 col 8" wrapped): its raster 12.
    if (trType !== 0 && usesList(trType, list)) {
      mvX[8] = field.mvX[list]![topright * 16 + 12]!
      mvY[8] = field.mvY[list]![topright * 16 + 12]!
      // The ref of its b8 2 (the bottom-left quadrant).
      ref[8] = field.refIdx[list]![topright * 4 + 2]!
    } else {
      mvX[8] = 0
      mvY[8] = 0
      ref[8] = trType !== 0 ? LIST_NOT_USED : PART_NOT_AVAILABLE
    }

    // ---- The diagonal D (the top-left MB's raster 15) — filled
    //      when the top-right or the top MB's right refs are
    //      unavailable (fetch_diagonal_mv's fallback slot 3).
    if (ref[6] === PART_NOT_AVAILABLE || ref[8] === PART_NOT_AVAILABLE) {
      if (tlType !== 0 && usesList(tlType, list)) {
        mvX[3] = field.mvX[list]![topleft * 16 + 15]!
        mvY[3] = field.mvY[list]![topleft * 16 + 15]!
        ref[3] = field.refIdx[list]![topleft * 4 + 3]!
      } else {
        mvX[3] = 0
        mvY[3] = 0
        ref[3] = tlType !== 0 ? LIST_NOT_USED : PART_NOT_AVAILABLE
      }
    }

    // ---- The left column: rasters 3, 7, 11, 15 of the left MB
    //      (cache slots 11, 19, 27, 35 = col 3 of rows 1–4).
    // 16×8 and 8×8 macroblocks read all four; the others only the
    // first pair (ffmpeg's IS_16X8 | IS_8X8 branch).
    const bothPairs = (mbType & (MB_16x8 | MB_8x8)) !== 0
    const leftSlots = bothPairs ? [11, 19, 27, 35] : [11, 19]
    if (leftType !== 0 && usesList(leftType, list)) {
      fillLeftPair(list, left, cache.mvX[list]!, cache.mvY[list]!, cache.mvdAbsX[list]!, cache.mvdAbsY[list]!, ref, field, bothPairs)
    } else {
      for (const s of leftSlots) {
        cache.mvX[list]![s] = 0
        cache.mvY[list]![s] = 0
        cache.mvdAbsX[list]![s] = 0
        cache.mvdAbsY[list]![s] = 0
        ref[s] = leftType !== 0 ? LIST_NOT_USED : PART_NOT_AVAILABLE
      }
    }
  }

  // ---- The direct-predicted markers (list-independent — one per
  //      slot): the top row, the top-right slot, the diagonal D and
  //      the left column carry their neighbor MB's DIRECT2 flag.
  //      The B ref_idx context ignores a direct neighbor's ref. ----
  const dir = cache.direct
  // ffmpeg's fill_decode_caches: a DIRECT 16×16/skip neighbor marks
  // all its slots; an 8×8-shaped neighbor marks PER QUADRANT (the
  // direct_table — only its direct sub-macroblocks); anything else
  // marks none.
  const markTop = (type: number, mb: number): void => {
    if (isDirect(type)) {
      for (const s of [4, 5, 6, 7]) dir[s] = 1
    } else if ((type & MB_8x8) !== 0) {
      // The top row's four slots = the top MB's quadrants 2, 3.
      dir[4] = dir[5] = field.direct[mb * 4 + 2]!
      dir[6] = dir[7] = field.direct[mb * 4 + 3]!
    } else {
      for (const s of [4, 5, 6, 7]) dir[s] = 0
    }
  }
  if (topType !== 0) markTop(topType, top)
  else for (const s of [4, 5, 6, 7]) dir[s] = 0
  dir[8] = topType !== 0 && (trType & MB_8x8) === 0 && isDirect(trType) ? 1 : 0
  dir[3] = tlType !== 0 && isDirect(tlType) ? 1 : 0
  const dirLeft = (slots: number[], type: number, mb: number, quad: number): void => {
    for (const s of slots) {
      dir[s] = isDirect(type) ? 1 : (type & MB_8x8) !== 0 ? field.direct[mb * 4 + quad]! : 0
    }
  }
  const dirBothPairs = (mbType & (MB_16x8 | MB_8x8)) !== 0
  if (leftType !== 0) {
    dirLeft([11, 19], leftType, left, 1)
    if (dirBothPairs) dirLeft([27, 35], leftType, left, 3)
  } else {
    for (const s of dirBothPairs ? [11, 19, 27, 35] : [11, 19]) dir[s] = 0
  }
}

/** One left-column pair fill (slots 11/19 for pair 0, 27/35 for
 *  pair 1) from the left MB's right-column rasters. */
function fillLeftPair(
  list: 0 | 1,
  left: number,
  mvX: Int16Array,
  mvY: Int16Array,
  mvdX: Uint8Array,
  mvdY: Uint8Array,
  ref: Int8Array,
  field: MotionField,
  bothPairs: boolean,
): void {
  const base = left * 16
  const rb = left * 4
  // Block rows 0..1 (pair 0) and 2..3 (pair 1): cache col 3 of rows
  // 1..4, the left MB's rasters 3 + 4*blockRow.
  const rows = bothPairs ? [0, 1, 2, 3] : [0, 1]
  for (const bRow of rows) {
    const slot = 8 * (1 + bRow) + 3
    const raster = 3 + 4 * bRow
    mvX[slot] = field.mvX[list]![base + raster]!
    mvY[slot] = field.mvY[list]![base + raster]!
    mvdX[slot] = field.mvdAbsX[list]![base + raster]!
    mvdY[slot] = field.mvdAbsY[list]![base + raster]!
    // The ref of the 8×8 containing the raster (b8 index by quadrant).
    const b8 = bRow >= 2 ? 2 : 0
    ref[slot] = field.refIdx[list]![rb + b8 + 1]!
  }
}

// ---------------------------------------------------------------------------
// The MVP derivation (§8.4.1). The candidates A (left), B (top) and
// C (the block above-right of the partition's top-right corner —
// the top-right MB's slot, or the diagonal D when it is
// unavailable); the prediction is the median of the three when more
// than one neighbor uses the same reference, the single matching
// neighbor otherwise, A alone when only it is available, and the
// median over zero-filled unavailable slots otherwise. The
// derivation record captures the exact candidates — the codes tab
// shows them.
// ---------------------------------------------------------------------------

export interface AvcMvpCandidate {
  /** false: the neighbor MB is unavailable (edge or another slice). */
  available: boolean
  /** The neighbor's reference (LIST_NOT_USED when the neighbor MB
   *  exists but doesn't use the list — its MV reads as zero). */
  ref: number
  mvX: number
  mvY: number
}

export interface AvcMvpDerivation {
  a: AvcMvpCandidate
  b: AvcMvpCandidate
  c: AvcMvpCandidate
  /** Which rule produced the prediction (the honest "why"). */
  rule: 'median' | 'match-a' | 'match-b' | 'match-c' | 'only-a' | 'median-forced' | 'zero' | 'direct'
  mvpX: number
  mvpY: number
}

const mid3 = (a: number, b: number, c: number): number => {
  const mx = a > b ? (a > c ? a : c) : b > c ? b : c
  const mn = a < b ? (a < c ? a : c) : b < c ? b : c
  return a + b + c - mx - mn
}

/** The prediction for one partition (§8.4.1.1) — ffmpeg's
 *  pred_motion. `block` is the partition's first 4×4 block in
 *  8×8-grouped index; `partWidth` its width in 4×4 blocks. */
export function predictMv(
  cache: MotionCache,
  list: 0 | 1,
  block: number,
  partWidth: number,
  refIdx: number,
): AvcMvpDerivation {
  const i = SCAN8[block]!
  const mvX = cache.mvX[list]!
  const mvY = cache.mvY[list]!
  const refC = cache.ref[list]!
  const leftRef = refC[i - 1]!
  const topRef = refC[i - 8]!
  const A = { mvX: mvX[i - 1]!, mvY: mvY[i - 1]! }
  const B = { mvX: mvX[i - 8]!, mvY: mvY[i - 8]! }
  // The diagonal C: the top-right slot (i − 8 + partWidth — the
  // wrapped (row−1, col+width) position), falling back to the D slot
  // (i − 9) when it is unavailable (fetch_diagonal_mv).
  let diagRef = refC[i - 8 + partWidth]!
  let C = { mvX: mvX[i - 8 + partWidth]!, mvY: mvY[i - 8 + partWidth]! }
  if (diagRef === PART_NOT_AVAILABLE) {
    diagRef = refC[i - 9]!
    C = { mvX: mvX[i - 9]!, mvY: mvY[i - 9]! }
  }
  const rec: AvcMvpDerivation = {
    a: { available: leftRef !== PART_NOT_AVAILABLE, ref: leftRef, mvX: A.mvX, mvY: A.mvY },
    b: { available: topRef !== PART_NOT_AVAILABLE, ref: topRef, mvX: B.mvX, mvY: B.mvY },
    c: { available: diagRef !== PART_NOT_AVAILABLE, ref: diagRef, mvX: C.mvX, mvY: C.mvY },
    rule: 'median',
    mvpX: 0,
    mvpY: 0,
  }
  const matchCount =
    (diagRef === refIdx ? 1 : 0) + (topRef === refIdx ? 1 : 0) + (leftRef === refIdx ? 1 : 0)
  if (matchCount > 1) {
    rec.mvpX = mid3(A.mvX, B.mvX, C.mvX)
    rec.mvpY = mid3(A.mvY, B.mvY, C.mvY)
  } else if (matchCount === 1) {
    if (leftRef === refIdx) {
      rec.rule = 'match-a'
      rec.mvpX = A.mvX
      rec.mvpY = A.mvY
    } else if (topRef === refIdx) {
      rec.rule = 'match-b'
      rec.mvpX = B.mvX
      rec.mvpY = B.mvY
    } else {
      rec.rule = 'match-c'
      rec.mvpX = C.mvX
      rec.mvpY = C.mvY
    }
  } else if (
    topRef === PART_NOT_AVAILABLE &&
    diagRef === PART_NOT_AVAILABLE &&
    leftRef !== PART_NOT_AVAILABLE
  ) {
    rec.rule = 'only-a'
    rec.mvpX = A.mvX
    rec.mvpY = A.mvY
  } else {
    rec.rule = 'median-forced'
    rec.mvpX = mid3(A.mvX, B.mvX, C.mvX)
    rec.mvpY = mid3(A.mvY, B.mvY, C.mvY)
  }
  return rec
}

/** The 16×8 partition rule (§8.4.1.2): partition 0 predicts from B
 *  (the top) when it matches, partition 1 from A (the left). */
export function predictMv16x8(
  cache: MotionCache,
  list: 0 | 1,
  partition: 0 | 1,
  refIdx: number,
): AvcMvpDerivation {
  const i = partition === 0 ? SCAN8[0]! : SCAN8[8]!
  const refC = cache.ref[list]!
  const mvX = cache.mvX[list]!
  const mvY = cache.mvY[list]!
  if (partition === 0) {
    const topRef = refC[i - 8]!
    if (topRef === refIdx) {
      return {
        a: { available: false, ref: 0, mvX: 0, mvY: 0 },
        b: { available: true, ref: topRef, mvX: mvX[i - 8]!, mvY: mvY[i - 8]! },
        c: { available: false, ref: 0, mvX: 0, mvY: 0 },
        rule: 'match-b',
        mvpX: mvX[i - 8]!,
        mvpY: mvY[i - 8]!,
      }
    }
  } else {
    const leftRef = refC[i - 1]!
    if (leftRef === refIdx) {
      return {
        a: { available: true, ref: leftRef, mvX: mvX[i - 1]!, mvY: mvY[i - 1]! },
        b: { available: false, ref: 0, mvX: 0, mvY: 0 },
        c: { available: false, ref: 0, mvX: 0, mvY: 0 },
        rule: 'match-a',
        mvpX: mvX[i - 1]!,
        mvpY: mvY[i - 1]!,
      }
    }
  }
  // The rare fallback: the general median.
  return predictMv(cache, list, partition === 0 ? 0 : 8, 4, refIdx)
}

/** The 8×16 partition rule (§8.4.1.3): partition 0 from A (left),
 *  partition 1 from C (the diagonal). */
export function predictMv8x16(
  cache: MotionCache,
  list: 0 | 1,
  partition: 0 | 1,
  refIdx: number,
): AvcMvpDerivation {
  const i = partition === 0 ? SCAN8[0]! : SCAN8[4]!
  const refC = cache.ref[list]!
  const mvX = cache.mvX[list]!
  const mvY = cache.mvY[list]!
  if (partition === 0) {
    const leftRef = refC[i - 1]!
    if (leftRef === refIdx) {
      return {
        a: { available: true, ref: leftRef, mvX: mvX[i - 1]!, mvY: mvY[i - 1]! },
        b: { available: false, ref: 0, mvX: 0, mvY: 0 },
        c: { available: false, ref: 0, mvX: 0, mvY: 0 },
        rule: 'match-a',
        mvpX: mvX[i - 1]!,
        mvpY: mvY[i - 1]!,
      }
    }
  } else {
    let diagRef = refC[i - 8 + 2]!
    let cX = mvX[i - 8 + 2]!
    let cY = mvY[i - 8 + 2]!
    if (diagRef === PART_NOT_AVAILABLE) {
      diagRef = refC[i - 9]!
      cX = mvX[i - 9]!
      cY = mvY[i - 9]!
    }
    if (diagRef === refIdx) {
      return {
        a: { available: false, ref: 0, mvX: 0, mvY: 0 },
        b: { available: false, ref: 0, mvX: 0, mvY: 0 },
        c: { available: true, ref: diagRef, mvX: cX, mvY: cY },
        rule: 'match-c',
        mvpX: cX,
        mvpY: cY,
      }
    }
  }
  return predictMv(cache, list, partition === 0 ? 0 : 4, 2, refIdx)
}
/** P_Skip's prediction: JM's skip_macroblock / ffmpeg's
 *  pred_pskip_motion — an UNAVAILABLE left or top neighbor counts as
 *  ZERO MOTION (mv (0,0), ref 0), and any zero-motion neighbor
 *  forces the whole prediction to (0,0); only when both neighbors
 *  exist with nonzero motion does the normal 16×16 median apply. */
// ---------------------------------------------------------------------------
// The B-slice direct modes (§8.4.1.2) — spatial form.
// ---------------------------------------------------------------------------

/** The spatial direct candidates (JM's prepare_direct_params):
 *  per list, the MINIMUM reference over the A/B/C neighbors — an
 *  unused list reads −1 and only wins when EVERY neighbor skips the
 *  list — and the matching-neighbor motion (the same median rule as
 *  the MVP derivation, but per list at 16×16 granularity). */
export interface AvcDirectCandidates {
  /** −1 = no neighbor uses the list (the list is OFF for the whole
   *  macroblock's direct prediction). */
  l0Ref: number
  l1Ref: number
  pmvL0X: number
  pmvL0Y: number
  pmvL1X: number
  pmvL1Y: number
}

export function deriveDirectCandidates(cache: MotionCache): AvcDirectCandidates {
  const out: AvcDirectCandidates = { l0Ref: -1, l1Ref: -1, pmvL0X: 0, pmvL0Y: 0, pmvL1X: 0, pmvL1Y: 0 }
  for (const list of [0, 1] as const) {
    // A = left of block 0 (slot 11), B = above (slot 4), C = the
    // top-right (slot 8) falling back to the diagonal D (slot 3).
    const refA = cache.ref[list]![11]!
    const refB = cache.ref[list]![4]!
    let refC = cache.ref[list]![8]!
    let mvCX = cache.mvX[list]![8]!
    let mvCY = cache.mvY[list]![8]!
    if (refC === PART_NOT_AVAILABLE) {
      refC = cache.ref[list]![3]!
      mvCX = cache.mvX[list]![3]!
      mvCY = cache.mvY[list]![3]!
    }
    const mvAX = cache.mvX[list]![11]!
    const mvAY = cache.mvY[list]![11]!
    const mvBX = cache.mvX[list]![4]!
    const mvBY = cache.mvY[list]![4]!
    // The unsigned-min: negative sentinels lose to any real ref.
    const u = (r: number): number => (r < 0 ? r + 256 : r)
    const refUnsigned = Math.min(u(refA), u(refB), u(refC))
    // ffmpeg's int8_t reinterpretation: the sentinel that wins the
    // unsigned min still reads NEGATIVE (a real bug in the JS port —
    // 254 stayed ≥ 0 and became a "reference index").
    const ref = refUnsigned > 127 ? refUnsigned - 256 : refUnsigned
    if (ref >= 0) {
      const matchCount = (refA === ref ? 1 : 0) + (refB === ref ? 1 : 0) + (refC === ref ? 1 : 0)
      let mx: number
      let my: number
      if (matchCount > 1) {
        mx = mid3(mvAX, mvBX, mvCX)
        my = mid3(mvAY, mvBY, mvCY)
      } else if (refA === ref) {
        mx = mvAX
        my = mvAY
      } else if (refB === ref) {
        mx = mvBX
        my = mvBY
      } else {
        mx = mvCX
        my = mvCY
      }
      if (list === 0) {
        out.l0Ref = ref
        out.pmvL0X = mx
        out.pmvL0Y = my
      } else {
        out.l1Ref = ref
        out.pmvL1X = mx
        out.pmvL1Y = my
      }
    }
  }
  return out
}

/** The RSD representative 4×4 per 8×8 quadrant (JM's
 *  `RSD(x) = (x & 2) ? (x | 1) : (x & ~1)` on the quadrant's top-left
 *  4×4 position): q0 → raster 0, q1 → the RIGHT column of the top
 *  row (raster 3), q2 → the BOTTOM row of the left column (raster
 *  12), q3 → the bottom-right (raster 15). NOT the quadrant's
 *  top-left — a colocated 8×4/4×8 split carries different motion in
 *  the two halves, and the colocated checks read exactly this
 *  representative. */
const RSD_RASTER: readonly number[] = [0, 3, 12, 15]

/** The colocated "moving" check for one 8×8 sub (JM's
 *  get_colocated_info_8x8, the RSD-representative 4×4):
 *  colZero = the colocated quadrant sits still — list-0 ref 0 with
 *  |mv| ≤ 1 both axes, or list-0 unused with list-1 ref 0 and |mv|
 *  ≤ 1. (A long-term colocated always counts as moving.) */
export function colocatedColZero(colocated: MotionField, mbIndex: number, quadrant: number): boolean {
  const rb = mbIndex * 4 + quadrant
  const raster = mbIndex * 16 + RSD_RASTER[quadrant]!
  const tiny = (x: number, y: number): boolean => Math.abs(x) <= 1 && Math.abs(y) <= 1
  const l0 = colocated.refIdx[0]![rb]!
  const l1 = colocated.refIdx[1]![rb]!
  return (
    (l0 === 0 && tiny(colocated.mvX[0]![raster]!, colocated.mvY[0]![raster]!)) ||
    (l0 === -1 && l1 === 0 && tiny(colocated.mvX[1]![raster]!, colocated.mvY[1]![raster]!))
  )
}

/** One direct sub-block's derived motion (§8.4.1.2.1): the per-list
 *  assignment from the candidates and the colocated colZero. */
export interface AvcDirectSub {
  /** −1 = the list is not used by this sub. */
  l0RefIdx: number
  l1RefIdx: number
  mvL0X: number
  mvL0Y: number
  mvL1X: number
  mvL1Y: number
  colZero: boolean
  /** The sub's top-left 4×4 raster position within the MB. For an
   *  8×8 direct sub this is the quadrant's first raster. */
  raster: number
  /** 4 for a whole-MB direct (B_Skip/B_Direct_16x16),
   *  2 for an 8×8 direct sub, 1 for a 4×4 direct sub (the
   *  direct_8x8_inference_flag = 0 form). */
  size4: 1 | 2 | 4
}

/** Derive one 8×8 direct sub's motion and fill BOTH lists' caches
 *  (2×2 slots) and the field (the quadrant's refs, the four rasters'
 *  mvs, zero mvd, the direct marker). JM's
 *  update_direct_mv_info_spatial_8x8 per-quadrant assignment. */
export function applyDirectSub(
  cache: MotionCache,
  field: MotionField,
  mbIndex: number,
  quadrant: number,
  cand: AvcDirectCandidates,
  colocated: MotionField | undefined,
  /** Write the derived motion into the picture field? False for a
   *  B_8x8's NON-direct quadrants (their records own the field). */
  writeField: boolean = true,
): AvcDirectSub {
  const colZero = colocated ? colocatedColZero(colocated, mbIndex, quadrant) : false
  let l0RefIdx: number
  let l1RefIdx: number
  let mvL0X = 0
  let mvL0Y = 0
  let mvL1X = 0
  let mvL1Y = 0
  if (cand.l0Ref < 0 && cand.l1Ref < 0) {
    // No neighbor uses either list: both lists at ref 0, zero motion.
    l0RefIdx = 0
    l1RefIdx = 0
  } else {
    const zero0 = colZero && cand.l0Ref === 0
    const zero1 = colZero && cand.l1Ref === 0
    l0RefIdx = cand.l0Ref < 0 ? -1 : cand.l0Ref
    l1RefIdx = cand.l1Ref < 0 ? -1 : cand.l1Ref
    if (cand.l0Ref >= 0) {
      mvL0X = zero0 ? 0 : cand.pmvL0X
      mvL0Y = zero0 ? 0 : cand.pmvL0Y
    }
    if (cand.l1Ref >= 0) {
      mvL1X = zero1 ? 0 : cand.pmvL1X
      mvL1Y = zero1 ? 0 : cand.pmvL1Y
    }
  }
  // The cache fill: the quadrant's 2×2 slots per list.
  const base = SCAN8[quadrant * 4]!
  for (const list of [0, 1] as const) {
    const ref = list === 0 ? l0RefIdx : l1RefIdx
    const mx = list === 0 ? mvL0X : mvL1X
    const my = list === 0 ? mvL0Y : mvL1Y
    for (let r = 0; r < 2; r++) {
      for (let c = 0; c < 2; c++) {
        const slot = base + r * 8 + c
        cache.ref[list]![slot] = ref
        cache.mvX[list]![slot] = mx
        cache.mvY[list]![slot] = my
        cache.mvdAbsX[list]![slot] = 0
        cache.mvdAbsY[list]![slot] = 0
        cache.direct[slot] = 1
      }
    }
  }
  // The picture-wide field.
  const rb = mbIndex * 4 + quadrant
  if (writeField) {
    // The picture-wide field write — ONLY for quadrants that are
    // really direct. In a B_8x8 macroblock the derivation runs for
    // all four quadrants (their cache fills feed the other subs'
    // ref contexts), but the non-direct subs' partition records
    // write the field for their OWN lists only — a phantom write
    // here left a stale derived mv in the unused-list slots, which
    // the next macroblock's neighbor read then used as an MVP
    // candidate (the B test video's frame 44, MB 684 read MB 683's
    // list-1-off slot as (1,1) instead of (0,0)).
    field.refIdx[0]![rb] = l0RefIdx
    field.refIdx[1]![rb] = l1RefIdx
    field.direct[rb] = 1
    for (let s = 0; s < 4; s++) {
      const raster = mbIndex * 16 + GROUPED_TO_RASTER[quadrant * 4 + s]!
      field.mvX[0]![raster] = mvL0X
      field.mvY[0]![raster] = mvL0Y
      field.mvX[1]![raster] = mvL1X
      field.mvY[1]![raster] = mvL1Y
      field.mvdAbsX[0]![raster] = 0
      field.mvdAbsY[0]![raster] = 0
      field.mvdAbsX[1]![raster] = 0
      field.mvdAbsY[1]![raster] = 0
      field.refIdx4[0]![raster] = l0RefIdx
      field.refIdx4[1]![raster] = l1RefIdx
      field.direct4[raster] = 1
    }
  }
  return {
    l0RefIdx,
    l1RefIdx,
    mvL0X,
    mvL0Y,
    mvL1X,
    mvL1Y,
    colZero,
    raster: GROUPED_TO_RASTER[quadrant * 4]!,
    size4: 2,
  }
}

/** The per-4×4 colZero check (direct_8x8_inference_flag = 0): the
 *  colocated block's own ref (per 4×4) and motion at the same raster
 *  position, not the 8×8 RSD representative. */
export function colocatedColZero4(
  colocated: MotionField,
  mbIndex: number,
  grouped: number,
): boolean {
  const rb = mbIndex * 4 + (grouped >> 2)
  const raster = mbIndex * 16 + GROUPED_TO_RASTER[grouped]!
  const tiny = (x: number, y: number): boolean => Math.abs(x) <= 1 && Math.abs(y) <= 1
  // The reference is per 8×8 (ffmpeg's l1ref0[i8]); the motion is
  // per 4×4 (l1mv0[x8*2+…]).
  const l0 = colocated.refIdx[0]![rb]!
  const l1 = colocated.refIdx[1]![rb]!
  return (
    (l0 === 0 && tiny(colocated.mvX[0]![raster]!, colocated.mvY[0]![raster]!)) ||
    (l0 === -1 && l1 === 0 && tiny(colocated.mvX[1]![raster]!, colocated.mvY[1]![raster]!))
  )
}

/** One 4×4 direct sub's SPATIAL derivation
 *  (direct_8x8_inference_flag = 0): the same neighbor candidates as
 *  the 8×8 form, but the colZero check, cache fill, and field write
 *  are per 4×4 — every 4×4 block of a direct region can carry its
 *  own motion. */
export function applyDirectSub4(
  cache: MotionCache,
  field: MotionField,
  mbIndex: number,
  /** The 4×4's index in 8×8-GROUPED order (0..15). */
  grouped: number,
  cand: AvcDirectCandidates,
  colocated: MotionField | undefined,
  writeField: boolean = true,
): AvcDirectSub {
  const colZero = colocated ? colocatedColZero4(colocated, mbIndex, grouped) : false
  let l0RefIdx: number
  let l1RefIdx: number
  let mvL0X = 0
  let mvL0Y = 0
  let mvL1X = 0
  let mvL1Y = 0
  if (cand.l0Ref < 0 && cand.l1Ref < 0) {
    l0RefIdx = 0
    l1RefIdx = 0
  } else {
    const zero0 = colZero && cand.l0Ref === 0
    const zero1 = colZero && cand.l1Ref === 0
    l0RefIdx = cand.l0Ref < 0 ? -1 : cand.l0Ref
    l1RefIdx = cand.l1Ref < 0 ? -1 : cand.l1Ref
    if (cand.l0Ref >= 0) {
      mvL0X = zero0 ? 0 : cand.pmvL0X
      mvL0Y = zero0 ? 0 : cand.pmvL0Y
    }
    if (cand.l1Ref >= 0) {
      mvL1X = zero1 ? 0 : cand.pmvL1X
      mvL1Y = zero1 ? 0 : cand.pmvL1Y
    }
  }
  const slot = SCAN8[grouped]!
  for (const list of [0, 1] as const) {
    const ref = list === 0 ? l0RefIdx : l1RefIdx
    cache.ref[list]![slot] = ref
    cache.mvX[list]![slot] = list === 0 ? mvL0X : mvL1X
    cache.mvY[list]![slot] = list === 0 ? mvL0Y : mvL1Y
    cache.mvdAbsX[list]![slot] = 0
    cache.mvdAbsY[list]![slot] = 0
    cache.direct[slot] = 1
  }
  const raster = GROUPED_TO_RASTER[grouped]!
  if (writeField) {
    const fieldRaster = mbIndex * 16 + raster
    // The per-8×8 ref keeps the top-left 4×4's value (the existing
    // neighbor-context convention); the per-4×4 truth lives in
    // refIdx4 for the direct/colocated paths.
    if (grouped % 4 === 0) {
      const rb = mbIndex * 4 + (grouped >> 2)
      field.refIdx[0]![rb] = l0RefIdx
      field.refIdx[1]![rb] = l1RefIdx
      field.direct[rb] = 1
    }
    field.refIdx4[0]![fieldRaster] = l0RefIdx
    field.refIdx4[1]![fieldRaster] = l1RefIdx
    field.direct4[fieldRaster] = 1
    field.mvX[0]![fieldRaster] = mvL0X
    field.mvY[0]![fieldRaster] = mvL0Y
    field.mvX[1]![fieldRaster] = mvL1X
    field.mvY[1]![fieldRaster] = mvL1Y
    field.mvdAbsX[0]![fieldRaster] = 0
    field.mvdAbsY[0]![fieldRaster] = 0
    field.mvdAbsX[1]![fieldRaster] = 0
    field.mvdAbsY[1]![fieldRaster] = 0
  }
  return { l0RefIdx, l1RefIdx, mvL0X, mvL0Y, mvL1X, mvL1Y, colZero, raster, size4: 1 }
}

/** B_Skip/B_Direct_16x16 SPATIAL direct: one whole-MB partition.
 *  ffmpeg's IS_16X16 branch derives the neighbor candidates once and
 *  fills the whole MB; colZero is the top-left 4×4's (the colocated
 *  MB's origin block). */
export function applyDirect16(
  cache: MotionCache,
  field: MotionField,
  mbIndex: number,
  cand: AvcDirectCandidates,
  colocated: MotionField | undefined,
  writeField: boolean = true,
): AvcDirectSub {
  const colZero = colocated ? colocatedColZero4(colocated, mbIndex, 0) : false
  let l0RefIdx: number
  let l1RefIdx: number
  let mvL0X = 0
  let mvL0Y = 0
  let mvL1X = 0
  let mvL1Y = 0
  if (cand.l0Ref < 0 && cand.l1Ref < 0) {
    l0RefIdx = 0
    l1RefIdx = 0
  } else {
    const zero0 = colZero && cand.l0Ref === 0
    const zero1 = colZero && cand.l1Ref === 0
    l0RefIdx = cand.l0Ref < 0 ? -1 : cand.l0Ref
    l1RefIdx = cand.l1Ref < 0 ? -1 : cand.l1Ref
    if (cand.l0Ref >= 0) {
      mvL0X = zero0 ? 0 : cand.pmvL0X
      mvL0Y = zero0 ? 0 : cand.pmvL0Y
    }
    if (cand.l1Ref >= 0) {
      mvL1X = zero1 ? 0 : cand.pmvL1X
      mvL1Y = zero1 ? 0 : cand.pmvL1Y
    }
  }
  for (const list of [0, 1] as const) {
    const ref = list === 0 ? l0RefIdx : l1RefIdx
    const mx = list === 0 ? mvL0X : mvL1X
    const my = list === 0 ? mvL0Y : mvL1Y
    for (let g = 0; g < 16; g++) {
      const slot = SCAN8[g]!
      cache.ref[list]![slot] = ref
      cache.mvX[list]![slot] = mx
      cache.mvY[list]![slot] = my
      cache.mvdAbsX[list]![slot] = 0
      cache.mvdAbsY[list]![slot] = 0
      cache.direct[slot] = 1
    }
  }
  if (writeField) {
    for (let q = 0; q < 4; q++) {
      const rb = mbIndex * 4 + q
      field.refIdx[0]![rb] = l0RefIdx
      field.refIdx[1]![rb] = l1RefIdx
      field.direct[rb] = 1
    }
    for (let g = 0; g < 16; g++) {
      const raster = mbIndex * 16 + GROUPED_TO_RASTER[g]!
      field.refIdx4[0]![raster] = l0RefIdx
      field.refIdx4[1]![raster] = l1RefIdx
      field.direct4[raster] = 1
      field.mvX[0]![raster] = mvL0X
      field.mvY[0]![raster] = mvL0Y
      field.mvX[1]![raster] = mvL1X
      field.mvY[1]![raster] = mvL1Y
      field.mvdAbsX[0]![raster] = 0
      field.mvdAbsY[0]![raster] = 0
      field.mvdAbsX[1]![raster] = 0
      field.mvdAbsY[1]![raster] = 0
    }
  }
  return { l0RefIdx, l1RefIdx, mvL0X, mvL0Y, mvL1X, mvL1Y, colZero, raster: 0, size4: 4 }
}

/** The temporal direct inputs: everything §8.4.1.2.3's derivation
 *  needs beyond the colocated motion field itself. */
export interface AvcTemporalDirectInputs {
  colocated: MotionField
  /** The colocated picture's list-0 POCs at ITS decode time (the
   *  refIdx the colocated blocks carry indexes THIS list). */
  colocatedList0Poc: number[]
  /** The colocated picture's list-1 POCs at ITS decode time. */
  colocatedList1Poc: number[]
  /** The current picture's list-0 POCs (the colocated block's
   *  reference is re-found here — the "mapping"). */
  list0Poc: number[]
  /** The current picture's POC (iTRb) and the colocated's (L1[0],
   *  iTRp) — the POC-distance scaling. */
  currentPoc: number
  colocatedPoc: number
  /** This slice's num_ref_idx_l0_active — the mapping only searches
   *  the ACTIVE entries (JM's imin(num_ref_idx_active, listXsize)). */
  numRefsL0: number
}

/** One 8×8 direct sub's TEMPORAL derivation (§8.4.1.2.3, JM's
 *  update_direct_mv_info_temporal / ffmpeg's
 *  pred_temp_direct_motion, the progressive + direct_8x8_inference
 *  form): the colocated block's motion, its reference REMAPPED into
 *  the current picture's list 0, and the mvs scaled by the POC
 *  distance (mvL0 = scale·mvCol, mvL1 = mvL0 − mvCol — the L1
 *  prediction lands on the same place in the colocated picture).
 *  A colocated block with no reference at all (intra): zero-motion
 *  bipred on both lists' slot 0. Writes the same caches and field
 *  slots as the spatial form. */
/** The temporal direct motion for one colocated block — the shared
 *  core of the 8×8 and 4×4 forms (§8.4.1.2.3): the colocated block's
 *  reference re-found in the current list 0, and the POC-distance
 *  scaled L0/L1 vectors. `raster` is the colocated 4×4 position;
 *  `rb` is its 8×8 ref slot (for the per-8×8 ref fallback). */
function temporalDirectAssign(
  t: AvcTemporalDirectInputs,
  rb: number,
  raster: number,
): {
  l0RefIdx: number
  l1RefIdx: number
  mvL0X: number
  mvL0Y: number
  mvL1X: number
  mvL1Y: number
} {
  // Which list the colocated block used: L0 unless it is unused. The
  // REFERENCE is per 8×8 (ffmpeg's ref_index[4*mb_xy + i8]) even when
  // direct_8x8_inference = 0 — only the MOTION varies per 4×4. The
  // per-4×4 refIdx4 array is the direct path's own bookkeeping, but
  // the list choice must read the 8×8 ref.
  const colRef0 = t.colocated.refIdx[0]![rb]!
  const colRef1 = t.colocated.refIdx[1]![rb]!
  const refList: 0 | 1 = colRef0 === -1 ? 1 : 0
  const colRefIdx = refList === 0 ? colRef0 : colRef1
  let l0RefIdx: number
  let l1RefIdx: number
  let mvL0X = 0
  let mvL0Y = 0
  let mvL1X = 0
  let mvL1Y = 0
  if (colRefIdx === -1) {
    // The colocated block references nothing (intra or unused):
    // zero-motion bipred on both lists' slot 0.
    l0RefIdx = 0
    l1RefIdx = 0
  } else {
    const colPoc = (refList === 0 ? t.colocatedList0Poc : t.colocatedList1Poc)[colRefIdx]
    if (colPoc === undefined) {
      throw new Error(`temporal direct: the colocated block's list-${refList} reference ${colRefIdx} is not in the colocated picture's list`)
    }
    let mappedIdx = -1
    const search = Math.min(t.numRefsL0, t.list0Poc.length)
    for (let i = 0; i < search; i++) {
      if (t.list0Poc[i] === colPoc) {
        mappedIdx = i
        break
      }
    }
    if (mappedIdx < 0) {
      // ffmpeg's fill_colmap memsets its map to 0, so a colocated
      // reference missing from the current list 0 maps to slot 0
      // (the spec says the list shall contain it; real encoders
      // ensure that, but error-concealment streams and the
      // direct_8x8_inference = 0 fixture can hit this).
      mappedIdx = 0
    }
    const l0Poc = t.list0Poc[mappedIdx]!
    if (l0Poc === undefined) {
      // No list-0 reference at all: zero-motion bipred on slot 0.
      return { l0RefIdx: 0, l1RefIdx: 0, mvL0X: 0, mvL0Y: 0, mvL1X: 0, mvL1Y: 0 }
    }
    const iTRb = clip3n(-128, 127, t.currentPoc - l0Poc)
    const iTRp = clip3n(-128, 127, t.colocatedPoc - l0Poc)
    const colMvX = t.colocated.mvX[refList]![raster]!
    const colMvY = t.colocated.mvY[refList]![raster]!
    l0RefIdx = mappedIdx
    l1RefIdx = 0
    if (iTRp === 0) {
      mvL0X = colMvX
      mvL0Y = colMvY
    } else {
      const prescale = Math.trunc((16384 + Math.abs(Math.trunc(iTRp / 2))) / iTRp)
      const scale = clip3n(-1024, 1023, (iTRb * prescale + 32) >> 6)
      mvL0X = toShort((scale * colMvX + 128) >> 8)
      mvL0Y = toShort((scale * colMvY + 128) >> 8)
      mvL1X = toShort(mvL0X - colMvX)
      mvL1Y = toShort(mvL0Y - colMvY)
    }
  }
  return { l0RefIdx, l1RefIdx, mvL0X, mvL0Y, mvL1X, mvL1Y }
}

/** One 8×8 direct sub's TEMPORAL derivation (§8.4.1.2.3, the
 *  progressive + direct_8x8_inference = 1 form): the colocated RSD
 *  representative 4×4's motion, its reference remapped into the
 *  current list 0, and the POC-distance scaling. Writes the 2×2
 *  cache/field slots exactly like the spatial form. */
export function applyTemporalDirectSub(
  cache: MotionCache,
  field: MotionField,
  mbIndex: number,
  quadrant: number,
  t: AvcTemporalDirectInputs,
  /** Write the derived motion into the picture field? False for a
   *  B_8x8's NON-direct quadrants (their records own the field). */
  writeField: boolean = true,
): AvcDirectSub {
  const rb = mbIndex * 4 + quadrant
  // The RSD representative 4×4 (rasters {0,3,12,15} per quadrant,
  // not the quadrant origins: an 8×4/4×8-split colocated block
  // carries different motion in its halves).
  const colocatedRaster = mbIndex * 16 + RSD_RASTER[quadrant]!
  const { l0RefIdx, l1RefIdx, mvL0X, mvL0Y, mvL1X, mvL1Y } = temporalDirectAssign(
    t,
    rb,
    colocatedRaster,
  )
  const base = SCAN8[quadrant * 4]!
  for (const list of [0, 1] as const) {
    const ref = list === 0 ? l0RefIdx : l1RefIdx
    const mx = list === 0 ? mvL0X : mvL1X
    const my = list === 0 ? mvL0Y : mvL1Y
    for (let r = 0; r < 2; r++) {
      for (let c = 0; c < 2; c++) {
        const slot = base + r * 8 + c
        cache.ref[list]![slot] = ref
        cache.mvX[list]![slot] = mx
        cache.mvY[list]![slot] = my
        cache.mvdAbsX[list]![slot] = 0
        cache.mvdAbsY[list]![slot] = 0
        cache.direct[slot] = 1
      }
    }
  }
  if (writeField) {
    field.refIdx[0]![rb] = l0RefIdx
    field.refIdx[1]![rb] = l1RefIdx
    field.direct[rb] = 1
    for (let s = 0; s < 4; s++) {
      const raster = mbIndex * 16 + GROUPED_TO_RASTER[quadrant * 4 + s]!
      field.mvX[0]![raster] = mvL0X
      field.mvY[0]![raster] = mvL0Y
      field.mvX[1]![raster] = mvL1X
      field.mvY[1]![raster] = mvL1Y
      field.mvdAbsX[0]![raster] = 0
      field.mvdAbsY[0]![raster] = 0
      field.mvdAbsX[1]![raster] = 0
      field.mvdAbsY[1]![raster] = 0
      field.refIdx4[0]![raster] = l0RefIdx
      field.refIdx4[1]![raster] = l1RefIdx
      field.direct4[raster] = 1
    }
  }
  return {
    l0RefIdx,
    l1RefIdx,
    mvL0X,
    mvL0Y,
    mvL1X,
    mvL1Y,
    colZero: false,
    raster: GROUPED_TO_RASTER[quadrant * 4]!,
    size4: 2,
  }
}

/** One 4×4 direct sub's TEMPORAL derivation
 *  (direct_8x8_inference_flag = 0): the colocated block is the 4×4
 *  at the SAME raster position (not the RSD representative), so each
 *  4×4 of a direct region can carry different motion and references. */
export function applyTemporalDirectSub4(
  cache: MotionCache,
  field: MotionField,
  mbIndex: number,
  /** The 4×4's index in 8×8-GROUPED order (0..15). */
  grouped: number,
  t: AvcTemporalDirectInputs,
  writeField: boolean = true,
): AvcDirectSub {
  const rb = mbIndex * 4 + (grouped >> 2)
  const raster = GROUPED_TO_RASTER[grouped]!
  const colocatedRaster = mbIndex * 16 + raster
  const { l0RefIdx, l1RefIdx, mvL0X, mvL0Y, mvL1X, mvL1Y } = temporalDirectAssign(
    t,
    rb,
    colocatedRaster,
  )
  const slot = SCAN8[grouped]!
  for (const list of [0, 1] as const) {
    const ref = list === 0 ? l0RefIdx : l1RefIdx
    cache.ref[list]![slot] = ref
    cache.mvX[list]![slot] = list === 0 ? mvL0X : mvL1X
    cache.mvY[list]![slot] = list === 0 ? mvL0Y : mvL1Y
    cache.mvdAbsX[list]![slot] = 0
    cache.mvdAbsY[list]![slot] = 0
    cache.direct[slot] = 1
  }
  if (writeField) {
    const fieldRaster = mbIndex * 16 + raster
    if (grouped % 4 === 0) {
      field.refIdx[0]![rb] = l0RefIdx
      field.refIdx[1]![rb] = l1RefIdx
      field.direct[rb] = 1
    }
    field.refIdx4[0]![fieldRaster] = l0RefIdx
    field.refIdx4[1]![fieldRaster] = l1RefIdx
    field.direct4[fieldRaster] = 1
    field.mvX[0]![fieldRaster] = mvL0X
    field.mvY[0]![fieldRaster] = mvL0Y
    field.mvX[1]![fieldRaster] = mvL1X
    field.mvY[1]![fieldRaster] = mvL1Y
    field.mvdAbsX[0]![fieldRaster] = 0
    field.mvdAbsY[0]![fieldRaster] = 0
    field.mvdAbsX[1]![fieldRaster] = 0
    field.mvdAbsY[1]![fieldRaster] = 0
  }
  return {
    l0RefIdx,
    l1RefIdx,
    mvL0X,
    mvL0Y,
    mvL1X,
    mvL1Y,
    colZero: false,
    raster,
    size4: 1,
  }
}

/** B_Skip/B_Direct_16x16 TEMPORAL direct: one whole-MB partition.
 *  ffmpeg's IS_16X16 branch reads the TOP-LEFT colocated 4×4 and
 *  fills the whole MB with the same motion — direct_8x8_inference
 *  does not subdivide a 16×16 direct MB. */
export function applyTemporalDirect16(
  cache: MotionCache,
  field: MotionField,
  mbIndex: number,
  t: AvcTemporalDirectInputs,
  writeField: boolean = true,
): AvcDirectSub {
  const { l0RefIdx, l1RefIdx, mvL0X, mvL0Y, mvL1X, mvL1Y } = temporalDirectAssign(
    t,
    mbIndex * 4,
    mbIndex * 16,
  )
  for (const list of [0, 1] as const) {
    const ref = list === 0 ? l0RefIdx : l1RefIdx
    const mx = list === 0 ? mvL0X : mvL1X
    const my = list === 0 ? mvL0Y : mvL1Y
    for (let g = 0; g < 16; g++) {
      const slot = SCAN8[g]!
      cache.ref[list]![slot] = ref
      cache.mvX[list]![slot] = mx
      cache.mvY[list]![slot] = my
      cache.mvdAbsX[list]![slot] = 0
      cache.mvdAbsY[list]![slot] = 0
      cache.direct[slot] = 1
    }
  }
  if (writeField) {
    for (let q = 0; q < 4; q++) {
      const rb = mbIndex * 4 + q
      field.refIdx[0]![rb] = l0RefIdx
      field.refIdx[1]![rb] = l1RefIdx
      field.direct[rb] = 1
    }
    for (let g = 0; g < 16; g++) {
      const raster = mbIndex * 16 + GROUPED_TO_RASTER[g]!
      field.refIdx4[0]![raster] = l0RefIdx
      field.refIdx4[1]![raster] = l1RefIdx
      field.direct4[raster] = 1
      field.mvX[0]![raster] = mvL0X
      field.mvY[0]![raster] = mvL0Y
      field.mvX[1]![raster] = mvL1X
      field.mvY[1]![raster] = mvL1Y
      field.mvdAbsX[0]![raster] = 0
      field.mvdAbsY[0]![raster] = 0
      field.mvdAbsX[1]![raster] = 0
      field.mvdAbsY[1]![raster] = 0
    }
  }
  return {
    l0RefIdx,
    l1RefIdx,
    mvL0X,
    mvL0Y,
    mvL1X,
    mvL1Y,
    colZero: false,
    raster: 0,
    size4: 4,
  }
}

/** JM's int16 wrap (the (short) casts on the scaled motion). */
function toShort(v: number): number {
  return (v << 16) >> 16
}
function clip3n(lo: number, hi: number, v: number): number {
  return v < lo ? lo : v > hi ? hi : v
}

export function predictMvSkip(field: MotionField, mbIndex: number): AvcMvpDerivation {  const mbW = field.mbW
  const mbRow = Math.floor(mbIndex / mbW)
  const mbCol = mbIndex % mbW
  const slice = field.sliceId[mbIndex]!
  const typeOf = (mb: number): number => {
    if (mb < 0 || mb >= mbW * field.mbH) return 0
    if (field.sliceId[mb]! !== slice) return 0
    return field.mbType[mb]!
  }
  const left = mbCol > 0 ? mbIndex - 1 : -1
  const top = mbRow > 0 ? mbIndex - mbW : -1
  const topleft = top >= 0 && mbCol > 0 ? top - 1 : -1
  const topright = top >= 0 && mbCol < mbW - 1 ? top + 1 : -1
  const zero: AvcMvpCandidate = { available: false, ref: 0, mvX: 0, mvY: 0 }

  // A: the left MB's raster 3 (its right column, block row 0), ref
  //    of its b8 1. B: the top MB's raster 12, ref of its b8 2.
  let A = zero
  let leftRef = -1
  if (left >= 0 && usesList(typeOf(left), 0)) {
    leftRef = field.refIdx[0]![left * 4 + 1]!
    A = { available: true, ref: leftRef, mvX: field.mvX[0]![left * 16 + 3]!, mvY: field.mvY[0]![left * 16 + 3]! }
  } else if (left >= 0) {
    leftRef = LIST_NOT_USED
    A = { available: true, ref: leftRef, mvX: 0, mvY: 0 }
  }
  let B = zero
  let topRef = -1
  if (top >= 0 && usesList(typeOf(top), 0)) {
    topRef = field.refIdx[0]![top * 4 + 2]!
    B = { available: true, ref: topRef, mvX: field.mvX[0]![top * 16 + 12]!, mvY: field.mvY[0]![top * 16 + 12]! }
  } else if (top >= 0) {
    topRef = LIST_NOT_USED
    B = { available: true, ref: topRef, mvX: 0, mvY: 0 }
  }
  // The zero-motion shortcuts (§8.4.1.3.1's P_Skip inference): an
  // UNAVAILABLE neighbor — the picture edge OR another slice (JM's
  // mb_is_available checks the slice number; ffmpeg's left_type==0
  // goto zeromv) — or a ref-0 zero-motion one, forces the prediction
  // to (0,0). The LEFT is cross-slice only for a slice's first MB;
  // the TOP for the whole first row of every slice.
  const leftSameSlice = left >= 0 && field.sliceId[left] === slice
  const topSameSlice = top >= 0 && field.sliceId[top] === slice
  const zeroLeft = !leftSameSlice || (leftRef === 0 && A.mvX === 0 && A.mvY === 0)
  const zeroTop = !topSameSlice || (topRef === 0 && B.mvX === 0 && B.mvY === 0)
  if (zeroLeft || zeroTop) {
    return { a: A, b: B, c: zero, rule: 'zero', mvpX: 0, mvpY: 0 }
  }
  // C: the top-right MB's raster 12 — an intra topright contributes
  //    ZERO (ffmpeg: `else if (topright_type) { C = zeromv }`); the
  //    top-left D fallback fires only when the topright MB does not
  //    EXIST (the picture's right edge).
  let C = zero
  let diagRef = PART_NOT_AVAILABLE
  if (topright >= 0) {
    if (usesList(typeOf(topright), 0)) {
      diagRef = field.refIdx[0]![topright * 4 + 2]!
      C = { available: true, ref: diagRef, mvX: field.mvX[0]![topright * 16 + 12]!, mvY: field.mvY[0]![topright * 16 + 12]! }
    } else {
      diagRef = LIST_NOT_USED
    }
  } else if (topleft >= 0) {
    if (usesList(typeOf(topleft), 0)) {
      diagRef = field.refIdx[0]![topleft * 4 + 3]!
      C = { available: true, ref: diagRef, mvX: field.mvX[0]![topleft * 16 + 15]!, mvY: field.mvY[0]![topleft * 16 + 15]! }
    } else {
      diagRef = LIST_NOT_USED
    }
  }
  const matchCount = (diagRef === 0 ? 1 : 0) + (topRef === 0 ? 1 : 0) + (leftRef === 0 ? 1 : 0)
  if (matchCount > 1) {
    return { a: A, b: B, c: C, rule: 'median', mvpX: mid3(A.mvX, B.mvX, C.mvX), mvpY: mid3(A.mvY, B.mvY, C.mvY) }
  }
  if (matchCount === 1) {
    if (leftRef === 0) return { a: A, b: B, c: C, rule: 'match-a', mvpX: A.mvX, mvpY: A.mvY }
    if (topRef === 0) return { a: A, b: B, c: C, rule: 'match-b', mvpX: B.mvX, mvpY: B.mvY }
    return { a: A, b: B, c: C, rule: 'match-c', mvpX: C.mvX, mvpY: C.mvY }
  }
  return { a: A, b: B, c: C, rule: 'median-forced', mvpX: mid3(A.mvX, B.mvX, C.mvX), mvpY: mid3(A.mvY, B.mvY, C.mvY) }
}


// ---------------------------------------------------------------------------
// Motion compensation (§8.4.2). Luma at quarter-pel, chroma (4:2:0)
// at eighth-pel — the bilinear with (8−f) weights.
// ---------------------------------------------------------------------------

const clip255 = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : v)

/** One integer reference sample with edge replication (the picture is
 *  padded by repetition — out-of-bounds motion reads the edge). */
function sampleOf(data: Uint8Array, w: number, h: number, x: number, y: number): number {
  if (x < 0) x = 0
  else if (x >= w) x = w - 1
  if (y < 0) y = 0
  else if (y >= h) y = h - 1
  return data[y * w + x]!
}

/** The six-tap Wiener (1 −5 20 20 −5 1)/32, clipped — the
 *  half-sample values b (horizontal) and h (vertical). */
function sixTap(
  data: Uint8Array,
  w: number,
  h: number,
  x: number,
  y: number,
  horizontal: boolean,
): number {
  if (horizontal) {
    const s0 = sampleOf(data, w, h, x - 2, y)
    const s1 = sampleOf(data, w, h, x - 1, y)
    const s2 = sampleOf(data, w, h, x, y)
    const s3 = sampleOf(data, w, h, x + 1, y)
    const s4 = sampleOf(data, w, h, x + 2, y)
    const s5 = sampleOf(data, w, h, x + 3, y)
    return clip255((s0 - 5 * s1 + 20 * s2 + 20 * s3 - 5 * s4 + s5 + 16) >> 5)
  }
  const s0 = sampleOf(data, w, h, x, y - 2)
  const s1 = sampleOf(data, w, h, x, y - 1)
  const s2 = sampleOf(data, w, h, x, y)
  const s3 = sampleOf(data, w, h, x, y + 1)
  const s4 = sampleOf(data, w, h, x, y + 2)
  const s5 = sampleOf(data, w, h, x, y + 3)
  return clip255((s0 - 5 * s1 + 20 * s2 + 20 * s3 - 5 * s4 + s5 + 16) >> 5)
}

/** The j half-sample at (x+½, y+½): the vertical unclipped halves at
 *  columns x−2..x+3 (each a 6-tap down the column), then the
 *  horizontal 6-tap over those six column values, (+512) >> 10,
 *  clipped (JM's get_luma_22 — the unclipped intermediate). */
function diagHalf(data: Uint8Array, w: number, h: number, x: number, y: number): number {
  const colHalf = new Int32Array(6)
  for (let c = 0; c < 6; c++) {
    const xc = x - 2 + c
    const s0 = sampleOf(data, w, h, xc, y - 2)
    const s1 = sampleOf(data, w, h, xc, y - 1)
    const s2 = sampleOf(data, w, h, xc, y)
    const s3 = sampleOf(data, w, h, xc, y + 1)
    const s4 = sampleOf(data, w, h, xc, y + 2)
    const s5 = sampleOf(data, w, h, xc, y + 3)
    colHalf[c] = s0 - 5 * s1 + 20 * s2 + 20 * s3 - 5 * s4 + s5
  }
  const v =
    colHalf[0]! - 5 * colHalf[1]! + 20 * colHalf[2]! + 20 * colHalf[3]! - 5 * colHalf[4]! + colHalf[5]!
  return clip255((v + 512) >> 10)
}

/** One tap of the six-tap Wiener: the input sample, its weight,
 *  the product (the interpolation view's payload). */
export interface AvcInterpTap {
  x: number
  y: number
  sample: number
  weight: number
  product: number
}

export type AvcInterpTerm =
  /** A whole-sample copy (no filter). */
  | { kind: 'sample'; label: string; x: number; y: number; value: number }
  /** One six-tap pass — the b (horizontal) or h (vertical)
   *  half-sample. */
  | { kind: 'sixtap'; label: string; axis: 'horizontal' | 'vertical'; x: number; y: number; taps: AvcInterpTap[]; sum: number; value: number }
  /** The j diagonal half-sample: six UNCLIPPED vertical column
   *  sums, then the horizontal six-tap over them (JM's
   *  get_luma_22). */
  | { kind: 'diag'; label: string; x: number; y: number; columns: { x: number; taps: AvcInterpTap[]; sum: number }[]; taps: AvcInterpTap[]; sum: number; value: number }

/** The full derivation of ONE luma prediction sample at a given
 *  quarter-pel phase — the interpolation view's data, mirroring
 *  mcLumaBlock's dispatch exactly (pinned by a test: the trace's
 *  result equals the block's output sample). `outX/outY` is the
 *  sample's position in the CURRENT picture; the derivation reads
 *  the reference at (outX + mvX/4, outY + mvY/4) — pass the
 *  partition's top-left and its quarter-pel mv. */
export function lumaInterpolationTrace(
  ref: AvcDecodedFrame,
  outX: number,
  outY: number,
  mvx: number,
  mvy: number,
): { fx: number; fy: number; refX: number; refY: number; kind: 'copy' | 'filter' | 'average'; terms: AvcInterpTerm[]; result: number } | null {
  const data = ref.y
  const w = ref.mbW * 16
  const h = ref.mbH * 16
  const xInt = mvx >> 2
  const yInt = mvy >> 2
  const fx = mvx - 4 * xInt
  const fy = mvy - 4 * yInt
  const x = outX + xInt
  const y = outY + yInt
  const W = [1, -5, 20, 20, -5, 1] as const
  const tapsOf = (axis: 'horizontal' | 'vertical', tx: number, ty: number): AvcInterpTap[] => {
    const out: AvcInterpTap[] = []
    for (let i = 0; i < 6; i++) {
      const sx = axis === 'horizontal' ? tx - 2 + i : tx
      const sy = axis === 'horizontal' ? ty : ty - 2 + i
      const s = sampleOf(data, w, h, sx, sy)
      out.push({ x: sx, y: sy, sample: s, weight: W[i]!, product: W[i]! * s })
    }
    return out
  }
  const sumOf = (taps: AvcInterpTap[]): number => taps.reduce((a, t) => a + t.product, 0)
  const sixtapTerm = (axis: 'horizontal' | 'vertical', label: string, tx: number, ty: number): AvcInterpTerm => {
    const taps = tapsOf(axis, tx, ty)
    const sum = sumOf(taps)
    return { kind: 'sixtap', label, axis, x: tx, y: ty, taps, sum, value: clip255((sum + 16) >> 5) }
  }
  const sampleTerm = (label: string, sx: number, sy: number): AvcInterpTerm => ({ kind: 'sample', label, x: sx, y: sy, value: sampleOf(data, w, h, sx, sy) })
  const valueOf = (t: AvcInterpTerm): number =>
    t.kind === 'sample' ? t.value : t.kind === 'sixtap' ? t.value : t.value
  const diagTerm = (): AvcInterpTerm => {
    const columns: { x: number; taps: AvcInterpTap[]; sum: number }[] = []
    for (let c = 0; c < 6; c++) {
      const xc = x - 2 + c
      const taps = tapsOf('vertical', xc, y)
      columns.push({ x: xc, taps, sum: sumOf(taps) })
    }
    const taps: AvcInterpTap[] = columns.map((col, i) => ({ x: col.x, y, sample: col.sum, weight: W[i]!, product: W[i]! * col.sum }))
    const sum = sumOf(taps)
    return { kind: 'diag', label: 'j — the diagonal half-sample at (x+½, y+½)', x, y, columns, taps, sum, value: clip255((sum + 512) >> 10) }
  }
  const avg = (a: number, b: number): number => (a + b + 1) >> 1

  let kind: 'copy' | 'filter' | 'average' = 'filter'
  let terms: AvcInterpTerm[]
  let result: number
  if (fx === 0 && fy === 0) {
    kind = 'copy'
    const s = sampleTerm('the whole sample at the landing position', x, y)
    terms = [s]
    result = valueOf(s)
  } else if (fx === 0 && fy === 2) {
    const hh = sixtapTerm('vertical', 'h — the vertical half-sample at (x, y+½)', x, y)
    terms = [hh]
    result = valueOf(hh)
  } else if (fx === 2 && fy === 0) {
    const b = sixtapTerm('horizontal', 'b — the horizontal half-sample at (x+½, y)', x, y)
    terms = [b]
    result = valueOf(b)
  } else if (fy === 0) {
    kind = 'average'
    const s = sampleTerm(`the whole sample at (x${fx === 1 ? '' : '+1'}, y)`, x + (fx === 1 ? 0 : 1), y)
    const b = sixtapTerm('horizontal', 'b — the horizontal half-sample at (x+½, y)', x, y)
    terms = [s, b]
    result = avg(valueOf(s), valueOf(b))
  } else if (fx === 0) {
    kind = 'average'
    const s = sampleTerm(`the whole sample at (x, y${fy === 1 ? '' : '+1'})`, x, y + (fy === 1 ? 0 : 1))
    const hh = sixtapTerm('vertical', 'h — the vertical half-sample at (x, y+½)', x, y)
    terms = [s, hh]
    result = avg(valueOf(s), valueOf(hh))
  } else if (fx === 2 && fy === 2) {
    const j = diagTerm()
    terms = [j]
    result = valueOf(j)
  } else if (fy === 2) {
    kind = 'average'
    const v = sixtapTerm('vertical', 'h — the vertical half-sample at (x+½, y+½)', fx === 1 ? x : x + 1, y)
    const j = diagTerm()
    terms = [v, j]
    result = avg(valueOf(v), valueOf(j))
  } else if (fx === 2) {
    kind = 'average'
    const b = sixtapTerm('horizontal', 'b — the horizontal half-sample at (x+½, y+½)', x, fy === 1 ? y : y + 1)
    const j = diagTerm()
    terms = [b, j]
    result = avg(valueOf(b), valueOf(j))
  } else {
    kind = 'average'
    const b = sixtapTerm('horizontal', 'b — the horizontal half-sample at (x+½, y+½)', x, fy === 1 ? y : y + 1)
    const v = sixtapTerm('vertical', 'h — the vertical half-sample at (x+½, y+½)', fx === 1 ? x : x + 1, y)
    terms = [b, v]
    result = avg(valueOf(b), valueOf(v))
  }
  return { fx, fy, refX: x, refY: y, kind, terms, result }
}

/** Read one reference luma sample with the picture-edge clamp
 *  (the interpolation grid's cell values — the same read the
 *  decoder itself does). */
export function sampleOfRef(ref: AvcDecodedFrame, x: number, y: number): number {
  return sampleOf(ref.y, ref.mbW * 16, ref.mbH * 16, x, y)
}

/**
 * One luma prediction block of w×h samples. (mvx, mvy) are the
 * quarter-pel motion; (bx, by) the block's top-left in the current
 * picture. The 16 fraction cases follow the JM reference exactly:
 * even fractions sit ON half-grid points (integer, h, v, j), odd
 * fractions average the two nearest half-grid neighbors.
 */
export function mcLumaBlock(
  ref: AvcDecodedFrame,
  bx: number,
  by: number,
  w: number,
  h: number,
  mvx: number,
  mvy: number,
): Uint8Array {
  const out = new Uint8Array(w * h)
  const data = ref.y
  const rw = ref.mbW * 16
  const rh = ref.mbH * 16
  const xInt = mvx >> 2
  const yInt = mvy >> 2
  const fx = mvx - 4 * xInt
  const fy = mvy - 4 * yInt
  const ox = bx + xInt
  const oy = by + yInt
  const avg = (a: number, b: number): number => (a + b + 1) >> 1

  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const x = ox + i
      const y = oy + j
      let v: number
      if (fx === 0 && fy === 0) {
        v = sampleOf(data, rw, rh, x, y)
      } else if (fx === 0 && fy === 2) {
        // The pure vertical half-sample.
        v = sixTap(data, rw, rh, x, y, false)
      } else if (fx === 2 && fy === 0) {
        // The pure horizontal half-sample.
        v = sixTap(data, rw, rh, x, y, true)
      } else if (fy === 0) {
        // The row y: integer sample + horizontal half-sample.
        const s = sampleOf(data, rw, rh, x + (fx === 1 ? 0 : 1), y)
        v = avg(s, sixTap(data, rw, rh, x, y, true))
      } else if (fx === 0) {
        const s = sampleOf(data, rw, rh, x, y + (fy === 1 ? 0 : 1))
        v = avg(s, sixTap(data, rw, rh, x, y, false))
      } else if (fx === 2 && fy === 2) {
        v = diagHalf(data, rw, rh, x, y)
      } else if (fy === 2) {
        // The row y+½: v (vertical half) and j (diagonal).
        const vCol = fx === 1 ? x : x + 1
        v = avg(sixTap(data, rw, rh, vCol, y, false), diagHalf(data, rw, rh, x, y))
      } else if (fx === 2) {
        // The column x+½: h (horizontal half) and j (diagonal).
        const hRow = fy === 1 ? y : y + 1
        v = avg(sixTap(data, rw, rh, x, hRow, true), diagHalf(data, rw, rh, x, y))
      } else {
        // The diagonal quarters: h at (x+½, y or y+1) averaged with
        // v at (x or x+1, y+½).
        v = avg(
          sixTap(data, rw, rh, x, fy === 1 ? y : y + 1, true),
          sixTap(data, rw, rh, fx === 1 ? x : x + 1, y, false),
        )
      }
      out[j * w + i] = v
    }
  }
  return out
}

/** One chroma prediction block of w×h samples (4:2:0: the chroma
 *  motion is the luma's, in eighth-pel chroma units — the luma
 *  quarter-pel value used directly as eighth-pels). Bilinear over
 *  the four surrounding samples, (8−f) weights, +32 >> 6. */
export function mcChromaBlock(
  plane: Uint8Array,
  planeW: number,
  planeH: number,
  bx: number,
  by: number,
  w: number,
  h: number,
  mvx: number,
  mvy: number,
): Uint8Array {
  const out = new Uint8Array(w * h)
  const xInt = mvx >> 3
  const yInt = mvy >> 3
  const fx = mvx - 8 * xInt
  const fy = mvy - 8 * yInt
  for (let j = 0; j < h; j++) {
    for (let i = 0; i < w; i++) {
      const x = bx + i + xInt
      const y = by + j + yInt
      const s00 = sampleOf(plane, planeW, planeH, x, y)
      const s10 = sampleOf(plane, planeW, planeH, x + 1, y)
      const s01 = sampleOf(plane, planeW, planeH, x, y + 1)
      const s11 = sampleOf(plane, planeW, planeH, x + 1, y + 1)
      out[j * w + i] =
        ((8 - fx) * (8 - fy) * s00 + fx * (8 - fy) * s10 + (8 - fx) * fy * s01 + fx * fy * s11 + 32) >> 6
    }
  }
  return out
}

/** One tap of the chroma 2×2 bilinear: the surrounding sample, the
 *  product of the two (8−f) weights, and the weighted product. */
export interface AvcChromaTap {
  x: number
  y: number
  sample: number
  weight: number
  product: number
}

/** The full derivation of ONE chroma prediction sample (4:2:0, the
 *  eighth-pel 2×2 bilinear) — the chroma half of the interpolation
 *  view. Mirrors mcChromaBlock exactly: xInt/yInt are the luma
 *  quarter-pel MV read as eighth-pels, so the fractions are 0..7. */
export interface AvcChromaInterpTrace {
  fx: number
  fy: number
  refX: number
  refY: number
  taps: AvcChromaTap[]
  sum: number
  result: number
}

export function chromaInterpolationTrace(
  ref: AvcDecodedFrame,
  plane: 'cb' | 'cr',
  outX: number,
  outY: number,
  mvx: number,
  mvy: number,
): AvcChromaInterpTrace {
  const data = plane === 'cb' ? ref.cb : ref.cr
  const w = ref.mbW * 8
  const h = ref.mbH * 8
  const xInt = mvx >> 3
  const yInt = mvy >> 3
  const fx = mvx - 8 * xInt
  const fy = mvy - 8 * yInt
  const x = outX + xInt
  const y = outY + yInt
  const taps: AvcChromaTap[] = []
  const add = (tx: number, ty: number, weight: number): void => {
    const sample = sampleOf(data, w, h, tx, ty)
    taps.push({ x: tx, y: ty, sample, weight, product: weight * sample })
  }
  add(x, y, (8 - fx) * (8 - fy))
  add(x + 1, y, fx * (8 - fy))
  add(x, y + 1, (8 - fx) * fy)
  add(x + 1, y + 1, fx * fy)
  const sum = taps.reduce((a, t) => a + t.product, 0)
  return {
    fx,
    fy,
    refX: x,
    refY: y,
    taps,
    sum,
    result: (sum + 32) >> 6,
  }
}

/** The explicit weighted prediction (§8.4.2.3): one sample.
 *  pred = clip255(((w * S + (1 << (log2WD − 1))) >> log2WD) + offset) —
 *  the rounding term is HALF the denominator. With the default weight
 *  (1 << log2WD) this is the identity, as it must be. */
export function weightedSample(s: number, weight: number, offset: number, log2Wd: number): number {
  // log2WD = 0 has no rounding term (the shift would be −1).
  const round = log2Wd > 0 ? 1 << (log2Wd - 1) : 0
  return clip255(((weight * s + round) >> log2Wd) + offset)
}

/** One partition record on the parsed MB (the AvcMb.inter payload). */
export interface AvcMbPartition {
  /** The partition's top-left 4×4 block, in RASTER index (its
   *  geometric position; the MC walks from here). */
  raster: number
  /** Size in 4×4 blocks (w4 × h4: 16×16 = 4×4, 16×8 = 4×2,
   *  8×16 = 2×4, 8×8 = 2×2, 8×4 = 2×1, 4×8 = 1×2, 4×4 = 1×1). */
  w4: number
  h4: number
  list: 0 | 1
  refIdx: number
  /** The decoded mvd (quarter-pel, per axis). */
  mvdX: number
  mvdY: number
  /** The prediction and its derivation. */
  mvp: AvcMvpDerivation
  /** The final MV (mvp + mvd). */
  mvX: number
  mvY: number
  /** ---- B slices ---- */
  /** The list-1 twin (bipred partitions predict from BOTH lists —
   *  the reconstruction averages the two). Direct subs carry the
   *  DERIVED motion (no mvd; the mvp is a placeholder). */
  l1?: {
    refIdx: number
    mvX: number
    mvY: number
    mvdX: number
    mvdY: number
    mvp?: AvcMvpDerivation
  }
  /** Direct-predicted sub (B_Direct): the motion came from the
   *  direct derivation, not from ref_idx/mvd reads. */
  direct?: boolean
}

/** The inter payload of a parsed macroblock (P-slices; B extends it
 *  with the second list later). */
export interface AvcMbInter {
  /** P_Skip: no codes at all — the MV is the prediction, no
   *  residual. */
  skip: boolean
  /** The partition layout. */
  partition: '16x16' | '16x8' | '8x16' | '8x8'
  /** Only partition '8x8': per 8×8 sub-mb type (0 8×8, 1 8×4,
   *  2 4×8, 3 4×4 — the P_L0 sub-mb types). */
  subMbTypes?: number[]
  partitions: AvcMbPartition[]
}
