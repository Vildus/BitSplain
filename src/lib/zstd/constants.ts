/**
 * Zstandard (RFC 8878) constant tables.
 */

/** Zstandard frame magic number (little-endian bytes in the file). */
export const ZSTD_MAGIC = [0x28, 0xb5, 0x2f, 0xfd] as const
/** Skippable-frame magic range: 0x184D2A50 .. 0x184D2A5F. */
export const SKIPPABLE_MAGIC_PREFIX = [0x50, 0x2a, 0x4d, 0x18] as const
/** Legacy v0.x frame magic bytes (last byte 0x21..0x2F range variants). */
export function isLegacyMagic(bytes: Uint8Array, offset: number): boolean {
  return (
    bytes[offset] === 0x21 &&
    bytes[offset + 1] === 0xb5 &&
    bytes[offset + 2] === 0x2f &&
    bytes[offset + 3] === 0xfd &&
    (bytes[offset + 3] === 0xfd)
  )
}

// --- Block types ---
export const BLOCK_RAW = 0
export const BLOCK_RLE = 1
export const BLOCK_COMPRESSED = 2
export const BLOCK_RESERVED = 3

export function blockTypeName(type: number): string {
  switch (type) {
    case BLOCK_RAW:
      return 'raw'
    case BLOCK_RLE:
      return 'RLE'
    case BLOCK_COMPRESSED:
      return 'compressed'
    default:
      return 'reserved'
  }
}

// --- Literals block types ---
export const LITERALS_RAW = 0
export const LITERALS_RLE = 1
export const LITERALS_COMPRESSED = 2
export const LITERALS_TREELESS = 3

export function literalsTypeName(type: number): string {
  switch (type) {
    case LITERALS_RAW:
      return 'raw'
    case LITERALS_RLE:
      return 'RLE'
    case LITERALS_COMPRESSED:
      return 'Huffman'
    case LITERALS_TREELESS:
      return 'Huffman (treeless)'
    default:
      return 'invalid'
  }
}

// --- Sequence table compression modes ---
export const TABLE_MODE_PREDEFINED = 0
export const TABLE_MODE_RLE = 1
export const TABLE_MODE_FSE = 2
export const TABLE_MODE_REPEAT = 3

export function tableModeName(mode: number): string {
  switch (mode) {
    case TABLE_MODE_PREDEFINED:
      return 'predefined'
    case TABLE_MODE_RLE:
      return 'RLE'
    case TABLE_MODE_FSE:
      return 'FSE'
    case TABLE_MODE_REPEAT:
      return 'repeat'
    default:
      return 'invalid'
  }
}

/** Literals length codes (RFC 8878 Table 16): [baseline, extraBits] per code 0..35. */
export const LL_CODES: readonly (readonly [number, number])[] = [
  [0, 0], [1, 0], [2, 0], [3, 0], [4, 0], [5, 0], [6, 0], [7, 0],
  [8, 0], [9, 0], [10, 0], [11, 0], [12, 0], [13, 0], [14, 0], [15, 0],
  [16, 1], [18, 1], [20, 1], [22, 1], [24, 2], [28, 2], [32, 3], [40, 3],
  [48, 4], [64, 6], [128, 7], [256, 8], [512, 9], [1024, 10], [2048, 11],
  [4096, 12], [8192, 13], [16384, 14], [32768, 15], [65536, 16],
]

/** Match length codes (RFC 8878 Table 17): [baseline, extraBits] per code 0..52. */
export const ML_CODES: readonly (readonly [number, number])[] = [
  [3, 0], [4, 0], [5, 0], [6, 0], [7, 0], [8, 0], [9, 0], [10, 0],
  [11, 0], [12, 0], [13, 0], [14, 0], [15, 0], [16, 0], [17, 0], [18, 0],
  [19, 0], [20, 0], [21, 0], [22, 0], [23, 0], [24, 0], [25, 0], [26, 0],
  [27, 0], [28, 0], [29, 0], [30, 0], [31, 0], [32, 0], [33, 0], [34, 0],
  [35, 1], [37, 1], [39, 1], [41, 1], [43, 2], [47, 2], [51, 3], [59, 3],
  [67, 4], [83, 4], [99, 5], [131, 7], [259, 8], [515, 9], [1027, 10],
  [2051, 11], [4099, 12], [8195, 13], [16387, 14], [32771, 15], [65539, 16],
]

/**
 * Offset codes: Offset_Value = (1 << code) + readBits(code).
 * Codes 0-2 (values 1-3) are repeat offsets; code 1's extra bit selects
 * between repeat values 2 and 3.
 */
export function offsetValue(code: number, extraBits: number): number {
  return (1 << code) + extraBits
}

// --- Predefined distributions (RFC 8878 §3.1.1.3.2.2) ---
// -1 means "less than one" probability.

export const LL_DEFAULT_DISTRIBUTION: readonly number[] = [
  4, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1, 1,
  2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 2, 1, 1, 1, 1, 1,
  -1, -1, -1, -1,
]
export const LL_DEFAULT_ACCURACY = 6

export const ML_DEFAULT_DISTRIBUTION: readonly number[] = [
  1, 4, 3, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1,
  1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
  1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1,
  -1, -1, -1, -1, -1,
]
export const ML_DEFAULT_ACCURACY = 6

export const OF_DEFAULT_DISTRIBUTION: readonly number[] = [
  1, 1, 1, 1, 1, 1, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1,
  1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1,
]
export const OF_DEFAULT_ACCURACY = 5

/** Initial repeat offsets at the start of a frame (RFC 8878 §3.1.1.5). */
export const INITIAL_REPEAT_OFFSETS: readonly [number, number, number] = [1, 4, 8]
