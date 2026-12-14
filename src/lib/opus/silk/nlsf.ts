/**
 * The SILK NLSF (normalized line spectral frequency) machinery —
 * ports of silk/NLSF_unpack.c, NLSF_decode.c, NLSF_stabilize.c and
 * NLSF2A.c: the two-stage vector quantizer that describes each
 * frame's spectral envelope (the LPC filter), and the conversion
 * from the quantized LSFs to the prediction coefficients.
 */
import type { NlsfCodebook } from './tables'
import { LSF_COS_TAB_Q12, NLSF_QUANT_MAX_AMPLITUDE } from './tables'
import {
  i16,
  i32,
  insertionSortIncreasingInt16,
  limit,
  lpcInversePredGainQ12,
  bwexpander32,
  rshiftRound,
  rshiftRound64,
  smulbb,
  smull,
  sat16,
} from './sigproc'

/** NLSF_QUANT_LEVEL_ADJ = 0.1, Q10. */
const NLSF_QUANT_LEVEL_ADJ_Q10 = 102
/** The maximum NLSF2A stabilization iterations (NLSF2A.c). */
const MAX_LPC_STABILIZE_ITERATIONS = 16

/** silk_NLSF_unpack: the stage-2 entropy-table indices + predictor
 *  for a stage-1 codebook entry. */
export function nlsfUnpack(
  cb: NlsfCodebook,
  cb1Index: number,
): { ecIx: number[]; predQ8: number[] } {
  const ecIx = new Array<number>(cb.order)
  const predQ8 = new Array<number>(cb.order)
  let p = (cb1Index * cb.order) >> 1
  for (let i = 0; i < cb.order; i += 2) {
    const entry = cb.ecSel[p]!
    p++
    ecIx[i] = smulbb((entry >> 1) & 7, 2 * NLSF_QUANT_MAX_AMPLITUDE + 1)
    predQ8[i] = cb.predQ8[i + (entry & 1) * (cb.order - 1)]!
    ecIx[i + 1] = smulbb((entry >> 5) & 7, 2 * NLSF_QUANT_MAX_AMPLITUDE + 1)
    predQ8[i + 1] = cb.predQ8[i + ((entry >> 4) & 1) * (cb.order - 1) + 1]!
  }
  return { ecIx, predQ8 }
}

/** silk_NLSF_residual_dequant: the backward-predictive stage-2
 *  residual dequantizer (Q10 residuals). */
export function nlsfResidualDequant(
  indices: number[],
  predQ8: number[],
  quantStepSizeQ16: number,
  order: number,
): number[] {
  const xQ10 = new Array<number>(order)
  let outQ10 = 0
  for (let i = order - 1; i >= 0; i--) {
    const predQ10 = (outQ10 * i16(predQ8[i]!)) >> 8
    outQ10 = i16(indices[i]! << 10)
    if (outQ10 > 0) {
      outQ10 = i16(outQ10 - NLSF_QUANT_LEVEL_ADJ_Q10)
    } else if (outQ10 < 0) {
      outQ10 = i16(outQ10 + NLSF_QUANT_LEVEL_ADJ_Q10)
    }
    outQ10 = i32(predQ10 + ((outQ10 * i16(quantStepSizeQ16)) >> 16))
    xQ10[i] = outQ10
  }
  return xQ10
}

/** silk_NLSF_stabilize: keep the LSFs sorted and apart. */
export function nlsfStabilize(nlsfQ15: number[], deltaMinQ15: number[], L: number): void {
  const MAX_LOOPS = 20
  let loops = 0
  for (; loops < MAX_LOOPS; loops++) {
    // Find the smallest distance (between neighbors or the borders).
    let minDiffQ15 = nlsfQ15[0]! - deltaMinQ15[0]!
    let I = 0
    for (let i = 1; i <= L - 1; i++) {
      const diffQ15 = nlsfQ15[i]! - (nlsfQ15[i - 1]! + deltaMinQ15[i]!)
      if (diffQ15 < minDiffQ15) {
        minDiffQ15 = diffQ15
        I = i
      }
    }
    const diffLast = (1 << 15) - (nlsfQ15[L - 1]! + deltaMinQ15[L]!)
    if (diffLast < minDiffQ15) {
      minDiffQ15 = diffLast
      I = L
    }
    if (minDiffQ15 >= 0) return

    if (I === 0) {
      nlsfQ15[0] = deltaMinQ15[0]!
    } else if (I === L) {
      nlsfQ15[L - 1] = (1 << 15) - deltaMinQ15[L]!
    } else {
      // Move apart around the (clamped) center frequency.
      let minCenterQ15 = 0
      for (let k = 0; k < I; k++) minCenterQ15 += deltaMinQ15[k]!
      minCenterQ15 += deltaMinQ15[I]! >> 1
      let maxCenterQ15 = 1 << 15
      for (let k = L; k > I; k--) maxCenterQ15 -= deltaMinQ15[k]!
      maxCenterQ15 -= deltaMinQ15[I]! >> 1
      const centerFreqQ15 = i16(
        limit(rshiftRound(nlsfQ15[I - 1]! + nlsfQ15[I]!, 1), minCenterQ15, maxCenterQ15),
      )
      nlsfQ15[I - 1] = centerFreqQ15 - (deltaMinQ15[I]! >> 1)
      nlsfQ15[I] = nlsfQ15[I - 1]! + deltaMinQ15[I]!
    }
  }
  // The fallback (NLSF_stabilize.c): sort, then clamp both ways.
  insertionSortIncreasingInt16(nlsfQ15)
  nlsfQ15[0] = Math.max(nlsfQ15[0]!, deltaMinQ15[0]!)
  for (let i = 1; i < L; i++) {
    // silk_ADD_SAT16
    const sum = nlsfQ15[i - 1]! + deltaMinQ15[i]!
    const sat = sum > 32767 ? 32767 : sum < -32768 ? -32768 : sum
    nlsfQ15[i] = Math.max(nlsfQ15[i]!, sat)
  }
  nlsfQ15[L - 1] = Math.min(nlsfQ15[L - 1]!, (1 << 15) - deltaMinQ15[L]!)
  for (let i = L - 2; i >= 0; i--) {
    nlsfQ15[i] = Math.min(nlsfQ15[i]!, nlsfQ15[i + 1]! - deltaMinQ15[i + 1]!)
  }
}

/** silk_NLSF_decode: stage 1 + stage 2 residual → the stabilized
 *  NLSF vector, Q15. */
export function nlsfDecode(nlsfIndices: number[], cb: NlsfCodebook): number[] {
  const { predQ8 } = nlsfUnpack(cb, nlsfIndices[0]!)
  const resQ10 = nlsfResidualDequant(nlsfIndices.slice(1), predQ8, cb.quantStepSize_Q16, cb.order)
  const nlsfQ15 = new Array<number>(cb.order)
  for (let i = 0; i < cb.order; i++) {
    // trunc((res << 14) / weight) + (stage1 << 7), clamped to int16.
    const tmp =
      Math.trunc((resQ10[i]! << 14) / cb.cb1WghtQ9[nlsfIndices[0]! * cb.order + i]!) +
      (i16(cb.cb1NlsfQ8[nlsfIndices[0]! * cb.order + i]!) << 7)
    nlsfQ15[i] = i16(limit(tmp, 0, 32767))
  }
  nlsfStabilize(nlsfQ15, [...cb.deltaMinQ15], cb.order)
  return nlsfQ15
}

/** silk_NLSF2A_find_poly — the polynomial builder over the
 *  interleaved 2·cos(LSF) values at the given stride offset. */
function nlsf2AFindPoly(out: number[], cLSF: number[], offset: number, dd: number): void {
  const QA = 16
  out[0] = 1 << QA
  out[1] = -cLSF[offset]!
  for (let k = 1; k < dd; k++) {
    const ftmp = cLSF[offset + 2 * k]!
    out[k + 1] = i32((out[k - 1]! << 1) - Number(rshiftRound64(smull(ftmp, out[k]!), QA)))
    for (let n = k; n > 1; n--) {
      out[n] = i32(out[n]! + out[n - 2]! - Number(rshiftRound64(smull(ftmp, out[n - 1]!), QA)))
    }
    out[1] = i32(out[1]! - ftmp)
  }
}

/** silk_LPC_fit (LPC_fit.c): int32 → int16 with wrap-around
 *  protection via bandwidth expansion. */
function lpcFit(aQOut: number[], aQIn: number[], qOut: number, qIn: number, d: number): void {
  let idx = 0
  let i
  for (i = 0; i < 10; i++) {
    let maxabs = 0
    for (let k = 0; k < d; k++) {
      const absval = Math.abs(aQIn[k]!)
      if (absval > maxabs) {
        maxabs = absval
        idx = k
      }
    }
    maxabs = rshiftRound(maxabs, qIn - qOut)
    if (maxabs > 32767) {
      // (silk_int32_MAX >> 14) + silk_int16_MAX.
      maxabs = Math.min(maxabs, 163838)
      // SILK_FIX_CONST(0.999, 16) = 65470.
      const chirpQ16 = i32(
        65470 - Math.trunc((i32((maxabs - 32767) << 14)) / (Math.trunc((maxabs * (idx + 1)) / 4))),
      )
      bwexpander32(aQIn, d, chirpQ16)
    } else {
      break
    }
  }
  if (i === 10) {
    for (let k = 0; k < d; k++) {
      aQOut[k] = i16(sat16(rshiftRound(aQIn[k]!, qIn - qOut)))
      aQIn[k] = i32(aQOut[k]! << (qIn - qOut))
    }
  } else {
    for (let k = 0; k < d; k++) {
      aQOut[k] = i16(rshiftRound(aQIn[k]!, qIn - qOut))
    }
  }
}

/** silk_NLSF2A: the NLSF vector → monic whitening filter
 *  coefficients, Q12 (order 10 or 16). */
export function nlsf2a(nlsf: number[], d: number): number[] {
  // The orderings that maximize numerical accuracy (NLSF2A.c).
  const ordering16 = [0, 15, 8, 7, 4, 11, 12, 3, 2, 13, 10, 5, 6, 9, 14, 1]
  const ordering10 = [0, 9, 6, 3, 4, 5, 8, 1, 2, 7]
  const ordering = d === 16 ? ordering16 : ordering10

  const QA = 16
  const cosLSFQA = new Array<number>(d)
  const P = new Array<number>(d / 2 + 1)
  const Q = new Array<number>(d / 2 + 1)
  const a32QA1 = new Array<number>(d)
  const aQ12 = new Array<number>(d)

  // NLSF → 2·cos(LSF) via the piecewise-linear table, Q16.
  for (let k = 0; k < d; k++) {
    const fInt = nlsf[k]! >> (15 - 7)
    const fFrac = nlsf[k]! - (fInt << (15 - 7))
    const cosVal = LSF_COS_TAB_Q12[fInt]!
    const delta = LSF_COS_TAB_Q12[fInt + 1]! - cosVal
    cosLSFQA[ordering[k]!] = rshiftRound((cosVal << 8) + delta * fFrac, 20 - QA)
  }

  const dd = d >> 1
  nlsf2AFindPoly(P, cosLSFQA, 0, dd)
  nlsf2AFindPoly(Q, cosLSFQA, 1, dd)

  for (let k = 0; k < dd; k++) {
    const Ptmp = i32(P[k + 1]! + P[k]!)
    const Qtmp = i32(Q[k + 1]! - Q[k]!)
    a32QA1[k] = i32(-Qtmp - Ptmp)
    a32QA1[d - k - 1] = i32(Qtmp - Ptmp)
  }
  lpcFit(aQ12, a32QA1, 12, QA + 1, d)

  // The stability loop: bandwidth-expand until the inverse prediction
  // gain is finite (it virtually never iterates on stabilized NLSFs).
  for (let i = 0; lpcInversePredGainQ12(aQ12, d) === 0 && i < MAX_LPC_STABILIZE_ITERATIONS; i++) {
    bwexpander32(a32QA1, d, 65536 - (2 << i))
    for (let k = 0; k < d; k++) {
      aQ12[k] = i16(rshiftRound(a32QA1[k]!, QA + 1 - 12))
    }
  }
  return aQ12
}
