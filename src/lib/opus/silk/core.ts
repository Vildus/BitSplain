/**
 * silk_decode_core (silk/decode_core.c): the inverse NSQ — the
 * excitation plus the long-term (pitch) prediction filtered through
 * the short-term (LPC) prediction filter, scaled by the per-subframe
 * gains. All int arithmetic (Q-domains as in the C), so the output is
 * exactly reproducible.
 */
import type { DecodeStep } from '../../steps'
import type { EcDecoder } from '../ec'
import type { SilkFrameIndices } from './indices'
import type { SilkFrameParams } from './parameters'
import { LTP_ORDER } from './parameters'
import type { SilkChannelState } from './state'
import { TYPE_VOICED } from './state'
import {
  addSat32,
  div32VarQ,
  i16,
  i32,
  inverse32VarQ,
  lpcAnalysisFilter,
  lshiftSat32,
  rand32,
  rshiftRound,
  smlawb,
  smulwb,
  smulww,
  sat16,
} from './sigproc'

/** silk_Quantization_Offsets_Q10 (tables_other.c): [type>>1][offset]. */
const QUANTIZATION_OFFSETS_Q10: readonly number[][] = [
  [100, 240], // unvoiced
  [32, 100], // voiced
]

/** QUANT_LEVEL_ADJUST_Q10 << 4. */
const QUANT_LEVEL_ADJUST_Q14 = 80 << 4

/** The LTP memory: 20 ms (define.h). */
export const LTP_MEM_LENGTH_MS = 20

/**
 * Decode one frame's speech — mutating the channel state (the LPC
 * filter memory, the pitch buffer, the previous gain). Returns the
 * frame's int16 samples at the internal rate. Yields one step per
 * synthesis stage (excitation → LTP → LPC) so the pipeline is
 * visible; the stages consume no bits (the synthesis is pure math
 * over what the reads already produced), so they anchor at the
 * frame's last read position.
 */
export function* decodeSilkCore(
  dec: EcDecoder,
  ch: SilkChannelState,
  indices: SilkFrameIndices,
  params: SilkFrameParams,
  pulses: number[],
  channelIx: number,
  frameIndex: number,
): Generator<DecodeStep, number[]> {
  const frameLength = ch.frameLength
  const subfrLength = frameLength / ch.nbSubfr
  const ltpMemLength = LTP_MEM_LENGTH_MS * ch.fs_kHz

  const offsetQ10 = QUANTIZATION_OFFSETS_Q10[indices.signalType >> 1]![indices.quantOffsetType]!
  const nlsfInterpFlag = indices.nlsfInterpCoefQ2 < 4 ? 1 : 0

  // ---- the excitation: pulses + the deadzone offset + RNG signs ----
  let randSeed = indices.seed
  const excQ14 = new Array<number>(frameLength)
  for (let i = 0; i < frameLength; i++) {
    randSeed = rand32(randSeed)
    let e = pulses[i]! << 14
    if (e > 0) {
      e -= QUANT_LEVEL_ADJUST_Q14
    } else if (e < 0) {
      e += QUANT_LEVEL_ADJUST_Q14
    }
    e += offsetQ10 << 4
    if (randSeed < 0) {
      e = -e
    }
    excQ14[i] = i32(e)
    randSeed = i32(randSeed + pulses[i]!)
  }

  // ---- the synthesis loop, per subframe ----
  const sLPCQ14 = new Array<number>(subfrLength + 16)
  for (let i = 0; i < 16; i++) sLPCQ14[i] = ch.sLPCQ14Buf[i]!
  const sLTP = new Array<number>(ltpMemLength)
  const sLTPQ15 = new Array<number>(ltpMemLength + frameLength)
  const xq = new Array<number>(frameLength)
  const resQ14 = new Array<number>(subfrLength)
  /** The LTP-stage signal: the LPC filter's input per subframe (the
   *  pitch prediction added for voiced frames, a pass-through
   *  otherwise) — the synthesis' middle stage, snapshot for the UI. */
  const ltpSignal = new Array<number>(frameLength)

  let sLTPBufIdx = ltpMemLength
  for (let k = 0; k < ch.nbSubfr; k++) {
    const aQ12 = params.predCoef[k >> 1]!
    const bQ14 = params.ltpCoef.slice(k * LTP_ORDER, (k + 1) * LTP_ORDER)
    let signalType = indices.signalType

    const gainQ10 = params.gains[k]! >> 6
    const invGainQ31 = inverse32VarQ(params.gains[k]!, 47)

    // The gain change rescales the LPC state.
    let gainAdjQ16 = 1 << 16
    if (params.gains[k]! !== ch.prevGainQ16) {
      gainAdjQ16 = div32VarQ(ch.prevGainQ16, params.gains[k]!, 16)
      for (let i = 0; i < 16; i++) {
        sLPCQ14[i] = smulww(gainAdjQ16, sLPCQ14[i]!)
      }
    }
    ch.prevGainQ16 = params.gains[k]!

    let lag = 0
    if (signalType === TYPE_VOICED) {
      lag = params.pitchL[k]!

      // Re-whiten at the coefficient boundaries.
      if (k === 0 || (k === 2 && nlsfInterpFlag)) {
        const startIdx = ltpMemLength - lag - ch.lpcOrder - (LTP_ORDER >> 1)
        if (k === 2) {
          // The first half of the frame joins the pitch buffer.
          for (let i = 0; i < 2 * subfrLength; i++) {
            ch.outBuf[ltpMemLength + i] = xq[i]!
          }
        }
        lpcAnalysisFilter(
          sLTP,
          startIdx,
          ch.outBuf,
          startIdx + k * subfrLength,
          aQ12,
          ltpMemLength - startIdx,
          ch.lpcOrder,
        )
        let invGain = invGainQ31
        if (k === 0) {
          // LTP downscaling reduces inter-packet dependency.
          invGain = (smulwb(invGainQ31, params.ltpScaleQ14) << 2) | 0
        }
        for (let i = 0; i < lag + (LTP_ORDER >> 1); i++) {
          sLTPQ15[sLTPBufIdx - i - 1] = smulwb(invGain, sLTP[ltpMemLength - i - 1]!)
        }
      } else if (gainAdjQ16 !== 1 << 16) {
        for (let i = 0; i < lag + (LTP_ORDER >> 1); i++) {
          sLTPQ15[sLTPBufIdx - i - 1] = smulww(gainAdjQ16, sLTPQ15[sLTPBufIdx - i - 1]!)
        }
      }
    }

    // The long-term prediction.
    let presQ14: number[]
    if (signalType === TYPE_VOICED) {
      presQ14 = resQ14
      let predLagIdx = sLTPBufIdx - lag + (LTP_ORDER >> 1)
      for (let i = 0; i < subfrLength; i++) {
        let ltpPredQ13 = 2
        ltpPredQ13 = smlawb(ltpPredQ13, sLTPQ15[predLagIdx]!, bQ14[0]!)
        ltpPredQ13 = smlawb(ltpPredQ13, sLTPQ15[predLagIdx - 1]!, bQ14[1]!)
        ltpPredQ13 = smlawb(ltpPredQ13, sLTPQ15[predLagIdx - 2]!, bQ14[2]!)
        ltpPredQ13 = smlawb(ltpPredQ13, sLTPQ15[predLagIdx - 3]!, bQ14[3]!)
        ltpPredQ13 = smlawb(ltpPredQ13, sLTPQ15[predLagIdx - 4]!, bQ14[4]!)
        predLagIdx++
        resQ14[i] = i32(excQ14[k * subfrLength + i]! + (ltpPredQ13 << 1))
        sLTPQ15[sLTPBufIdx] = resQ14[i]! << 1
        sLTPBufIdx++
      }
    } else {
      presQ14 = excQ14.slice(k * subfrLength, (k + 1) * subfrLength)
    }
    for (let i = 0; i < subfrLength; i++) ltpSignal[k * subfrLength + i] = presQ14[i]!

    // The short-term prediction.
    for (let i = 0; i < subfrLength; i++) {
      let lpcPredQ10 = ch.lpcOrder >> 1
      for (let j = 0; j < ch.lpcOrder; j++) {
        lpcPredQ10 = smlawb(lpcPredQ10, sLPCQ14[16 + i - j - 1]!, aQ12[j]!)
      }
      sLPCQ14[16 + i] = addSat32(presQ14[i]!, lshiftSat32(lpcPredQ10, 4))
      xq[k * subfrLength + i] = i16(
        sat16(rshiftRound(smulww(sLPCQ14[16 + i]!, gainQ10), 8)),
      )
    }

    // Shift the LPC state window.
    for (let i = 0; i < 16; i++) sLPCQ14[i] = sLPCQ14[subfrLength + i]!
  }

  for (let i = 0; i < 16; i++) ch.sLPCQ14Buf[i] = sLPCQ14[i]!

  // ---- update the pitch buffer (decode_frame.c's outBuf shift) ----
  {
    const mvLen = ltpMemLength - frameLength
    ch.outBuf.copyWithin(0, frameLength, ltpMemLength)
    for (let i = 0; i < frameLength; i++) ch.outBuf[mvLen + i] = xq[i]!
  }

  {
    const pos = dec.bitPos()
    const chName = channelIx === 0 ? 'mid' : 'side'
    const voiced = indices.signalType === TYPE_VOICED
    const nz = pulses.filter((p) => p !== 0).length
    /** The pitch predictor's taps per subframe, for the ltp stage's
     *  strip: the lag + the 5 Q14 coefficients that weight the
     *  lag-delayed history. */
    const ltpTaps = voiced
      ? Array.from({ length: ch.nbSubfr }, (_, k) => ({
          lag: params.pitchL[k] ?? 0,
          b: params.ltpCoef.slice(k * LTP_ORDER, (k + 1) * LTP_ORDER),
        }))
      : undefined
    const emitStage = (
      stage: 'excitation' | 'ltp' | 'xq',
      values: number[],
      description: string,
    ): DecodeStep => ({
      type: 'silk:synthesis',
      category: 'silk',
      bitStart: pos,
      bitEnd: pos,
      packetIndex: dec.packetIndex,
      channel: channelIx,
      stage,
      frameIndex,
      values: [...values],
      ltpTaps: stage === 'ltp' ? ltpTaps : undefined,
      description,
    })
    yield emitStage(
      'excitation',
      excQ14,
      `Excitation (ch ${chName}, Q14): ${nz} non-zero pulses + the deadzone offset, signs shuffled by the seed RNG — the prediction filters' input, before the per-subframe gains`,
    )
    yield emitStage(
      'ltp',
      ltpSignal,
      voiced
        ? `Pitch prediction (ch ${chName}, Q14): afterPitch[n] = excitation[n] + Σ b[j]·afterPitch[n − lag + 2 − j] — the 5 LTP taps over the lag-delayed history (the ${params.pitchL.map((l) => (l ? Math.round((ch.fs_kHz * 1000) / l) : 0)).filter(Boolean).join('/')} Hz period) reinforce the excitation, period by period`
        : `Pitch prediction (ch ${chName}, Q14): ${['no-activity', 'unvoiced'][indices.signalType] ?? 'unvoiced'} frame — no pitch, the excitation passes through unchanged`,
    )
    yield emitStage(
      'xq',
      xq,
      `LPC synthesis (ch ${chName}): the all-pole recursion y[n] = (excitation + pitch)[n] + Σ a[j]·y[n−1−j] — the formant filter 1/A (the LSFs' resonators, the envelope view's curve), then scaled by the per-subframe gains into ${frameLength} samples at ${ch.fs_kHz} kHz`,
    )
  }
  return xq
}
