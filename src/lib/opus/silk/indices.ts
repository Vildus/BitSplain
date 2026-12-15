/**
 * silk_decode_indices (silk/decode_indices.c): the side information —
 * signal type, quantizer offset, the per-subframe gain indices, the
 * two-stage NLSF codebook path, the LSF interpolation factor, the
 * pitch-lag / LTP indices (voiced frames) and the excitation seed.
 * Every EC read a step; the values land in a SilkFrameIndices.
 */
import type { DecodeStep } from '../../steps'
import type { EcDecoder } from '../ec'
import { gainsDequant } from './gains'
import { nlsfDecode, nlsfUnpack } from './nlsf'
import {
  CB_LAGS_STAGE2,
  CB_LAGS_STAGE2_10MS,
  CB_LAGS_STAGE3,
  CB_LAGS_STAGE3_10MS,
  DELTA_GAIN_ICDF,
  GAIN_ICDF,
  LTP_GAIN_ICDF_0,
  LTP_GAIN_ICDF_1,
  LTP_GAIN_ICDF_2,
  LTP_PER_INDEX_ICDF,
  LTP_SCALE_ICDF,
  NLSF_EXT_ICDF,
  NLSF_INTERP_FACTOR_ICDF,
  NLSF_QUANT_MAX_AMPLITUDE,
  PITCH_CONTOUR_10MS_ICDF,
  PITCH_CONTOUR_10MS_NB_ICDF,
  PITCH_CONTOUR_ICDF,
  PITCH_CONTOUR_NB_ICDF,
  PITCH_DELTA_ICDF,
  PITCH_LAG_ICDF,
  TYPE_OFFSET_NO_VAD_ICDF,
  TYPE_OFFSET_VAD_ICDF,
  UNIFORM4_ICDF,
  UNIFORM4_ICDF as PITCH_LOW_BITS_8K,
  UNIFORM6_ICDF,
  UNIFORM8_ICDF,
} from './tables'
import { limit, smulbb } from './sigproc'
import {
  CODE_CONDITIONALLY,
  CODE_INDEPENDENTLY,
  TYPE_VOICED,
  type SilkChannelState,
} from './state'

/** The decoded side-information indices (SideInfoIndices). */
export interface SilkFrameIndices {
  signalType: number
  quantOffsetType: number
  gainsIndices: number[]
  /** [0] = the stage-1 codebook index; [1..order] = stage-2 residuals. */
  nlsfIndices: number[]
  nlsfInterpCoefQ2: number
  lagIndex: number
  contourIndex: number
  perIndex: number
  ltpIndices: number[]
  ltpScaleIndex: number
  seed: number
}

/** The pitch contour tables per rate × subframe count (decoder_set_fs.c). */
function contourTableFor(fs_kHz: number, nbSubfr: number): Uint8Array {
  if (fs_kHz === 8) {
    return nbSubfr === 4 ? new Uint8Array(PITCH_CONTOUR_NB_ICDF) : new Uint8Array(PITCH_CONTOUR_10MS_NB_ICDF)
  }
  return nbSubfr === 4 ? new Uint8Array(PITCH_CONTOUR_ICDF) : new Uint8Array(PITCH_CONTOUR_10MS_ICDF)
}

/** The pitch-lag low-bits table per rate (decoder_set_fs.c). */
function lowBitsTableFor(fs_kHz: number): Uint8Array {
  if (fs_kHz === 16) return new Uint8Array(UNIFORM8_ICDF)
  if (fs_kHz === 12) return new Uint8Array(UNIFORM6_ICDF)
  return new Uint8Array(PITCH_LOW_BITS_8K)
}

/**
 * Decode one frame's side information. `frameIndex` is the frame within
 * the packet (the VAD flag lookup), `condCoding` mirrors dec_API.c.
 */
export function* decodeSilkIndices(
  dec: EcDecoder,
  ch: SilkChannelState,
  frameIndex: number,
  condCoding: number,
  channelIx: number,
  decodeLbrr = false,
): Generator<DecodeStep, SilkFrameIndices> {
  const sub = channelIx === 0 ? 'mid' : 'side'

  // ---- signal type and quantizer offset ----
  const vad = decodeLbrr || ch.vadFlags[frameIndex] === 1
  let ix: number
  if (vad) {
    ix = (yield* dec.decodeIcdf(new Uint8Array(TYPE_OFFSET_VAD_ICDF), 8, `signal type + quantizer offset (ch ${sub}${decodeLbrr ? ', LBRR' : ', VAD'})`)) + 2
  } else {
    ix = yield* dec.decodeIcdf(new Uint8Array(TYPE_OFFSET_NO_VAD_ICDF), 8, `signal type + quantizer offset (ch ${sub}, no VAD)`)
  }
  const signalType = ix >> 1
  const quantOffsetType = ix & 1
  if (!decodeLbrr) {
    // The frame's first landing: the signal type (the frame chips'
    // voiced/unvoiced/no-activity).
    yield {
      type: 'silk:type',
      category: 'silk',
      bitStart: dec.bitPos(),
      bitEnd: dec.bitPos(),
      packetIndex: dec.packetIndex,
      channel: channelIx,
      signalType,
      quantOffsetType,
      description: `Signal type (ch ${sub}): ${['no activity', 'unvoiced', 'voiced'][signalType]}${vad ? ' (VAD on)' : ''} — the frame's first decision, before any parameter decodes`,
    }
  }

  // ---- gains ----
  const gainsIndices = new Array<number>(ch.nbSubfr).fill(0)
  const conditional = condCoding === CODE_CONDITIONALLY
  /** One subframe's gain landing: dequant the partial index vector
   *  (pure function of the indices read so far) and emit it. */
  const emitGain = function* (k: number, tail: string): Generator<DecodeStep, void> {
    if (decodeLbrr) return
    const { gains } = gainsDequant(gainsIndices.slice(0, k + 1), ch.lastGainIndex, conditional, k + 1)
    // True dB of the Q16 amplitude gain — the codec's own quantizer is
    // uniform in this scale (2..88 dB, 64 levels ≈ 1.36 dB/step).
    const gainsDb = gains.map((g) => 20 * Math.log10(Math.max(g, 1) / 65536))
    yield {
      type: 'silk:gain',
      category: 'silk',
      bitStart: dec.bitPos(),
      bitEnd: dec.bitPos(),
      packetIndex: dec.packetIndex,
      channel: channelIx,
      subframe: k,
      gains,
      gainsDb,
      description: `Gain subframe ${k} (ch ${sub}): ${gainsDb[k]!.toFixed(1)} dB${tail}`,
    }
  }
  if (conditional) {
    gainsIndices[0] = yield* dec.decodeIcdf(new Uint8Array(DELTA_GAIN_ICDF), 8, `gain index subframe 0 (ch ${sub}, conditional)`)
    yield* emitGain(0, ' — the frame\'s base level, delta-coded from the previous frame\'s last gain')
  } else {
    const msb = yield* dec.decodeIcdf(
      new Uint8Array(GAIN_ICDF.slice(signalType * 8, signalType * 8 + 8)),
      8,
      `gain index subframe 0 MSBs (ch ${sub}, ${['no-activity', 'unvoiced', 'voiced'][signalType]})`,
    )
    const lsb = yield* dec.decodeIcdf(new Uint8Array(UNIFORM8_ICDF), 8, `gain index subframe 0 LSBs (ch ${sub})`)
    gainsIndices[0] = (msb << 3) + lsb
    yield* emitGain(0, ` — the frame's base level from the ${['no-activity', 'unvoiced', 'voiced'][signalType]}-signal gain table`)
  }
  for (let i = 1; i < ch.nbSubfr; i++) {
    gainsIndices[i] = yield* dec.decodeIcdf(new Uint8Array(DELTA_GAIN_ICDF), 8, `gain delta subframe ${i} (ch ${sub})`)
    yield* emitGain(i, ' — a delta from the previous subframe')
  }

  // ---- the NLSF codebook path ----
  const cb = ch.nlsfCodebook
  const nlsfIndices = new Array<number>(cb.order + 1).fill(0)
  nlsfIndices[0] = yield* dec.decodeIcdf(
    new Uint8Array(cb.cb1Icdf.slice(((signalType >> 1) * cb.nVectors), ((signalType >> 1) * cb.nVectors) + cb.nVectors)),
    8,
    `LSF stage-1 vector (ch ${sub})`,
  )
  // The stage-2 entropy table selection for this stage-1 vector.
  const { ecIx } = nlsfUnpack(cb, nlsfIndices[0]!)
  /** The estimated NLSF for display: the landed residuals exact, the
   *  unread at their predicted values (a zero residual = the pure
   *  prediction — exactly the stage-1 estimate). */
  const emitLsf = function* (coefficient: number, desc: string): Generator<DecodeStep, void> {
    if (decodeLbrr) return
    yield {
      type: 'silk:lsf',
      category: 'silk',
      bitStart: dec.bitPos(),
      bitEnd: dec.bitPos(),
      packetIndex: dec.packetIndex,
      channel: channelIx,
      stage: coefficient < 0 ? 'stage1' : 'residual',
      coefficient: coefficient < 0 ? undefined : coefficient,
      nlsfSoFar: nlsfDecode(nlsfIndices, cb),
      description: desc,
    }
  }
  yield* emitLsf(-1, `LSF stage-1 (ch ${sub}): codebook vector ${nlsfIndices[0]} — the coarse envelope; the residuals refine it coefficient by coefficient`)
  for (let i = 0; i < cb.order; i++) {
    let v = yield* dec.decodeIcdf(
      new Uint8Array(cb.ecIcdf.slice(ecIx[i]!, ecIx[i]! + 9)),
      8,
      `LSF stage-2 residual ${i} (ch ${sub})`,
    )
    if (v === 0) {
      v -= yield* dec.decodeIcdf(new Uint8Array(NLSF_EXT_ICDF), 8, `LSF residual ${i} escape − (ch ${sub})`)
    } else if (v === 2 * NLSF_QUANT_MAX_AMPLITUDE) {
      v += yield* dec.decodeIcdf(new Uint8Array(NLSF_EXT_ICDF), 8, `LSF residual ${i} escape + (ch ${sub})`)
    }
    nlsfIndices[i + 1] = v - NLSF_QUANT_MAX_AMPLITUDE
    yield* emitLsf(i, `LSF residual ${i + 1}/${cb.order} (ch ${sub}): coefficient ${i}'s notch refines${v === 0 || v === 2 * NLSF_QUANT_MAX_AMPLITUDE ? ' (an escape-extended residual)' : ''}`)
  }

  // ---- the LSF interpolation factor (20 ms+ frames only) ----
  let nlsfInterpCoefQ2 = 4
  if (ch.nbSubfr === 4) {
    nlsfInterpCoefQ2 = yield* dec.decodeIcdf(new Uint8Array(NLSF_INTERP_FACTOR_ICDF), 8, `LSF interpolation factor (ch ${sub})`)
  }

  // ---- pitch lags, LTP, scaling (voiced frames) ----
  let lagIndex = 0
  let contourIndex = 0
  let perIndex = 0
  const ltpIndices: number[] = []
  let ltpScaleIndex = 0
  if (signalType === TYPE_VOICED) {
    let decodeAbsolute = true
    if (condCoding === CODE_CONDITIONALLY && ch.ecPrevSignalType === TYPE_VOICED) {
      const delta = yield* dec.decodeIcdf(new Uint8Array(PITCH_DELTA_ICDF), 8, `pitch lag delta (ch ${sub})`)
      if (delta > 0) {
        lagIndex = ch.ecPrevLagIndex + (delta - 9)
        decodeAbsolute = false
      }
    }
    if (decodeAbsolute) {
      const coarse = yield* dec.decodeIcdf(new Uint8Array(PITCH_LAG_ICDF), 8, `pitch lag index (ch ${sub})`)
      const fine = yield* dec.decodeIcdf(lowBitsTableFor(ch.fs_kHz), 8, `pitch lag low bits (ch ${sub})`)
      lagIndex = coarse * (ch.fs_kHz >> 1) + fine
    }
    ch.ecPrevLagIndex = lagIndex

    contourIndex = yield* dec.decodeIcdf(contourTableFor(ch.fs_kHz, ch.nbSubfr), 8, `pitch contour (ch ${sub})`)
    if (!decodeLbrr) {
      // The lags derive from the index + contour together — the dots
      // land here, at their true bit position.
      const lags = decodePitchLags(lagIndex, contourIndex, ch.fs_kHz, ch.nbSubfr)
      yield {
        type: 'silk:pitch',
        category: 'silk',
        bitStart: dec.bitPos(),
        bitEnd: dec.bitPos(),
        packetIndex: dec.packetIndex,
        channel: channelIx,
        lags,
        description: `Pitch (ch ${sub}): ${(ch.fs_kHz * 1000 / (lags[0] ?? 1)).toFixed(0)} Hz — the lag index + contour resolve to ${ch.nbSubfr} subframe lags (${lags.join(', ')} samples)`,
      }
    }

    perIndex = yield* dec.decodeIcdf(new Uint8Array(LTP_PER_INDEX_ICDF), 8, `LTP codebook set (ch ${sub})`)
    for (let k = 0; k < ch.nbSubfr; k++) {
      ltpIndices.push(yield* dec.decodeIcdf(ltpGainIcdf(perIndex), 8, `LTP codebook index subframe ${k} (ch ${sub})`))
    }
    if (condCoding === CODE_INDEPENDENTLY) {
      ltpScaleIndex = yield* dec.decodeIcdf(new Uint8Array(LTP_SCALE_ICDF), 8, `LTP scaling (ch ${sub})`)
    } else {
      ltpScaleIndex = 0
    }
  }
  ch.ecPrevSignalType = signalType

  // ---- the excitation seed ----
  const seed = yield* dec.decodeIcdf(new Uint8Array(UNIFORM4_ICDF), 8, `excitation seed (ch ${sub})`)

  return {
    signalType,
    quantOffsetType,
    gainsIndices,
    nlsfIndices,
    nlsfInterpCoefQ2,
    lagIndex,
    contourIndex,
    perIndex,
    ltpIndices,
    ltpScaleIndex,
    seed,
  }
}

/** The LTP gain icdf table per PERIndex. */
function ltpGainIcdf(perIndex: number): Uint8Array {
  const tables = [LTP_GAIN_ICDF_0, LTP_GAIN_ICDF_1, LTP_GAIN_ICDF_2]
  return new Uint8Array(tables[perIndex] ?? tables[0]!)
}

/**
 * silk_decode_pitch (decode_pitch.c): the lag index + contour → the
 * per-subframe pitch lags.
 */
export function decodePitchLags(
  lagIndex: number,
  contourIndex: number,
  fs_kHz: number,
  nbSubfr: number,
): number[] {
  let table: readonly number[]
  let cbkSize: number
  if (fs_kHz === 8) {
    if (nbSubfr === 4) {
      table = CB_LAGS_STAGE2
      cbkSize = 11 // PE_NB_CBKS_STAGE2_EXT
    } else {
      table = CB_LAGS_STAGE2_10MS
      cbkSize = 3 // PE_NB_CBKS_STAGE2_10MS
    }
  } else {
    if (nbSubfr === 4) {
      table = CB_LAGS_STAGE3
      cbkSize = 34 // PE_NB_CBKS_STAGE3_MAX
    } else {
      table = CB_LAGS_STAGE3_10MS
      cbkSize = 12 // PE_NB_CBKS_STAGE3_10MS
    }
  }
  const minLag = smulbb(2, fs_kHz)
  const maxLag = smulbb(18, fs_kHz)
  const lag = minLag + lagIndex
  const pitchLags: number[] = []
  for (let k = 0; k < nbSubfr; k++) {
    // matrix_ptr(table, k, contourIndex, cbkSize)
    pitchLags.push(limit(lag + table[k * cbkSize + contourIndex]!, minLag, maxLag))
  }
  return pitchLags
}
