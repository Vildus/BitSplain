/**
 * bzip2's Huffman decoding tables (bzlib's limit/base/perm construction)
 * and the canonical code assignment for display.
 */

export const BZ_MAX_ALPHA_SIZE = 258
export const BZ_MAX_CODE_LEN = 20

export interface BzDecodeTables {
  limit: Int32Array
  base: Int32Array
  perm: Int32Array
  minLen: number
  maxLen: number
}

/** bzlib's BZ2_hbCreateDecodeTables. */
export function buildDecodeTables(lengths: number[], alphaSize: number): BzDecodeTables {
  let minLen = BZ_MAX_CODE_LEN
  let maxLen = 0
  for (let i = 0; i < alphaSize; i++) {
    const len = lengths[i]!
    if (len < 1 || len > BZ_MAX_CODE_LEN) throw new Error(`invalid code length ${len}`)
    if (len > maxLen) maxLen = len
    if (len < minLen) minLen = len
  }

  const perm = new Int32Array(alphaSize)
  let pp = 0
  for (let i = minLen; i <= maxLen; i++) {
    for (let j = 0; j < alphaSize; j++) {
      if (lengths[j] === i) perm[pp++] = j
    }
  }

  const base = new Int32Array(BZ_MAX_CODE_LEN + 2)
  for (let i = 0; i < alphaSize; i++) base[lengths[i]! + 1]!++
  for (let i = 1; i < BZ_MAX_CODE_LEN + 2; i++) base[i]! += base[i - 1]!

  const limit = new Int32Array(BZ_MAX_CODE_LEN + 2)
  let vec = 0
  for (let i = minLen; i <= maxLen; i++) {
    vec += base[i + 1]! - base[i]!
    limit[i] = vec - 1
    vec <<= 1
  }
  for (let i = minLen + 1; i <= maxLen; i++) {
    base[i] = ((limit[i - 1]! + 1) << 1) - base[i]!
  }

  return { limit, base, perm, minLen, maxLen }
}

/** The canonical code per symbol (for table display), MSB first. */
export function canonicalCodes(lengths: number[], alphaSize: number): string[] {
  const codes: string[] = new Array(alphaSize).fill('')
  let code = 0
  for (let len = 1; len <= BZ_MAX_CODE_LEN; len++) {
    for (let sym = 0; sym < alphaSize; sym++) {
      if (lengths[sym] === len) {
        codes[sym] = code.toString(2).padStart(len, '0')
        code++
      }
    }
    code <<= 1
  }
  return codes
}
