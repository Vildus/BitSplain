/**
 * The SILK gain dequantizer (silk/gain_quant.c, decode side): the
 * per-subframe gains are uniform in log scale, delta-coded between
 * subframes, with the first subframe of an independent frame carrying
 * (part of) an absolute index.
 */
import { GAIN_INV_SCALE_Q16, GAIN_OFFSET_Q7, MAX_DELTA_GAIN_QUANT, MIN_DELTA_GAIN_QUANT, N_LEVELS_QGAIN } from './tables'
import { log2lin } from './sigproc'

/**
 * silk_gains_dequant. `prevInd` is the cross-frame hysteresis state
 * (mutated); `conditional` mirrors condCoding == CODE_CONDITIONALLY.
 */
export function gainsDequant(
  indices: number[],
  prevIndIn: number,
  conditional: boolean,
  nbSubfr: number,
): { gains: number[]; prevInd: number } {
  let prevInd = prevIndIn
  const gains = new Array<number>(nbSubfr)
  for (let k = 0; k < nbSubfr; k++) {
    if (k === 0 && !conditional) {
      // The index may not drop more than 16 steps (~21.8 dB).
      prevInd = Math.max(indices[k]!, prevInd - 16)
    } else {
      const indTmp = indices[k]! + MIN_DELTA_GAIN_QUANT
      const doubleStepThreshold = 2 * MAX_DELTA_GAIN_QUANT - N_LEVELS_QGAIN + prevInd
      if (indTmp > doubleStepThreshold) {
        prevInd += (indTmp << 1) - doubleStepThreshold
      } else {
        prevInd += indTmp
      }
    }
    prevInd = Math.min(Math.max(prevInd, 0), N_LEVELS_QGAIN - 1)
    gains[k] = log2lin(Math.min(((GAIN_INV_SCALE_Q16 * prevInd) >> 16) + GAIN_OFFSET_Q7, 3967))
  }
  return { gains, prevInd }
}
