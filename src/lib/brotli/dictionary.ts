/**
 * The static dictionary (RFC 7932 Appendix A): 122,784 bytes of words
 * bucketed by length, plus the 121 word transforms — prefix/omit/
 * uppercase/suffix combinations that let a single dictionary word
 * expand to many surface forms.
 */
import { DICTIONARY_B64, DICT_OFFSETS, DICT_SIZE_BITS, PREFIX_SUFFIX, PREFIX_SUFFIX_MAP, TRANSFORMS } from './tables'

let dictionary: Uint8Array | null = null

/** The decoded static dictionary bytes. */
export function brotliDictionary(): Uint8Array {
  if (dictionary === null) {
    const binary = atob(DICTIONARY_B64)
    dictionary = new Uint8Array(binary.length)
    for (let i = 0; i < binary.length; i++) dictionary[i] = binary.charCodeAt(i)
  }
  return dictionary
}

/** Number of words of a given length (0 if none). */
export function dictionaryWordCount(length: number): number {
  const bits = DICT_SIZE_BITS[length] ?? 0
  return bits === 0 ? 0 : 1 << bits
}

/** The word at (length, index) — no bounds check beyond a length guard. */
export function dictionaryWord(length: number, index: number): { word: Uint8Array; offset: number } {
  const data = brotliDictionary()
  const offset = (DICT_OFFSETS[length] ?? 0) + index * length
  return { word: data.subarray(offset, offset + length), offset }
}

/** The transform entry [prefix id, type, suffix id] as readable strings. */
export function transformParts(index: number): { prefix: string; type: number; suffix: string } {
  const [prefixId, type, suffixId] = TRANSFORMS[index]!
  return {
    prefix: prefixSuffixString(prefixId),
    type,
    suffix: prefixSuffixString(suffixId),
  }
}

/** The string for a prefix/suffix id (length-prefixed in the table). */
export function prefixSuffixString(id: number): string {
  const offset = PREFIX_SUFFIX_MAP[id] ?? 0
  const len = PREFIX_SUFFIX[offset]!
  let out = ''
  for (let i = 0; i < len; i++) out += String.fromCharCode(PREFIX_SUFFIX[offset + 1 + i]!)
  return out
}

/** RFC 7932 transform type names (for display). */
export const TRANSFORM_TYPE_NAMES: Record<number, string> = {
  0: 'identity',
  1: 'omit last 1',
  2: 'omit last 2',
  3: 'omit last 3',
  4: 'omit last 4',
  5: 'omit last 5',
  6: 'omit last 6',
  7: 'omit last 7',
  8: 'omit last 8',
  9: 'omit last 9',
  10: 'uppercase first',
  11: 'uppercase all',
  12: 'omit first 1',
  13: 'omit first 2',
  14: 'omit first 3',
  15: 'omit first 4',
  16: 'omit first 5',
  17: 'omit first 6',
  18: 'omit first 7',
  19: 'omit first 8',
  20: 'omit first 9',
}

/** brotli's ToUpperCase (transform.c): a simplified UTF-8 uppercasing. */
function toUpperCase(p: Uint8Array, at: number): number {
  const c = p[at]!
  if (c < 0xc0) {
    if (c >= 0x61 && c <= 0x7a) p[at] = c ^ 32
    return 1
  }
  if (c < 0xe0) {
    p[at + 1]! ^= 32
    return 2
  }
  p[at + 2]! ^= 5
  return 3
}

/**
 * Apply transform #transformIndex to a dictionary word
 * (BrotliTransformDictionaryWord). Returns the produced bytes.
 */
export function transformDictionaryWord(
  word: Uint8Array,
  transformIndex: number,
): Uint8Array {
  const [prefixId, type, suffixId] = TRANSFORMS[transformIndex]!
  const out: number[] = []

  // Prefix.
  const prefixOffset = PREFIX_SUFFIX_MAP[prefixId] ?? 0
  const prefixLen = PREFIX_SUFFIX[prefixOffset]!
  for (let i = 0; i < prefixLen; i++) out.push(PREFIX_SUFFIX[prefixOffset + 1 + i]!)

  // The word, with the omit transform applied.
  let src = word
  let len = word.length
  if (type >= 1 && type <= 9) {
    len -= type
  } else if (type >= 12 && type <= 20) {
    const skip = type - 11
    src = word.subarray(skip)
    len -= skip
  }
  const wordStart = out.length
  for (let i = 0; i < len; i++) out.push(src[i]!)

  // Uppercasing (operates on the copy we just made).
  if (type === 10) {
    if (len > 0) {
      const buf = new Uint8Array(out)
      toUpperCase(buf, wordStart)
      for (let i = 0; i < len; i++) out[wordStart + i] = buf[wordStart + i]!
    }
  } else if (type === 11) {
    const buf = new Uint8Array(out)
    let at = wordStart
    let remaining = len
    while (remaining > 0) {
      const step = toUpperCase(buf, at)
      at += step
      remaining -= step
    }
    for (let i = 0; i < len; i++) out[wordStart + i] = buf[wordStart + i]!
  }

  // Suffix.
  const suffixOffset = PREFIX_SUFFIX_MAP[suffixId] ?? 0
  const suffixLen = PREFIX_SUFFIX[suffixOffset]!
  for (let i = 0; i < suffixLen; i++) out.push(PREFIX_SUFFIX[suffixOffset + 1 + i]!)

  return Uint8Array.from(out)
}
