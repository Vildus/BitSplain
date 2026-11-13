/**
 * Constant tables from RFC 1951 section 3.2.5 ("Compression details and
 * length/distance code tables") plus the fixed Huffman code lengths from
 * section 3.2.6 and the code-length alphabet permutation from 3.2.7.
 */

/** Length codes 257..285: base match length and number of extra bits. */
export const LENGTH_BASE: readonly number[] = [
  3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131,
  163, 195, 227, 258,
]
export const LENGTH_EXTRA: readonly number[] = [
  0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
]

/** Distance codes 0..29: base distance and number of extra bits. */
export const DIST_BASE: readonly number[] = [
  1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049,
  3073, 4097, 6145, 8193, 12289, 16385, 24577,
]
export const DIST_EXTRA: readonly number[] = [
  0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13,
]

/** Order in which code-length code lengths are stored (RFC 1951 3.2.7). */
export const CODE_LENGTH_ALPHABET_ORDER: readonly number[] = [
  16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
]

/** Smallest literal/length symbol that encodes a match length. */
export const LENGTH_SYMBOL_MIN = 257
/** Symbol that terminates a block. */
export const END_OF_BLOCK = 256
/** Number of literal/length symbols. */
export const LITLEN_SYMBOLS = 288
/** Number of distance symbols. */
export const DIST_SYMBOLS = 30

/** Fixed code lengths for the literal/length alphabet (RFC 1951 3.2.6). */
export function fixedLitLenLengths(): Uint8Array {
  const lengths = new Uint8Array(288)
  for (let i = 0; i < 144; i++) lengths[i] = 8
  for (let i = 144; i < 256; i++) lengths[i] = 9
  for (let i = 256; i < 280; i++) lengths[i] = 7
  for (let i = 280; i < 288; i++) lengths[i] = 8
  return lengths
}

/**
 * Fixed code lengths for the distance alphabet (RFC 1951 3.2.6): 5-bit codes
 * for all 32 slots; symbols 30 and 31 are structurally representable but
 * "will never actually occur in the compressed data".
 */
export function fixedDistLengths(): Uint8Array {
  return new Uint8Array(32).fill(5)
}

export function blockTypeName(blockType: number): string {
  switch (blockType) {
    case 0:
      return 'stored'
    case 1:
      return 'fixed Huffman'
    case 2:
      return 'dynamic Huffman'
    default:
      return 'invalid'
  }
}
