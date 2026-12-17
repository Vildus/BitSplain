/**
 * The CELT bit allocation (RFC 6716 §4.3.3, libopus rate.c +
 * celt_decoder.c ports): the dynalloc boosts, the allocation trim, the
 * band-skipping walk, intensity/dual-stereo, and the fine-energy bit
 * split — the machinery that decides how the frame's remaining bits are
 * spent across bands.
 */
import type { DecodeStep } from '../../steps'
import { EcDecoder } from '../ec'
import { bandAllocation, eband5ms, NB_EBANDS, trimIcdf } from './tables'

export const BITRES = 3
const ALLOC_STEPS = 6
export const MAX_FINE_BITS = 8

/** cache_index50: offsets into cache_bits50 per LM × C × band. */
export const cacheIndex50: readonly number[] = [
  -1, -1, -1, -1, -1, -1, -1, -1, 0, 0, 0, 0, 41, 41, 41,
  82, 82, 123, 164, 200, 222, 0, 0, 0, 0, 0, 0, 0, 0, 41,
  41, 41, 41, 123, 123, 123, 164, 164, 240, 266, 283, 295, 41, 41, 41,
  41, 41, 41, 41, 41, 123, 123, 123, 123, 240, 240, 240, 266, 266, 305,
  318, 328, 336, 123, 123, 123, 123, 123, 123, 123, 123, 240, 240, 240, 240,
  305, 305, 305, 318, 318, 343, 351, 358, 364, 240, 240, 240, 240, 240, 240,
  240, 240, 305, 305, 305, 305, 343, 343, 343, 351, 351, 370, 376, 382, 387,
]

/** cache_bits50: PVQ bits at each pulse count, per band size. */
export const cacheBits50: readonly number[] = [
  40, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7,
  7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7,
  7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 40, 15, 23, 28,
  31, 34, 36, 38, 39, 41, 42, 43, 44, 45, 46, 47, 47, 49, 50,
  51, 52, 53, 54, 55, 55, 57, 58, 59, 60, 61, 62, 63, 63, 65,
  66, 67, 68, 69, 70, 71, 71, 40, 20, 33, 41, 48, 53, 57, 61,
  64, 66, 69, 71, 73, 75, 76, 78, 80, 82, 85, 87, 89, 91, 92,
  94, 96, 98, 101, 103, 105, 107, 108, 110, 112, 114, 117, 119, 121, 123,
  124, 126, 128, 40, 23, 39, 51, 60, 67, 73, 79, 83, 87, 91, 94,
  97, 100, 102, 105, 107, 111, 115, 118, 121, 124, 126, 129, 131, 135, 139,
  142, 145, 148, 150, 153, 155, 159, 163, 166, 169, 172, 174, 177, 179, 35,
  28, 49, 65, 78, 89, 99, 107, 114, 120, 126, 132, 136, 141, 145, 149,
  153, 159, 165, 171, 176, 180, 185, 189, 192, 199, 205, 211, 216, 220, 225,
  229, 232, 239, 245, 251, 21, 33, 58, 79, 97, 112, 125, 137, 148, 157,
  166, 174, 182, 189, 195, 201, 207, 217, 227, 235, 243, 251, 17, 35, 63,
  86, 106, 123, 139, 152, 165, 177, 187, 197, 206, 214, 222, 230, 237, 250,
  25, 31, 55, 75, 91, 105, 117, 128, 138, 146, 154, 161, 168, 174, 180,
  185, 190, 200, 208, 215, 222, 229, 235, 240, 245, 255, 16, 36, 65, 89,
  110, 128, 144, 159, 173, 185, 196, 207, 217, 226, 234, 242, 250, 11, 41,
  74, 103, 128, 151, 172, 191, 209, 225, 241, 255, 9, 43, 79, 110, 138,
  163, 186, 207, 227, 246, 12, 39, 71, 99, 123, 144, 164, 182, 198, 214,
  228, 241, 253, 9, 44, 81, 113, 142, 168, 192, 214, 235, 255, 7, 49,
  90, 127, 160, 191, 220, 247, 6, 51, 95, 134, 170, 203, 234, 7, 47,
  87, 123, 155, 184, 212, 237, 6, 52, 97, 137, 174, 208, 240, 5, 57,
  106, 151, 192, 231, 5, 59, 111, 158, 202, 243, 5, 55, 103, 147, 187,
  224, 5, 60, 113, 161, 206, 248, 4, 65, 122, 175, 224, 4, 67, 127,
  182, 234,
]

/** cache_caps50: the per-band bit ceiling, (LM, C, band) → Q6 bits. */
const cacheCaps50: readonly number[] = [
  224, 224, 224, 224, 224, 224, 224, 224, 160, 160, 160, 160, 185, 185, 185,
  178, 178, 168, 134, 61, 37, 224, 224, 224, 224, 224, 224, 224, 224, 240,
  240, 240, 240, 207, 207, 207, 198, 198, 183, 144, 66, 40, 160, 160, 160,
  160, 160, 160, 160, 160, 185, 185, 185, 185, 193, 193, 193, 183, 183, 172,
  138, 64, 38, 240, 240, 240, 240, 240, 240, 240, 240, 207, 207, 207, 207,
  204, 204, 204, 193, 193, 180, 143, 66, 40, 185, 185, 185, 185, 185, 185,
  185, 185, 193, 193, 193, 193, 193, 193, 193, 183, 183, 172, 138, 65, 39,
  207, 207, 207, 207, 207, 207, 207, 207, 204, 204, 204, 204, 201, 201, 201,
  188, 188, 176, 141, 66, 40, 193, 193, 193, 193, 193, 193, 193, 193, 193,
  193, 193, 193, 194, 194, 194, 184, 184, 173, 139, 65, 39, 204, 204, 204,
  204, 204, 204, 204, 204, 201, 201, 201, 201, 198, 198, 198, 187, 187, 175,
  140, 66, 40,
]

/** LOG2_FRAC_TABLE: intensity-stereo bit cost per band count (Q3). */
const log2FracTable: readonly number[] = [
  0,
  8, 13,
  16, 19, 21, 23,
  24, 26, 27, 28, 29, 30, 31, 32,
  32, 33, 34, 34, 35, 36, 36, 37, 37,
]

/** init_caps (celt.c): the per-band bit ceiling. */
export function initCaps(lm: number, channels: number): number[] {
  const cap = new Array<number>(NB_EBANDS)
  for (let i = 0; i < NB_EBANDS; i++) {
    const n = (eband5ms[i + 1]! - eband5ms[i]!) << lm
    cap[i] = ((cacheCaps50[NB_EBANDS * (2 * lm + channels - 1) + i]! + 64) * channels * n) >> 2
  }
  return cap
}

/** The allocation result per band. */
export interface CeltAllocation {
  /** PVQ bits per band (Q3 units) — [0, codedBands). */
  bits: number[]
  /** Fine-energy bits per band. */
  ebits: number[]
  /** Whether a band's fine bits may take the final leftover bits. */
  finePriority: number[]
  /** The last band actually coded. */
  codedBands: number
  /** The intensity-stereo crossover band (0 = none). */
  intensity: number
  dualStereo: number
  /** The allocation trim (0-10, 5 = flat). */
  allocTrim: number
  /** The dynalloc boost per band (Q3). */
  offsets: number[]
  /** Whether the anti-collapse bit was reserved. */
  antiCollapseRsv: number
  /**
   * The allocation's leftover (the excess carried past the fine-energy
   * split) — quant_all_bands' balance input.
   */
  balance: number
}

/**
 * The full allocation decode: dynalloc boosts, trim, and
 * clt_compute_allocation (both bisections + the skip walk + the
 * fine-energy split) — every EC read a step.
 */
export function* decodeCeltAllocation(
  dec: EcDecoder,
  lm: number,
  channels: number,
  start: number,
  end: number,
  isTransient: boolean,
): Generator<DecodeStep, CeltAllocation> {
  const cap = initCaps(lm, channels)
  const offsets = new Array<number>(NB_EBANDS).fill(0)

  // ---- the dynalloc boosts (per-band extra bits) ----
  const frameBits = (dec.endByte - dec.startByte) * 8
  let totalBits = frameBits << BITRES
  let tell = dec.tellFrac
  let dynallocLogp = 6
  for (let i = start; i < end; i++) {
    const width = channels * ((eband5ms[i + 1]! - eband5ms[i]!) << lm)
    const quanta = Math.min(width << BITRES, Math.max(6 << BITRES, width))
    let dynallocLoopLogp = dynallocLogp
    let boost = 0
    while (tell + (dynallocLoopLogp << BITRES) < totalBits && boost < cap[i]!) {
      const flag = yield* dec.decodeBitLogp(dynallocLoopLogp, `dynalloc boost band ${i}`, {
        bits: ['no more — the band takes what it has', 'one more boost step (+quanta bits for this band)'],
        destination: `offsets[${i}] — the band's PVQ allocation`,
      })
      tell = dec.tellFrac
      if (flag === 0) break
      boost += quanta
      totalBits -= quanta
      dynallocLoopLogp = 1
    }
    offsets[i] = boost
    if (boost > 0) dynallocLogp = Math.max(2, dynallocLogp - 1)
    // The boost landed for this band — emitted per band so the UI can
    // fill them in as the opening walks (unlike the allocation, which
    // only exists once every boost + the trim have decoded).
    {
      const pos = dec.bitPos()
      yield {
        type: 'celt:boost',
        category: 'celt',
        bitStart: pos,
        bitEnd: pos,
        packetIndex: dec.packetIndex,
        band: i,
        boost,
        description:
          boost > 0
            ? `Dynalloc boost: band ${i} claims +${boost >> BITRES} extra bits of PVQ allocation (the encoder spent them to sharpen this band)`
            : `Dynalloc boost: band ${i} takes no extra bits`,
      }
    }
  }

  // ---- the allocation trim ----
  let allocTrim = 5
  // NB: the C's gate (rate.c's caller) compares in FRAC units —
  // tell_frac + (6<<BITRES) <= total_bits<<BITRES — i.e. the trim is
  // read whenever 0.75 bit of headroom remains. A bits-domain
  // `tell + 6 <= frameBits` is 8× stricter and skips the read on
  // small frames (2.5/5 ms), desyncing the decoder.
  if (dec.tellFrac + (6 << BITRES) <= totalBits) {
    allocTrim = yield* dec.decodeIcdf(new Uint8Array(trimIcdf), 7, 'allocation trim', {
      alphabet: [
        'trim 0 — much more than half the bits to the low bands',
        'trim 1 — strongly low-weighted',
        'trim 2 — mildly low-weighted',
        'trim 3 — slightly low-weighted',
        'trim 4 — slightly high-weighted',
        'trim 5 — mildly high-weighted',
        'trim 6 — strongly high-weighted',
        'trim 7 — much more than half the bits to the high bands',
        'trim 8 — extreme high weighting',
        'trim 9 — more extreme high weighting',
        'trim 10 — maximum high-band weighting',
      ],
      destination: 'the low↔high tilt of every band\'s bit allocation',
    })
  }

  let bits = (frameBits << BITRES) - dec.tellFrac - 1
  const antiCollapseRsv =
    isTransient && lm >= 2 && bits >= (lm + 2) << BITRES ? 1 << BITRES : 0
  bits -= antiCollapseRsv

  // ---- clt_compute_allocation ----
  const result = yield* computeAllocation(
    dec,
    lm,
    channels,
    start,
    end,
    offsets,
    cap,
    allocTrim,
    bits,
  )

  return {
    bits: result.bits,
    ebits: result.ebits,
    finePriority: result.finePriority,
    codedBands: result.codedBands,
    intensity: result.intensity,
    dualStereo: result.dualStereo,
    allocTrim,
    offsets,
    antiCollapseRsv,
    balance: result.balance,
  }
}

/** clt_compute_allocation + interp_bits2pulses (rate.c). */
function* computeAllocation(
  dec: EcDecoder,
  lm: number,
  channels: number,
  start: number,
  end: number,
  offsets: number[],
  cap: number[],
  allocTrim: number,
  totalIn: number,
): Generator<DecodeStep, Omit<CeltAllocation, 'allocTrim' | 'offsets' | 'antiCollapseRsv'>> {
  const stereo = channels === 2
  let total = Math.max(totalIn, 0)
  const len = NB_EBANDS
  let skipStart = start
  const skipRsv = total >= 1 << BITRES ? 1 << BITRES : 0
  total -= skipRsv
  let intensityRsv = 0
  let dualStereoRsv = 0
  if (stereo) {
    intensityRsv = log2FracTable[end - start] ?? 0
    if (intensityRsv > total) {
      intensityRsv = 0
    } else {
      total -= intensityRsv
      dualStereoRsv = total >= 1 << BITRES ? 1 << BITRES : 0
      total -= dualStereoRsv
    }
  }

  const bits1 = new Array<number>(len).fill(0)
  const bits2 = new Array<number>(len).fill(0)
  const thresh = new Array<number>(len).fill(0)
  const trimOffset = new Array<number>(len).fill(0)

  for (let j = start; j < end; j++) {
    thresh[j] = Math.max(
      channels << BITRES,
      (3 * ((eband5ms[j + 1]! - eband5ms[j]!) << lm) << BITRES) >> 4,
    )
    trimOffset[j] =
      (channels *
        (eband5ms[j + 1]! - eband5ms[j]!) *
        (allocTrim - 5 - lm) *
        (end - j - 1) *
        (1 << (lm + BITRES))) >>
      6
    if (((eband5ms[j + 1]! - eband5ms[j]!) << lm) === 1) {
      trimOffset[j] -= channels << BITRES
    }
  }

  // The first bisection: find the allocation vector row.
  const nbAllocVectors = bandAllocation.length / NB_EBANDS // 11
  let lo = 1
  let hi = nbAllocVectors - 1
  do {
    let done = 0
    let psum = 0
    const mid = (lo + hi) >> 1
    for (let j = end - 1; j >= start; j--) {
      const n = eband5ms[j + 1]! - eband5ms[j]!
      let bitsj = ((channels * n * bandAllocation[mid * len + j]!) << lm) >> 2
      if (bitsj > 0) bitsj = Math.max(0, bitsj + trimOffset[j]!)
      bitsj += offsets[j]!
      if (bitsj >= thresh[j]! || done) {
        done = 1
        psum += Math.min(bitsj, cap[j]!)
      } else if (bitsj >= channels << BITRES) {
        psum += channels << BITRES
      }
    }
    if (psum > total) hi = mid - 1
    else lo = mid + 1
  } while (lo <= hi)
  hi = lo
  lo--

  for (let j = start; j < end; j++) {
    const n = eband5ms[j + 1]! - eband5ms[j]!
    let bits1j = ((channels * n * bandAllocation[lo * len + j]!) << lm) >> 2
    let bits2j =
      hi >= nbAllocVectors
        ? cap[j]!
        : ((channels * n * bandAllocation[hi * len + j]!) << lm) >> 2
    if (bits1j > 0) bits1j = Math.max(0, bits1j + trimOffset[j]!)
    if (bits2j > 0) bits2j = Math.max(0, bits2j + trimOffset[j]!)
    if (lo > 0) bits1j += offsets[j]!
    bits2j += offsets[j]!
    if (offsets[j]! > 0) skipStart = j
    bits2j = Math.max(0, bits2j - bits1j)
    bits1[j] = bits1j
    bits2[j] = bits2j
  }

  // ---- interp_bits2pulses ----
  return yield* interpBits2Pulses(
    dec,
    start,
    end,
    skipStart,
    bits1,
    bits2,
    thresh,
    cap,
    total,
    skipRsv,
    intensityRsv,
    dualStereoRsv,
    stereo,
    lm,
    channels,
  )
}

function* interpBits2Pulses(
  dec: EcDecoder,
  start: number,
  end: number,
  skipStart: number,
  bits1: number[],
  bits2: number[],
  thresh: number[],
  cap: number[],
  total: number,
  skipRsv: number,
  intensityRsvIn: number,
  dualStereoRsvIn: number,
  stereo: boolean,
  lm: number,
  channels: number,
): Generator<DecodeStep, Omit<CeltAllocation, 'allocTrim' | 'offsets' | 'antiCollapseRsv'>> {
  const bits = new Array<number>(NB_EBANDS).fill(0)
  const ebits = new Array<number>(NB_EBANDS).fill(0)
  const finePriority = new Array<number>(NB_EBANDS).fill(0)
  const allocFloor = channels << BITRES
  let intensityRsv = intensityRsvIn
  let dualStereoRsv = dualStereoRsvIn
  const logM = lm << BITRES

  // The second bisection: interpolate between the two rows.
  let lo = 0
  let hi = 1 << ALLOC_STEPS
  for (let i = 0; i < ALLOC_STEPS; i++) {
    const mid = (lo + hi) >> 1
    let psum = 0
    let done = 0
    for (let j = end - 1; j >= start; j--) {
      const tmp = bits1[j]! + ((mid * bits2[j]!) >> ALLOC_STEPS)
      if (tmp >= thresh[j]! || done) {
        done = 1
        psum += Math.min(tmp, cap[j]!)
      } else if (tmp >= allocFloor) {
        psum += allocFloor
      }
    }
    if (psum > total) hi = mid
    else lo = mid
  }
  let psum = 0
  let done = 0
  for (let j = end - 1; j >= start; j--) {
    let tmp = bits1[j]! + ((lo * bits2[j]!) >> ALLOC_STEPS)
    if (tmp < thresh[j]! && !done) {
      tmp = tmp >= allocFloor ? allocFloor : 0
    } else {
      done = 1
    }
    tmp = Math.min(tmp, cap[j]!)
    bits[j] = tmp
    psum += tmp
  }

  // The band-skipping walk (backwards from the end).
  let codedBands = end
  for (;; codedBands--) {
    const j = codedBands - 1
    if (j <= skipStart) {
      total += skipRsv
      break
    }
    let left = total - psum
    let percoeff = Math.floor(left / (eband5ms[codedBands]! - eband5ms[start]!))
    left -= (eband5ms[codedBands]! - eband5ms[start]!) * percoeff
    const rem = Math.max(left - (eband5ms[j]! - eband5ms[start]!), 0)
    const bandWidth = eband5ms[codedBands]! - eband5ms[j]!
    const bandBits = bits[j]! + percoeff * bandWidth + rem
    if (bandBits >= Math.max(thresh[j]!, allocFloor + (1 << BITRES))) {
      const skip = yield* dec.decodeBitLogp(1, `skip band ${j}`, {
        bits: ['code this band', 'skip — give its bits to lower bands'],
        destination: `bits[${j}] — the band\'s PVQ allocation`,
      })
      if (skip === 1) break
      psum += 1 << BITRES
      // (bandBits -= 1<<BITRES — only used by the encoder's checks.)
    }
    psum -= bits[j]! + intensityRsv
    if (intensityRsv > 0) intensityRsv = log2FracTable[j - start] ?? 0
    psum += intensityRsv
    if (bandBits >= allocFloor) {
      psum += allocFloor
      bits[j] = allocFloor
    } else {
      bits[j] = 0
    }
  }

  // Intensity and dual-stereo parameters.
  let intensity = 0
  if (intensityRsv > 0) {
    intensity = start + (
      yield* dec.decodeUint(codedBands + 1 - start, 'intensity stereo', {
        valueLabel: 'bands at or above this decode as intensity stereo (energy-only, phase collapsed)',
        destination: 'intensity_stereo — the stereo collapse point',
      })
    )
  }
  let dualStereo = 0
  if (intensity <= start) {
    total += dualStereoRsv
    dualStereoRsv = 0
  }
  if (dualStereoRsv > 0) {
    dualStereo = yield* dec.decodeBitLogp(1, 'dual stereo', {
      bits: ['joint — the channels share the bit pool', 'dual — each channel gets its own allocation'],
      destination: 'the per-channel bit split',
    })
  }

  // Distribute the remaining bits.
  let left = total - psum
  let percoeff = Math.floor(left / (eband5ms[codedBands]! - eband5ms[start]!))
  left -= (eband5ms[codedBands]! - eband5ms[start]!) * percoeff
  for (let j = start; j < codedBands; j++) {
    bits[j]! += percoeff * (eband5ms[j + 1]! - eband5ms[j]!)
  }
  for (let j = start; j < codedBands; j++) {
    const tmp = Math.min(left, eband5ms[j + 1]! - eband5ms[j]!)
    bits[j]! += tmp
    left -= tmp
  }

  // The fine-energy split.
  let balance = 0
  for (let j = start; j < codedBands; j++) {
    const n0 = eband5ms[j + 1]! - eband5ms[j]!
    const n = n0 << lm
    const bit = bits[j]! + balance
    let excess = 0

    if (n > 1) {
      excess = Math.max(bit - cap[j]!, 0)
      bits[j] = bit - excess

      const den =
        channels * n + (stereo && n > 2 && !dualStereo && j < intensity ? 1 : 0)
      const nclogN = den * (logNOf(j) + logM)

      let offset = (nclogN >> 1) - den * 21 /* FINE_OFFSET */
      if (n === 2) offset += (den << BITRES) >> 2
      if (bits[j]! + offset < den * 2 * (1 << BITRES)) {
        offset += nclogN >> 2
      } else if (bits[j]! + offset < den * 3 * (1 << BITRES)) {
        offset += nclogN >> 3
      }

      let eb = bits[j]! + offset + (den << (BITRES - 1))
      eb = Math.floor(eb / den) >> BITRES
      ebits[j] = Math.max(0, eb)

      if (channels * ebits[j]! > bits[j]! >> BITRES) {
        ebits[j] = bits[j]! >> (stereo ? 1 : 0) >> BITRES
      }
      ebits[j] = Math.min(ebits[j]!, MAX_FINE_BITS)
      finePriority[j] = ebits[j]! * (den << BITRES) >= bits[j]! + offset ? 1 : 0
      bits[j] = bits[j]! - (channels * ebits[j]! << BITRES)
    } else {
      excess = Math.max(0, bit - (channels << BITRES))
      bits[j] = bit - excess
      ebits[j] = 0
      finePriority[j] = 1
    }

    if (excess > 0) {
      const extraFine = Math.min(excess >> (stereo ? BITRES + 1 : BITRES), MAX_FINE_BITS - ebits[j]!)
      ebits[j]! += extraFine
      const extraBits = extraFine * channels * (1 << BITRES)
      finePriority[j] = extraBits >= excess - balance ? 1 : 0
      excess -= extraBits
    }
    balance = excess > 0 ? excess : 0
    if (balance < 0) balance = 0
  }

  // The skipped bands: all bits go to fine energy.
  for (let j = codedBands; j < end; j++) {
    ebits[j] = bits[j]! >> (stereo ? 1 : 0) >> BITRES
    bits[j] = 0
    finePriority[j] = ebits[j]! < 1 ? 1 : 0
  }

  return { bits, ebits, finePriority, codedBands, intensity, dualStereo, balance }
}

/** logN[j] in Q11 (the static logN400 table, indexed by band). */
export const logN400: readonly number[] = [
  0, 0, 0, 0, 0, 0, 0, 0, 8, 8, 8, 8, 16, 16, 16, 21, 21, 24, 29, 34, 36,
]

function logNOf(band: number): number {
  return logN400[band] ?? 0
}

