/**
 * The CELT frame opening + energy envelope (RFC 6716 §4.3.1–4.3.2,
 * libopus celt_decoder.c / quant_bands.c ports): silence, the optional
 * post-filter header, the transient and intra flags, the Laplace-coded
 * coarse energies per band, the time-frequency resolution changes, and
 * the spreading decision — every read a step.
 */
import type { DecodeStep } from '../../steps'
import { EcDecoder } from '../ec'
import { ecLaplaceDecode } from './laplace'
import {
  betaCoef,
  betaIntra,
  eProbModel,
  NB_EBANDS,
  predCoef,
  spreadIcdf,
  tapsetIcdf,
  tfSelectTable,
} from './tables'
import { decodeCeltAllocation, type CeltAllocation } from './rate'

/** The energy state carried between a stream's frames. */
export interface CeltEnergyState {
  /** oldBandE per channel × band (log2 units). */
  oldBandE: Float64Array[]
}

/** A fresh stream's energy state (very low energies everywhere). */
export function initialEnergyState(channels: number): CeltEnergyState {
  return {
    oldBandE: Array.from({ length: channels }, () => new Float64Array(NB_EBANDS).fill(-28)),
  }
}

export interface CeltFrameOpening {
  silence: boolean
  /** Post-filter (decoded when the frame starts the stream's CELT run). */
  postfilter?: { pitch: number; gain: number; tapset: number }
  isTransient: boolean
  intra: boolean
  /** Coarse energy per channel × band (log2 units), AFTER this frame. */
  energies: Float64Array[]
  /** The decoded coarse deltas (qi) per channel × band. */
  deltas: number[][]
  /** Per-band tf resolution change (0 = full frame, negative = shorter). */
  tfRes: number[]
  /** The spreading decision (index into SPREAD_NAMES). */
  spread: number
  /** The bit allocation + fine energy (when the budget allowed it). */
  allocation?: CeltAllocation
  /** Fine energy per channel × band (added to the coarse energies). */
  fineEnergies?: Float64Array[]
  /** The EC state after the opening — the PVQ stage takes over. */
  tell: number
}

/**
 * Decode one CELT frame's opening through the energy envelope, emitting
 * steps. `state` carries the inter-frame energy prediction; pass the
 * initial state for the stream's first frame.
 */
export function* decodeCeltOpening(
  dec: EcDecoder,
  state: CeltEnergyState,
  lm: number,
  channels: number,
  end: number,
): Generator<DecodeStep, CeltFrameOpening> {
  const totalBits = (dec.endByte - dec.startByte) * 8
  let tell = dec.tell

  // ---- silence ----
  let silence = false
  if (tell >= totalBits) {
    silence = true
  } else if (tell === 1) {
    silence = (yield* dec.decodeBitLogp(15, 'silence')) === 1
    tell = dec.tell
  }
  if (silence) {
    return {
      silence: true,
      isTransient: false,
      intra: false,
      energies: state.oldBandE.map((e) => e.slice()),
      deltas: Array.from({ length: channels }, () => []),
      tfRes: new Array(NB_EBANDS).fill(0),
      spread: 2,
      tell: dec.tell,
    }
  }

  // ---- post-filter header (only at the start of the CELT data) ----
  let postfilter: CeltFrameOpening['postfilter']
  if (tell + 16 <= totalBits) {
    const present = yield* dec.decodeBitLogp(1, 'post-filter present')
    if (present === 1) {
      const octave = yield* dec.decodeUint(6, 'post-filter pitch octave')
      const pitchBits = yield* dec.decodeBits(4 + octave, 'post-filter pitch offset')
      const pitch = (16 << octave) + pitchBits - 1
      const qg = yield* dec.decodeBits(3, 'post-filter gain')
      let tapset = 0
      if (dec.tell + 2 <= totalBits) {
        tapset = yield* dec.decodeIcdf(new Uint8Array(tapsetIcdf), 2, 'post-filter tap set')
      }
      postfilter = { pitch, gain: qg, tapset }
      tell = dec.tell
    }
  }

  // ---- transient flag (multi-MDCT frames) ----
  let isTransient = false
  if (lm > 0 && tell + 3 <= totalBits) {
    isTransient = (yield* dec.decodeBitLogp(3, 'transient')) === 1
    tell = dec.tell
  }

  // ---- intra (energy prediction reset) ----
  let intra = false
  if (tell + 3 <= totalBits) {
    intra = (yield* dec.decodeBitLogp(3, 'intra frame (energy prediction reset)')) === 1
  }

  // ---- coarse energies (Laplace-coded deltas against the prediction) ----
  const probModel = eProbModel[lm]![intra ? 1 : 0]!
  const coef = intra ? 0 : predCoef[lm]!
  const beta = intra ? betaIntra : betaCoef[lm]!
  const budget = totalBits
  const energies = state.oldBandE.map((e) => e.slice())
  const deltas: number[][] = Array.from({ length: channels }, () => [])

  for (let c = 0; c < channels; c++) {
    const prev = [0, 0]
    for (let i = 0; i < end; i++) {
      tell = dec.tell
      let qi: number
      if (budget - tell >= 15) {
        const pi = 2 * Math.min(i, 20)
        qi = yield* ecLaplaceDecode(dec, probModel[pi]! << 7, probModel[pi + 1]! << 6)
      } else if (budget - tell >= 2) {
        // The tiny-budget fallback (rare in practice).
        const s = yield* dec.decodeIcdf(new Uint8Array([2, 1, 0]), 2, 'small energy delta')
        qi = ((s >> 1) ^ -(s & 1)) as number
      } else if (budget - tell >= 1) {
        qi = -((yield* dec.decodeBitLogp(1, 'energy delta sign')) as number)
      } else {
        qi = -1
      }
      deltas[c]!.push(qi)

      const oldE = Math.max(-9, energies[c]![i]!)
      const q = qi // the 6 dB step is 1 in log2 units
      let tmp = coef * oldE + prev[c]! + q
      tmp = Math.min(28, Math.max(-28, tmp))
      energies[c]![i] = tmp
      prev[c] = prev[c]! + q - beta * q
    }
  }

  // ---- time-frequency resolution changes per band ----
  const tfRes = new Array<number>(NB_EBANDS).fill(0)
  {
    let tfSelectRsv = lm > 0 && dec.tell + 2 <= totalBits
    const logp = isTransient ? 4 : 5
    let tfChanged = 0
    let curr = 0
    for (let i = 0; i < end; i++) {
      if (i !== 0) {
        const bit = yield* dec.decodeBitLogp(logp, `tf change band ${i}`)
        curr ^= bit
        tfChanged |= curr
      }
      tfRes[i] = curr
    }
    let tfSelect = 0
    if (tfSelectRsv) {
      // Only decode tf_select if it can change the outcome.
      const table = tfSelectTable[lm]!
      if (
        table[4 * (isTransient ? 1 : 0) + 0 + tfChanged] !==
        table[4 * (isTransient ? 1 : 0) + 2 + tfChanged]
      ) {
        tfSelect = yield* dec.decodeBitLogp(1, 'tf select')
      } else {
        tfSelectRsv = false
      }
    }
    for (let i = 0; i < end; i++) {
      tfRes[i] = tfSelectTable[lm]![4 * (isTransient ? 1 : 0) + 2 * tfSelect + tfRes[i]]!
    }
  }

  // ---- spreading decision ----
  tell = dec.tell
  let spread = 2 // SPREAD_NORMAL
  if (tell + 4 <= totalBits) {
    spread = yield* dec.decodeIcdf(new Uint8Array(spreadIcdf), 5, 'spreading decision')
  }

  // ---- the bit allocation + fine energy ----
  const allocation = yield* decodeCeltAllocation(dec, lm, channels, 0, end, isTransient)

  // Fine energy: B_i raw bits per band, refining the coarse value.
  const fineEnergies = energies.map((e) => e.slice())
  for (let i = 0; i < end; i++) {
    const extra = allocation.ebits[i]!
    if (extra <= 0) continue
    if (dec.tell + channels * extra > totalBits) continue
    for (let c = 0; c < channels; c++) {
      const q2 = yield* dec.decodeBits(extra, `fine energy ch${c} band ${i}`)
      const offset = (q2 + 0.5) * (1 << (14 - extra)) * (1 / 16384) - 0.5
      fineEnergies[c]![i] = fineEnergies[c]![i]! + offset
    }
  }

  return {
    silence: false,
    postfilter,
    isTransient,
    intra,
    energies,
    deltas,
    tfRes,
    spread,
    allocation,
    fineEnergies,
    tell: dec.tell,
  }
}

/** Format the coarse-energy reading for the step description. */
export function describeEnergy(c: number, band: number, qi: number, energy: number): string {
  return `Coarse energy ch${c} band ${band}: delta ${qi >= 0 ? '+' : ''}${qi} (6 dB steps) → ${energy.toFixed(1)} log2 units`
}

