/**
 * The SILK stereo prediction (silk/stereo_decode_pred.c): the mid/side
 * transform's two predictor coefficients, quantized on a joint
 * coarse grid with sub-steps, plus the mid-only flag.
 */
import type { DecodeStep } from '../../steps'
import type { EcDecoder } from '../ec'
import {
  STEREO_ONLY_CODE_MID_ICDF,
  STEREO_PRED_JOINT_ICDF,
  STEREO_PRED_QUANT_Q13,
  UNIFORM3_ICDF,
  UNIFORM5_ICDF,
} from './tables'
import { i16, rshiftRound, sat16, smlabb, smlawb, smulbb, smulwb } from './sigproc'

/** STEREO_QUANT_SUB_STEPS (define.h). */
const STEREO_QUANT_SUB_STEPS = 5

/** SILK_FIX_CONST(0.5 / STEREO_QUANT_SUB_STEPS, 16). */
const HALF_SUB_STEPS_Q16 = Math.round((0.5 / STEREO_QUANT_SUB_STEPS) * 65536)

/** silk_stereo_decode_pred: the two MS predictor coefficients, Q13. */
export function* decodeStereoPred(
  dec: EcDecoder,
): Generator<DecodeStep, [number, number]> {
  const n = yield* dec.decodeIcdf(new Uint8Array(STEREO_PRED_JOINT_ICDF), 8, 'stereo predictors: joint index', {
    valueLabel: 'the joint stereo index n — the prediction order shared by both channels',
    destination: 'the stereo prediction weights',
  })
  const ix: number[][] = [
    [0, 0, Math.floor(n / 5)],
    [0, 0, n - 5 * Math.floor(n / 5)],
  ]
  for (let c = 0; c < 2; c++) {
    ix[c]![0] = yield* dec.decodeIcdf(new Uint8Array(UNIFORM3_ICDF), 8, `stereo predictor ${c}: coarse`, {
      valueLabel: 'the coarse weight index (n of 4 steps)',
      destination: `the ${c ? 'side' : 'mid'} channel\'s stereo prediction weight`,
    })
    ix[c]![1] = yield* dec.decodeIcdf(new Uint8Array(UNIFORM5_ICDF), 8, `stereo predictor ${c}: sub-step`, {
      valueLabel: 'the fine weight index (the interpolation step between coarse levels)',
      destination: `the ${c ? 'side' : 'mid'} channel\'s stereo prediction weight`,
    })
  }
  const predQ13: [number, number] = [0, 0]
  for (let c = 0; c < 2; c++) {
    const i0 = ix[c]![0]! + 3 * ix[c]![2]!
    const lowQ13 = STEREO_PRED_QUANT_Q13[i0]!
    const stepQ13 = smulwb(STEREO_PRED_QUANT_Q13[i0 + 1]! - lowQ13, HALF_SUB_STEPS_Q16)
    predQ13[c] = smlabb(lowQ13, stepQ13, 2 * ix[c]![1]! + 1)
  }
  predQ13[0] -= predQ13[1]
  return predQ13
}

/** silk_stereo_decode_mid_only: the mid-only flag. */
export function* decodeStereoMidOnly(dec: EcDecoder): Generator<DecodeStep, number> {
  return yield* dec.decodeIcdf(new Uint8Array(STEREO_ONLY_CODE_MID_ICDF), 8, 'stereo: mid-only flag', {
    valueLabel: 'mono coding — both output channels rebuild from the mid predictor alone',
    destination: 'the side channel\'s presence',
  })
}

/** STEREO_INTERP_LEN_MS (define.h). */
const STEREO_INTERP_LEN_MS = 8

/** The stereo state's MS_to_LR part (sStereo: the predictor memory
 *  and the 2-sample frame buffers). */
export interface StereoMsState {
  predPrevQ13: [number, number]
  sMid: number[]
  sSide: number[]
}

/**
 * silk_stereo_MS_to_LR (stereo_MS_to_LR.c): convert the mid/side
 * channels to left/right, applying the (interpolated) side
 * prediction. The buffers carry TWO leading samples — the previous
 * frame's tail (the state's sMid/sSide).
 */
export function msToLR(
  state: StereoMsState,
  midBuf: number[],
  sideBuf: number[],
  predQ13: [number, number],
  fsKHz: number,
  frameLength: number,
): void {
  // Buffering: the leading 2 samples come from the state; the frame's
  // last 2 samples become the next call's lead.
  midBuf[0] = state.sMid[0]!
  midBuf[1] = state.sMid[1]!
  sideBuf[0] = state.sSide[0]!
  sideBuf[1] = state.sSide[1]!
  state.sMid = [midBuf[frameLength]!, midBuf[frameLength + 1]!]
  state.sSide = [sideBuf[frameLength]!, sideBuf[frameLength + 1]!]

  const denomQ16 = Math.trunc((1 << 16) / (STEREO_INTERP_LEN_MS * fsKHz)) // silk_DIV32_16
  const delta0Q13 = rshiftRound(smulbb(predQ13[0] - state.predPrevQ13[0], denomQ16), 16)
  const delta1Q13 = rshiftRound(smulbb(predQ13[1] - state.predPrevQ13[1], denomQ16), 16)
  let pred0Q13 = state.predPrevQ13[0]
  let pred1Q13 = state.predPrevQ13[1]
  const interpLen = STEREO_INTERP_LEN_MS * fsKHz
  const run = (n: number): void => {
    // sum = ((mid[n] + 2·mid[n+1] + mid[n+2]) << 9)  (Q11)
    const sum0 = ((midBuf[n]! + midBuf[n + 2]!) + (midBuf[n + 1]! << 1)) << 9
    let sum = smlawb(sideBuf[n + 1]! << 8, sum0, pred0Q13)
    sum = smlawb(sum, midBuf[n + 1]! << 11, pred1Q13)
    sideBuf[n + 1] = i16(sat16(rshiftRound(sum, 8)))
  }
  for (let n = 0; n < interpLen; n++) {
    pred0Q13 += delta0Q13
    pred1Q13 += delta1Q13
    run(n)
  }
  pred0Q13 = predQ13[0]
  pred1Q13 = predQ13[1]
  for (let n = interpLen; n < frameLength; n++) {
    run(n)
  }
  state.predPrevQ13 = [predQ13[0], predQ13[1]]

  // Mid/side → left/right.
  for (let n = 0; n < frameLength; n++) {
    const sum = midBuf[n + 1]! + sideBuf[n + 1]!
    const diff = midBuf[n + 1]! - sideBuf[n + 1]!
    midBuf[n + 1] = i16(sat16(sum))
    sideBuf[n + 1] = i16(sat16(diff))
  }
}
