/** AV1 loop restoration (decoder chunk).
 *
 *  Unit syntax is parsed from the tile stream at superblock starts
 *  (libaom's loop_restoration_read_sb_coeffs) and the self-guided
 *  projection and Wiener filters are applied after CDEF, including
 *  switchable per-unit choices. */
import { av1OneByX, av1SgrParams, av1XByXplus1 } from './tables'
import type { Av1FrameHeader } from './frame-header'
import type { Av1Plane } from './intra-predict'
import { av1ReadSymbol, type Av1SymbolSink, type Cdf } from './decoder-cdf'


const SGRPROJ_PARAMS_BITS = 4
const SGRPROJ_PRJ_BITS = 7
const SGRPROJ_RST_BITS = 4
const SGRPROJ_SGR_BITS = 8
const SGRPROJ_SGR = 1 << SGRPROJ_SGR_BITS
const SGRPROJ_MTABLE_BITS = 20
const SGRPROJ_RECIP_BITS = 12
const SGRPROJ_PRJ_MIN0 = (-(1 << SGRPROJ_PRJ_BITS) * 3) / 4
const SGRPROJ_PRJ_MAX0 = SGRPROJ_PRJ_MIN0 + (1 << SGRPROJ_PRJ_BITS) - 1
const SGRPROJ_PRJ_MIN1 = -(1 << SGRPROJ_PRJ_BITS) / 4
const SGRPROJ_PRJ_MAX1 = SGRPROJ_PRJ_MIN1 + (1 << SGRPROJ_PRJ_BITS) - 1
const SGRPROJ_PRJ_SUBEXP_K = 4
const SGRPROJ_BORDER = 3

const WIENER_HALFWIN = 3
const WIENER_FILT_TAP0_MIDV = 3
const WIENER_FILT_TAP1_MIDV = -7
const WIENER_FILT_TAP2_MIDV = 15
const WIENER_FILT_TAP0_MINV = WIENER_FILT_TAP0_MIDV - (1 << 4) / 2
const WIENER_FILT_TAP1_MINV = WIENER_FILT_TAP1_MIDV - (1 << 5) / 2
const WIENER_FILT_TAP2_MINV = WIENER_FILT_TAP2_MIDV - (1 << 6) / 2
const WIENER_FILT_TAP0_MAXV = WIENER_FILT_TAP0_MIDV - 1 + (1 << 4) / 2
const WIENER_FILT_TAP1_MAXV = WIENER_FILT_TAP1_MIDV - 1 + (1 << 5) / 2
const WIENER_FILT_TAP2_MAXV = WIENER_FILT_TAP2_MIDV - 1 + (1 << 6) / 2

/** libaom's RestorationType enum. */
export const RESTORE_NONE = 0
export const RESTORE_WIENER = 1
export const RESTORE_SGRPROJ = 2

/** The frame-header parser's remapped lr_type values. */
export const LR_TYPE_NONE = 0
export const LR_TYPE_SWITCHABLE = 1
export const LR_TYPE_WIENER = 2
export const LR_TYPE_SGRPROJ = 3

export interface RestorationUnitInfo {
  type: number
  ep: number
  xqd: [number, number]
  wienerV: number[]
  wienerH: number[]
}

export interface RestorationRefs {
  wiener: { v: number[]; h: number[] }[]
  sgr: { xqd: [number, number] }[]
}

export function makeRestorationRefs(): RestorationRefs {
  const wiener = (): { v: number[]; h: number[] } => ({
    v: [3, -7, 15, -2 * (3 - 7 + 15), 15, -7, 3],
    h: [3, -7, 15, -2 * (3 - 7 + 15), 15, -7, 3],
  })
  return {
    wiener: [wiener(), wiener(), wiener()],
    sgr: [
      { xqd: [Math.trunc((SGRPROJ_PRJ_MIN0 + SGRPROJ_PRJ_MAX0) / 2), Math.trunc((SGRPROJ_PRJ_MIN1 + SGRPROJ_PRJ_MAX1) / 2)] },
      { xqd: [Math.trunc((SGRPROJ_PRJ_MIN0 + SGRPROJ_PRJ_MAX0) / 2), Math.trunc((SGRPROJ_PRJ_MIN1 + SGRPROJ_PRJ_MAX1) / 2)] },
      { xqd: [Math.trunc((SGRPROJ_PRJ_MIN0 + SGRPROJ_PRJ_MAX0) / 2), Math.trunc((SGRPROJ_PRJ_MIN1 + SGRPROJ_PRJ_MAX1) / 2)] },
    ],
  }
}

function msb(value: number): number {
  let n = 0
  while (value > 1) { value >>= 1; n++ }
  return n
}

function invRecenterNonneg(r: number, v: number): number {
  if (v > (r << 1)) return v
  if ((v & 1) === 0) return (v >> 1) + r
  return r - ((v + 1) >> 1)
}

function invRecenterFiniteNonneg(n: number, r: number, v: number): number {
  if ((r << 1) <= n) return invRecenterNonneg(r, v)
  return n - 1 - invRecenterNonneg(n - 1 - r, v)
}

function readPrimitiveQUniform(decoder: Av1SymbolSink['decoder'], n: number): number {
  if (n <= 1) return 0
  const l = msb(n) + 1
  const m = (1 << l) - n
  const v = decoder.decodeLiteral(l - 1)
  return v < m ? v : (v << 1) - m + decoder.decodeLiteral(1)
}

function readPrimitiveSubexpfin(decoder: Av1SymbolSink['decoder'], n: number, k: number): number {
  let i = 0
  let mk = 0
  for (;;) {
    const b = i ? k + i - 1 : k
    const a = 1 << b
    if (n <= mk + 3 * a) return readPrimitiveQUniform(decoder, n - mk) + mk
    if (decoder.decodeLiteral(1) === 0) return decoder.decodeLiteral(b) + mk
    i++
    mk += a
  }
}

function readRefSubexpfin(
  decoder: Av1SymbolSink['decoder'],
  n: number,
  k: number,
  ref: number,
): number {
  return invRecenterFiniteNonneg(n, ref, readPrimitiveSubexpfin(decoder, n, k))
}

function readWiener(
  sink: Av1SymbolSink,
  plane: number,
  ref: { v: number[]; h: number[] },
): { v: number[]; h: number[] } {
  const decoder = sink.decoder
  const win = plane > 0 ? 5 : 7
  const v = new Array<number>(7).fill(0)
  const h = new Array<number>(7).fill(0)
  if (win === 7) {
    v[0] = v[6] = readRefSubexpfin(decoder, WIENER_FILT_TAP0_MAXV - WIENER_FILT_TAP0_MINV + 1, 1, ref.v[0]! - WIENER_FILT_TAP0_MINV) + WIENER_FILT_TAP0_MINV
  }
  v[1] = v[5] = readRefSubexpfin(decoder, WIENER_FILT_TAP1_MAXV - WIENER_FILT_TAP1_MINV + 1, 2, ref.v[1]! - WIENER_FILT_TAP1_MINV) + WIENER_FILT_TAP1_MINV
  v[2] = v[4] = readRefSubexpfin(decoder, WIENER_FILT_TAP2_MAXV - WIENER_FILT_TAP2_MINV + 1, 3, ref.v[2]! - WIENER_FILT_TAP2_MINV) + WIENER_FILT_TAP2_MINV
  v[WIENER_HALFWIN] = -2 * (v[0]! + v[1]! + v[2]!)
  if (win === 7) {
    h[0] = h[6] = readRefSubexpfin(decoder, WIENER_FILT_TAP0_MAXV - WIENER_FILT_TAP0_MINV + 1, 1, ref.h[0]! - WIENER_FILT_TAP0_MINV) + WIENER_FILT_TAP0_MINV
  }
  h[1] = h[5] = readRefSubexpfin(decoder, WIENER_FILT_TAP1_MAXV - WIENER_FILT_TAP1_MINV + 1, 2, ref.h[1]! - WIENER_FILT_TAP1_MINV) + WIENER_FILT_TAP1_MINV
  h[2] = h[4] = readRefSubexpfin(decoder, WIENER_FILT_TAP2_MAXV - WIENER_FILT_TAP2_MINV + 1, 3, ref.h[2]! - WIENER_FILT_TAP2_MINV) + WIENER_FILT_TAP2_MINV
  h[WIENER_HALFWIN] = -2 * (h[0]! + h[1]! + h[2]!)
  const out = { v, h }
  ref.v = v.slice()
  ref.h = h.slice()
  return out
}

function readSgrproj(
  sink: Av1SymbolSink,
  ref: { xqd: [number, number] },
): { ep: number; xqd: [number, number] } {
  const decoder = sink.decoder
  const ep = decoder.decodeLiteral(SGRPROJ_PARAMS_BITS)
  const params = av1SgrParams[ep]!
  const r0 = params[0]![0]!
  const r1 = params[0]![1]!
  let xqd: [number, number]
  if (r0 === 0) {
    xqd = [0, readRefSubexpfin(decoder, SGRPROJ_PRJ_MAX1 - SGRPROJ_PRJ_MIN1 + 1, SGRPROJ_PRJ_SUBEXP_K, ref.xqd[1] - SGRPROJ_PRJ_MIN1) + SGRPROJ_PRJ_MIN1]
  } else if (r1 === 0) {
    const x0 = readRefSubexpfin(decoder, SGRPROJ_PRJ_MAX0 - SGRPROJ_PRJ_MIN0 + 1, SGRPROJ_PRJ_SUBEXP_K, ref.xqd[0] - SGRPROJ_PRJ_MIN0) + SGRPROJ_PRJ_MIN0
    xqd = [x0, clamp((1 << SGRPROJ_PRJ_BITS) - x0, SGRPROJ_PRJ_MIN1, SGRPROJ_PRJ_MAX1)]
  } else {
    xqd = [
      readRefSubexpfin(decoder, SGRPROJ_PRJ_MAX0 - SGRPROJ_PRJ_MIN0 + 1, SGRPROJ_PRJ_SUBEXP_K, ref.xqd[0] - SGRPROJ_PRJ_MIN0) + SGRPROJ_PRJ_MIN0,
      readRefSubexpfin(decoder, SGRPROJ_PRJ_MAX1 - SGRPROJ_PRJ_MIN1 + 1, SGRPROJ_PRJ_SUBEXP_K, ref.xqd[1] - SGRPROJ_PRJ_MIN1) + SGRPROJ_PRJ_MIN1,
    ]
  }
  ref.xqd = [xqd[0], xqd[1]]
  return { ep, xqd }
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v)

/** Read one restoration unit's syntax for a frame whose remapped
 *  lr_type is switchable/wiener/sgrproj. Returns the libaom unit type
 *  (0=none, 1=wiener, 2=sgrproj) and its parameters. */
export function readRestorationUnit(
  sink: Av1SymbolSink,
  cdf: { switchableRestore: Cdf; wienerRestore: Cdf; sgrprojRestore: Cdf },
  frameType: number,
  plane: number,
  refs: RestorationRefs,
): RestorationUnitInfo {
  let type = RESTORE_NONE
  if (frameType === LR_TYPE_SWITCHABLE) {
    type = av1ReadSymbol(sink, cdf.switchableRestore, 3, 'restore_type', 0)
  } else if (frameType === LR_TYPE_WIENER) {
    type = av1ReadSymbol(sink, cdf.wienerRestore, 2, 'restore_type', 0) === 1 ? RESTORE_WIENER : RESTORE_NONE
  } else if (frameType === LR_TYPE_SGRPROJ) {
    type = av1ReadSymbol(sink, cdf.sgrprojRestore, 2, 'restore_type', 0) === 1 ? RESTORE_SGRPROJ : RESTORE_NONE
  }
  const info: RestorationUnitInfo = { type, ep: 0, xqd: [0, 0], wienerV: [], wienerH: [] }
  if (type === RESTORE_WIENER) {
    const wiener = readWiener(sink, plane, refs.wiener[plane]!)
    info.wienerV = wiener.v
    info.wienerH = wiener.h
  } else if (type === RESTORE_SGRPROJ) {
    const sgr = readSgrproj(sink, refs.sgr[plane]!)
    info.ep = sgr.ep
    info.xqd = sgr.xqd
  }
  return info
}

function boxsum(
  src: Int32Array,
  width: number,
  height: number,
  srcStride: number,
  radius: number,
  sqr: boolean,
  dst: Int32Array,
  dstStride: number,
): void {
  // libaom's boxsum is a truncated sliding sum: at the top/left the
  // window starts at 0, at the bottom/right it ends at the last row.
  // Prefix sums reproduce that exactly (the C code special-cases the
  // first/last partial windows the same way).
  const prefix = new Int32Array(Math.max(width, height) + 1)
  for (let j = 0; j < width; j++) {
    prefix[0] = 0
    for (let i = 0; i < height; i++) {
      const v = src[i * srcStride + j]!
      prefix[i + 1] = prefix[i]! + (sqr ? v * v : v)
    }
    for (let i = 0; i < height; i++) {
      const lo = Math.max(0, i - radius)
      const hi = Math.min(height - 1, i + radius)
      dst[i * dstStride + j] = prefix[hi + 1]! - prefix[lo]!
    }
  }
  for (let i = 0; i < height; i++) {
    const row = i * dstStride
    prefix[0] = 0
    for (let j = 0; j < width; j++) prefix[j + 1] = prefix[j]! + dst[row + j]!
    for (let j = 0; j < width; j++) {
      const lo = Math.max(0, j - radius)
      const hi = Math.min(width - 1, j + radius)
      dst[row + j] = prefix[hi + 1]! - prefix[lo]!
    }
  }
}

function roundPowerOfTwo(value: number, bits: number): number {
  if (bits <= 0) return value
  return (value + (1 << (bits - 1))) >> bits
}

function calculateIntermediate(
  dgd: Int32Array,
  width: number,
  height: number,
  ep: number,
  radiusIndex: number,
  pass: number,
): { a: Int32Array; b: Int32Array; stride: number } {
  const params = av1SgrParams[ep]!
  const r = params[0]![radiusIndex]!
  const widthExt = width + 2 * SGRPROJ_BORDER
  const heightExt = height + 2 * SGRPROJ_BORDER
  const stride = ((widthExt + 3) & ~3) + 16
  const a = new Int32Array(stride * (heightExt + 4))
  const b = new Int32Array(stride * (heightExt + 4))
  // dgd is the unit top-left with a 3-pixel border; the box sums cover
  // the extended width/height starting at that border's top-left.
  boxsum(dgd, widthExt, heightExt, width + 2 * SGRPROJ_BORDER, r, false, b, stride)
  boxsum(dgd, widthExt, heightExt, width + 2 * SGRPROJ_BORDER, r, true, a, stride)
  const step = pass === 0 ? 1 : 2
  const s = params[1]![radiusIndex]!
  const n = (2 * r + 1) * (2 * r + 1)
  for (let i = -1; i < height + 1; i += step) {
    for (let j = -1; j < width + 1; j++) {
      const k = (i + SGRPROJ_BORDER) * stride + j + SGRPROJ_BORDER
      const av = roundPowerOfTwo(a[k]!, 0)
      const bv = roundPowerOfTwo(b[k]!, 0)
      const p = av * n < bv * bv ? 0 : av * n - bv * bv
      // libaom computes p * s as uint32_t and shifts it LOGICALLY. A
      // signed 32-bit shift here turns the rare high-variance products
      // (>= 2^31) into a negative table index and corrupts the unit.
      const z = (((p * s) >>> 0) + (1 << (SGRPROJ_MTABLE_BITS - 1))) >>> SGRPROJ_MTABLE_BITS
      a[k] = av1XByXplus1[Math.min(z, 255)]!
      b[k] = roundPowerOfTwo((SGRPROJ_SGR - a[k]!) * b[k]! * av1OneByX[n - 1]!, SGRPROJ_RECIP_BITS)
    }
  }
  return { a, b, stride }
}

function selfguidedFilter(
  dgd: Int32Array,
  width: number,
  height: number,
  ep: number,
  radiusIndex: number,
  out: Int32Array,
): void {
  const params = av1SgrParams[ep]!
  const r = params[0]![radiusIndex]!
  if (r === 0) return
  if (r === 2) {
    const { a, b, stride } = calculateIntermediate(dgd, width, height, ep, radiusIndex, 1)
    for (let i = 0; i < height; i++) {
      for (let j = 0; j < width; j++) {
        const k = (i + SGRPROJ_BORDER) * stride + j + SGRPROJ_BORDER
        const l = i * width + j
        if ((i & 1) === 0) {
          const nb = 5
          const av = (a[k - stride]! + a[k + stride]!) * 6 +
            (a[k - 1 - stride]! + a[k - 1 + stride]! + a[k + 1 - stride]! + a[k + 1 + stride]!) * 5
          const bv = (b[k - stride]! + b[k + stride]!) * 6 +
            (b[k - 1 - stride]! + b[k - 1 + stride]! + b[k + 1 - stride]! + b[k + 1 + stride]!) * 5
          out[l] = roundPowerOfTwo(av * dgd[(i + SGRPROJ_BORDER) * (width + 2 * SGRPROJ_BORDER) + j + SGRPROJ_BORDER]! + bv,
            SGRPROJ_SGR_BITS + nb - SGRPROJ_RST_BITS)
        } else {
          const nb = 4
          const av = a[k]! * 6 + (a[k - 1]! + a[k + 1]!) * 5
          const bv = b[k]! * 6 + (b[k - 1]! + b[k + 1]!) * 5
          out[l] = roundPowerOfTwo(av * dgd[(i + SGRPROJ_BORDER) * (width + 2 * SGRPROJ_BORDER) + j + SGRPROJ_BORDER]! + bv,
            SGRPROJ_SGR_BITS + nb - SGRPROJ_RST_BITS)
        }
      }
    }
    return
  }
  const { a, b, stride } = calculateIntermediate(dgd, width, height, ep, radiusIndex, 0)
  for (let i = 0; i < height; i++) {
    for (let j = 0; j < width; j++) {
      const k = (i + SGRPROJ_BORDER) * stride + j + SGRPROJ_BORDER
      const l = i * width + j
      const av = (a[k]! + a[k - 1]! + a[k + 1]! + a[k - stride]! + a[k + stride]!) * 4 +
        (a[k - 1 - stride]! + a[k - 1 + stride]! + a[k + 1 - stride]! + a[k + 1 + stride]!) * 3
      const bv = (b[k]! + b[k - 1]! + b[k + 1]! + b[k - stride]! + b[k + stride]!) * 4 +
        (b[k - 1 - stride]! + b[k - 1 + stride]! + b[k + 1 - stride]! + b[k + 1 + stride]!) * 3
      out[l] = roundPowerOfTwo(av * dgd[(i + SGRPROJ_BORDER) * (width + 2 * SGRPROJ_BORDER) + j + SGRPROJ_BORDER]! + bv,
        SGRPROJ_SGR_BITS + 5 - SGRPROJ_RST_BITS)
    }
  }
}


/** Apply the separable 7-tap (luma) / 5-tap (chroma) Wiener filter to one
 *  processing stripe whose 3-pixel border is in `dgd` (stride width + 6).
 *  This is libaom's `av1_wiener_convolve_add_src_c` at 8-bit: the stored
 *  tap arrays are 8-wide InterpKernels with the eighth coefficient zero,
 *  the horizontal pass keeps 11 bits of precision, and the vertical pass
 *  removes the 128-biased rounding offset.
 */
function applyWienerBordered(
  dgd: Int32Array,
  width: number,
  height: number,
  unit: RestorationUnitInfo,
  dst: Uint8Array,
  dstStride: number,
  dstX: number,
  dstY: number,
): void {
  const dgdStride = width + 2 * SGRPROJ_BORDER
  const h = unit.wienerH.concat([0])
  const v = unit.wienerV.concat([0])
  const intermediate = new Int32Array(width * (height + 2 * SGRPROJ_BORDER))
  const round0 = 3
  const round1 = 2 * 7 - round0
  const clampLimit = (1 << (8 + 1 + 7 - round0)) - 1
  for (let y = -SGRPROJ_BORDER; y < height + SGRPROJ_BORDER; y++) {
    const srcRow = (y + SGRPROJ_BORDER) * dgdStride
    const outRow = (y + SGRPROJ_BORDER) * width
    for (let x = 0; x < width; x++) {
      let sum = 0
      // The eighth InterpKernel tap is always zero (the syntax codes a
      // 7-tap filter). Skipping it also avoids reading one pixel past the
      // 3-row/column stripe border assembled by restoreUnit.
      for (let k = 0; k < 7; k++) sum += dgd[srcRow + x + k]! * h[k]!
      const center = dgd[srcRow + x + SGRPROJ_BORDER]!
      sum += (center << 7) + (1 << (8 + 7 - 1))
      intermediate[outRow + x] = clamp(roundPowerOfTwo(sum, round0), 0, clampLimit)
    }
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0
      for (let k = 0; k < 7; k++) sum += intermediate[(y + k) * width + x]! * v[k]!
      const center = intermediate[(y + SGRPROJ_BORDER) * width + x]!
      sum += (center << 7) - (1 << (8 + round1 - 1))
      dst[(dstY + y) * dstStride + dstX + x] = clamp(roundPowerOfTwo(sum, round1), 0, 255)
    }
  }
}

interface RestorationPlaneSource {
  data: Uint8Array
  stride: number
  width: number
  height: number
}

/** Filter one restoration unit exactly as libaom does: stripes aligned to
 *  the 8-pixel unit offset, deblocked context rows at internal stripe
 *  boundaries, and 64-pixel processing units across the unit width. */
function restoreUnit(
  cdef: RestorationPlaneSource,
  deblocked: RestorationPlaneSource,
  dst: Uint8Array,
  dstStride: number,
  hStart: number,
  hEnd: number,
  vStart: number,
  vEnd: number,
  ssX: number,
  ssY: number,
  unit: RestorationUnitInfo,
): void {
  const unitW = hEnd - hStart
  const unitH = vEnd - vStart
  const procUnitW = 64 >> ssX
  const fullStripe = 64 >> ssY
  const runitOffset = 8 >> ssY
  let i = 0
  while (i < unitH) {
    const stripeStart = vStart + i
    const firstStripeInPlane = stripeStart === 0
    const stripeHeight = fullStripe - (firstStripeInPlane ? runitOffset : 0)
    const lastStripeInPlane = stripeStart + stripeHeight >= cdef.height
    const copyAbove = !firstStripeInPlane
    const copyBelow = !lastStripeInPlane
    const frameStripe = Math.floor((stripeStart + runitOffset) / fullStripe)
    const nominal = fullStripe - (frameStripe === 0 ? runitOffset : 0)
    const h = Math.min(nominal, vEnd - stripeStart)
    const aboveY = stripeStart - 2
    const belowY = stripeStart + h
    for (let j = 0; j < unitW; j += procUnitW) {
      const w = Math.min(procUnitW, unitW - j)
      const x0 = hStart + j
      const dgdStride = w + 2 * SGRPROJ_BORDER
      const dgd = new Int32Array(dgdStride * (h + 2 * SGRPROJ_BORDER))
      for (let y = -SGRPROJ_BORDER; y < h + SGRPROJ_BORDER; y++) {
        for (let x = -SGRPROJ_BORDER; x < w + SGRPROJ_BORDER; x++) {
          const sx = clamp(x0 + x, 0, cdef.width - 1)
          let value: number
          if (y < 0 && copyAbove) {
            // The two saved deblocked rows are extended to three by
            // duplicating the top one: rows -3 and -2 use the first,
            // row -1 uses the second.
            const by = aboveY + (y === -1 ? 1 : 0)
            value = deblocked.data[clamp(by, 0, deblocked.height - 1) * deblocked.stride + sx]!
          } else if (y >= h && copyBelow) {
            // The second saved deblocked row is duplicated for the
            // third border row.
            const by = belowY + (y === h ? 0 : 1)
            value = deblocked.data[clamp(by, 0, deblocked.height - 1) * deblocked.stride + sx]!
          } else {
            const sy = clamp(stripeStart + y, 0, cdef.height - 1)
            value = cdef.data[sy * cdef.stride + sx]!
          }
          dgd[(y + SGRPROJ_BORDER) * dgdStride + x + SGRPROJ_BORDER] = value
        }
      }
      if (unit.type === RESTORE_SGRPROJ) {
        applySgrprojBordered(dgd, w, h, unit.ep, unit.xqd, dst, dstStride, x0, stripeStart)
      } else {
        applyWienerBordered(dgd, w, h, unit, dst, dstStride, x0, stripeStart)
      }
    }
    i += h
  }
}

/** Apply SGRPROJ to a procunit whose 3-pixel border is already in
 *  `dgd` (stride = width + 6). Used by the stripe walker and by tests
 *  that compare against libaom's own procunit input. */
export function applySgrprojBordered(
  dgd: Int32Array,
  width: number,
  height: number,
  ep: number,
  xqd: [number, number],
  dst: Uint8Array,
  dstStride: number,
  dstX: number,
  dstY: number,
): void {
  const stride = width + 2 * SGRPROJ_BORDER
  const flt0 = new Int32Array(width * height)
  const flt1 = new Int32Array(width * height)
  const params = av1SgrParams[ep]!
  const r0 = params[0]![0]!
  const r1 = params[0]![1]!
  if (r0 > 0) selfguidedFilter(dgd, width, height, ep, 0, flt0)
  if (r1 > 0) selfguidedFilter(dgd, width, height, ep, 1, flt1)
  const xq: [number, number] = [0, 0]
  if (r0 === 0) {
    xq[0] = 0
    xq[1] = (1 << SGRPROJ_PRJ_BITS) - xqd[1]
  } else if (r1 === 0) {
    xq[0] = xqd[0]
    xq[1] = 0
  } else {
    xq[0] = xqd[0]
    xq[1] = (1 << SGRPROJ_PRJ_BITS) - xq[0] - xqd[1]
  }
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const k = y * width + x
      const u = dgd[(y + SGRPROJ_BORDER) * stride + x + SGRPROJ_BORDER]! << SGRPROJ_RST_BITS
      let v = u << SGRPROJ_PRJ_BITS
      if (r0 > 0) v += xq[0] * (flt0[k]! - u)
      if (r1 > 0) v += xq[1] * (flt1[k]! - u)
      const w = roundPowerOfTwo(v, SGRPROJ_PRJ_BITS + SGRPROJ_RST_BITS)
      dst[(dstY + y) * dstStride + dstX + x] = clamp(w, 0, 255)
    }
  }
}

export interface RestorationFrame {
  header: Av1FrameHeader
  y: Av1Plane
  u: Av1Plane
  v: Av1Plane
  /** Deblocked planes, snapshotted before CDEF for stripe context. */
  deblocked: { y: Av1Plane; u: Av1Plane; v: Av1Plane }
  units: Map<number, RestorationUnitInfo>[]
  subsamplingX: number
  subsamplingY: number
}

function lrCountUnits(unitSize: number, planeSize: number): number {
  return Math.max(Math.floor((planeSize + (unitSize >> 1)) / unitSize), 1)
}

/** Apply parsed restoration units (SGRPROJ only for now) after CDEF. */
export function applyAv1Restoration(frame: RestorationFrame): void {
  for (let plane = 0; plane < 3; plane++) {
    const type = frame.header.restoration.type[plane]!
    if (type === LR_TYPE_NONE) continue
    const planeData = plane === 0 ? frame.y : plane === 1 ? frame.u : frame.v
    const deblockedData = plane === 0 ? frame.deblocked.y : plane === 1 ? frame.deblocked.u : frame.deblocked.v
    const unitSize = frame.header.restoration.unitSize[plane]!
    if (!unitSize) continue
    const ssX = plane === 0 ? 0 : frame.subsamplingX
    const ssY = plane === 0 ? 0 : frame.subsamplingY
    const horz = lrCountUnits(unitSize, planeData.width)
    const extSize = unitSize * 3 / 2
    const unitOffset = 8 >> ssY
    // libaom filters into a separate restoration frame. Writing into
    // the CDEF source would let one processing unit read another
    // unit's already-filtered border.
    const restored = planeData.data.slice()
    let y0 = 0
    let rrow = 0
    while (y0 < planeData.height) {
      const remainingH = planeData.height - y0
      const h = remainingH < extSize ? remainingH : unitSize
      const vStart = Math.max(0, y0 - unitOffset)
      let vEnd = y0 + h
      if (vEnd < planeData.height) vEnd -= unitOffset
      let x0 = 0
      let rcol = 0
      while (x0 < planeData.width) {
        const remainingW = planeData.width - x0
        const w = remainingW < extSize ? remainingW : unitSize
        const unit = frame.units[plane]!.get(rcol + rrow * horz)
        if (unit && unit.type !== RESTORE_NONE) {
          restoreUnit(
            planeData, deblockedData, restored, planeData.stride,
            x0, x0 + w, vStart, vEnd, ssX, ssY, unit,
          )
        }
        x0 += w
        rcol++
      }
      y0 += h
      rrow++
    }
    planeData.data.set(restored)
  }
}
