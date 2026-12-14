/**
 * silk_decode_parameters (silk/decode_parameters.c), decode side:
 * dequantize the gains, decode the NLSFs into the LPC coefficients
 * (with the cross-frame interpolation), and derive the pitch lags and
 * LTP codebook vectors. Each result lands as a step.
 */
import type { DecodeStep } from '../../steps'
import type { EcDecoder } from '../ec'
import { gainsDequant } from './gains'
import { nlsfDecode, nlsf2a } from './nlsf'
import { decodePitchLags, type SilkFrameIndices } from './indices'
import { LTP_GAIN_VQ_0, LTP_GAIN_VQ_1, LTP_GAIN_VQ_2, LTP_SCALES_Q14 } from './tables'
import { CODE_CONDITIONALLY, TYPE_VOICED, type SilkChannelState } from './state'

/** The LTP filter order (LTP_ORDER). */
export const LTP_ORDER = 5

/** The decoded frame parameters (silk_decoder_control). */
export interface SilkFrameParams {
  /** The per-subframe gains, Q16. */
  gains: number[]
  /** The current frame's NLSFs, Q15 (before interpolation). */
  nlsf: number[]
  /** The interpolated (first half) + final (second half) LPC coefs, Q12. */
  predCoef: [number[], number[]]
  /** The per-subframe pitch lags (voiced; 0 otherwise). */
  pitchL: number[]
  /** The LTP codebook vectors per subframe, Q14 (voiced). */
  ltpCoef: number[]
  /** The LTP scaling, Q14 (voiced). */
  ltpScaleQ14: number
}

/**
 * Decode one frame's parameters from its indices — mutating the
 * channel state (gain hysteresis + the NLSF interpolation memory).
 * `condCoding` mirrors dec_API.c (the gains' first-subframe coding).
 */
export function* decodeSilkParameters(
  dec: EcDecoder,
  ch: SilkChannelState,
  indices: SilkFrameIndices,
  condCoding: number,
  channelIx: number,
): Generator<DecodeStep, SilkFrameParams> {
  const sub = channelIx === 0 ? 'mid' : 'side'
  const conditional = condCoding === CODE_CONDITIONALLY

  // ---- gains ----
  const { gains, prevInd } = gainsDequant(
    indices.gainsIndices,
    ch.lastGainIndex,
    conditional,
    ch.nbSubfr,
  )
  ch.lastGainIndex = prevInd
  {
    const gainDb = gains.map((g) => Math.log2(Math.max(g, 1) / 65536) * 10)
    const pos = dec.bitPos()
    yield {
      type: 'silk:gain',
      category: 'silk',
      bitStart: pos,
      bitEnd: pos,
      packetIndex: dec.packetIndex,
      channel: channelIx,
      gains,
      gainsDb: gains.map((g) => Math.log2(Math.max(g, 1) / 65536) * 10),
      description: `Gains (ch ${sub}): ${gainDb.map((db, i) => `${i === 0 ? '' : '→ '}${db.toFixed(1)} dB`).join(', ')} — uniform in log scale, delta-coded between subframes`,
    }
  }

  // ---- NLSFs → LPC ----
  const nlsf = nlsfDecode(indices.nlsfIndices, ch.nlsfCodebook)
  const a1 = nlsf2a(nlsf, ch.lpcOrder)
  let interpCoef = indices.nlsfInterpCoefQ2
  if (ch.firstFrameAfterReset === 1) {
    // A reset frame does not interpolate (decode_parameters.c).
    interpCoef = 4
  }
  let a0: number[]
  if (interpCoef < 4) {
    const nlsf0 = new Array<number>(ch.lpcOrder)
    for (let i = 0; i < ch.lpcOrder; i++) {
      nlsf0[i] = ch.prevNLSF[i]! + ((interpCoef * (nlsf[i]! - ch.prevNLSF[i]!)) >> 2)
    }
    a0 = nlsf2a(nlsf0, ch.lpcOrder)
    yield {
      type: 'silk:lsf',
      category: 'silk',
      bitStart: dec.bitPos(),
      bitEnd: dec.bitPos(),
      packetIndex: dec.packetIndex,
      channel: channelIx,
      nlsf0,
      nlsf,
      predCoef: [a0, a1],
      interpolated: true,
      interpCoefQ2: interpCoef,
      description: `LSFs (ch ${sub}): stage-1 vector ${indices.nlsfIndices[0]} + ${ch.lpcOrder} residuals → the spectral envelope; interpolated (coef ${interpCoef}/4) with the previous frame for the first half`,
    }
  } else {
    a0 = a1
    yield {
      type: 'silk:lsf',
      category: 'silk',
      bitStart: dec.bitPos(),
      bitEnd: dec.bitPos(),
      packetIndex: dec.packetIndex,
      channel: channelIx,
      nlsf0: nlsf,
      nlsf,
      predCoef: [a0, a1],
      interpolated: false,
      interpCoefQ2: interpCoef,
      description: `LSFs (ch ${sub}): stage-1 vector ${indices.nlsfIndices[0]} + ${ch.lpcOrder} residuals → the spectral envelope (no interpolation this frame)`,
    }
  }
  ch.prevNLSF = nlsf
  ch.firstFrameAfterReset = 0

  // ---- pitch + LTP (voiced frames) ----
  let pitchL: number[] = new Array<number>(ch.nbSubfr).fill(0)
  const ltpCoef: number[] = []
  let ltpScaleQ14 = 0
  if (indices.signalType === TYPE_VOICED) {
    pitchL = decodePitchLags(indices.lagIndex, indices.contourIndex, ch.fs_kHz, ch.nbSubfr)
    const cbk = [LTP_GAIN_VQ_0, LTP_GAIN_VQ_1, LTP_GAIN_VQ_2][indices.perIndex] ?? LTP_GAIN_VQ_0
    for (let k = 0; k < ch.nbSubfr; k++) {
      const ix = indices.ltpIndices[k] ?? 0
      for (let i = 0; i < LTP_ORDER; i++) {
        // The Q7 codebook shifted to Q14.
        ltpCoef.push(cbk[ix * LTP_ORDER + i]! << 7)
      }
    }
    ltpScaleQ14 = LTP_SCALES_Q14[indices.ltpScaleIndex] ?? 0
  }

  return { gains, nlsf, predCoef: [a0, a1], pitchL, ltpCoef, ltpScaleQ14 }
}
