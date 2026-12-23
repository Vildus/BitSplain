/**
 * AVC I-frame reconstruction (§8.3 + §8.5, pre-deblocking): intra
 * prediction, dequantization, the integer transforms and DC
 * Hadamards, assembling the macroblocks into a frame — the math that
 * must produce EXACTLY what a conformant decoder constructs before
 * its loop filter runs.
 *
 * Verification: the corpus carries ffmpeg's yuv420p decode of every
 * fixture, once with the deblocking filter skipped (`-skip_loop_filter
 * all`) — that pre-filter reconstruction is what this module is
 * pinned against, byte for byte.
 *
 * The constants (the norm-adjust tables, the chroma QP table, the
 * zig-zag scans) are taken from the JM reference decoder (ITU-T
 * H.264.2's own source); the formulas follow the spec clauses cited
 * at each function.
 *
 * Block ordering: the spec predicts and constructs luma 4x4 blocks
 * in the 8x8-GROUPED order (i8x8*4 + i4x4 — 8x8 #0 covers raster
 * {0,1,4,5}, ...), the same order the coefficients are read in. The
 * I_16x16 AC and chroma AC blocks carry 15 coefficients whose scan
 * positions start at 1 (position 0 is the DC's slot).
 */
import type { AvcMb } from './mb-layer'
import type { AvcPps, AvcSps } from './param-sets'
import {
  mcLumaBlock,
  mcChromaBlock,
  weightedSample,
  type AvcMbInter,
} from './motion'

/** LevelScale4x4 = normAdjust x weightScale (8.5.12.1): JM's
 *  dequant_coef x the default flat scaling list (16). */
const LEVEL_SCALE_4X4: readonly (readonly number[])[] = [
  [160, 208, 160, 208, 208, 256, 208, 256, 160, 208, 160, 208, 208, 256, 208, 256],
  [176, 224, 176, 224, 224, 288, 224, 288, 176, 224, 176, 224, 224, 288, 224, 288],
  [208, 256, 208, 256, 256, 320, 256, 320, 208, 256, 208, 256, 256, 320, 256, 320],
  [224, 288, 224, 288, 288, 368, 288, 368, 224, 288, 224, 288, 288, 368, 288, 368],
  [256, 320, 256, 320, 320, 400, 320, 400, 256, 320, 256, 320, 320, 400, 320, 400],
  [288, 368, 288, 368, 368, 464, 368, 464, 288, 368, 288, 368, 368, 464, 368, 464],
]

/** LevelScale8x8 = normAdjust8x8 × weightScale — the FLAT 16 the
 *  spec's "no scaling matrix signalled" fall-back uses (JM's quant8_org;
 *  the 6,10,13,… list is only the fall-back WITHIN signalled matrices). */
const LEVEL_SCALE_8X8: readonly (readonly number[])[] = [
  [320,304,400,304,320,304,400,304,304,288,384,288,304,288,384,288,400,384,512,384,400,384,512,384,304,288,384,288,304,288,384,288,320,304,400,304,320,304,400,304,304,288,384,288,304,288,384,288,400,384,512,384,400,384,512,384,304,288,384,288,304,288,384,288],
  [352,336,448,336,352,336,448,336,336,304,416,304,336,304,416,304,448,416,560,416,448,416,560,416,336,304,416,304,336,304,416,304,352,336,448,336,352,336,448,336,336,304,416,304,336,304,416,304,448,416,560,416,448,416,560,416,336,304,416,304,336,304,416,304],
  [416,384,528,384,416,384,528,384,384,368,496,368,384,368,496,368,528,496,672,496,528,496,672,496,384,368,496,368,384,368,496,368,416,384,528,384,416,384,528,384,384,368,496,368,384,368,496,368,528,496,672,496,528,496,672,496,384,368,496,368,384,368,496,368],
  [448,416,560,416,448,416,560,416,416,400,528,400,416,400,528,400,560,528,720,528,560,528,720,528,416,400,528,400,416,400,528,400,448,416,560,416,448,416,560,416,416,400,528,400,416,400,528,400,560,528,720,528,560,528,720,528,416,400,528,400,416,400,528,400],
  [512,480,640,480,512,480,640,480,480,448,608,448,480,448,608,448,640,608,816,608,640,608,816,608,480,448,608,448,480,448,608,448,512,480,640,480,512,480,640,480,480,448,608,448,480,448,608,448,640,608,816,608,640,608,816,608,480,448,608,448,480,448,608,448],
  [576,544,736,544,576,544,736,544,544,512,688,512,544,512,688,512,736,688,928,688,736,688,928,688,544,512,688,512,544,512,688,512,576,544,736,544,576,544,736,544,544,512,688,512,544,512,688,512,736,688,928,688,736,688,928,688,544,512,688,512,544,512,688,512],
]

/** The chroma QP table (qPc from QP′Y + chroma_qp_index_offset). */
const QP_SCALE_CR: readonly number[] = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
  12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27,
  28, 29, 29, 30, 31, 32, 32, 33, 34, 34, 35, 35, 36, 36, 37, 37,
  37, 38, 38, 38, 39, 39, 39, 39,
]

/** The dequant factors a macroblock's QPs select (the DCT tab's
 *  quantization card): the effective per-level multiplier, the
 *  ((1 × levelScale[qp%6][pos]) << ⌊qp/6⌋) >> 4 recipe the
 *  reconstruction applies — position-dependent for AC. */
export function avcQuantFactors(qpY: number, qpC: number): {
  qpY: number
  qpC: number
  /** Luma 4×4 DC (position 0) and the first AC position (0,1). */
  lumaDc: number
  lumaAc: number
  /** The 8×8 transform's DC position (8×8 MBs only). */
  luma8x8Dc: number
  /** Chroma DC and first AC, from the chroma-mapped qpC. */
  chromaDc: number
  chromaAc: number
} {
  const y6 = qpY % 6
  const yp = Math.floor(qpY / 6)
  const c6 = qpC % 6
  const cp = Math.floor(qpC / 6)
  return {
    qpY,
    qpC,
    lumaDc: (LEVEL_SCALE_4X4[y6]![0]! << yp) >> 4,
    lumaAc: (LEVEL_SCALE_4X4[y6]![1]! << yp) >> 4,
    luma8x8Dc: (LEVEL_SCALE_8X8[y6]![0]! << yp) >> 4,
    chromaDc: (LEVEL_SCALE_4X4[c6]![0]! << cp) >> 4,
    chromaAc: (LEVEL_SCALE_4X4[c6]![1]! << cp) >> 4,
  }
}

/** The dequant of one residual block's coefficients (the DCT tab's
 *  display): the exact recipes the reconstruction applies. `acScan1`
 *  covers the 15-coefficient AC blocks (I_16x16 luma and chroma AC —
 *  scan positions 1..15, the DC detours elsewhere). */
export function avcDequantBlock(
  coeff: ArrayLike<number>,
  qp: number,
  kind: '4x4' | 'acScan1' | 'dc16' | 'chromaDc' | '8x8',
): number[] {
  switch (kind) {
    case '4x4':
      return scale4x4(coeff, qp, false)
    case 'acScan1': {
      const scale = LEVEL_SCALE_4X4[qp % 6]!
      const pp = Math.floor(qp / 6)
      const out: number[] = []
      for (let i = 0; i < 15; i++) out.push((((coeff[i]! * scale[i + 1]!) << pp) + 8) >> 4)
      return out
    }
    case 'dc16':
      return dequant16x16Dc(coeff, qp)
    case 'chromaDc':
      return dequantChromaDc(coeff, qp)
    case '8x8':
      return scale8x8(coeff, qp)
  }
}

/** The zig-zag scan, scan index → (x, y) — JM's SNGL_SCAN. */
export const SCAN_4X4: readonly (readonly [number, number])[] = [
  [0, 0], [1, 0], [0, 1], [0, 2], [1, 1], [2, 0], [3, 0], [2, 1],
  [1, 2], [0, 3], [1, 3], [2, 2], [3, 1], [3, 2], [2, 3], [3, 3],
]
/** The 8×8 zig-zag — JM's SNGL_SCAN8x8. */
export const SCAN_8X8: readonly (readonly [number, number])[] = [
  [0, 0], [1, 0], [0, 1], [0, 2], [1, 1], [2, 0], [3, 0], [2, 1], [1, 2], [0, 3], [0, 4], [1, 3], [2, 2], [3, 1], [4, 0], [5, 0],
  [4, 1], [3, 2], [2, 3], [1, 4], [0, 5], [0, 6], [1, 5], [2, 4], [3, 3], [4, 2], [5, 1], [6, 0], [7, 0], [6, 1], [5, 2], [4, 3],
  [3, 4], [2, 5], [1, 6], [0, 7], [1, 7], [2, 6], [3, 5], [4, 4], [5, 3], [6, 2], [7, 1], [7, 2], [6, 3], [5, 4], [4, 5], [3, 6],
  [2, 7], [3, 7], [4, 6], [5, 5], [6, 4], [7, 3], [7, 4], [6, 5], [5, 6], [4, 7], [5, 7], [6, 6], [7, 5], [7, 6], [6, 7], [7, 7],
]

/** The 4×4 blocks' raster order within the MB (the prediction and
 *  coefficient read order — 8x8-grouped). */
const BLOCK_ORDER: readonly number[] = [0, 1, 4, 5, 2, 3, 6, 7, 8, 9, 12, 13, 10, 11, 14, 15]

// ---------------------------------------------------------------------------
// Transforms and scaling.
// ---------------------------------------------------------------------------

/** The residual 4×4 inverse transform (8-338..8-354), bit-exact. */
function inverseTransform4x4(d: readonly number[]): number[] {
  const f = new Array<number>(16)
  for (let i = 0; i < 4; i++) {
    const d0 = d[i * 4]!, d1 = d[i * 4 + 1]!, d2 = d[i * 4 + 2]!, d3 = d[i * 4 + 3]!
    const e0 = d0 + d2
    const e1 = d0 - d2
    const e2 = (d1 >> 1) - d3
    const e3 = d1 + (d3 >> 1)
    f[i * 4] = e0 + e3
    f[i * 4 + 1] = e1 + e2
    f[i * 4 + 2] = e1 - e2
    f[i * 4 + 3] = e0 - e3
  }
  const r = new Array<number>(16)
  for (let j = 0; j < 4; j++) {
    const g0 = f[j]! + f[8 + j]!
    const g1 = f[j]! - f[8 + j]!
    const g2 = (f[4 + j]! >> 1) - f[12 + j]!
    const g3 = f[4 + j]! + (f[12 + j]! >> 1)
    r[j] = (g0 + g3 + 32) >> 6
    r[4 + j] = (g1 + g2 + 32) >> 6
    r[8 + j] = (g1 - g2 + 32) >> 6
    r[12 + j] = (g0 - g3 + 32) >> 6
  }
  return r
}

/** Dequantize one 4×4 coefficient block (8-335..8-337). `dcPrescaled`
 *  marks the I_16x16 / chroma blocks whose (0,0) arrives already
 *  scaled by the DC Hadamard process (d00 = c00). */
function scale4x4(c: ArrayLike<number>, qP: number, dcPrescaled: boolean): number[] {
  const scale = LEVEL_SCALE_4X4[qP % 6]!
  const d = new Array<number>(16)
  for (let i = 0; i < 16; i++) {
    if (i === 0 && dcPrescaled) {
      d[0] = c[0]!
      continue
    }
    const pp = Math.floor(qP / 6)
    d[i] = (((c[i]! * scale[i]!) << pp) + 8) >> 4
  }
  return d
}

/** The luma-16x16 DC Hadamard + scaling (§8.5.10). */
function dequant16x16Dc(c: ArrayLike<number>, qP: number): number[] {
  // The ±1 Hadamard butterfly (JM's ihadamard4x4): horizontal pass
  // then vertical, no scaling inside.
  const t = new Array<number>(16)
  for (let j = 0; j < 4; j++) {
    const c0 = c[j * 4]!, c1 = c[j * 4 + 1]!, c2 = c[j * 4 + 2]!, c3 = c[j * 4 + 3]!
    const p0 = c0 + c2
    const p1 = c0 - c2
    const p2 = c1 - c3
    const p3 = c1 + c3
    t[j * 4] = p0 + p3
    t[j * 4 + 1] = p1 + p2
    t[j * 4 + 2] = p1 - p2
    t[j * 4 + 3] = p0 - p3
  }
  const out = new Array<number>(16)
  for (let i = 0; i < 4; i++) {
    const t0 = t[i]!, t1 = t[4 + i]!, t2 = t[8 + i]!, t3 = t[12 + i]!
    const p0 = t0 + t2
    const p1 = t0 - t2
    const p2 = t1 - t3
    const p3 = t1 + t3
    out[i] = p0 + p3
    out[4 + i] = p1 + p2
    out[8 + i] = p1 - p2
    out[12 + i] = p0 - p3
  }
  const scale = LEVEL_SCALE_4X4[qP % 6]![0]!
  const qpPer = Math.floor(qP / 6)
  return out.map((v) => (((v * scale) << qpPer) + 32) >> 6)
}

/** The chroma 2×2 DC Hadamard + scaling (§8.5.11, 8-326). */
/** The chroma 2×2 DC Hadamard + scaling (§8.5.11, 8-326). The
 *  coefficients arrive scan-ordered: c00, c10, c01, c11 (§8.5.5's
 *  2x2 mapping is column-major). */
function dequantChromaDc(scan: ArrayLike<number>, qP: number): number[] {
  const c00 = scan[0]!, c10 = scan[1]!, c01 = scan[2]!, c11 = scan[3]!
  const f = [
    c00 + c01 + c10 + c11,
    c00 + c01 - c10 - c11,
    c00 - c01 + c10 - c11,
    c00 - c01 - c10 + c11,
  ]
  const scale = LEVEL_SCALE_4X4[qP % 6]![0]!
  const qpPer = Math.floor(qP / 6)
  return f.map((v) => ((v * scale) << qpPer) >> 5)
}

/** The 8×8 scaling (§8.5.13.1). */
function scale8x8(c: ArrayLike<number>, qP: number): number[] {
  const scale = LEVEL_SCALE_8X8[qP % 6]!
  const pp = Math.floor(qP / 6)
  const d = new Array<number>(64)
  for (let i = 0; i < 64; i++) {
    d[i] = (((c[i]! * scale[i]!) << pp) + 32) >> 6
  }
  return d
}

/** The 8×8 inverse transform (§8.5.13.2) — JM's inverse8x8, an exact
 *  port: the 8-point butterfly's even half is the 4x4-style even/odd
 *  split, the odd half carries the specific coefficient mix; run
 *  horizontally per row, then vertically per column, with the >> 6
 *  rounding at the end (DQ_BITS_8). */
function inverseTransform8x8(d: readonly number[]): number[] {
  const pass = (p: readonly number[]): number[] => {
    const p0 = p[0]!, p1 = p[1]!, p2 = p[2]!, p3 = p[3]!, p4 = p[4]!, p5 = p[5]!, p6 = p[6]!, p7 = p[7]!
    let a0 = p0 + p4
    let a1 = p0 - p4
    let a2 = p6 - (p2 >> 1)
    let a3 = p2 + (p6 >> 1)
    const b0 = a0 + a3
    const b2 = a1 - a2
    const b4 = a1 + a2
    const b6 = a0 - a3
    a0 = -p3 + p5 - p7 - (p7 >> 1)
    a1 = p1 + p7 - p3 - (p3 >> 1)
    a2 = -p1 + p7 + p5 + (p5 >> 1)
    a3 = p3 + p5 + p1 + (p1 >> 1)
    const b1 = a0 + (a3 >> 2)
    const b3 = a1 + (a2 >> 2)
    const b5 = a2 - (a1 >> 2)
    const b7 = a3 - (a0 >> 2)
    return [b0 + b7, b2 - b5, b4 + b3, b6 + b1, b6 - b1, b4 - b3, b2 + b5, b0 - b7]
  }
  // Horizontal.
  const tmp = new Array<number>(64)
  for (let i = 0; i < 8; i++) {
    const out = pass(d.slice(i * 8, i * 8 + 8))
    for (let j = 0; j < 8; j++) tmp[i * 8 + j] = out[j]!
  }
  // Vertical + the (h + 32) >> 6.
  const r = new Array<number>(64)
  for (let j = 0; j < 8; j++) {
    const col = [tmp[j]!, tmp[8 + j]!, tmp[16 + j]!, tmp[24 + j]!, tmp[32 + j]!, tmp[40 + j]!, tmp[48 + j]!, tmp[56 + j]!]
    const out = pass(col)
    for (let i = 0; i < 8; i++) r[i * 8 + j] = (out[i]! + 32) >> 6
  }
  return r
}

// ---------------------------------------------------------------------------
// The frame under construction.
// ---------------------------------------------------------------------------

/** The reconstructed frame (pre-deblocking), full MB-aligned size. */
export interface AvcDecodedFrame {
  mbW: number
  mbH: number
  /** Luma plane, row-major, (mbW*16) × (mbH*16). */
  y: Uint8Array
  /** Chroma planes, (mbW*8) × (mbH*8). */
  cb: Uint8Array
  cr: Uint8Array
}

/** Both reconstruction stages: the samples as constructed and after
 *  the deblocking filter — the model keeps both, the Image tab shows
 *  either. The prediction and residual pictures ride along: the
 *  reconstruction is exactly clip255(prediction + residual), by
 *  construction — the Image tab's pipeline views show the two
 *  components separately. */
export interface AvcDecodedFrames {
  /** Pre-deblocking (§8.5's output). */
  frame: AvcDecodedFrame
  /** After the deblocking filter (§8.7) — the final picture. */
  frameFiltered: AvcDecodedFrame
  /** What the intra modes predict with zero residuals (I_PCM
   *  macroblocks carry their raw samples — no prediction exists —
   *  and their residual is zero). */
  prediction: AvcDecodedFrame
  /** The dequantized, inverse-transformed residual signal: the true
   *  signed delta the transform coding carried, unclipped. */
  residual: { y: Int16Array; cb: Int16Array; cr: Int16Array }
  /** Per-MB derived prediction structure (the Macroblocks tab's map):
   *  what the reconstruction actually predicted with — the derived
   *  modes, not the coded rem values. */
  modes: AvcMbModes[]
  /** The intra-mode derivations, keyed `${mbIndex}:4|8:${readOrder}` —
   *  the codes tab merges them into the avc:mb step's code records
   *  (the flag+rem codes' honest meanings). */
  derivations: Map<string, AvcModeDerivationCapture>
}

/** One macroblock's derived prediction structure, in raster order by
 *  mbIndex. */
export interface AvcMbModes {
  mbIndex: number
  mbRow: number
  mbCol: number
  kind: 'pcm' | '4x4' | '8x8' | '16x16' | 'inter'
  /** kind 'inter': the partitions, references and motion vectors. */
  inter?: AvcMbInter
  /** Derived luma modes: 16 by raster 4×4 block (kind '4x4'), 4 by
   *  8×8 block (kind '8x8'), or the single 16×16 mode. Empty for
   *  I_PCM (no prediction exists). */
  luma: number[]
  /** The chroma prediction mode (−1 for I_PCM). */
  chroma: number
  /** The MB's running quantizers (luma and chroma). */
  qpY: number
  qpC: number
  cbpLuma: number
  cbpChroma: number
}

// ---------------------------------------------------------------------------
// The deblocking filter (§8.7). For I-slices every edge is between
// intra macroblocks, so bS is 3 wherever an edge is filtered at all —
// the gating is structural (idc, the 8x8 transform, slice edges).
// ---------------------------------------------------------------------------

/** Table 8-16: alpha by indexA. */
const ALPHA: readonly number[] = [
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 4, 4, 5, 6, 7, 8, 9, 10, 12, 13,
  15, 17, 20, 22, 25, 28, 32, 36, 40, 45, 50, 56, 63,
  71, 80, 90, 101, 113, 127, 144, 162, 182, 203, 226, 255, 255,
]
/** Table 8-16: beta by indexB. */
const BETA: readonly number[] = [
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4,
  6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12,
  12, 13, 13, 14, 14, 15, 15, 16, 16, 17, 17, 18, 18,
]
/** Table 8-17: tC0 by [indexA][bS−1] (bS 1..3). */
const TC0: readonly (readonly number[])[] = [
  [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0],
  [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 0], [0, 0, 1], [0, 0, 1], [0, 0, 1],
  [0, 0, 1], [0, 1, 1], [0, 1, 1], [1, 1, 1], [1, 1, 1], [1, 1, 1], [1, 1, 1], [1, 1, 2], [1, 1, 2], [1, 1, 2],
  [1, 1, 2], [1, 2, 3], [1, 2, 3], [2, 2, 3], [2, 2, 4], [2, 3, 4], [2, 3, 4], [3, 3, 5], [3, 4, 6], [3, 4, 6],
  [4, 5, 7], [4, 5, 8], [4, 6, 9], [5, 7, 10], [6, 8, 11], [6, 8, 13], [7, 10, 14], [8, 11, 16], [9, 12, 18], [10, 13, 20],
  [11, 15, 23], [13, 17, 25],
]

const clip3 = (lo: number, hi: number, v: number): number => (v < lo ? lo : v > hi ? hi : v)

/** One filtered edge (§8.7.2.3 for bS < 4, §8.7.2.4 for bS = 4 —
 *  macroblock edges of intra MBs in frame pictures are bS 4, the
 *  STRONG filter). The four samples p1 p0 q0 q1 sit at
 *  `buf[base + i × stride]` (i ∈ [−2, 5]: p3 p2 p1 p0 q0 q1 q2 q3 —
 *  vertical edges are contiguous, stride 1; horizontal edges stride
 *  the plane's width); `chroma` never modifies p1/q1 (§8.7.2's
 *  chromaStyleFilteringFlag). The stride form keeps the filter
 *  allocation-free — this runs per edge line of every frame. */
function filterEdge(
  buf: Uint8Array,
  base: number,
  stride: number,
  bS: number,
  indexA: number,
  indexB: number,
  chroma: boolean,
): void {
  const p1 = buf[base - stride]!
  const p0 = buf[base]!
  const q0 = buf[base + stride]!
  const q1 = buf[base + 2 * stride]!
  const alpha = ALPHA[indexA]!
  const beta = BETA[indexB]!
  if (bS === 0 || Math.abs(p0 - q0) >= alpha || Math.abs(p1 - p0) >= beta || Math.abs(q1 - q0) >= beta) return
  const p2 = buf[base - 2 * stride]!
  const q2 = buf[base + 3 * stride]!
  const ap = Math.abs(p2 - p0)
  const aq = Math.abs(q2 - q0)

  if (bS === 4) {
    // The strong filter (8-476..8-489), one-sided decisions. The
    // sample slots: base−3s..base+4s = p3 p2 p1 p0 q0 q1 q2 q3.
    if (!chroma && ap < beta && Math.abs(p0 - q0) < ((alpha >> 2) + 2)) {
      const p3 = buf[base - 3 * stride]!
      buf[base - 2 * stride] = clip3(0, 255, (2 * p3 + 3 * p2 + p1 + p0 + q0 + 4) >> 3)
      buf[base - stride] = clip3(0, 255, (p2 + p1 + p0 + q0 + 2) >> 2)
      buf[base] = clip3(0, 255, (p2 + 2 * p1 + 2 * p0 + 2 * q0 + q1 + 4) >> 3)
    } else {
      buf[base] = clip3(0, 255, (2 * p1 + p0 + q1 + 2) >> 2)
    }
    if (!chroma && aq < beta && Math.abs(p0 - q0) < ((alpha >> 2) + 2)) {
      const q3 = buf[base + 4 * stride]!
      buf[base + 3 * stride] = clip3(0, 255, (2 * q3 + 3 * q2 + q1 + q0 + p0 + 4) >> 3)
      buf[base + 2 * stride] = clip3(0, 255, (p0 + q0 + q1 + q2 + 2) >> 2)
      buf[base + stride] = clip3(0, 255, (p1 + 2 * p0 + 2 * q0 + 2 * q1 + q2 + 4) >> 3)
    } else {
      buf[base + stride] = clip3(0, 255, (2 * q1 + q0 + p1 + 2) >> 2)
    }
    return
  }
  const tc0v = chroma ? TC0[indexA]![bS - 1]! + 1 : TC0[indexA]![bS - 1]!
  // ffmpeg's exact bS<4 filter (h264dsp_template.c): the p1/q1
  // corrections are computed AND APPLIED FIRST (with the ORIGINAL
  // p0/q0 — the sample variables are captured before any store), and
  // each applied side INCREMENTS tc for the p0/q0 delta's clip.
  // Chroma stops after the delta (no p1/q1 stage).
  let tc = tc0v
  if (!chroma && ap < beta) {
    // ffmpeg's pix[-2·xstride] with pix AT q0 = OUR base − stride (p1).
    if (tc0v > 0) buf[base - stride] = clip3(0, 255, p1 + clip3(-tc0v, tc0v, ((p2 + ((p0 + q0 + 1) >> 1)) >> 1) - p1))
    tc++
  }
  if (!chroma && aq < beta) {
    if (tc0v > 0) buf[base + 2 * stride] = clip3(0, 255, q1 + clip3(-tc0v, tc0v, ((q2 + ((p0 + q0 + 1) >> 1)) >> 1) - q1))
    tc++
  }
  // (8-467): the edge delta, clipped to the possibly-incremented tc.
  const delta = clip3(-tc, tc, ((((q0 - p0) << 2) + (p1 - q1) + 4) >> 3))
  buf[base] = clip3(0, 255, p0 + delta)
  buf[base + stride] = clip3(0, 255, q0 - delta)
}

/** Filter one picture's macroblocks in raster order (§8.7): vertical
 *  edges then horizontal per MB, luma then chroma, over the merged
 *  slice information. Returns the FILTERED copy — the input frame is
 *  untouched (the model keeps both, pre and post).
 *
 *  The per-MB QPs, PCM flags, and slice structure are flattened into
 *  arrays UP FRONT: the filter runs per edge LINE (a 720p frame
 *  filters ~700k lines), and the old per-line Map lookups — worse,
 *  qpOf did an O(mbs) array find per line — dominated the whole
 *  decode (5 s on a 720p frame; now the filter is a small fraction).
 *  The QP average is k-invariant, computed once per edge, and the
 *  sample addressing is stride-based (no closures). */
let dbsFrame = 0
export function deblockIFrame(
  pre: AvcDecodedFrame,
  mbQps: Map<number, { qpY: number; qpC: number }>,
  sliceOfMb: Map<number, AvcSliceMbs>,
  pps: AvcPps,
  /** Per-ref_idx-slot PICTURE identity: the bS rule (Table 8-15)
   *  compares the reference PICTURES, not the slot indices — a
   *  reordered list can name the same picture twice (x264's
   *  weighted duplicate: the dev sample's frame 2 = [f1, f1·weighted, f0]), and
   *  ref_idx 0 vs 1 then still reference the SAME picture (JM
   *  compares ref_pic pointers; ffmpeg its ref2frm identities). */
  refIdentity: number[] = [],
  refIdentity1: number[] = [],
): AvcDecodedFrame {
  const y = new Uint8Array(pre.y)
  const cb = new Uint8Array(pre.cb)
  const cr = new Uint8Array(pre.cr)
  const mbW = pre.mbW
  const mbH = pre.mbH
  const w = mbW * 16
  const cw = mbW * 8

  // ---- The one-time flattening: per-MB QPs, PCM flags, slice
  //      structure (the idc=2 cross-slice check compares identities).
  //      sliceOfMb maps EVERY MB to its slice (many entries share one
  //      slice object) — iterate the DISTINCT slices, or the flatten
  //      is quadratic (13M iterations on a 3600-MB frame). ----
  const mbCount = mbW * mbH
  const qpYArr = new Int16Array(mbCount).fill(-1)
  const qpCArr = new Int16Array(mbCount).fill(-1)
  const pcmArr = new Uint8Array(mbCount)
  const idcArr = new Int8Array(mbCount)
  const offAArr = new Int16Array(mbCount)
  const offBArr = new Int16Array(mbCount)
  const t8x8Arr = new Uint8Array(mbCount)
  const sliceIdArr = new Int32Array(mbCount).fill(-1)
  // ---- The inter bS inputs (§8.7.2 Table 8-15): per-MB intra flags,
  //      per-4×4-block luma nnz, per-quadrant chroma nnz, and the
  //      motion per 4×4 block (the mv/ref difference rule). ----
  const intraArr = new Uint8Array(mbCount)
  const skipArr = new Uint8Array(mbCount)
  const nnzLuma = new Uint8Array(mbCount * 16)
  const nnzChroma = [new Uint8Array(mbCount * 4), new Uint8Array(mbCount * 4)]
  const mvXArr = new Int16Array(mbCount * 16)
  const mvYArr = new Int16Array(mbCount * 16)
  const refArr = new Int8Array(mbCount * 16).fill(-1)
  // B frames: the list-1 motion per 4×4 (check_mv compares BOTH
  // lists, and the CROSSED pairs when the same-list refs differ).
  let anyB = false
  const mvX1Arr = new Int16Array(mbCount * 16)
  const mvY1Arr = new Int16Array(mbCount * 16)
  const ref1Arr = new Int8Array(mbCount * 16).fill(-1)
  const seenSlices = new Set<AvcSliceMbs>()
  let sliceSeq = 0
  for (const slice of sliceOfMb.values()) {
    if (seenSlices.has(slice)) continue
    seenSlices.add(slice)
    const sliceId = sliceSeq++
    const idc = slice.deblockIdc ?? 0
    const offsetA = (slice.filterOffsetA ?? 0) * 2
    const offsetB = (slice.filterOffsetB ?? 0) * 2
    for (const mb of slice.mbs) {
      const i = mb.mbIndex
      const q = mbQps.get(i)
      qpYArr[i] = q?.qpY ?? 0
      qpCArr[i] = q?.qpC ?? 0
      pcmArr[i] = mb.mbType === 25 ? 1 : 0
      idcArr[i] = idc
      offAArr[i] = offsetA
      offBArr[i] = offsetB
      t8x8Arr[i] = mb.transform8x8 && !mb.isI16x16 ? 1 : 0
      sliceIdArr[i] = sliceId
      const intra = !mb.inter
      intraArr[i] = intra ? 1 : 0
      skipArr[i] = mb.inter?.skip ? 1 : 0
      // The luma nnz per 4×4 raster: the residual blocks' totals
      // (8×8 transforms replicate over the quadrant's rasters — the
      // 8×8's coded state is the OR of its four interleaved
      // sub-records; a sub-record alone can read 0 while the 8×8
      // carries coefficients in another sub-block's positions, which
      // zeroed the bS and left the edge unfiltered: a real bug,
      // frame 3 of the High I+P fixture, MB 5's internal edge).
      if (mb.inter && mb.transform8x8) {
        for (let g = 0; g < 4; g++) {
          // Quadrant g's four 4×4 rasters: BLOCK_ORDER's slice
          // [g·4, g·4+4) (the grouped→raster map — NOT the literal
          // [0,1,4,5], which strays into the neighboring quadrant).
          const rasters = BLOCK_ORDER.slice(g * 4, g * 4 + 4)
          let total = 0
          for (const r of rasters) {
            total = Math.max(total, mb.blocks.find((b) => b.plane === 0 && b.block === r)?.result.totalCoeff ?? 0)
          }
          for (const r of rasters) {
            nnzLuma[i * 16 + r] = total
          }
        }
      } else {
        for (const b of mb.blocks) {
          if (b.plane !== 0 || b.isDc) continue
          const raster = b.block
          nnzLuma[i * 16 + (mb.isI16x16 ? raster - 1 : raster)] = b.result.totalCoeff
        }
        if (mb.isI16x16) {
          // The DC block's coefficients count toward every 4×4's
          // edge when any AC is coded (the DC spans the MB).
          const dcTotal = mb.blocks.find((b) => b.plane === 0 && b.isDc)?.result.totalCoeff ?? 0
          if (dcTotal > 0) for (let r = 0; r < 16; r++) nnzLuma[i * 16 + r] = Math.max(nnzLuma[i * 16 + r]!, 1)
        }
      }
      // Chroma nnz per quadrant: the DC (when coded) + the AC totals.
      for (const plane of [1, 2] as const) {
        const dcTotal = mb.blocks.find((b) => b.plane === plane && b.isDc)?.result.totalCoeff ?? 0
        for (let q2 = 0; q2 < 4; q2++) {
          const ac = mb.blocks.find((b) => b.plane === plane && !b.isDc && b.block === q2 + 1)?.result.totalCoeff ?? 0
          nnzChroma[plane - 1]![i * 4 + q2] = dcTotal > 0 || ac > 0 ? 1 : 0
        }
      }
      // The motion per 4×4 block. The ref becomes the slot's PICTURE
      // identity — the bS comparison must see through duplicate list
      // entries naming the same frame. B partitions also fill the
      // list-1 twin (or are list-1-only: the primary rides list 1
      // and list 0 stays at ref −1 / zero mv, ffmpeg's unused-list
      // fill).
      if (mb.inter) {
        if (mb.inter.partitions.some((p) => p.list === 1 || p.l1)) anyB = true
        for (const part of mb.inter.partitions) {
          for (let r = 0; r < part.h4; r++) {
            for (let c = 0; c < part.w4; c++) {
              const raster = part.raster + r * 4 + c
              if (part.list === 0) {
                mvXArr[i * 16 + raster] = part.mvX
                mvYArr[i * 16 + raster] = part.mvY
                refArr[i * 16 + raster] = refIdentity.length > 0 && part.refIdx >= 0 ? refIdentity[part.refIdx]! : part.refIdx
              } else {
                mvX1Arr[i * 16 + raster] = part.mvX
                mvY1Arr[i * 16 + raster] = part.mvY
                ref1Arr[i * 16 + raster] = refIdentity1.length > 0 && part.refIdx >= 0 ? refIdentity1[part.refIdx]! : part.refIdx
              }
              if (part.l1) {
                mvX1Arr[i * 16 + raster] = part.l1.mvX
                mvY1Arr[i * 16 + raster] = part.l1.mvY
                ref1Arr[i * 16 + raster] = refIdentity1.length > 0 && part.l1.refIdx >= 0 ? refIdentity1[part.l1.refIdx]! : part.l1.refIdx
              }
            }
          }
        }
      }
    }
  }

  /** The bS of one luma edge segment (§8.7.2, Table 8-15): the 4×4
   *  blocks p (index pBlk, flat) and q (qBlk) either side of the
   *  segment. `mbEdge` — a macroblock boundary (both-intra → the
   *  strong filter 4; single-intra 3). */
  const bSof = (pMb: number, qMb: number, pBlk: number, qBlk: number, mbEdge: boolean): number => {
    const pIntra = intraArr[pMb]! === 1 || pcmArr[pMb]! === 1
    const qIntra = intraArr[qMb]! === 1 || pcmArr[qMb]! === 1
    // ffmpeg's filter_mb_dir: at a MACROBLOCK boundary, ANY intra
    // involvement (either side) is bS 4 in progressive pictures
    // (IS_INTERLACED false → the 4 branch). Internal edges of an
    // intra MB are 3.
    if (pIntra || qIntra) return mbEdge ? 4 : 3
    // Both inter: nonzero coefficients → 2.
    if (nnzLuma[pBlk]! > 0 || nnzLuma[qBlk]! > 0) return 2
    if (anyB) {
      // ffmpeg's check_mv for B (h264_loopfilter.c): the same-list
      // comparison, then — when it flags a difference — the CROSSED
      // pair: if the lists swapped still match, the edge is NOT
      // different (the two blocks agree, just labeling the lists
      // oppositely). The X check's unsigned trick ≡ |diff| ≥ 4.
      const big = (a: number, b: number): boolean => Math.abs(a - b) >= 4
      const r0p = refArr[pBlk]!
      const r0q = refArr[qBlk]!
      const r1p = ref1Arr[pBlk]!
      const r1q = ref1Arr[qBlk]!
      let v = r0p !== r0q
      if (!v && r0p !== -1) {
        v = big(mvXArr[pBlk]!, mvXArr[qBlk]!) || big(mvYArr[pBlk]!, mvYArr[qBlk]!)
      }
      if (!v) {
        v = r1p !== r1q || big(mvX1Arr[pBlk]!, mvX1Arr[qBlk]!) || big(mvY1Arr[pBlk]!, mvY1Arr[qBlk]!)
      }
      if (v) {
        if (r0p !== r1q || r1p !== r0q) return 1
        return big(mvXArr[pBlk]!, mvX1Arr[qBlk]!) || big(mvYArr[pBlk]!, mvY1Arr[qBlk]!)
          || big(mvX1Arr[pBlk]!, mvXArr[qBlk]!) || big(mvY1Arr[pBlk]!, mvYArr[qBlk]!) ? 1 : 0
      }
      return 0
    }
    // Same reference and small MV difference → 0; else 1.
    const refP = refArr[pBlk]!
    const refQ = refArr[qBlk]!
    if (refP !== refQ) return 1
    if (
      Math.abs(mvXArr[pBlk]! - mvXArr[qBlk]!) >= 4 ||
      Math.abs(mvYArr[pBlk]! - mvYArr[qBlk]!) >= 4
    ) return 1
    return 0
  }

  for (let mbRow = 0; mbRow < mbH; mbRow++) {
    for (let mbCol = 0; mbCol < mbW; mbCol++) {
      const mbIndex = mbRow * mbW + mbCol
      if (qpYArr[mbIndex]! < 0) continue // not decoded
      const idc = idcArr[mbIndex]!
      if (idc === 1) continue
      const offsetA = offAArr[mbIndex]!
      const offsetB = offBArr[mbIndex]!
      const transform8x8 = t8x8Arr[mbIndex] === 1
      const sliceId = sliceIdArr[mbIndex]!
      const filterLeft =
        mbCol > 0 && !(idc === 2 && sliceIdArr[mbIndex - 1] !== sliceId)
      const filterTop =
        mbRow > 0 && !(idc === 2 && sliceIdArr[mbIndex - mbW] !== sliceId)

      /** The QP of one side (I_PCM: qPz = 0). */
      const qpOf = (mb: number, chroma: boolean): number =>
        pcmArr[mb] ? 0 : chroma ? qpCArr[mb]! : qpYArr[mb]!

      // §8.7.2 Table 8-15 per EDGE SEGMENT: bS 4 at macroblock edges
      // between two intra MBs, 3 at any intra edge, and the inter
      // rules (coefficients → 2, MV/ref difference → 1, else 0) —
      // each 4-line segment of a 16-line edge has its own pair of
      // 4×4 blocks. The QP average is k-invariant — computed once
      // per edge, not per line.
      /** Filter a vertical edge at MB-local x, luma. */
      const lumaV = (x: number): void => {
        const qPav = (qpOf(x === 0 ? mbIndex - 1 : mbIndex, false) + qpOf(mbIndex, false) + 1) >> 1
        const indexA = clip3(0, 51, qPav + offsetA)
        const indexB = clip3(0, 51, qPav + offsetB)
        const gx = mbCol * 16 + x
        for (let seg = 0; seg < 4; seg++) {
          // The 4×4 blocks either side of this segment.
          const qBlk = mbIndex * 16 + seg * 4 + (x >> 2)
          const pBlk = x === 0 ? (mbIndex - 1) * 16 + seg * 4 + 3 : mbIndex * 16 + seg * 4 + (x >> 2) - 1
          const bS = bSof(x === 0 ? mbIndex - 1 : mbIndex, mbIndex, pBlk, qBlk, x === 0)
          if (bS === 0) continue
          for (let k = 0; k < 4; k++) {
            filterEdge(y, (mbRow * 16 + seg * 4 + k) * w + gx - 1, 1, bS, indexA, indexB, false)
          }
        }
      }
      const lumaH = (yy: number): void => {
        const qPav = (qpOf(yy === 0 ? mbIndex - mbW : mbIndex, false) + qpOf(mbIndex, false) + 1) >> 1
        const indexA = clip3(0, 51, qPav + offsetA)
        const indexB = clip3(0, 51, qPav + offsetB)
        const gy = mbRow * 16 + yy
        for (let seg = 0; seg < 4; seg++) {
          const qBlk = mbIndex * 16 + (yy >> 2) * 4 + seg
          const pBlk = yy === 0 ? (mbIndex - mbW) * 16 + 12 + seg : mbIndex * 16 + ((yy >> 2) - 1) * 4 + seg
          const bS = bSof(yy === 0 ? mbIndex - mbW : mbIndex, mbIndex, pBlk, qBlk, yy === 0)
          if (bS === 0) continue
          for (let k = 0; k < 4; k++) {
            filterEdge(y, (gy - 1) * w + mbCol * 16 + seg * 4 + k, w, bS, indexA, indexB, false)
          }
        }
      }
      const chromaV = (plane: Uint8Array, x: number): void => {
        // Chroma bS follows the corresponding LUMA edge (§8.7.2),
        // filtered only when ≥ 2.
        const qPav = (qpOf(x === 0 ? mbIndex - 1 : mbIndex, true) + qpOf(mbIndex, true) + 1) >> 1
        const indexA = clip3(0, 51, qPav + offsetA)
        const indexB = clip3(0, 51, qPav + offsetB)
        const gx = mbCol * 8 + x
        // The chroma segments pair with the luma segments (2 chroma
        // lines per luma segment).
        for (let seg = 0; seg < 4; seg++) {
          const qBlk = mbIndex * 16 + seg * 4 + (x >> 2) * 2
          const pBlk = x === 0 ? (mbIndex - 1) * 16 + seg * 4 + 3 : mbIndex * 16 + seg * 4 + (x >> 2) * 2 - 1
          const bS = bSof(x === 0 ? mbIndex - 1 : mbIndex, mbIndex, pBlk, qBlk, x === 0)
          // Chroma filters at EVERY bS ≥ 1 (tc' = tc0 + 1) — ffmpeg's
          // filter_mb_edgecv / §8.7.2.3: only bS = 0 skips.
          if (bS === 0) continue
          for (let k = 0; k < 2; k++) {
            filterEdge(plane, (mbRow * 8 + (seg * 4) / 2 + k) * cw + gx - 1, 1, bS, indexA, indexB, true)
          }
        }
      }
      const chromaH = (plane: Uint8Array, yy: number): void => {
        const qPav = (qpOf(yy === 0 ? mbIndex - mbW : mbIndex, true) + qpOf(mbIndex, true) + 1) >> 1
        const indexA = clip3(0, 51, qPav + offsetA)
        const indexB = clip3(0, 51, qPav + offsetB)
        const gy = mbRow * 8 + yy
        for (let seg = 0; seg < 4; seg++) {
          const qBlk = mbIndex * 16 + ((yy >> 1) * 4) + seg
          const pBlk = yy === 0 ? (mbIndex - mbW) * 16 + 12 + seg : mbIndex * 16 + ((yy >> 1) - 1) * 4 + seg
          const bS = bSof(yy === 0 ? mbIndex - mbW : mbIndex, mbIndex, pBlk, qBlk, yy === 0)
          if (bS === 0) continue
          for (let k = 0; k < 2; k++) {
            filterEdge(plane, (gy - 1) * cw + mbCol * 8 + (seg * 4) / 2 + k, cw, bS, indexA, indexB, true)
          }
        }
      }

      if (filterLeft) lumaV(0)
      if (!transform8x8) lumaV(4)
      lumaV(8)
      if (!transform8x8) lumaV(12)
      if (filterTop) lumaH(0)
      if (!transform8x8) lumaH(4)
      lumaH(8)
      if (!transform8x8) lumaH(12)
      for (const plane of [cb, cr]) {
        if (filterLeft) chromaV(plane, 0)
        chromaV(plane, 4)
        if (filterTop) chromaH(plane, 0)
        chromaH(plane, 4)
      }
    }
  }
  void pps
  dbsFrame++
  return { mbW, mbH: pre.mbH, y, cb, cr }
}

interface Plane {
  data: Uint8Array
  w: number
  h: number
}

function clip255(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v
}

/** One slice's parsed macroblocks + the slice's qp delta and
 *  deblocking controls. */
export interface AvcSliceMbs {
  qpDelta: number
  mbs: AvcMb[]
  /** disable_deblocking_filter_idc: 0 filter, 1 off, 2 keep
   *  slice-boundary edges unfiltered. */
  deblockIdc?: number
  /** slice_alpha_c0_offset_div2 / slice_beta_offset_div2 (already
   *  halved by the syntax — the filter doubles them). */
  filterOffsetA?: number
  filterOffsetB?: number
}

/** The prediction-state bookkeeping the mode derivation reads. */
interface MbState {
  kind: '4x4' | '8x8' | '16x16' | 'pcm' | 'inter'
  /** Derived 4x4 modes by raster (I_NxN 4x4). */
  modes4?: number[]
  /** Derived 8x8 modes (I_NxN 8x8). */
  modes8?: number[]
}

/** Is the sample at (gx, gy) constructed yet? Owner-MB decoded, and
 *  for the current MB itself, the owning block finished. */
class Construction {
  private readonly decoded = new Set<number>()
  /** The current MB's finished raster blocks. */
  private currentMb = -1
  private currentBlocks = new Set<number>()
  /** Slice id per macroblock (set by reconstructIFrame) — H.264 slices
   *  are SELF-CONTAINED for intra prediction: a neighbouring sample
   *  whose owner macroblock belongs to a different slice is
   *  UNAVAILABLE, exactly like a picture edge (ffmpeg zeroes the
   *  cross-slice neighbour types via its slice_table, making the
   *  samples unavailable — the encoder wrote e.g. a 128-prediction +
   *  DC −127 trick against exactly that). */
  sliceOf: Int32Array | null = null

  startMb(mbIndex: number): void {
    this.currentMb = mbIndex
    this.currentBlocks = new Set()
  }

  finishMb(mbIndex: number): void {
    this.decoded.add(mbIndex)
  }

  blockDone(raster: number): void {
    this.currentBlocks.add(raster)
  }

  mb8x8Done(b8: number): void {
    for (const raster of BLOCK_ORDER.slice(b8 * 4, b8 * 4 + 4)) this.currentBlocks.add(raster)
  }

  /** The sample at absolute (gx, gy) — is it constructed? */
  available(mbW: number, gx: number, gy: number, planeW: number, planeH: number, isChroma: boolean): boolean {
    if (gx < 0 || gy < 0 || gx >= planeW || gy >= planeH) return false
    const unit = isChroma ? 8 : 16
    const blocks = isChroma ? 2 : 4
    const ownerX = Math.floor(gx / unit)
    const ownerY = Math.floor(gy / unit)
    const owner = ownerY * mbW + ownerX
    if (owner === this.currentMb) {
      // Within the current MB: the owning block must be finished.
      const bx = Math.floor((gx % unit) / 4)
      const by = Math.floor((gy % unit) / 4)
      const raster = isChroma ? by * blocks + bx : by * 4 + bx
      return this.currentBlocks.has(raster)
    }
    // A different slice's macroblock never lends samples for intra
    // prediction (see the sliceOf comment).
    if (this.sliceOf && this.sliceOf[owner] !== this.sliceOf[this.currentMb]) return false
    return this.decoded.has(owner)
  }
}

/** The reference pictures an inter frame predicts from (list0 in
 *  list order) + the explicit weights (null = none present). */
export interface AvcRefs {
  list0: AvcDecodedFrame[]
  /** List 1 (B slices — the display-order future; undefined for P). */
  list1?: AvcDecodedFrame[]
  weightTable: import('./slice').AvcWeightTable | null
  /** B slices: the lists' POCs and the current picture's — the
   *  implicit weighted-bipred factors derive from the POC distances
   *  (§8.4.2.3.2), per reference pair. */
  list0Poc?: number[]
  list1Poc?: number[]
  currentPoc?: number
  /** The PPS's weighted_bipred_idc (0 default average, 1 explicit
   *  weights, 2 implicit POC-derived). */
  weightedBipredIdc?: number
}

export function reconstructIFrame(
  slices: AvcSliceMbs[],
  mbW: number,
  mbH: number,
  pps: AvcPps,
  sps: AvcSps,
  refs?: AvcRefs,
): AvcDecodedFrames {
  const yPlane: Plane = { data: new Uint8Array(mbW * 16 * mbH * 16), w: mbW * 16, h: mbH * 16 }
  const cbPlane: Plane = { data: new Uint8Array(mbW * 8 * mbH * 8), w: mbW * 8, h: mbH * 8 }
  const crPlane: Plane = { data: new Uint8Array(mbW * 8 * mbH * 8), w: mbW * 8, h: mbH * 8 }
  // The prediction and residual pictures (the Image tab's pipeline
  //  views): clip255(prediction + residual) is the frame above, per
  //  sample, by construction.
  const predY = new Uint8Array(yPlane.data.length)
  const predCb = new Uint8Array(cbPlane.data.length)
  const predCr = new Uint8Array(crPlane.data.length)
  const resY = new Int16Array(yPlane.data.length)
  const resCb = new Int16Array(cbPlane.data.length)
  const resCr = new Int16Array(crPlane.data.length)

  // Merge the slices' macroblocks in decode order, carrying each
  // slice's running QP: mb_qp_delta is CUMULATIVE within the slice
  // (each MB's quantizer carries forward from the previous one —
  // §7.4.9's QPy derivation, not a fresh delta from the slice's).
  const merged: { mb: AvcMb; qpY: number; qpC: number }[] = []
  const mbQpRecords: { mb: AvcMb; qpY: number; qpC: number }[] = []
  const owningSlice = new Map<number, AvcSliceMbs>()
  const modes: AvcMbModes[] = []
  for (const s of slices) {
    let qpRun = Math.min(51, Math.max(0, 26 + pps.picInitQpMinus26 + s.qpDelta))
    for (const mb of s.mbs) {
      // The QP accumulation WRAPS MODULO 52 (ffmpeg's qscale wrap,
      // not a clamp — a +21 delta at QP 50 lands at 19).
      qpRun = (((qpRun + mb.qpDelta) % 52) + 52) % 52
      const qpC = QP_SCALE_CR[Math.min(51, Math.max(0, qpRun + pps.chromaQpIndexOffset))]!
      merged.push({ mb, qpY: qpRun, qpC })
      mbQpRecords.push({ mb, qpY: qpRun, qpC })
      owningSlice.set(mb.mbIndex, s)
    }
  }
  merged.sort((a, b) => a.mb.mbIndex - b.mb.mbIndex)

  const mbState = new Map<number, MbState>()
  const built = new Construction()
  // The per-MB slice ids: the intra-prediction availability
  // (Construction.sliceOf) and the mode-derivation availability
  // (derive4x4Mode/derive8x8Mode) both read them — a cross-slice
  // neighbour is unavailable for prediction, exactly like a picture
  // edge (slices are self-contained).
  let sliceSeq = 0
  const sliceIndex = new Map<AvcSliceMbs, number>()
  for (const s of slices) sliceIndex.set(s, sliceSeq++)
  const sliceOf = new Int32Array(mbW * mbH).fill(-1)
  for (const { mb } of merged) sliceOf[mb.mbIndex] = sliceIndex.get(owningSlice.get(mb.mbIndex)!)!
  built.sliceOf = sliceOf
  const derivations = new Map<string, AvcModeDerivationCapture>()

  for (const { mb, qpY, qpC } of merged) {
    const { mbRow, mbCol } = mb
    built.startMb(mb.mbIndex)

    const x0 = mbCol * 16
    const y0 = mbRow * 16
    /** Write one luma sample's three views: the prediction, the
     *  residual delta, and the reconstruction (its clip). */
    const putY = (x: number, y: number, pv: number, rv: number): void => {
      const i = (y0 + y) * yPlane.w + x0 + x
      predY[i] = clip255(pv)
      resY[i] = rv
      yPlane.data[i] = clip255(pv + rv)
    }

    /** The scan-ordered coefficients of luma block `raster` (the
     *  I_16x16 AC blocks are stored one-based: block = raster + 1). */
    const lumaCoeff = (block: number): Int16Array | undefined =>
      mb.blocks.find((b) => b.plane === 0 && b.block === block)?.result.coeff

    // ---- I_PCM: the samples are raw — no prediction exists, so the
    //  prediction view carries the samples themselves and the
    //  residual is zero (the hover readout says so). ----
    if (mb.mbType === 25) {
      mbState.set(mb.mbIndex, { kind: 'pcm' })
      const pcm = mb.pcm!
      for (let j = 0; j < 16; j++) {
        for (let i = 0; i < 16; i++) {
          const idx = (y0 + j) * yPlane.w + x0 + i
          predY[idx] = pcm[j * 16 + i]!
          yPlane.data[idx] = pcm[j * 16 + i]!
        }
      }
      for (let c = 0; c < 128; c++) {
        const plane = c < 64 ? cbPlane : crPlane
        const predPlane = c < 64 ? predCb : predCr
        const px = mbCol * 8 + (c % 8)
        const py = mbRow * 8 + Math.floor(c / 8) % 8
        plane.data[py * plane.w + px] = pcm[256 + c]!
        predPlane[py * plane.w + px] = pcm[256 + c]!
      }
      modes.push({ mbIndex: mb.mbIndex, mbRow, mbCol, kind: 'pcm', luma: [], chroma: -1, qpY, qpC, cbpLuma: 0, cbpChroma: 0 })
      built.finishMb(mb.mbIndex)
      continue
    }

    if (mb.inter) {
      // ---- The inter prediction (§8.4.2): motion compensation from
      //      the reference pictures (weighted per the slice's table),
      //      then the SAME residual dequantization + inverse
      //      transform the intra paths use — prediction + residual is
      //      the reconstruction, by construction. ----
      const state: MbState = { kind: 'inter' }
      mbState.set(mb.mbIndex, state)
      const inter = mb.inter
      const table = refs?.weightTable ?? null
      /** The luma/chroma weights of one reference (the defaults make
       *  the weighting an identity). */
      const lumaW = (refIdx: number, list: 0 | 1 = 0): [number, number] => {
        if (list === 0) return table?.luma[refIdx] ?? (table ? [1 << table.lumaLog2WeightDenom, 0] : [64, 0])
        return table?.luma1?.[refIdx] ?? (table ? [1 << table.lumaLog2WeightDenom, 0] : [64, 0])
      }
      const lumaDenom = table ? table.lumaLog2WeightDenom : 6
      const chromaW = (refIdx: number, plane: 1 | 2, list: 0 | 1 = 0): [number, number] => {
        const arr = list === 0 ? table?.chroma[refIdx] : table?.chroma1?.[refIdx]
        return arr?.[plane - 1] ?? (table ? [1 << table.chromaLog2WeightDenom, 0] : [64, 0])
      }
      const chromaDenom = table ? table.chromaLog2WeightDenom : 6

      /** The BIPRED weight pair for one (list-0, list-1) reference
       *  pair (§8.4.2.3.2, JM's fill_wp_params): implicit derives the
       *  factors from the POC distances; explicit halves the table's
       *  weights; default is the plain average. The combine:
       *  (w0·p0 + w1·p1 + 2^(shift−1)) >> shift + offset. */
      const biWeights = (l0Ref: number, l1Ref: number, chroma: boolean): { w0: number; w1: number; offset: number; shift: number } => {
        const idc = refs?.weightedBipredIdc ?? 0
        if (idc === 2) {
          // Implicit: denom 5 → shift 6, offset 0.
          const l0Poc = refs!.list0Poc![l0Ref]!
          const l1Poc = refs!.list1Poc![l1Ref]!
          const td = clip3(-128, 127, l1Poc - l0Poc)
          if (td === 0) return { w0: 32, w1: 32, offset: 0, shift: 6 }
          const tb = clip3(-128, 127, refs!.currentPoc! - l0Poc)
          // C truncation semantics, per JM: tx = (16384 + |td/2|) / td.
          const tx = Math.trunc((16384 + Math.abs(Math.trunc(td / 2))) / td)
          const dsf = clip3(-1024, 1023, (tx * tb + 32) >> 6)
          let w1 = dsf >> 2
          let w0 = 64 - w1
          if (w1 < -64 || w1 > 128) {
            w0 = 32
            w1 = 32
          }
          return { w0, w1, offset: 0, shift: 6 }
        }
        if (idc === 1 && table) {
          const d = chroma ? table.chromaLog2WeightDenom : table.lumaLog2WeightDenom
          const e0 = chroma ? chromaW(l0Ref, 1, 0) : lumaW(l0Ref, 0)
          const e1 = chroma ? chromaW(l1Ref, 1, 1) : lumaW(l1Ref, 1)
          return { w0: e0[0], w1: e1[0], offset: (e0[1] + e1[1] + 1) >> 1, shift: d + 1 }
        }
        // Default: (p0 + p1 + 1) >> 1.
        return { w0: 1, w1: 1, offset: 0, shift: 1 }
      }

      // ---- The luma prediction: per partition MC + weighting. B
      //      partitions may read BOTH lists (bipred — the two
      //      predictions combined with the weight pair) or list 1
      //      alone. ----
      const predMb = new Uint8Array(16 * 16)
      for (const part of inter.partitions) {
        const px0 = (part.raster % 4) * 4
        const py0 = Math.floor(part.raster / 4) * 4
        // The list-0 half: the primary read for list-0/bipred
        // partitions.
        const usesL0 = part.list === 0
        const l1Twin = part.l1
        const refL0 = usesL0 ? refs?.list0[part.refIdx] : undefined
        const refL1 = part.list === 1 ? refs?.list1?.[part.refIdx] : l1Twin ? refs?.list1?.[l1Twin.refIdx] : undefined
        const blockL0 = refL0
          ? mcLumaBlock(refL0, x0 + px0, y0 + py0, part.w4 * 4, part.h4 * 4, part.mvX, part.mvY)
          : undefined
        const blockL1 = refL1
          ? mcLumaBlock(refL1, x0 + px0, y0 + py0, part.w4 * 4, part.h4 * 4,
              part.list === 1 ? part.mvX : l1Twin!.mvX,
              part.list === 1 ? part.mvY : l1Twin!.mvY)
          : undefined
        if (blockL0 && blockL1) {
          // Bipred: the two predictions combined with the weight pair.
          const bi = biWeights(part.refIdx, l1Twin!.refIdx, false)
          for (let y = 0; y < part.h4 * 4; y++) {
            for (let x = 0; x < part.w4 * 4; x++) {
              const i = y * (part.w4 * 4) + x
              predMb[(py0 + y) * 16 + px0 + x] = clip255(
                ((bi.w0 * blockL0[i]! + bi.w1 * blockL1[i]! + (1 << (bi.shift - 1))) >> bi.shift) + bi.offset,
              )
            }
          }
        } else {
          const block = blockL1 ?? blockL0 ?? new Uint8Array(part.w4 * 4 * part.h4 * 4).fill(128)
          const [w, o] = lumaW(part.refIdx, part.list)
          for (let y = 0; y < part.h4 * 4; y++) {
            for (let x = 0; x < part.w4 * 4; x++) {
              predMb[(py0 + y) * 16 + px0 + x] = weightedSample(block[y * (part.w4 * 4) + x]!, w, o, lumaDenom)
            }
          }
        }
      }
      // ---- The luma residual + reconstruction. ----
      for (let i8 = 0; i8 < 4; i8++) {
        if ((mb.cbpLuma & (1 << i8)) === 0) continue
        if (mb.transform8x8) {
          const b8x = i8 % 2
          const b8y = Math.floor(i8 / 2)
          // The walk splits each 64-coefficient 8×8 block into four
          // interleaved 16-coefficient sub-records (keyed by raster,
          // the storage shape the reconstruction reads) — scatter
          // them back over the 8×8 the same way the intra path does
          // (§7.3.5.3.1: sub-block `sub`'s zigzag index s lands at
          // list position 4·s + sub of the 8×8 zigzag).
          const c = new Array<number>(64).fill(0)
          for (let sub = 0; sub < 4; sub++) {
            const raster = BLOCK_ORDER[i8 * 4 + sub]!
            const ac = lumaCoeff(raster)
            if (!ac) continue
            for (let s = 0; s < 16; s++) {
              const [x, y] = SCAN_8X8[4 * s + sub]!
              c[y * 8 + x] = ac[s]!
            }
          }
          const r = inverseTransform8x8(scale8x8(c, qpY))
          for (let y = 0; y < 8; y++) {
            for (let x = 0; x < 8; x++) {
              putY(b8x * 8 + x, b8y * 8 + y, predMb[(b8y * 8 + y) * 16 + b8x * 8 + x]!, r[y * 8 + x]!)
            }
          }
        } else {
          for (let sub = 0; sub < 4; sub++) {
            const raster = BLOCK_ORDER[i8 * 4 + sub]!
            const bx = raster % 4
            const by = Math.floor(raster / 4)
            const ac = lumaCoeff(raster)
            let r: number[]
            if (ac) {
              const c = new Array<number>(16).fill(0)
              for (let s = 0; s < 16; s++) {
                const [x, y] = SCAN_4X4[s]!
                c[y * 4 + x] = ac[s]!
              }
              r = inverseTransform4x4(scale4x4(c, qpY, false))
            } else {
              r = new Array<number>(16).fill(0)
            }
            for (let y = 0; y < 4; y++) {
              for (let x = 0; x < 4; x++) {
                putY(bx * 4 + x, by * 4 + y, predMb[(by * 4 + y) * 16 + bx * 4 + x]!, r[y * 4 + x]!)
              }
            }
          }
        }
      }
      // cbp 0: the prediction IS the reconstruction. The coded check
      // maps the raster to its 8×8 block: {0,1,4,5}→0, {2,3,6,7}→1,
      // {8,9,12,13}→2, {10,11,14,15}→3 — NOT floor(raster/4), which
      // inverts the bottom half's blocks (a real bug: those 4×4s were
      // never written at all).
      for (let raster = 0; raster < 16; raster++) {
        const bx = raster % 4
        const by = Math.floor(raster / 4)
        const block8 = Math.floor(raster / 8) * 2 + (raster % 4 >= 2 ? 1 : 0)
        const coded = (mb.cbpLuma & (1 << block8)) !== 0
        if (coded) continue
        for (let y = 0; y < 4; y++) {
          for (let x = 0; x < 4; x++) {
            putY(bx * 4 + x, by * 4 + y, predMb[(by * 4 + y) * 16 + bx * 4 + x]!, 0)
          }
        }
      }
      // ---- Chroma: the MC prediction per partition at half
      //      resolution + the residual. ----
      for (const [plane, p] of [[cbPlane, 1], [crPlane, 2]] as const) {
        const predPlane = p === 1 ? predCb : predCr
        const resPlane = p === 1 ? resCb : resCr
        const predC = new Uint8Array(8 * 8)
        for (const part of inter.partitions) {
          // The chroma prediction is PER PARTITION: each partition
          // reads its OWN reference (a real bug: the whole MB's chroma
          // came from partitions[0]'s ref — a dev sample's frame 2
          // MB 118
          // has a 16×8 with halves on refs 0 and 2, and its bottom
          // chroma half was predicted from the wrong picture). B
          // partitions may read BOTH lists (the bipred combine, with
          // the same weight pair as luma) or list 1 alone.
          const usesL0 = part.list === 0
          const l1Twin = part.l1
          const srcL0 = usesL0 ? (p === 1 ? refs?.list0[part.refIdx]?.cb : refs?.list0[part.refIdx]?.cr) : undefined
          const srcL1 = part.list === 1
            ? (p === 1 ? refs?.list1?.[part.refIdx]?.cb : refs?.list1?.[part.refIdx]?.cr)
            : l1Twin
              ? (p === 1 ? refs?.list1?.[l1Twin.refIdx]?.cb : refs?.list1?.[l1Twin.refIdx]?.cr)
              : undefined
          const px0 = ((part.raster % 4) * 4) >> 1
          const py0 = (Math.floor(part.raster / 4) * 4) >> 1
          const mvL1x = part.list === 1 ? part.mvX : l1Twin?.mvX ?? 0
          const mvL1y = part.list === 1 ? part.mvY : l1Twin?.mvY ?? 0
          const blockL0 = srcL0
            ? mcChromaBlock(srcL0, plane.w, plane.h, mbCol * 8 + px0, mbRow * 8 + py0, part.w4 * 2, part.h4 * 2, part.mvX, part.mvY)
            : undefined
          const blockL1 = srcL1
            ? mcChromaBlock(srcL1, plane.w, plane.h, mbCol * 8 + px0, mbRow * 8 + py0, part.w4 * 2, part.h4 * 2, mvL1x, mvL1y)
            : undefined
          if (blockL0 && blockL1) {
            const bi = biWeights(part.refIdx, l1Twin!.refIdx, true)
            for (let y = 0; y < part.h4 * 2; y++) {
              for (let x = 0; x < part.w4 * 2; x++) {
                const i = y * (part.w4 * 2) + x
                predC[(py0 + y) * 8 + px0 + x] = clip255(
                  ((bi.w0 * blockL0[i]! + bi.w1 * blockL1[i]! + (1 << (bi.shift - 1))) >> bi.shift) + bi.offset,
                )
              }
            }
          } else {
            const block = blockL1 ?? blockL0 ?? new Uint8Array(part.w4 * 2 * part.h4 * 2).fill(128)
            const [w, o] = chromaW(part.refIdx, p as 1 | 2, part.list)
            for (let y = 0; y < part.h4 * 2; y++) {
              for (let x = 0; x < part.w4 * 2; x++) {
                predC[(py0 + y) * 8 + px0 + x] = weightedSample(block[y * (part.w4 * 2) + x]!, w, o, chromaDenom)
              }
            }
          }
        }
        const putC = (x: number, y: number, pv: number, rv: number): void => {
          const i = (mbRow * 8 + y) * plane.w + mbCol * 8 + x
          predPlane[i] = clip255(pv)
          resPlane[i] = rv
          plane.data[i] = clip255(pv + rv)
        }
        if (mb.cbpChroma > 0) {
          const dcBlock = mb.blocks.find((b) => b.plane === p && b.isDc)!.result.coeff
          const dc = dequantChromaDc(dcBlock, qpC)
          for (let bj = 0; bj < 2; bj++) {
            for (let bi = 0; bi < 2; bi++) {
              const block = bj * 2 + bi
              const ac = mb.cbpChroma === 2
                ? mb.blocks.find((b) => b.plane === p && !b.isDc && b.block === block + 1)?.result.coeff
                : undefined
              const c = new Array<number>(16).fill(0)
              if (ac) for (let s = 0; s < 15; s++) {
                const [x, y] = SCAN_4X4[s + 1]!
                c[y * 4 + x] = ac[s]!
              }
              c[0] = dc[block]!
              const r = inverseTransform4x4(scale4x4(c, qpC, true))
              for (let y = 0; y < 4; y++) {
                for (let x = 0; x < 4; x++) {
                  putC(bi * 4 + x, bj * 4 + y, predC[(bj * 4 + y) * 8 + bi * 4 + x]!, r[y * 4 + x]!)
                }
              }
            }
          }
        } else {
          for (let y = 0; y < 8; y++) {
            for (let x = 0; x < 8; x++) putC(x, y, predC[y * 8 + x]!, 0)
          }
        }
      }
      modes.push({
        mbIndex: mb.mbIndex, mbRow, mbCol,
        kind: 'inter',
        luma: [],
        chroma: -1,
        qpY, qpC, cbpLuma: mb.cbpLuma, cbpChroma: mb.cbpChroma,
        inter,
      })
      built.finishMb(mb.mbIndex)
      continue
    }

    if (mb.isI16x16) {
      mbState.set(mb.mbIndex, { kind: '16x16' })
      const pred = predict16x16(yPlane, x0, y0, mb.predMode, mbW, built)
      // The DC Hadamard (§8.5.10) → one DC per 4x4 block. The DC
      // block's 16 coefficients are scan-ordered — natural first.
      const dcScan = mb.blocks.find((b) => b.plane === 0 && b.isDc)!.result.coeff
      const dcNatural = new Array<number>(16).fill(0)
      for (let s = 0; s < 16; s++) {
        const [x, y] = SCAN_4X4[s]!
        dcNatural[y * 4 + x] = dcScan[s]!
      }
      const dc = dequant16x16Dc(dcNatural, qpY)
      for (let bj = 0; bj < 4; bj++) {
        for (let bi = 0; bi < 4; bi++) {
          const block = bj * 4 + bi
          // AC coefficients: scan positions 1..15 (0 is the DC's).
          const ac = mb.cbpLuma > 0 ? lumaCoeff(block + 1) : undefined
          const c = new Array<number>(16).fill(0)
          if (ac) for (let s = 0; s < 15; s++) {
            const [x, y] = SCAN_4X4[s + 1]!
            c[y * 4 + x] = ac[s]!
          }
          c[0] = dc[block]!
          const r = inverseTransform4x4(scale4x4(c, qpY, true))
          for (let y = 0; y < 4; y++) {
            for (let x = 0; x < 4; x++) {
              putY(bi * 4 + x, bj * 4 + y, pred[(bj * 4 + y) * 16 + bi * 4 + x]!, r[y * 4 + x]!)
            }
          }
        }
      }
    } else if (mb.transform8x8) {
      const state: MbState = { kind: '8x8', modes8: [] }
      mbState.set(mb.mbIndex, state)
      for (let b8 = 0; b8 < 4; b8++) {
        const b8x = b8 % 2
        const b8y = Math.floor(b8 / 2)
        // The 8x8's four 4x4 sub-blocks merge through the INTERLEAVED
        // list (§7.3.5.3.1's scatter): sub-block `sub`'s zigzag index
        // `s` lands at list position 4*s + sub, and Table 8-14 (the
        // 8x8 zig-zag) maps the list to the natural position.
        const c = new Array<number>(64).fill(0)
        if (mb.cbpLuma & (1 << b8)) {
          for (let sub = 0; sub < 4; sub++) {
            const raster = BLOCK_ORDER[b8 * 4 + sub]!
            const ac = lumaCoeff(raster)
            if (!ac) continue
            for (let s = 0; s < 16; s++) {
              const [x, y] = SCAN_8X8[4 * s + sub]!
              c[y * 8 + x] = ac[s]!
            }
          }
        }
        const rem = mb.subModes![b8]!
        const derived = derive8x8Mode(rem, b8, mb.mbIndex, mbW, mbState, sliceOf)
        derivations.set(`${mb.mbIndex}:8:${b8}`, derived)
        const mode = derived.mode
        state.modes8![b8] = mode
        const pred = predict8x8(yPlane, x0 + b8x * 8, y0 + b8y * 8, mode, mbW, built)
        const r = inverseTransform8x8(scale8x8(c, qpY))
        for (let y = 0; y < 8; y++) {
          for (let x = 0; x < 8; x++) {
            putY(b8x * 8 + x, b8y * 8 + y, pred[y * 8 + x]!, r[y * 8 + x]!)
          }
        }
        built.mb8x8Done(b8)
      }
    } else {
      const state: MbState = { kind: '4x4', modes4: [] }
      mbState.set(mb.mbIndex, state)
      for (let bi = 0; bi < 16; bi++) {
        const raster = BLOCK_ORDER[bi]!
        const bx = raster % 4
        const by = Math.floor(raster / 4)
        // subModes is indexed by the spec's luma4x4BlkIdx — the
        // GROUPED order (the read order), not raster.
        const derived = derive4x4Mode(mb.subModes![bi]!, raster, mb.mbIndex, mbW, mbState, sliceOf)
        derivations.set(`${mb.mbIndex}:4:${bi}`, derived)
        const mode = derived.mode
        state.modes4![raster] = mode
        const pred = predict4x4(yPlane, x0 + bx * 4, y0 + by * 4, mode, mbW, built)
        const ac = mb.cbpLuma & (1 << Math.floor(bi / 4)) ? lumaCoeff(raster) : undefined
        let r: number[]
        if (ac) {
          const c = new Array<number>(16).fill(0)
          for (let s = 0; s < 16; s++) {
            const [x, y] = SCAN_4X4[s]!
            c[y * 4 + x] = ac[s]!
          }
          r = inverseTransform4x4(scale4x4(c, qpY, false))
        } else {
          r = new Array<number>(16).fill(0)
        }
        for (let y = 0; y < 4; y++) {
          for (let x = 0; x < 4; x++) {
            putY(bx * 4 + x, by * 4 + y, pred[y * 4 + x]!, r[y * 4 + x]!)
          }
        }
        built.blockDone(raster)
      }
    }

    // ---- Chroma (§8.3.4 + §8.5.4). ----
    for (const [plane, p] of [[cbPlane, 1], [crPlane, 2]] as const) {
      const predPlane = p === 1 ? predCb : predCr
      const resPlane = p === 1 ? resCb : resCr
      const pred = predictChroma(plane, mbCol, mbRow, mb.chromaMode, mbW, built)
      /** The chroma sibling of putY: prediction, residual,
       *  reconstruction. */
      const putC = (x: number, y: number, pv: number, rv: number): void => {
        const i = (mbRow * 8 + y) * plane.w + mbCol * 8 + x
        predPlane[i] = clip255(pv)
        resPlane[i] = rv
        plane.data[i] = clip255(pv + rv)
      }
      if (mb.cbpChroma > 0) {
        const dcBlock = mb.blocks.find((b) => b.plane === p && b.isDc)!.result.coeff
        const dc = dequantChromaDc(dcBlock, qpC)
        for (let bj = 0; bj < 2; bj++) {
          for (let bi = 0; bi < 2; bi++) {
            const block = bj * 2 + bi
            // Chroma AC blocks: 2x2 of 4x4 blocks, raster order.
            const ac = mb.cbpChroma === 2
              ? mb.blocks.find((b) => b.plane === p && !b.isDc && b.block === block + 1)?.result.coeff
              : undefined
            const c = new Array<number>(16).fill(0)
            if (ac) for (let s = 0; s < 15; s++) {
              const [x, y] = SCAN_4X4[s + 1]!
              c[y * 4 + x] = ac[s]!
            }
            c[0] = dc[block]!
            const r = inverseTransform4x4(scale4x4(c, qpC, true))
            for (let y = 0; y < 4; y++) {
              for (let x = 0; x < 4; x++) {
                putC(bi * 4 + x, bj * 4 + y, pred[(bj * 4 + y) * 8 + bi * 4 + x]!, r[y * 4 + x]!)
              }
            }
          }
        }
      } else {
        for (let y = 0; y < 8; y++) {
          for (let x = 0; x < 8; x++) putC(x, y, pred[y * 8 + x]!, 0)
        }
      }
    }

    // The derived-mode record (the Macroblocks tab's map): the modes
    // the reconstruction actually predicted with.
    const state = mbState.get(mb.mbIndex)!
    modes.push({
      mbIndex: mb.mbIndex,
      mbRow,
      mbCol,
      kind: state.kind,
      luma: state.kind === '4x4' ? state.modes4! : state.kind === '8x8' ? state.modes8! : [mb.predMode],
      chroma: mb.chromaMode,
      qpY,
      qpC,
      cbpLuma: mb.cbpLuma,
      cbpChroma: mb.cbpChroma,
    })

    built.finishMb(mb.mbIndex)
  }

  void sps

  // ---- The deblocking filter (§8.7) over the constructed picture.
  //  Per-MB QPs (the running values) and each MB's owning slice
  //  (the idc + the filter offsets live there).
  const mbQps = new Map<number, { qpY: number; qpC: number }>()
  const sliceOfMb = new Map<number, AvcSliceMbs>()
  for (const { mb, qpY, qpC } of mbQpRecords) {
    mbQps.set(mb.mbIndex, { qpY, qpC })
    sliceOfMb.set(mb.mbIndex, owningSlice.get(mb.mbIndex)!)
  }
  // The per-slot picture identities for the deblock's ref comparison.
  // ONE shared id space across BOTH lists (the bS rule compares the
  // actual PICTURES — list 0's POC 0 and list 1's POC 4 are DIFFERENT
  // references; mapping list-1 entries through the list-0 identity
  // array made them collide and dropped bS to 0 on crossed-list edges).
  const refIdentity: number[] = []
  const refIdentity1: number[] = []
  if (refs) {
    const distinct: AvcDecodedFrame[] = []
    const idOf = (f: AvcDecodedFrame): number => {
      let id = distinct.indexOf(f)
      if (id < 0) {
        id = distinct.length
        distinct.push(f)
      }
      return id
    }
    for (const f of refs.list0) refIdentity.push(idOf(f))
    for (const f of refs.list1 ?? []) refIdentity1.push(idOf(f))
  }
  const frameFiltered = deblockIFrame(
    { mbW, mbH, y: yPlane.data, cb: cbPlane.data, cr: crPlane.data },
    mbQps,
    sliceOfMb,
    pps,
    refIdentity,
    refIdentity1,
  )
  return {
    frame: { mbW, mbH, y: yPlane.data, cb: cbPlane.data, cr: crPlane.data },
    frameFiltered,
    prediction: { mbW, mbH, y: predY, cb: predCb, cr: predCr },
    residual: { y: resY, cb: resCb, cr: resCr },
    modes,
    derivations,
  }
}

// ---------------------------------------------------------------------------
// Mode derivation (§8.3.1.1 / §8.3.2.1). A neighbor contributes its
// mode when its MB is decoded AND coded 4x4/8x8 (else DC, mode 2);
// the prediction is min(A, B), and rem selects around it.
// ---------------------------------------------------------------------------

/** The left neighbor's mode contribution for block `raster`. */
/** The 8×8 quadrant each 4×4 raster belongs to — the BLOCK_ORDER
 *  groups {0,1,4,5},{2,3,6,7},{8,9,12,13},{10,11,14,15} — NOT
 *  raster >> 2 (raster 3 is quadrant 1, raster 12 is quadrant 2). */
const RASTER_QUADRANT: readonly number[] = (() => {
  const q: number[] = new Array(16).fill(0)
  BLOCK_ORDER.forEach((r, i) => { q[r] = Math.floor(i / 4) })
  return q
})()

function modeContributionA(raster: number, mbIndex: number, mbW: number, mbState: Map<number, MbState>): number {
  const col = raster % 4
  const leftRaster = col > 0 ? raster - 1 : raster + 3
  const leftMb = col > 0 ? mbIndex : mbIndex - 1
  // Column 0 of column 0 of the MB: no left neighbor at all.
  if (col === 0 && mbIndex % mbW === 0) return 2
  // The neighboring BLOCK's mode — regardless of its macroblock's
  //  transform size (an 8×8 MB's quadrant mode counts, ffmpeg's
  //  IS_INTRA4x4 covers both I_NxN forms).
  const s = mbState.get(leftMb)
  if (s?.kind === '4x4') return s.modes4![leftRaster]!
  if (s?.kind === '8x8') return s.modes8![RASTER_QUADRANT[leftRaster]!]!
  return 2
}

function modeContributionB(raster: number, mbIndex: number, mbW: number, mbState: Map<number, MbState>): number {
  const row = Math.floor(raster / 4)
  const topRaster = row > 0 ? raster - 4 : raster + 12
  const topMb = row > 0 ? mbIndex : mbIndex - mbW
  if (row === 0 && mbIndex < mbW) return 2
  // The neighboring BLOCK's mode — regardless of its macroblock's
  //  transform size (see modeContributionA).
  const s = mbState.get(topMb)
  if (s?.kind === '4x4') return s.modes4![topRaster]!
  if (s?.kind === '8x8') return s.modes8![RASTER_QUADRANT[topRaster]!]!
  return 2
}

/** A mode derivation, captured for the codes tab (the AvcMbCode
 *  derivation records): the neighbor contributions, the predicted
 *  min, and the skip arithmetic. */
export interface AvcModeDerivationCapture {
  rem: number
  a: number | null
  b: number | null
  pred: number
  mode: number
}

function derive4x4Mode(
  rem: number,
  raster: number,
  mbIndex: number,
  mbW: number,
  mbState: Map<number, MbState>,
  sliceOf: Int32Array,
): AvcModeDerivationCapture {
  // §8.3.1.1: when EITHER neighbor's macroblock is unavailable,
  // dcPredModePredictedFlag forces BOTH contributions to 2 (DC) —
  // there is no "one side stands" shortcut at the MB level. A
  // neighbour of a DIFFERENT slice is unavailable here exactly like a
  // picture edge (slices are self-contained; ffmpeg's
  // intra4x4_pred_mode_cache fills the unavailable marker for
  // cross-slice neighbours, and pred_intra_mode's min<0 → DC).
  const col = raster % 4
  const row = Math.floor(raster / 4)
  // The left MB exists only when the MB is not in column 0 (the
  // index mbIndex-1 would otherwise be the row above's right edge).
  const mbCol = mbIndex % mbW
  const aMbAvail = col > 0 || (mbCol > 0 && mbState.has(mbIndex - 1) && sliceOf[mbIndex - 1] === sliceOf[mbIndex])
  const bMbAvail = row > 0 || (mbIndex >= mbW && mbState.has(mbIndex - mbW) && sliceOf[mbIndex - mbW] === sliceOf[mbIndex])
  const a = aMbAvail && bMbAvail ? modeContributionA(raster, mbIndex, mbW, mbState) : null
  const b = aMbAvail && bMbAvail ? modeContributionB(raster, mbIndex, mbW, mbState) : null
  const pred = a !== null && b !== null ? Math.min(a, b) : 2
  const mode = rem < 0 ? pred : rem < pred ? rem : rem + 1
  return { rem, a, b, pred, mode }
}

function derive8x8Mode(
  rem: number,
  b8: number,
  mbIndex: number,
  mbW: number,
  mbState: Map<number, MbState>,
  sliceOf: Int32Array,
): AvcModeDerivationCapture {
  // A: the 8x8 to the left (crossing the MB border for column 0).
  const col = b8 % 2
  const leftB8 = col > 0 ? b8 - 1 : b8 + 1
  const leftMb = col > 0 ? mbIndex : mbIndex - 1
  // B: the 8x8 above (crossing for row 0).
  const row = Math.floor(b8 / 2)
  const topB8 = row > 0 ? b8 - 2 : b8 + 2
  const topMb = row > 0 ? mbIndex : mbIndex - mbW
  // Cross-slice neighbours are unavailable (see derive4x4Mode).
  const aAvail = col > 0 || (mbIndex % mbW > 0 && mbState.has(leftMb) && sliceOf[leftMb] === sliceOf[mbIndex])
  const bAvail = row > 0 || (mbIndex >= mbW && mbState.has(topMb) && sliceOf[topMb] === sliceOf[mbIndex])
  // The neighbor's block mode regardless of its transform size: an
  //  8×8 neighbor contributes its quadrant mode; a 4×4 neighbor the
  //  4×4 block's own mode — the block ADJACENT to this quadrant's
  //  top-left 4×4 position (the left MB's rightmost column at the
  //  quadrant's top row: raster 8·(b8>>1)+3; the top MB's bottom row
  //  at the quadrant's left column: raster 12+2·(b8&1)).
  const leftContribution = (): number => {
    const s = mbState.get(leftMb)
    if (s?.kind === '8x8') return s.modes8![leftB8]!
    if (s?.kind === '4x4') return s.modes4![8 * (b8 >> 1) + 3]!
    return 2
  }
  const topContribution = (): number => {
    const s = mbState.get(topMb)
    if (s?.kind === '8x8') return s.modes8![topB8]!
    if (s?.kind === '4x4') return s.modes4![12 + 2 * (b8 & 1)]!
    return 2
  }
  const a = aAvail && bAvail ? leftContribution() : null
  const b = aAvail && bAvail ? topContribution() : null
  const pred = a !== null && b !== null ? Math.min(a, b) : 2
  const mode = rem < 0 ? pred : rem < pred ? rem : rem + 1
  return { rem, a, b, pred, mode }
}

// ---------------------------------------------------------------------------
// The prediction modes.
// ---------------------------------------------------------------------------

/** Gather one 4x4 block's neighbor samples (§8.3.1.2): the top row
 *  (x = 0..7 — top-right included, substituted per the spec when
 *  unavailable), the left column, and the corner. */
function gather4x4Neighbors(
  plane: Plane,
  x0: number,
  y0: number,
  mbW: number,
  built: Construction,
): { top: (number | null)[]; left: (number | null)[]; topLeft: number | null } {
  const avail = (gx: number, gy: number): boolean => built.available(mbW, gx, gy, plane.w, plane.h, false)
  const sample = (gx: number, gy: number): number => plane.data[gy * plane.w + gx]!
  const top: (number | null)[] = []
  for (let x = 0; x < 8; x++) {
    const gx = x0 + x
    const gy = y0 - 1
    top.push(gy >= 0 && avail(gx, gy) ? sample(gx, gy) : null)
  }
  // The substitution (8.3.1.2's tail): unavailable top-right samples
  // take p[3,-1] when it is available.
  if (top[4] === null && top[3] !== null) {
    for (let x = 4; x < 8; x++) top[x] = top[3]
  }
  const left: (number | null)[] = []
  for (let y = 0; y < 4; y++) {
    const gx = x0 - 1
    const gy = y0 + y
    left.push(avail(gx, gy) ? sample(gx, gy) : null)
  }
  const topLeft = avail(x0 - 1, y0 - 1) ? sample(x0 - 1, y0 - 1) : null
  return { top, left, topLeft }
}

/** The nine Intra_4x4 modes (§8.3.1.2.1..9). */
function predict4x4(plane: Plane, x0: number, y0: number, mode: number, mbW: number, built: Construction): number[] {
  const n = gather4x4Neighbors(plane, x0, y0, mbW, built)
  const pred = new Array<number>(16).fill(128)
  // A sample accessor with the DC fallback for unavailable edges
  // (only DC is legal with unavailable samples; the directional
  // modes' "shall be used only when available" means encoders never
  // emit them otherwise — the fallback keeps us total).
  const t = (x: number, y: number): number => {
    if (y === -1) return x >= 0 ? n.top[x] ?? 128 : n.topLeft ?? n.top[0] ?? 128
    return x >= 0 ? 128 : n.left[y] ?? 128
  }
  if (mode === 0) {
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) pred[y * 4 + x] = t(x, -1)
  } else if (mode === 1) {
    for (let y = 0; y < 4; y++) for (let x = 0; x < 4; x++) pred[y * 4 + x] = t(-1, y)
  } else if (mode === 2) {
    const topOk = [0, 1, 2, 3].every((x) => n.top[x] !== null)
    const leftOk = [0, 1, 2, 3].every((y) => n.left[y] !== null)
    let v: number
    if (topOk && leftOk) {
      v = (n.top[0]! + n.top[1]! + n.top[2]! + n.top[3]! + n.left[0]! + n.left[1]! + n.left[2]! + n.left[3]! + 4) >> 3
    } else if (leftOk) {
      v = (n.left[0]! + n.left[1]! + n.left[2]! + n.left[3]! + 2) >> 2
    } else if (topOk) {
      v = (n.top[0]! + n.top[1]! + n.top[2]! + n.top[3]! + 2) >> 2
    } else {
      v = 128
    }
    pred.fill(v)
  } else if (mode === 3) {
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        pred[y * 4 + x] =
          x === 3 && y === 3
            ? (t(6, -1) + 3 * t(7, -1) + 2) >> 2
            : (t(x + y, -1) + 2 * t(x + y + 1, -1) + t(x + y + 2, -1) + 2) >> 2
      }
    }
  } else if (mode === 4) {
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        pred[y * 4 + x] =
          x > y
            ? (t(x - y - 2, -1) + 2 * t(x - y - 1, -1) + t(x - y, -1) + 2) >> 2
            : x < y
              ? (t(-1, y - x - 2) + 2 * t(-1, y - x - 1) + t(-1, y - x) + 2) >> 2
              : (t(0, -1) + 2 * t(-1, -1) + t(-1, 0) + 2) >> 2
      }
    }
  } else if (mode === 5) {
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        const z = 2 * x - y
        pred[y * 4 + x] =
          z === 0 || z === 2 || z === 4 || z === 6
            ? (t(x - (y >> 1) - 1, -1) + t(x - (y >> 1), -1) + 1) >> 1
            : z === 1 || z === 3 || z === 5
              ? (t(x - (y >> 1) - 2, -1) + 2 * t(x - (y >> 1) - 1, -1) + t(x - (y >> 1), -1) + 2) >> 2
              : z === -1
                ? (t(-1, 0) + 2 * t(-1, -1) + t(0, -1) + 2) >> 2
                : (t(-1, y - 1) + 2 * t(-1, y - 2) + t(-1, y - 3) + 2) >> 2
      }
    }
  } else if (mode === 6) {
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        const z = 2 * y - x
        pred[y * 4 + x] =
          z === 0 || z === 2 || z === 4 || z === 6
            ? (t(-1, y - (x >> 1) - 1) + t(-1, y - (x >> 1)) + 1) >> 1
            : z === 1 || z === 3 || z === 5
              ? (t(-1, y - (x >> 1) - 2) + 2 * t(-1, y - (x >> 1) - 1) + t(-1, y - (x >> 1)) + 2) >> 2
              : z === -1
                ? (t(-1, 0) + 2 * t(-1, -1) + t(0, -1) + 2) >> 2
                : (t(x - 1, -1) + 2 * t(x - 2, -1) + t(x - 3, -1) + 2) >> 2
      }
    }
  } else if (mode === 7) {
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        pred[y * 4 + x] =
          y === 0 || y === 2
            ? (t(x + (y >> 1), -1) + t(x + (y >> 1) + 1, -1) + 1) >> 1
            : (t(x + (y >> 1), -1) + 2 * t(x + (y >> 1) + 1, -1) + t(x + (y >> 1) + 2, -1) + 2) >> 2
      }
    }
  } else {
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        const z = x + 2 * y
        pred[y * 4 + x] =
          z === 0 || z === 2 || z === 4
            ? (t(-1, y + (x >> 1)) + t(-1, y + (x >> 1) + 1) + 1) >> 1
            : z === 1 || z === 3
              ? (t(-1, y + (x >> 1)) + 2 * t(-1, y + (x >> 1) + 1) + t(-1, y + (x >> 1) + 2) + 2) >> 2
              : z === 5
                ? (t(-1, 2) + 3 * t(-1, 3) + 2) >> 2
                : t(-1, 3)
      }
    }
  }
  return pred
}

/** The four Intra_16x16 modes (§8.3.3) — the boundary is used raw
 *  (no smoothing; JM confirms). */
function predict16x16(plane: Plane, x0: number, y0: number, mode: number, mbW: number, built: Construction): number[] {
  const avail = (gx: number, gy: number): boolean => built.available(mbW, gx, gy, plane.w, plane.h, false)
  const sample = (gx: number, gy: number): number => plane.data[gy * plane.w + gx]!
  const topAvail = Array.from({ length: 16 }, (_, x) => avail(x0 + x, y0 - 1))
  const leftAvail = Array.from({ length: 16 }, (_, y) => avail(x0 - 1, y0 + y))
  const top = (x: number): number => sample(x0 + x, y0 - 1)
  const left = (y: number): number => sample(x0 - 1, y0 + y)
  const pred = new Array<number>(256).fill(128)
  const topOk = topAvail.every(Boolean)
  const leftOk = leftAvail.every(Boolean)

  if (mode === 0) {
    for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) pred[y * 16 + x] = top(x)
  } else if (mode === 1) {
    for (let y = 0; y < 16; y++) for (let x = 0; x < 16; x++) pred[y * 16 + x] = left(y)
  } else if (mode === 2) {
    let v: number
    if (topOk && leftOk) {
      let sum = 0
      for (let i = 0; i < 16; i++) sum += top(i) + left(i)
      v = (sum + 16) >> 5
    } else if (leftOk) {
      let sum = 0
      for (let i = 0; i < 16; i++) sum += left(i)
      v = (sum + 8) >> 4
    } else if (topOk) {
      let sum = 0
      for (let i = 0; i < 16; i++) sum += top(i)
      v = (sum + 8) >> 4
    } else {
      v = 128
    }
    pred.fill(v)
  } else {
    const pv = (x: number, y: number): number => (y === -1 ? top(x) : left(y))
    let h = 0
    for (let i = 0; i < 8; i++) h += (i + 1) * (pv(8 + i, -1) - pv(6 - i, -1))
    let v = 0
    for (let i = 0; i < 8; i++) v += (i + 1) * (pv(-1, 8 + i) - pv(-1, 6 - i))
    const a = 16 * (pv(-1, 15) + pv(15, -1))
    const b = (5 * h + 32) >> 6
    const c = (5 * v + 32) >> 6
    for (let y = 0; y < 16; y++) {
      for (let x = 0; x < 16; x++) {
        pred[y * 16 + x] = clip255((a + b * (x - 7) + c * (y - 7) + 16) >> 5)
      }
    }
  }
  return pred
}

/** The four chroma modes (§8.3.4) over the MB's 8x8. The DC mode
 *  is PER 4x4 BLOCK (§8.3.4.1): each block averages its own four
 *  top and four left samples — not the whole 8-wide edges. */
function predictChroma(plane: Plane, mbCol: number, mbRow: number, mode: number, mbW: number, built: Construction): number[] {
  const x0 = mbCol * 8
  const y0 = mbRow * 8
  const avail = (gx: number, gy: number): boolean => built.available(mbW, gx, gy, plane.w, plane.h, true)
  const sample = (gx: number, gy: number): number => plane.data[gy * plane.w + gx]!
  const top = (x: number): number => sample(x0 + x, y0 - 1)
  const left = (y: number): number => sample(x0 - 1, y0 + y)
  const pred = new Array<number>(64).fill(128)
  if (mode === 1) {
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) pred[y * 8 + x] = left(y)
  } else if (mode === 2) {
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) pred[y * 8 + x] = top(x)
  } else if (mode === 3) {
    const topOk = Array.from({ length: 8 }, (_, x) => avail(x0 + x, y0 - 1)).every(Boolean)
    const leftOk = Array.from({ length: 8 }, (_, y) => avail(x0 - 1, y0 + y)).every(Boolean)
    const pv = (x: number, y: number): number => (y === -1 ? top(x) : left(y))
    // The chroma plane's sums match the luma shape, but the slopes
    // scale differently: b,c = (17·H + 16) >> 5 (JM's constants for
    // the 8-wide plane — the 5/>>6 pair is the 16-wide luma one).
    let h = 0
    for (let i = 0; i < 4; i++) h += (i + 1) * (pv(4 + i, -1) - pv(2 - i, -1))
    let v = 0
    for (let i = 0; i < 4; i++) v += (i + 1) * (pv(-1, 4 + i) - pv(-1, 2 - i))
    const a = 16 * (pv(-1, 7) + pv(7, -1))
    const b = (17 * h + 16) >> 5
    const c = (17 * v + 16) >> 5
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        pred[y * 8 + x] = clip255((a + b * (x - 3) + c * (y - 3) + 16) >> 5)
      }
    }
    void topOk
    void leftOk
  } else {
    // DC, per 4x4 block (8-132..8-135) — and POSITION-DEPENDENT:
    // the diagonal blocks ((0,0) and (1,1)) average both edges with
    // the usual fallbacks; (1,0) prefers its top; (0,1) its left.
    const blockPred = (bi: number, bj: number): number => {
      const topOk = Array.from({ length: 4 }, (_, i) => avail(x0 + bi * 4 + i, y0 - 1)).every(Boolean)
      const leftOk = Array.from({ length: 4 }, (_, i) => avail(x0 - 1, y0 + bj * 4 + i)).every(Boolean)
      const topSum = (): number => {
        let sum = 0
        for (let i = 0; i < 4; i++) sum += top(bi * 4 + i)
        return sum
      }
      const leftSum = (): number => {
        let sum = 0
        for (let i = 0; i < 4; i++) sum += left(bj * 4 + i)
        return sum
      }
      const diagonal = (bi === 0 && bj === 0) || (bi > 0 && bj > 0)
      if (diagonal) {
        if (topOk && leftOk) return (topSum() + leftSum() + 4) >> 3
        if (leftOk) return (leftSum() + 2) >> 2
        if (topOk) return (topSum() + 2) >> 2
        return 128
      }
      // The off-diagonal blocks: their own edge first.
      const own = bi > 0 ? topOk : leftOk
      const other = bi > 0 ? leftOk : topOk
      if (own) return ((bi > 0 ? topSum() : leftSum()) + 2) >> 2
      if (other) return ((bi > 0 ? leftSum() : topSum()) + 2) >> 2
      return 128
    }
    for (let bj = 0; bj < 2; bj++) {
      for (let bi = 0; bi < 2; bi++) {
        const v = blockPred(bi, bj)
        for (let y = 0; y < 4; y++) {
          for (let x = 0; x < 4; x++) pred[(bj * 4 + y) * 8 + bi * 4 + x] = v
        }
      }
    }
  }
  return pred
}

/** The Intra_8x8 modes (§8.3.2.2) with the reference sample
 *  filtering (§8.3.2.2.1, 8-78..8-91): the vertical mode filters only
 *  the top edge, horizontal only the left, the diagonals both, DC
 *  neither. */
function predict8x8(plane: Plane, x0: number, y0: number, mode: number, mbW: number, built: Construction): number[] {
  const avail = (gx: number, gy: number): boolean => built.available(mbW, gx, gy, plane.w, plane.h, false)
  const sample = (gx: number, gy: number): number => plane.data[gy * plane.w + gx]!
  // The 16 top samples, 8 left, and the corner.
  const topRaw: (number | null)[] = []
  for (let x = 0; x < 16; x++) {
    const gx = x0 + x
    const gy = y0 - 1
    topRaw.push(gy >= 0 && avail(gx, gy) ? sample(gx, gy) : null)
  }
  const leftRaw: (number | null)[] = []
  for (let y = -1; y < 8; y++) {
    const gx = x0 - 1
    const gy = y0 + y
    leftRaw.push(gx >= 0 && gy >= 0 && avail(gx, gy) ? sample(gx, gy) : null)
  }
  const topAvail = topRaw.slice(0, 8).every((v) => v !== null)
  const leftAvail = leftRaw.slice(1).every((v) => v !== null)
  const cornerAvail = leftRaw[0] !== null

  // The up-right samples: when the block up-right isn't decoded yet
  // (or runs off the picture), JM's intra8x8 modes REPLICATE the last
  // top sample into them (memset(&PredPel[9], PredPel[8], 8)) — they
  // do NOT fall back to 128.
  const lastTop = [...topRaw.slice(0, 8)].reverse().find((v) => v !== null) ?? 128
  for (let x = 8; x < 16; x++) if (topRaw[x] === null) topRaw[x] = lastTop

  // The filtering, per the corner rules.
  const top = topRaw.slice() as (number | null)[]
  const left = leftRaw.slice() as (number | null)[]
  if (topAvail) {
    const filtered = new Array<number>(16)
    // (8-78): the corner p[-1,-1] weights the first top sample.
    filtered[0] = cornerAvail
      ? (leftRaw[0]! + 2 * topRaw[0]! + topRaw[1]! + 2) >> 2
      : (3 * topRaw[0]! + topRaw[1]! + 2) >> 2
    for (let x = 1; x < 15; x++) {
      filtered[x] = (topRaw[x - 1]! + 2 * topRaw[x]! + topRaw[x + 1]! + 2) >> 2
    }
    filtered[15] = (topRaw[14]! + 3 * topRaw[15]! + 2) >> 2
    for (let x = 0; x < 16; x++) top[x] = filtered[x]
  }
  if (leftAvail) {
    const filtered = new Array<number>(8)
    filtered[0] = cornerAvail
      ? (leftRaw[0]! + 2 * leftRaw[1]! + leftRaw[2]! + 2) >> 2
      : (3 * leftRaw[1]! + leftRaw[2]! + 2) >> 2
    for (let y = 1; y < 7; y++) {
      filtered[y] = (leftRaw[y]! + 2 * leftRaw[y + 1]! + leftRaw[y + 2]! + 2) >> 2
    }
    filtered[7] = (leftRaw[7]! + 3 * leftRaw[8]! + 2) >> 2
    for (let y = 0; y < 8; y++) left[y + 1] = filtered[y]
  }

  const t = (x: number, y: number): number => {
    if (y === -1) return x >= 0 && x < 16 ? top[x] ?? 128 : cornerF
    return x === -1 ? (y >= 0 ? left[y + 1] ?? 128 : cornerF) : 128
  }
  // The FILTERED corner (JM's LoopArray[0]) — the diagonal modes'
  // corner-mix formulas read it, not the raw corner. From the RAW
  // Q (left[0]), Z (corner), A (top[0]).
  const cornerF = (() => {
    if (!cornerAvail) return 128
    const Z = leftRaw[0]!, Q = leftRaw[1]!, A = topRaw[0]!
    if (topAvail && leftAvail) return (Q + 2 * Z + A + 2) >> 2
    if (topAvail) return (3 * Z + A + 2) >> 2
    if (leftAvail) return (3 * Z + Q + 2) >> 2
    return Z
  })()
  // Raw accessors were WRONG: JM's vert_pred calls the "Hor" filter
  // (which filters the TOP) and hor_pred the "Ver" filter (which
  // filters the LEFT) — both modes predict from the FILTERED side.
  const pred = new Array<number>(64).fill(128)
  if (mode === 0) {
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) pred[y * 8 + x] = t(x, -1)
  } else if (mode === 1) {
    for (let y = 0; y < 8; y++) for (let x = 0; x < 8; x++) pred[y * 8 + x] = t(-1, y)
  } else if (mode === 2) {
    // §8.3.2.2's DC: the mean of the AVAILABLE sides only — an
    // unavailable side contributes NOTHING (not the t() accessor's
    // 128 fallback). The availability is the FIRST 8 samples of each
    // side (the DC's own reach) — NOT the 15-sample diagonal span
    // the `topAvail`/`leftAvail` flags cover (a right-edge block's
    // diagonal reach runs off the picture while its DC top row
    // exists).
    // topRaw[0] is the first top sample (the corner lives in
    // leftRaw[0]); leftRaw[1..8] are the left samples.
    const top8 = topRaw.slice(0, 8).every((v) => v !== null)
    const left8 = leftRaw.slice(1, 9).every((v) => v !== null)
    if (top8 && left8) {
      let sum = 0
      for (let i = 0; i < 8; i++) sum += t(i, -1) + t(-1, i)
      pred.fill((sum + 8) >> 4)
    } else if (top8) {
      let sum = 0
      for (let i = 0; i < 8; i++) sum += t(i, -1)
      pred.fill((sum + 4) >> 3)
    } else if (left8) {
      let sum = 0
      for (let i = 0; i < 8; i++) sum += t(-1, i)
      pred.fill((sum + 4) >> 3)
    }
  } else if (mode === 3) {
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        pred[y * 8 + x] =
          x === 7 && y === 7
            ? (t(14, -1) + 3 * t(15, -1) + 2) >> 2
            : (t(x + y, -1) + 2 * t(x + y + 1, -1) + t(x + y + 2, -1) + 2) >> 2
      }
    }
  } else if (mode === 4) {
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        pred[y * 8 + x] =
          x > y
            ? (t(x - y - 2, -1) + 2 * t(x - y - 1, -1) + t(x - y, -1) + 2) >> 2
            : x < y
              ? (t(-1, y - x - 2) + 2 * t(-1, y - x - 1) + t(-1, y - x) + 2) >> 2
              : (t(0, -1) + 2 * cornerF + t(-1, 0) + 2) >> 2
      }
    }
  } else if (mode === 5 || mode === 6 || mode === 7 || mode === 8) {
    for (let y = 0; y < 8; y++) {
      for (let x = 0; x < 8; x++) {
        if (mode === 5) {
          const z = 2 * x - y
          pred[y * 8 + x] =
            z >= 0 && z % 2 === 0
              ? (t(x - (y >> 1) - 1, -1) + t(x - (y >> 1), -1) + 1) >> 1
              : z >= 0 && z % 2 === 1
                ? (t(x - (y >> 1) - 2, -1) + 2 * t(x - (y >> 1) - 1, -1) + t(x - (y >> 1), -1) + 2) >> 2
                : z === -1
                  ? (t(-1, 0) + 2 * cornerF + t(0, -1) + 2) >> 2
                  // The deep-left [1,2,1]: its fl index shifts DOWN the
                  // left column as x grows — m = y − 2x − 3 (JM's
                  // vert_right PredArray walk), with fl[−1] = the corner.
                  : (t(-1, y - 2 * x - 3) + 2 * t(-1, y - 2 * x - 2) + t(-1, y - 2 * x - 1) + 2) >> 2
        } else if (mode === 6) {
          const z = 2 * y - x
          pred[y * 8 + x] =
            z >= 0 && z % 2 === 0
              ? (t(-1, y - (x >> 1) - 1) + t(-1, y - (x >> 1)) + 1) >> 1
              : z >= 0 && z % 2 === 1
                ? (t(-1, y - (x >> 1) - 2) + 2 * t(-1, y - (x >> 1) - 1) + t(-1, y - (x >> 1)) + 2) >> 2
                : z === -1
                  ? (t(-1, 0) + 2 * cornerF + t(0, -1) + 2) >> 2
                  // The far-top [1,2,1]: its top index shifts right as y
                  // grows — m = x − 2y − 3 (JM's hor_down PredArray walk),
                  // with top[−1] = the corner.
                  : (t(x - 2 * y - 3, -1) + 2 * t(x - 2 * y - 2, -1) + t(x - 2 * y - 1, -1) + 2) >> 2
        } else if (mode === 7) {
          pred[y * 8 + x] =
            y % 2 === 0
              ? (t(x + (y >> 1), -1) + t(x + (y >> 1) + 1, -1) + 1) >> 1
              : (t(x + (y >> 1), -1) + 2 * t(x + (y >> 1) + 1, -1) + t(x + (y >> 1) + 2, -1) + 2) >> 2
        } else {
          // Horizontal-up (§8.3.2.2.9): pred[x][y] = PredArray[2y + x]
          // over the filtered lefts — the array's tail: [12] = (W+X+1)>>1,
          // [13] = the (W + 3X + 2) >> 2 boundary, [14..] = X replicated.
          const z = x + 2 * y
          pred[y * 8 + x] =
            z === 13
              ? (t(-1, 6) + 3 * t(-1, 7) + 2) >> 2
              : z > 13
                ? t(-1, 7)
                : z % 2 === 0
                  ? (t(-1, y + (x >> 1)) + t(-1, y + (x >> 1) + 1) + 1) >> 1
                  : (t(-1, y + (x >> 1)) + 2 * t(-1, y + (x >> 1) + 1) + t(-1, y + (x >> 1) + 2) + 2) >> 2
        }
      }
    }
  }
  return pred
}
