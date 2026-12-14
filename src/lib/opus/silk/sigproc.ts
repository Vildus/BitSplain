/**
 * The SILK fixed-point signal-processing helpers — faithful ports of
 * libopus's silk macros (macros.h, SigProc_FIX.h) and the small
 * routines the parameter decode needs (log2lin.c, bwexpander.c,
 * LPC_inv_pred_gain.c, sort.c).
 *
 * The C operates on int32 with wrapping shifts; JS numbers replicate
 * that exactly (|0 coerces to int32, >> is arithmetic). Products that
 * can exceed 2^53 (the float64 mantissa) go through BigInt — the
 * 64-bit silk_SMULL paths.
 */

/** Truncate to opus_int16 (C's wrapping assignment). */
export function i16(x: number): number {
  return (x << 16) >> 16
}

/** Coerce to int32 (wrapping arithmetic). */
export function i32(x: number): number {
  return x | 0
}

/** silk_RSHIFT_ROUND(a, shift) — shifts ≥ 1, works for negatives too
 *  (C's arithmetic shift rounds toward −∞; the +1 makes it round). */
export function rshiftRound(a: number, shift: number): number {
  return (((a >> (shift - 1)) | 0) + 1) >> 1
}

/** silk_RSHIFT_ROUND64 over BigInt. */
export function rshiftRound64(a: bigint, shift: number): bigint {
  return ((a >> BigInt(shift - 1)) + 1n) >> 1n
}

/** An arithmetic right shift of an exact (possibly > 2^31, always
 *  < 2^53) product — JS's >> would coerce the product to int32 first. */
function rshift64(p: number, shift: number): number {
  return Math.floor(p / 2 ** shift)
}

/** silk_SMULWB(a32, b16): (a × b) >> 16 — b taken as int16. */
export function smulwb(a: number, b: number): number {
  return i32(rshift64(a * i16(b), 16))
}

/** silk_SMLAWB(a, b, c): a + ((b × c) >> 16). */
export function smlawb(a: number, b: number, c: number): number {
  return i32(a + rshift64(b * i16(c), 16))
}

/** silk_SMULBB(a16, b16): int16 × int16. */
export function smulbb(a: number, b: number): number {
  return i32(i16(a) * i16(b))
}

/** silk_SMLABB(a, b16, c16): a + b × c. */
export function smlabb(a: number, b: number, c: number): number {
  return i32(a + i16(b) * i16(c))
}

/** silk_SMULL(a32, b32) — the exact 64-bit product. */
export function smull(a: number, b: number): bigint {
  return BigInt(a) * BigInt(b)
}

/** silk_SMMUL(a32, b32): the top 32 bits of a × b. */
export function smmul(a: number, b: number): number {
  return Number((smull(a, b) >> 32n) | 0n)
}

/** silk_SMLAWW(a, b, c): a + ((b × c) >> 16) + b × ROUND(c >> 16). */
export function smlaww(a: number, b: number, c: number): number {
  return i32(a + rshift64(b * i16(c), 16) + b * rshiftRound(c, 16))
}

/** silk_SAT16 — clamp to int16. */
export function sat16(x: number): number {
  return x > 32767 ? 32767 : x < -32768 ? -32768 : x
}

/** silk_LIMIT. */
export function limit(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x
}

/** silk_ADD_SAT32 / SUB_SAT32 — saturating int32. */
export function addSat32(a: number, b: number): number {
  const r = a + b
  if (r > 2147483647) return 2147483647
  if (r < -2147483648) return -2147483648
  return r
}

export function subSat32(a: number, b: number): number {
  const r = a - b
  if (r > 2147483647) return 2147483647
  if (r < -2147483648) return -2147483648
  return r
}

/** silk_CLZ32 — count leading zeros (a = 0 → 32). */
export function clz32(x: number): number {
  return x === 0 ? 32 : x < 0 ? 0 : Math.clz32(x)
}

/** silk_ROR32(a, rot): rotate right (0 ≤ rot < 32; the macro's
 *  behavior with a negative rot is a plain shift, never hit here). */
export function ror32(a: number, rot: number): number {
  return i32(((a << rot) | (a >>> (32 - rot))) | 0)
}

/** silk_LSHIFT_SAT32. */
export function lshiftSat32(a: number, shift: number): number {
  const r = a * (2 ** shift)
  if (r > 2147483647) return 2147483647
  if (r < -2147483648) return -2147483648
  return r | 0
}

/** silk_INVERSE32_varQ (Inlines.h): ≈ (1 << Qres) / b32, exact
 *  integer arithmetic. */
export function inverse32VarQ(b32: number, qRes: number): number {
  const bHeadrm = clz32(Math.abs(b32)) - 1
  const b32Nrm = i32(b32 << bHeadrm)
  const b32Inv = Math.floor((2147483647 >> 2) / (b32Nrm >> 16))
  let result = i32(b32Inv << 16)
  const errQ32 = i32(((1 << 29) - smulwb(b32Nrm, b32Inv)) << 3)
  result = smlaww(result, errQ32, b32Inv)
  const lshift = 61 - bHeadrm - qRes
  if (lshift <= 0) return lshiftSat32(result, -lshift)
  if (lshift < 32) return result >> lshift
  return 0
}

/* ------------------------------------------------------------------ *
 * silk_log2lin (log2lin.c): ≈ 2^(inLog_Q7 / 128) — the gain scale.
 * ------------------------------------------------------------------ */

export function log2lin(inLogQ7: number): number {
  if (inLogQ7 < 0) return 0
  if (inLogQ7 >= 3967) return 2147483647
  let out = i32(1 << (inLogQ7 >> 7))
  const fracQ7 = inLogQ7 & 0x7f
  if (inLogQ7 < 2048) {
    out = i32(out + ((out * smlawb(fracQ7, smulbb(fracQ7, 128 - fracQ7), -174)) >> 7))
  } else {
    out = i32(out + ((out >> 7) * smlawb(fracQ7, smulbb(fracQ7, 128 - fracQ7), -174)))
  }
  return out
}

/* ------------------------------------------------------------------ *
 * Bandwidth expansion (bwexpander.c / bwexpander_32.c). NB: the int16
 * variant deliberately avoids SMULWB (its bias can destabilize).
 * ------------------------------------------------------------------ */

/** silk_SMULWW(a, b): SMULWB(a, b) + a × ROUND(b >> 16). */
export function smulww(a: number, b: number): number {
  return i32(rshift64(a * i16(b), 16) + a * rshiftRound(b, 16))
}

/** silk_bwexpander (int16 coefs, Q12): chirp in Q16. */
export function bwexpander(ar: number[], order: number, chirpQ16In: number): void {
  const chirpMinusOneQ16 = i32(chirpQ16In - 65536)
  let chirpQ16 = chirpQ16In
  for (let i = 0; i < order - 1; i++) {
    ar[i] = i16(rshiftRound(i32(chirpQ16 * ar[i]!), 16))
    chirpQ16 = i32(chirpQ16 + rshiftRound(i32(chirpQ16 * chirpMinusOneQ16), 16))
  }
  ar[order - 1] = i16(rshiftRound(i32(chirpQ16 * ar[order - 1]!), 16))
}

/** silk_bwexpander_32 (int32 coefs). */
export function bwexpander32(ar: number[], order: number, chirpQ16In: number): void {
  const chirpMinusOneQ16 = i32(chirpQ16In - 65536)
  let chirpQ16 = chirpQ16In
  for (let i = 0; i < order - 1; i++) {
    ar[i] = smulww(chirpQ16, ar[i]!)
    chirpQ16 = i32(chirpQ16 + rshiftRound(i32(chirpQ16 * chirpMinusOneQ16), 16))
  }
  ar[order - 1] = smulww(chirpQ16, ar[order - 1]!)
}

/* ------------------------------------------------------------------ *
 * silk_LPC_inverse_pred_gain (LPC_inv_pred_gain.c) — the stability
 * check NLSF2A runs. Exact 64-bit products via BigInt.
 * ------------------------------------------------------------------ */

const INV_GAIN_QA = 24
const A_LIMIT = Math.floor(0.99975 * (1 << INV_GAIN_QA)) // SILK_FIX_CONST(0.99975, QA)
const MIN_INV_GAIN_Q30 = Math.floor((1 / 1e4) * (1 << 30)) // 1/MAX_PREDICTION_POWER_GAIN

/** MUL32_FRAC_Q(a, b, Q) = round(a·b / 2^Q). */
function mul32FracQ(a: number, b: number, q: number): number {
  return Number(rshiftRound64(smull(a, b), q))
}

export function lpcInversePredGainQ12(aQ12: number[], order: number): number {
  const a: number[] = new Array(order)
  let dcResp = 0
  for (let k = 0; k < order; k++) {
    dcResp += aQ12[k]!
    a[k] = i32(aQ12[k]! << (INV_GAIN_QA - 12))
  }
  if (dcResp >= 4096) return 0
  let invGainQ30 = 1 << 30
  for (let k = order - 1; k >= 0; k--) {
    if (a[k]! > A_LIMIT || a[k]! < -A_LIMIT) return 0
    const rcQ31 = i32(-(a[k]! << (31 - INV_GAIN_QA)))
    const rcMult1Q30 = i32((1 << 30) - smmul(rcQ31, rcQ31))
    invGainQ30 = smmul(invGainQ30, rcMult1Q30) << 2
    if (invGainQ30 < MIN_INV_GAIN_Q30) return 0
    if (k > 0) {
      const mult2Q = 32 - clz32(Math.abs(rcMult1Q30))
      const rcMult2 = inverse32VarQ(rcMult1Q30, mult2Q + 30)
      for (let n = 0; n < (k + 1) >> 1; n++) {
        const tmp1 = a[n]!
        const tmp2 = a[k - n - 1]!
        const t1 = subSat32(tmp1, mul32FracQ(tmp2, rcQ31, 31))
        const t2 = subSat32(tmp2, mul32FracQ(tmp1, rcQ31, 31))
        const v1 = Number(rshiftRound64(smull(t1, rcMult2), mult2Q))
        if (v1 > 2147483647 || v1 < -2147483648) return 0
        a[n] = v1
        const v2 = Number(rshiftRound64(smull(t2, rcMult2), mult2Q))
        if (v2 > 2147483647 || v2 < -2147483648) return 0
        a[k - n - 1] = v2
      }
    }
  }
  return invGainQ30
}

/** The NLSF stabilizer's fallback sort (increasing). */
export function insertionSortIncreasingInt16(values: number[]): void {
  for (let i = 1; i < values.length; i++) {
    const v = values[i]!
    let j = i - 1
    while (j >= 0 && values[j]! > v) {
      values[j + 1] = values[j]!
      j--
    }
    values[j + 1] = v
  }
}

/* ------------------------------------------------------------------ *
 * The excitation + synthesis helpers.
 * ------------------------------------------------------------------ */

/** silk_RAND: the LCG (wrapping int32 — Math.imul keeps the product
 *  exact where float64 would lose bits). */
export function rand32(seed: number): number {
  return i32(Math.imul(seed, 196314165) + 907633515)
}

/** silk_DIV32_varQ (Inlines.h): ≈ (a32 << Qres) / b32. */
export function div32VarQ(a32: number, b32: number, qRes: number): number {
  const aHeadrm = clz32(Math.abs(a32)) - 1
  let a32Nrm = i32(a32 << aHeadrm)
  const bHeadrm = clz32(Math.abs(b32)) - 1
  const b32Nrm = i32(b32 << bHeadrm)
  const b32Inv = Math.floor((2147483647 >> 2) / (b32Nrm >> 16))
  let result = smulwb(a32Nrm, b32Inv)
  a32Nrm = i32(a32Nrm - (smmul(b32Nrm, result) << 3))
  result = smlawb(result, a32Nrm, b32Inv)
  const lshift = 29 + aHeadrm - bHeadrm - qRes
  if (lshift < 0) return lshiftSat32(result, -lshift)
  if (lshift < 32) return result >> lshift
  return 0
}

/**
 * silk_LPC_analysis_filter (LPC_analysis_filter.c): the whitening
 * filter with zero initial state — the first `d` outputs are zero.
 * Wrapping int32 intermediates ("two wraps can cancel").
 */
export function lpcAnalysisFilter(
  out: number[],
  outOffset: number,
  input: number[],
  inOffset: number,
  b: number[],
  len: number,
  d: number,
): void {
  for (let ix = d; ix < len; ix++) {
    const i0 = inOffset + ix - 1
    let out32Q12 = smulbb(input[i0]!, b[0]!)
    for (let j = 1; j < d; j++) {
      out32Q12 = i32(out32Q12 + i16(input[i0 - j]!) * i16(b[j]!))
    }
    out32Q12 = i32((input[i0 + 1]! << 12) - out32Q12)
    const out32 = rshiftRound(out32Q12, 12)
    out[outOffset + ix] = i16(sat16(out32))
  }
  for (let j = 0; j < d; j++) out[outOffset + j] = 0
}
