/**
 * libjpeg's `jpeg_idct_islow` (jidctint.c), ported faithfully: the
 * fixed-point constants, the two-pass 1-D butterflies, the rounding,
 * and the range-limit masking. This is the exact arithmetic
 * libjpeg-turbo uses, so pixel output is byte-identical with PIL.
 *
 * Dequantization happens here too (coefficient × quant table), as in
 * the original.
 */

const CONST_BITS = 13
const PASS1_BITS = 2
/** RANGE_MASK = MAXJSAMPLE*4 + 3 = 1023 (jdct.h). */
const RANGE_MASK = 1023

const FIX_0_298631336 = 2446
const FIX_0_390180644 = 3196
const FIX_0_541196100 = 4433
const FIX_0_765366865 = 6270
const FIX_0_899976223 = 7373
const FIX_1_175875602 = 9633
const FIX_1_501321110 = 12299
const FIX_1_847759065 = 15137
const FIX_1_961570560 = 16069
const FIX_2_053119869 = 16819
const FIX_2_562915447 = 20995
const FIX_3_072711026 = 25172

/**
 * libjpeg's DESCALE: add rounding, arithmetic-shift right — i.e. floor
 * division by 2^n after adding the rounding term. JS numbers stay
 * exact to 2^53, matching the C version's 64-bit JLONGs.
 */
function descale(x: number, n: number): number {
  return Math.floor((x + (1 << (n - 1))) / (1 << n))
}

/**
 * The post-IDCT range limit table (jdmaster.c
 * prepare_range_limit_table): 1024 entries, indexed by
 * `value & RANGE_MASK`. Layout: [0..127] = 128..255, [128..511] = 255,
 * [512..895] = 0, [896..1023] = 0..127.
 */
export const IDCT_RANGE_LIMIT: Uint8Array = (() => {
  const table = new Uint8Array(1024)
  for (let i = 0; i < 128; i++) table[i] = 128 + i
  for (let i = 128; i < 512; i++) table[i] = 255
  for (let i = 512; i < 896; i++) table[i] = 0
  for (let i = 896; i < 1024; i++) table[i] = i - 896
  return table
})()

/**
 * Dequantize + inverse DCT of one 8×8 block. `coef` and `quant` are in
 * natural (row-major) order; `out` receives 64 samples row-major.
 */
export function idctIslow(coef: Int16Array, quant: Uint16Array, out: Uint8Array): void {
  const workspace = new Int32Array(64)

  // Pass 1: columns.
  for (let ctr = 0; ctr < 8; ctr++) {
    const c0 = coef[ctr]!
    const c8 = coef[8 + ctr]!
    const c16 = coef[16 + ctr]!
    const c24 = coef[24 + ctr]!
    const c32 = coef[32 + ctr]!
    const c40 = coef[40 + ctr]!
    const c48 = coef[48 + ctr]!
    const c56 = coef[56 + ctr]!

    if (c8 === 0 && c16 === 0 && c24 === 0 && c32 === 0 && c40 === 0 && c48 === 0 && c56 === 0) {
      const dcval = (c0 * quant[ctr]!) << PASS1_BITS
      workspace[ctr] = dcval
      workspace[8 + ctr] = dcval
      workspace[16 + ctr] = dcval
      workspace[24 + ctr] = dcval
      workspace[32 + ctr] = dcval
      workspace[40 + ctr] = dcval
      workspace[48 + ctr] = dcval
      workspace[56 + ctr] = dcval
      continue
    }

    // Even part.
    let z2 = c16 * quant[16 + ctr]!
    let z3 = c48 * quant[48 + ctr]!
    let z1 = (z2 + z3) * FIX_0_541196100
    let tmp2 = z1 + z3 * -FIX_1_847759065
    let tmp3 = z1 + z2 * FIX_0_765366865

    z2 = c0 * quant[ctr]!
    z3 = c32 * quant[32 + ctr]!
    let tmp0 = (z2 + z3) << CONST_BITS
    let tmp1 = (z2 - z3) << CONST_BITS

    const tmp10 = tmp0 + tmp3
    const tmp13 = tmp0 - tmp3
    const tmp11 = tmp1 + tmp2
    const tmp12 = tmp1 - tmp2

    // Odd part.
    tmp0 = c56 * quant[56 + ctr]!
    tmp1 = c40 * quant[40 + ctr]!
    tmp2 = c24 * quant[24 + ctr]!
    tmp3 = c8 * quant[8 + ctr]!

    z1 = tmp0 + tmp3
    z2 = tmp1 + tmp2
    z3 = tmp0 + tmp2
    let z4 = tmp1 + tmp3
    const z5 = (z3 + z4) * FIX_1_175875602

    tmp0 = tmp0 * FIX_0_298631336
    tmp1 = tmp1 * FIX_2_053119869
    tmp2 = tmp2 * FIX_3_072711026
    tmp3 = tmp3 * FIX_1_501321110
    z1 = z1 * -FIX_0_899976223
    z2 = z2 * -FIX_2_562915447
    z3 = z3 * -FIX_1_961570560
    z4 = z4 * -FIX_0_390180644

    z3 += z5
    z4 += z5

    tmp0 += z1 + z3
    tmp1 += z2 + z4
    tmp2 += z2 + z3
    tmp3 += z1 + z4

    workspace[ctr] = descale(tmp10 + tmp3, CONST_BITS - PASS1_BITS)
    workspace[56 + ctr] = descale(tmp10 - tmp3, CONST_BITS - PASS1_BITS)
    workspace[8 + ctr] = descale(tmp11 + tmp2, CONST_BITS - PASS1_BITS)
    workspace[48 + ctr] = descale(tmp11 - tmp2, CONST_BITS - PASS1_BITS)
    workspace[16 + ctr] = descale(tmp12 + tmp1, CONST_BITS - PASS1_BITS)
    workspace[40 + ctr] = descale(tmp12 - tmp1, CONST_BITS - PASS1_BITS)
    workspace[24 + ctr] = descale(tmp13 + tmp0, CONST_BITS - PASS1_BITS)
    workspace[32 + ctr] = descale(tmp13 - tmp0, CONST_BITS - PASS1_BITS)
  }

  // Pass 2: rows.
  for (let ctr = 0; ctr < 8; ctr++) {
    const row = ctr * 8
    if (
      workspace[row + 1] === 0 &&
      workspace[row + 2] === 0 &&
      workspace[row + 3] === 0 &&
      workspace[row + 4] === 0 &&
      workspace[row + 5] === 0 &&
      workspace[row + 6] === 0 &&
      workspace[row + 7] === 0
    ) {
      const dcval = IDCT_RANGE_LIMIT[descale(workspace[row]!, PASS1_BITS + 3) & RANGE_MASK]!
      out[row] = dcval
      out[row + 1] = dcval
      out[row + 2] = dcval
      out[row + 3] = dcval
      out[row + 4] = dcval
      out[row + 5] = dcval
      out[row + 6] = dcval
      out[row + 7] = dcval
      continue
    }

    // Even part.
    let z2 = workspace[row + 2]!
    let z3 = workspace[row + 6]!
    let z1 = (z2 + z3) * FIX_0_541196100
    let tmp2 = z1 + z3 * -FIX_1_847759065
    let tmp3 = z1 + z2 * FIX_0_765366865

    let tmp0 = (workspace[row]! + workspace[row + 4]!) << CONST_BITS
    let tmp1 = (workspace[row]! - workspace[row + 4]!) << CONST_BITS

    const tmp10 = tmp0 + tmp3
    const tmp13 = tmp0 - tmp3
    const tmp11 = tmp1 + tmp2
    const tmp12 = tmp1 - tmp2

    // Odd part.
    tmp0 = workspace[row + 7]!
    tmp1 = workspace[row + 5]!
    tmp2 = workspace[row + 3]!
    tmp3 = workspace[row + 1]!

    let zz1 = tmp0 + tmp3
    z2 = tmp1 + tmp2
    z3 = tmp0 + tmp2
    let z4 = tmp1 + tmp3
    const z5 = (z3 + z4) * FIX_1_175875602

    tmp0 = tmp0 * FIX_0_298631336
    tmp1 = tmp1 * FIX_2_053119869
    tmp2 = tmp2 * FIX_3_072711026
    tmp3 = tmp3 * FIX_1_501321110
    zz1 = zz1 * -FIX_0_899976223
    z2 = z2 * -FIX_2_562915447
    z3 = z3 * -FIX_1_961570560
    z4 = z4 * -FIX_0_390180644

    z3 += z5
    z4 += z5

    tmp0 += zz1 + z3
    tmp1 += z2 + z4
    tmp2 += z2 + z3
    tmp3 += zz1 + z4

    const shift = CONST_BITS + PASS1_BITS + 3
    out[row] = IDCT_RANGE_LIMIT[descale(tmp10 + tmp3, shift) & RANGE_MASK]!
    out[row + 7] = IDCT_RANGE_LIMIT[descale(tmp10 - tmp3, shift) & RANGE_MASK]!
    out[row + 1] = IDCT_RANGE_LIMIT[descale(tmp11 + tmp2, shift) & RANGE_MASK]!
    out[row + 6] = IDCT_RANGE_LIMIT[descale(tmp11 - tmp2, shift) & RANGE_MASK]!
    out[row + 2] = IDCT_RANGE_LIMIT[descale(tmp12 + tmp1, shift) & RANGE_MASK]!
    out[row + 5] = IDCT_RANGE_LIMIT[descale(tmp12 - tmp1, shift) & RANGE_MASK]!
    out[row + 3] = IDCT_RANGE_LIMIT[descale(tmp13 + tmp0, shift) & RANGE_MASK]!
    out[row + 4] = IDCT_RANGE_LIMIT[descale(tmp13 - tmp0, shift) & RANGE_MASK]!
  }
}
