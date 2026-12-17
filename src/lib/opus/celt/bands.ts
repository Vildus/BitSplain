/**
 * The band layer of CELT (RFC 6716 §4.3.3–4.3.5, libopus bands.c
 * decode path): the per-band shape decode — theta splits, PVQ
 * pulses, folding, tf rearrangements, stereo mid/side — plus
 * anti-collapse and denormalisation.
 *
 * Float-build semantics: all the fixed-point shift macros are
 * identity in the float build, so the ports below use plain
 * arithmetic wherever libopus compiles SHL32/SHR32/PSHR32 away.
 */
import type { DecodeStep } from '../../steps'
import { EcDecoder } from '../ec'
import { eband5ms, eMeans, NB_EBANDS } from './tables'
import {
  algUnquant,
  bits2pulses,
  celtLcgRand,
  getPulses,
  pulses2bits,
  renormaliseVector,
} from './pvq'
import { BITRES, cacheBits50, cacheIndex50, logN400 } from './rate'

const QTHETA_OFFSET = 4
const QTHETA_OFFSET_TWOPHASE = 16

/** FRAC_MUL16 (mathops.h): (16384 + a·b) >> 15. */
function fracMul16(a: number, b: number): number {
  return (16384 + a * b) >> 15
}

/** EC_ILOG: the 1-based position of the highest set bit. */
function ecIlog32(x: number): number {
  let bits = 0
  while (x > 0) {
    bits++
    x = Math.floor(x / 2)
  }
  return bits
}

/** bitexact_cos (bands.c) — a bit-exact cos approximation. */
export function bitexactCos(x: number): number {
  let tmp = (4096 + x * x) >> 13
  if (tmp > 32767) tmp = 32767
  const x2 = tmp
  const res = 32767 - x2 + fracMul16(x2, -7651 + fracMul16(x2, 8277 + fracMul16(-626, x2)))
  return 1 + res
}

/** bitexact_log2tan (bands.c). */
export function bitexactLog2tan(isin: number, icos: number): number {
  const lc = ecIlog32(icos)
  const ls = ecIlog32(isin)
  icos <<= 15 - lc
  isin <<= 15 - ls
  return (
    (ls - lc) * (1 << 11) +
    fracMul16(isin, fracMul16(isin, -2597) + 7932) -
    fracMul16(icos, fracMul16(icos, -2597) + 7932)
  )
}

/** isqrt32: exact integer sqrt (bands.c). */
function isqrt32(x: number): number {
  let res = Math.floor(Math.sqrt(x))
  while (res * res > x) res--
  while ((res + 1) * (res + 1) <= x) res++
  return res
}

/** haar1: the Haar butterfly used for tf changes. */
export function haar1(x: number[], n0: number, stride: number): void {
  const half = n0 >> 1
  const k = 0.70710678
  for (let i = 0; i < stride; i++) {
    for (let j = 0; j < half; j++) {
      const tmp1 = k * x[stride * 2 * j + i]!
      const tmp2 = k * x[stride * (2 * j + 1) + i]!
      x[stride * 2 * j + i] = tmp1 + tmp2
      x[stride * (2 * j + 1) + i] = tmp1 - tmp2
    }
  }
}

/** deinterleave_hadamard's ordery table (bands.c). */
const orderyTable = [
  1, 0,
  3, 0, 2, 1,
  7, 0, 4, 3, 6, 1, 5, 2,
  15, 0, 8, 7, 12, 3, 11, 4, 14, 1, 9, 6, 13, 2, 10, 5,
]

/** deinterleave_hadamard (bands.c). */
function deinterleaveHadamard(x: number[], n0: number, stride: number, hadamard: boolean): void {
  const n = n0 * stride
  const tmp = new Array<number>(n).fill(0)
  if (hadamard) {
    const ordery = orderyTable.slice(stride - 2)
    for (let i = 0; i < stride; i++) {
      for (let j = 0; j < n0; j++) {
        tmp[ordery[i]! * n0 + j] = x[j * stride + i]!
      }
    }
  } else {
    for (let i = 0; i < stride; i++) {
      for (let j = 0; j < n0; j++) {
        tmp[i * n0 + j] = x[j * stride + i]!
      }
    }
  }
  for (let j = 0; j < n; j++) x[j] = tmp[j]!
}

/** interleave_hadamard (bands.c). */
function interleaveHadamard(x: number[], n0: number, stride: number, hadamard: boolean): void {
  const n = n0 * stride
  const tmp = new Array<number>(n).fill(0)
  if (hadamard) {
    const ordery = orderyTable.slice(stride - 2)
    for (let i = 0; i < stride; i++) {
      for (let j = 0; j < n0; j++) {
        tmp[j * stride + i] = x[ordery[i]! * n0 + j]!
      }
    }
  } else {
    for (let i = 0; i < stride; i++) {
      for (let j = 0; j < n0; j++) {
        tmp[j * stride + i] = x[i * n0 + j]!
      }
    }
  }
  for (let j = 0; j < n; j++) x[j] = tmp[j]!
}

/** The mutable per-frame decode context (band_ctx, decode fields). */
export interface BandCtx {
  i: number
  intensity: number
  spread: number
  tfChange: number
  dec: EcDecoder
  remainingBits: number
  seed: number
  bandLabel: string
  /** The channel within the split (0 = mid/left, 1 = side/right). */
  channel: number
}

interface SplitCtx {
  inv: number
  imid: number
  iside: number
  delta: number
  itheta: number
  qalloc: number
}

/** compute_qn (bands.c): the theta resolution. */
function computeQn(n: number, b: number, offset: number, pulseCap: number, stereo: boolean): number {
  const exp2Table8 = [16384, 17866, 19483, 21247, 23170, 25267, 27554, 30048]
  let n2 = 2 * n - 1
  if (stereo && n === 2) n2--
  let qb = Math.floor((b + n2 * offset) / n2)
  qb = Math.min(b - pulseCap - (4 << BITRES), qb)
  qb = Math.min(8 << BITRES, qb)
  if (qb < (1 << BITRES >> 1)) return 1
  let qn = exp2Table8[qb & 7]! >> (14 - (qb >> BITRES))
  qn = ((qn + 1) >> 1) << 1
  return qn
}

/** compute_theta (bands.c), decode side. */
function* computeTheta(
  ctx: BandCtx,
  _x: number[],
  _y: number[] | null,
  n: number,
  bRef: { b: number },
  bFill: number,
  b0Pdf: number,
  lm: number,
  stereo: boolean,
  fillRef: { v: number },
): Generator<DecodeStep, SplitCtx> {
  const dec = ctx.dec
  let inv = 0
  let itheta = 0
  const pulseCap = logN400[ctx.i]! + lm * (1 << BITRES)
  const offset = (pulseCap >> 1) - (stereo && n === 2 ? QTHETA_OFFSET_TWOPHASE : QTHETA_OFFSET)
  let qn = computeQn(n, bRef.b, offset, pulseCap, stereo)
  if (stereo && ctx.i >= ctx.intensity) qn = 1

  const tell = dec.tellFrac
  if (qn !== 1) {
    /* Entropy coding of the angle: a step pdf for stereo bands,
       uniform for the time split, triangular otherwise. */
    if (stereo && n > 2) {
      const p0 = 3
      const x0 = Math.floor(qn / 2)
      const ft = p0 * (x0 + 1) + x0
      itheta = yield* dec.decodeRaw(ft, `${ctx.bandLabel} theta`, (slot) => {
        const v = slot < (x0 + 1) * p0 ? Math.floor(slot / p0) : x0 + 1 + (slot - (x0 + 1) * p0)
        const fl = v <= x0 ? p0 * v : v - 1 - x0 + (x0 + 1) * p0
        const fh = v <= x0 ? p0 * (v + 1) : v - x0 + (x0 + 1) * p0
        return { fl, fh, value: v }
      }, {
        valueLabel: 'the stereo angle θ in qn steps — how the band\'s energy splits between mid and side',
        destination: 'imid/iside (the M/S energy split of this band)',
      })
    } else if (b0Pdf > 1 || stereo) {
      itheta = yield* dec.decodeUint(qn + 1, `${ctx.bandLabel} theta`, {
        valueLabel: 'the angle index in qn steps — the M/S energy split of the band',
        destination: 'imid/iside (the M/S energy split of this band)',
      })
    } else {
      // Triangular pdf.
      const half = qn >> 1
      const ft = (half + 1) * (half + 1)
      itheta = yield* dec.decodeRaw(ft, `${ctx.bandLabel} theta`, (slot) => {
        let v: number
        let fl: number
        let fs: number
        if (slot < (half * (half + 1)) >> 1) {
          v = (isqrt32(8 * slot + 1) - 1) >> 1
          fl = (v * (v + 1)) >> 1
          fs = v + 1
        } else {
          v = (2 * (qn + 1) - isqrt32(8 * (ft - slot - 1) + 1)) >> 1
          fl = ft - ((qn + 1 - v) * (qn + 2 - v) >> 1)
          fs = qn + 1 - v
        }
        return { fl, fh: fl + fs, value: v }
      }, {
        valueLabel: 'the time-split angle — how the band\'s energy splits between its halves (triangular pdf)',
        destination: 'the band\'s sub-band energy split',
      })
    }
    itheta = Math.floor((itheta * 16384) / qn)
  } else if (stereo) {
    if (bRef.b > 2 << BITRES && ctx.remainingBits > 2 << BITRES) {
      inv = yield* dec.decodeBitLogp(2, `${ctx.bandLabel} stereo inversion`, {
        bits: ['normal phase', 'inverted — side subtracts instead of adds'],
        destination: 'the side channel\'s sign at the M/S merge',
      })
    }
    itheta = 0
  }
  const qalloc = dec.tellFrac - tell
  bRef.b -= qalloc

  let imid: number
  let iside: number
  let delta: number
  if (itheta === 0) {
    imid = 32767
    iside = 0
    fillRef.v &= (1 << bFill) - 1
    delta = -16384
  } else if (itheta === 16384) {
    imid = 0
    iside = 32767
    fillRef.v &= ((1 << bFill) - 1) << bFill
    delta = 16384
  } else {
    imid = bitexactCos(itheta)
    iside = bitexactCos(16384 - itheta)
    delta = fracMul16((n - 1) << 7, bitexactLog2tan(iside, imid))
  }
  return { inv, imid, iside, delta, itheta, qalloc }
}

/** quant_band_n1: the one-coefficient band — a sign bit each. */
function* quantBandN1(
  ctx: BandCtx,
  x: number[],
  y: number[] | null,
  lowbandOut: number[] | null,
): Generator<DecodeStep, number> {
  const channels: number[][] = y ? [x, y] : [x]
  for (const chan of channels) {
    let sign = 0
    if (ctx.remainingBits >= 1 << BITRES) {
      sign = yield* ctx.dec.decodeBits(1, `${ctx.bandLabel} sign`, {
        valueLabel: 'the single coefficient\'s sign (1 = negative)',
        destination: 'the band\'s one coefficient',
      })
      ctx.remainingBits -= 1 << BITRES
    }
    chan[0] = sign ? -1 : 1
  }
  if (lowbandOut) lowbandOut[0] = x[0]!
  return 1
}

/**
 * quant_partition: a mono partition — splits in two down to the
 * leaf, where the PVQ (or folding) decodes.
 */
function* quantPartition(
  ctx: BandCtx,
  x: number[],
  nIn: number,
  bIn: number,
  bBlocks: number,
  lowband: number[] | null,
  lmIn: number,
  gain: number,
  fillIn: number,
  offset = 0,
  path = '',
): Generator<DecodeStep, number> {
  let n = nIn
  let b = bIn
  let lm = lmIn
  let fill = fillIn
  let b0 = bBlocks
  let cm = 0

  const cache = cacheBits50.slice(cacheIndex50[(lm + 1) * NB_EBANDS + ctx.i]!)
  if (lm !== -1 && b > cache[cache[0]!]! + 12 && n > 2) {
    // Split the band in two halves, coded by their own theta.
    n >>= 1
    // The upper half shares X's storage in libopus (Y = X+N); we work
    // on a copy and write it back after the children decode.
    const yy = x.slice(n, 2 * n)
    lm -= 1
    if (b0 === 1) fill = (fill & 1) | (fill << 1)
    b0 = (b0 + 1) >> 1

    const bRef = { b }
    const fillRef = { v: fill }
    const sctx = yield* computeTheta(ctx, x, yy, n, bRef, b0, bBlocks, lm, false, fillRef)
    b = bRef.b
    fill = fillRef.v
    const mid = (1 / 32768) * sctx.imid
    const side = (1 / 32768) * sctx.iside
    let delta = sctx.delta
    const itheta = sctx.itheta

    // More bits to low-energy MDCTs (transient masking).
    if (bBlocks > 1 && itheta & 0x3fff) {
      if (itheta > 8192) {
        delta -= delta >> (4 - lm)
      } else {
        delta = Math.min(0, delta + ((n << BITRES) >> (5 - lm)))
      }
    }
    const mbits = Math.max(0, Math.min(b, Math.floor((b - delta) / 2)))
    const sbits = b - mbits
    ctx.remainingBits -= sctx.qalloc

    let nextLowband2: number[] | null = null
    if (lowband) nextLowband2 = lowband.slice(n)

    const rebalance0 = ctx.remainingBits
    if (mbits >= sbits) {
      cm = yield* quantPartition(ctx, x, n, mbits, b0, lowband, lm, gain * mid, fill, offset, `${path}L`)
      const rebalance = mbits - (rebalance0 - ctx.remainingBits)
      const sbitsAdj = rebalance > 3 << BITRES && itheta !== 0 ? sbits + rebalance - (3 << BITRES) : sbits
      cm |= (yield* quantPartition(ctx, yy, n, sbitsAdj, b0, nextLowband2, lm, gain * side, fill >> b0, offset + n, `${path}R`)) << (bBlocks >> 1)
    } else {
      cm = (yield* quantPartition(ctx, yy, n, sbits, b0, nextLowband2, lm, gain * side, fill >> b0, offset + n, `${path}R`)) << (bBlocks >> 1)
      const rebalance = sbits - (rebalance0 - ctx.remainingBits)
      const mbitsAdj = rebalance > 3 << BITRES && itheta !== 16384 ? mbits + rebalance - (3 << BITRES) : mbits
      cm |= yield* quantPartition(ctx, x, n, mbitsAdj, b0, lowband, lm, gain * mid, fill, offset, `${path}L`)
    }
    for (let j = 0; j < n; j++) x[n + j] = yy[j]!
  } else {
    // The leaf: PVQ, or fold/fill when there are no bits.
    let q = bits2pulses(ctx.i, lm, b)
    let currBits = pulses2bits(ctx.i, lm, q)
    ctx.remainingBits -= currBits
    while (ctx.remainingBits < 0 && q > 0) {
      ctx.remainingBits += currBits
      q--
      currBits = pulses2bits(ctx.i, lm, q)
      ctx.remainingBits -= currBits
    }
    if (q !== 0) {
      const k = getPulses(q)
      cm = yield* algUnquant(x, n, k, ctx.spread, b0, ctx.dec, gain, `${ctx.bandLabel} PVQ (K=${k})`, {
        band: ctx.i,
        channel: ctx.channel,
        offset,
        path: path ? path.split('').join('·') : '',
      })
    } else {
      const cmMask = (1 << b0) - 1
      fill &= cmMask
      if (!fill) {
        for (let j = 0; j < n; j++) x[j] = 0
      } else {
        if (!lowband) {
          // Noise fill.
          for (let j = 0; j < n; j++) {
            ctx.seed = celtLcgRand(ctx.seed)
            x[j] = ctx.seed >> 20
          }
          cm = cmMask
        } else {
          // Folded spectrum.
          for (let j = 0; j < n; j++) {
            ctx.seed = celtLcgRand(ctx.seed)
            const tmp = 1 / 256
            x[j] = lowband[j]! + (ctx.seed & 0x8000 ? tmp : -tmp)
          }
          cm = fill
        }
        renormaliseVector(x, n, gain)
      }
    }
  }
  return cm
}

/**
 * quant_band: one mono band — tf rearrangements around the
 * partition decode.
 */
function* quantBand(
  ctx: BandCtx,
  x: number[],
  n: number,
  bIn: number,
  bBlocksIn: number,
  lowbandIn: number[] | null,
  lm: number,
  lowbandOut: number[] | null,
  gain: number,
  lowbandScratch: number[] | null,
  fillIn: number,
): Generator<DecodeStep, number> {
  let b = bIn
  let fill = fillIn
  const n0 = n
  const b0Orig = bBlocksIn
  let bBlocks = bBlocksIn
  let timeDivide = 0
  let recombine = 0
  let cm = 0
  const tfChange = ctx.tfChange
  const longBlocks = b0Orig === 1
  let nB = Math.floor(n / bBlocks)
  let lowband = lowbandIn

  if (n === 1) {
    return yield* quantBandN1(ctx, x, null, lowbandOut)
  }

  if (tfChange > 0) recombine = tfChange

  if (lowbandScratch && lowband && (recombine || ((nB & 1) === 0 && tfChange < 0) || b0Orig > 1)) {
    lowband = lowband.slice()
  }

  // Band recombining (frequency resolution boost).
  const bitInterleaveTable = [0, 1, 1, 1, 2, 3, 3, 3, 2, 3, 3, 3, 2, 3, 3, 3]
  for (let k = 0; k < recombine; k++) {
    haar1(x, n >> k, 1 << k)
    if (lowband) haar1(lowband, n >> k, 1 << k)
    fill = bitInterleaveTable[fill & 0xf]! | (bitInterleaveTable[fill >> 4]! << 2)
  }
  bBlocks >>= recombine
  nB <<= recombine

  // Increasing the time resolution.
  let tfc = tfChange
  while ((nB & 1) === 0 && tfc < 0) {
    haar1(x, nB, bBlocks)
    if (lowband) haar1(lowband, nB, bBlocks)
    fill |= fill << bBlocks
    bBlocks <<= 1
    nB >>= 1
    timeDivide++
    tfc++
  }
  const b0 = bBlocks
  const nB0 = nB

  // Reorganize into time order.
  if (b0 > 1) {
    deinterleaveHadamard(x, nB >> recombine, b0 << recombine, longBlocks)
    if (lowband) deinterleaveHadamard(lowband, nB >> recombine, b0 << recombine, longBlocks)
  }

  cm = yield* quantPartition(ctx, x, n, b, bBlocks, lowband, lm, gain, fill)

  // Undo the reorganization (time → frequency order).
  if (b0 > 1) {
    interleaveHadamard(x, nB >> recombine, b0 << recombine, longBlocks)
  }
  nB = nB0
  bBlocks = b0
  for (let k = 0; k < timeDivide; k++) {
    bBlocks >>= 1
    nB <<= 1
    cm |= cm >> bBlocks
    haar1(x, nB, bBlocks)
  }
  const bitDeinterleaveTable = [
    0x00, 0x03, 0x0c, 0x0f, 0x30, 0x33, 0x3c, 0x3f,
    0xc0, 0xc3, 0xcc, 0xcf, 0xf0, 0xf3, 0xfc, 0xff,
  ]
  for (let k = 0; k < recombine; k++) {
    cm = bitDeinterleaveTable[cm]!
    haar1(x, n0 >> k, 1 << k)
  }
  bBlocks <<= recombine

  // Scale the output for later folding.
  if (lowbandOut) {
    const scale = Math.sqrt(n0)
    for (let j = 0; j < n0; j++) lowbandOut[j] = scale * x[j]!
  }
  cm &= (1 << bBlocks) - 1
  return cm
}

/** stereo_merge (bands.c): reconstruct L/R from mid + side. */
function stereoMerge(x: number[], y: number[], mid: number, n: number): void {
  let xp = 0
  let sideEnergy = 0
  for (let j = 0; j < n; j++) {
    xp += y[j]! * x[j]!
    sideEnergy += y[j]! * y[j]!
  }
  xp = mid * xp
  const el = mid * mid + sideEnergy - 2 * xp
  const er = mid * mid + sideEnergy + 2 * xp
  if (er < 6e-4 || el < 6e-4) {
    for (let j = 0; j < n; j++) y[j] = x[j]!
    return
  }
  const lgain = 1 / Math.sqrt(el)
  const rgain = 1 / Math.sqrt(er)
  for (let j = 0; j < n; j++) {
    const l = mid * x[j]!
    const r = y[j]!
    x[j] = lgain * (l - r)
    y[j] = rgain * (l + r)
  }
}

/**
 * quant_band_stereo: one stereo band — theta, the N=2 special case,
 * or the mid/side split.
 */
function* quantBandStereo(
  ctx: BandCtx,
  x: number[],
  y: number[],
  n: number,
  bIn: number,
  bBlocks: number,
  lowband: number[] | null,
  lm: number,
  lowbandOut: number[] | null,
  lowbandScratch: number[] | null,
  fillIn: number,
): Generator<DecodeStep, number> {
  let b = bIn
  let fill = fillIn
  const origFill = fill
  let cm = 0

  if (n === 1) {
    return yield* quantBandN1(ctx, x, y, lowbandOut)
  }

  const bRef = { b }
  const fillRef = { v: fill }
  const sctx = yield* computeTheta(ctx, x, y, n, bRef, bBlocks, bBlocks, lm, true, fillRef)
  b = bRef.b
  fill = fillRef.v
  const inv = sctx.inv
  const mid = (1 / 32768) * sctx.imid
  const side = (1 / 32768) * sctx.iside
  const delta = sctx.delta
  const itheta = sctx.itheta
  const qalloc = sctx.qalloc

  if (n === 2) {
    // The two-coefficient special case: one sign bit for the side.
    let mbits = b
    let sbits = 0
    if (itheta !== 0 && itheta !== 16384) sbits = 1 << BITRES
    mbits -= sbits
    const c = itheta > 8192 ? 1 : 0
    ctx.remainingBits -= qalloc + sbits

    const x2 = c ? y : x
    const y2 = c ? x : y
    let sign = 0
    if (sbits) {
      sign = yield* ctx.dec.decodeBits(1, `${ctx.bandLabel} side sign`, {
        valueLabel: 'the side channel\'s sign for its two coefficients (1 = flipped)',
        destination: 'the side channel\'s phase at the M/S merge',
      })
    }
    sign = 1 - 2 * sign
    cm = yield* quantBand(ctx, x2, n, mbits, bBlocks, lowband, lm, lowbandOut, 1, lowbandScratch, origFill)
    y2[0] = -sign * x2[1]!
    y2[1] = sign * x2[0]!
    // mid/side → left/right.
    x[0] = mid * x[0]!
    x[1] = mid * x[1]!
    y[0] = side * y[0]!
    y[1] = side * y[1]!
    const tmp0 = x[0]!
    x[0] = tmp0 - y[0]!
    y[0] = tmp0 + y[0]!
    const tmp1 = x[1]!
    x[1] = tmp1 - y[1]!
    y[1] = tmp1 + y[1]!
  } else {
    // The normal stereo split.
    const mbits = Math.max(0, Math.min(b, Math.floor((b - delta) / 2)))
    const sbits = b - mbits
    ctx.remainingBits -= qalloc

    const rebalance0 = ctx.remainingBits
    if (mbits >= sbits) {
      ctx.channel = 0
      cm = yield* quantBand(ctx, x, n, mbits, bBlocks, lowband, lm, lowbandOut, 1, lowbandScratch, fill)
      const rebalance = mbits - (rebalance0 - ctx.remainingBits)
      const sbitsAdj = rebalance > 3 << BITRES && itheta !== 0 ? sbits + rebalance - (3 << BITRES) : sbits
      ctx.channel = 1
      cm |= yield* quantBand(ctx, y, n, sbitsAdj, bBlocks, null, lm, null, side, null, fill >> bBlocks)
    } else {
      ctx.channel = 1
      cm = yield* quantBand(ctx, y, n, sbits, bBlocks, null, lm, null, side, null, fill >> bBlocks)
      const rebalance = sbits - (rebalance0 - ctx.remainingBits)
      const mbitsAdj = rebalance > 3 << BITRES && itheta !== 16384 ? mbits + rebalance - (3 << BITRES) : mbits
      ctx.channel = 0
      cm |= yield* quantBand(ctx, x, n, mbitsAdj, bBlocks, lowband, lm, lowbandOut, 1, lowbandScratch, fill)
    }
    ctx.channel = 0
  }

  if (n !== 2) stereoMerge(x, y, mid, n)
  if (inv) {
    for (let j = 0; j < n; j++) y[j] = -y[j]!
  }
  return cm
}

/** The quant_all_bands inputs. */
export interface QuantAllBandsInput {
  dec: EcDecoder
  lm: number
  channels: number
  start: number
  end: number
  codedBands: number
  intensity: number
  dualStereo: number
  spread: number
  isTransient: boolean
  tfRes: number[]
  /** PVQ bits per band (Q3, from the allocation). */
  pulses: number[]
  totalBits: number
  balance: number
  seed: number
}

/**
 * quant_all_bands, decode side: fills the per-channel norm arrays
 * (length N = 120<<lm each) and returns the collapse masks + the
 * final folding seed.
 */
export function* quantAllBands(
  input: QuantAllBandsInput,
  xChannels: number[][],
): Generator<DecodeStep, { collapseMasks: number[]; seed: number }> {
  const {
    dec, lm, channels, start, end, codedBands, intensity, dualStereo: dualStereoIn,
    spread, isTransient, tfRes, pulses, totalBits, balance: balanceIn, seed: seedIn,
  } = input
  const m = 1 << lm
  const shortBlocks = isTransient ? m : 0
  const bBlocksFrame = shortBlocks ? m : 1
  let balance = balanceIn
  let dualStereo = dualStereoIn

  const normOffset = m * eband5ms[start]!
  const normLen = m * eband5ms[NB_EBANDS - 1]! - normOffset
  const norm = new Array<number>(channels * normLen).fill(0)
  const collapseMasks = new Array<number>(channels * NB_EBANDS).fill(0)
  // The last band of channel 0 doubles as folding scratch space.
  const lowbandScratchBase = new Array<number>(
    m * (eband5ms[NB_EBANDS]! - eband5ms[NB_EBANDS - 1]!),
  ).fill(0)

  const ctx: BandCtx = {
    i: 0,
    intensity,
    spread,
    tfChange: 0,
    dec,
    remainingBits: 0,
    seed: seedIn,
    bandLabel: '',
    channel: 0,
  }

  let lowbandOffset = 0
  let updateLowband = 1

  for (let i = start; i < end; i++) {
    ctx.i = i
    ctx.bandLabel = `band ${i}`
    ctx.tfChange = tfRes[i]!
    const last = i === end - 1
    const bandStart = m * eband5ms[i]!
    const bandEnd = m * eband5ms[i + 1]!
    const n = bandEnd - bandStart
    const x = xChannels[0]!.slice(bandStart, bandEnd)
    const y = channels === 2 ? xChannels[1]!.slice(bandStart, bandEnd) : null
    const tell = dec.tellFrac
    const bandBitStart = dec.bitPos()

    if (i !== start) balance -= tell
    const remainingBits = totalBits - tell - 1
    ctx.remainingBits = remainingBits

    let bandBits = 0
    if (i <= codedBands - 1) {
      // celt_sudiv: truncating division — the balance can go negative and
      // floor would round one bit lower there.
      const currBalance = Math.trunc(balance / Math.min(3, codedBands - i))
      bandBits = Math.max(0, Math.min(16383, Math.min(remainingBits + 1, pulses[i]! + currBalance)))
    }

    if (
      (m * eband5ms[i]! - n >= m * eband5ms[start]! || i === start + 1) &&
      (updateLowband || lowbandOffset === 0)
    ) {
      lowbandOffset = i
    }

    // The conservative folding-region estimate.
    let effectiveLowband = -1
    let xCm: number
    let yCm: number
    if (lowbandOffset !== 0 && (spread !== 3 || bBlocksFrame > 1 || tfRes[i]! < 0)) {
      effectiveLowband = Math.max(0, m * eband5ms[lowbandOffset]! - normOffset - n)
      let foldStart = lowbandOffset
      while (m * eband5ms[--foldStart]! > effectiveLowband + normOffset) {
        // Walk down to the band containing the fold region.
      }
      let foldEnd = lowbandOffset - 1
      while (++foldEnd < i && m * eband5ms[foldEnd]! < effectiveLowband + normOffset + n) {
        // Walk up.
      }
      xCm = 0
      yCm = 0
      for (let fi = foldStart; fi < foldEnd; fi++) {
        xCm |= collapseMasks[fi * channels]!
        yCm |= collapseMasks[fi * channels + channels - 1]!
      }
    } else {
      xCm = (1 << bBlocksFrame) - 1
      yCm = (1 << bBlocksFrame) - 1
    }

    let lowband: number[] | null = null
    let lowbandScratch: number[] | null = lowbandScratchBase
    const lowbandOutC0 = last
      ? null
      : norm.slice(m * eband5ms[i]! - normOffset, m * eband5ms[i + 1]! - normOffset)
    const lowbandOutC1 = last
      ? null
      : norm.slice(
          normLen + m * eband5ms[i]! - normOffset,
          normLen + m * eband5ms[i + 1]! - normOffset,
        )
    if (last) lowbandScratch = null

    if (effectiveLowband >= 0) {
      lowband = (dualStereo && channels === 2 ? norm.slice(normLen) : norm).slice(
        effectiveLowband,
        effectiveLowband + n,
      )
    }

    if (dualStereo && i === intensity) {
      // Switch off dual stereo to do intensity.
      dualStereo = 0
      for (let j = 0; j < m * eband5ms[i]! - normOffset; j++) {
        norm[j] = (norm[j]! + norm[normLen + j]!) / 2
      }
    }

    if (dualStereo && channels === 2) {
      xCm = yield* quantBand(ctx, x, n, Math.floor(bandBits / 2), bBlocksFrame, lowband, lm, lowbandOutC0, 1, lowbandScratch, xCm)
      yCm = yield* quantBand(ctx, y!, n, Math.floor(bandBits / 2), bBlocksFrame, lowband, lm, lowbandOutC1, 1, lowbandScratch, yCm)
    } else {
      if (y) {
        xCm = yield* quantBandStereo(ctx, x, y, n, bandBits, bBlocksFrame, lowband, lm, lowbandOutC0, lowbandScratch, xCm | yCm)
      } else {
        xCm = yield* quantBand(ctx, x, n, bandBits, bBlocksFrame, lowband, lm, lowbandOutC0, 1, lowbandScratch, xCm | yCm)
      }
      yCm = xCm
    }
    collapseMasks[i * channels] = xCm
    collapseMasks[i * channels + channels - 1] = yCm
    balance += pulses[i]! + tell

    updateLowband = bandBits > (n << BITRES) ? 1 : 0

    // One step per band: the decoded unit-norm slices land in the spectrum.
    yield {
      type: 'celt:band',
      category: 'celt',
      bitStart: bandBitStart,
      bitEnd: dec.bitPos(),
      packetIndex: dec.packetIndex,
      band: i,
      width: n,
      bits: bandBits,
      norms: y ? [x.slice(0, n), y.slice(0, n)] : [x.slice(0, n)],
      collapseMask: collapseMasks[i * channels]! | (y ? collapseMasks[i * channels + 1]! : 0),
      description: `Band ${i} (${(eband5ms[i]! * 200 / 1000).toFixed(1)} kHz): ${bandBits >> 3} bits, mask ${collapseMasks[i * channels]! | (y ? collapseMasks[i * channels + 1]! : 0)} — the shape lands in the spectrum`,
    }

    // Store the decoded band + its folding copy back.
    for (let j = 0; j < n; j++) xChannels[0]![bandStart + j] = x[j]!
    if (y) for (let j = 0; j < n; j++) xChannels[1]![bandStart + j] = y[j]!
    if (!last && lowbandOutC0) {
      for (let j = 0; j < n; j++) norm[m * eband5ms[i]! - normOffset + j] = lowbandOutC0[j]!
    }
    if (!last && lowbandOutC1 && channels === 2) {
      for (let j = 0; j < n; j++) norm[normLen + m * eband5ms[i]! - normOffset + j] = lowbandOutC1[j]!
    }
  }
  return { collapseMasks, seed: ctx.seed }
}

/* ------------------------------------------------------------------ *
 * anti_collapse (bands.c): fill collapsed transient blocks with
 * shaped noise.
 */
export function antiCollapse(
  lm: number,
  channels: number,
  start: number,
  end: number,
  logE: Float64Array,
  prev1LogE: Float64Array,
  prev2LogE: Float64Array,
  pulses: number[],
  seedIn: number,
  xChannels: number[][],
  collapseMasks: number[],
): number {
  let seed = seedIn
  for (let i = start; i < end; i++) {
    const n0 = eband5ms[i + 1]! - eband5ms[i]!
    const depth = Math.floor((1 + pulses[i]!) / n0) >> lm
    const thresh = 0.5 * Math.pow(2, -0.125 * depth)
    const sqrt1 = 1 / Math.sqrt(n0 << lm)

    for (let c = 0; c < channels; c++) {
      const x = xChannels[c]!
      let prev1 = prev1LogE[c * NB_EBANDS + i]!
      let prev2 = prev2LogE[c * NB_EBANDS + i]!
      if (channels === 1) {
        prev1 = Math.max(prev1, prev1LogE[NB_EBANDS + i]!)
        prev2 = Math.max(prev2, prev2LogE[NB_EBANDS + i]!)
      }
      const ediff = Math.max(0, logE[c * NB_EBANDS + i]! - Math.min(prev1, prev2))
      let r = 2 * Math.pow(2, -ediff)
      if (lm === 3) r *= 1.41421356
      r = Math.min(thresh, r)
      r *= sqrt1
      const boffs = eband5ms[i]! << lm
      let renormalize = false
      for (let k = 0; k < 1 << lm; k++) {
        if (!(collapseMasks[i * channels + c]! & (1 << k))) {
          for (let j = 0; j < n0; j++) {
            seed = celtLcgRand(seed)
            x[(j << lm) + k + boffs] = seed & 0x8000 ? r : -r
          }
          renormalize = true
        }
      }
      if (renormalize) {
        const seg = x.slice(boffs, boffs + (n0 << lm))
        renormaliseVector(seg, n0 << lm, 1)
        for (let j = 0; j < n0 << lm; j++) x[boffs + j] = seg[j]!
      }
    }
  }
  return seed
}

/** denormalise_bands (bands.c): norms × band gains → the MDCT input. */
export function denormaliseBands(
  x: number[],
  freq: number[],
  bandLogE: Float64Array,
  start: number,
  end: number,
  m: number,
  shortMdctSize: number,
  silence = false,
): void {
  const n = m * shortMdctSize
  if (silence) {
    for (let i = 0; i < n; i++) freq[i] = 0
    return
  }
  const bound = m * eband5ms[end]!
  const bandStart = m * eband5ms[start]!
  for (let i = 0; i < bandStart; i++) freq[i] = 0
  let f = bandStart
  for (let i = start; i < end; i++) {
    const bandEnd = m * eband5ms[i + 1]!
    const g = Math.pow(2, Math.min(32, bandLogE[i]! + eMeans[i]!))
    for (let j = m * eband5ms[i]!; j < bandEnd; j++) {
      freq[f++] = x[j]! * g
    }
  }
  for (let i = bound; i < n; i++) freq[i] = 0
}
