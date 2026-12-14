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
import { smlabb, smulwb } from './sigproc'

/** STEREO_QUANT_SUB_STEPS (define.h). */
const STEREO_QUANT_SUB_STEPS = 5

/** SILK_FIX_CONST(0.5 / STEREO_QUANT_SUB_STEPS, 16). */
const HALF_SUB_STEPS_Q16 = Math.round((0.5 / STEREO_QUANT_SUB_STEPS) * 65536)

/** silk_stereo_decode_pred: the two MS predictor coefficients, Q13. */
export function* decodeStereoPred(
  dec: EcDecoder,
): Generator<DecodeStep, [number, number]> {
  const n = yield* dec.decodeIcdf(new Uint8Array(STEREO_PRED_JOINT_ICDF), 8, 'stereo predictors: joint index')
  const ix: number[][] = [
    [0, 0, Math.floor(n / 5)],
    [0, 0, n - 5 * Math.floor(n / 5)],
  ]
  for (let c = 0; c < 2; c++) {
    ix[c]![0] = yield* dec.decodeIcdf(new Uint8Array(UNIFORM3_ICDF), 8, `stereo predictor ${c}: coarse`)
    ix[c]![1] = yield* dec.decodeIcdf(new Uint8Array(UNIFORM5_ICDF), 8, `stereo predictor ${c}: sub-step`)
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
  return yield* dec.decodeIcdf(new Uint8Array(STEREO_ONLY_CODE_MID_ICDF), 8, 'stereo: mid-only flag')
}
