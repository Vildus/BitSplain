/**
 * GIF's LZW over palette indices (the 1987-vintage CompuServe variant,
 * not the UNIX compress one).
 *
 * Codes are LSB-first integers of variable width: the width starts at
 * minCodeSize + 1 and grows by one bit whenever the dictionary's next
 * free code reaches 2^width (the classic off-by-one that broke 90s
 * decoders — the code that *equals* the entry about to be added is the
 * legal KwKwK self-reference, so the width must already cover it).
 * `Clear` resets the dictionary mid-stream (encoders do this before the
 * 4096-entry ceiling, and may defer it); width is capped at 12 bits.
 */
import { BitReader } from '../bit-reader'

/** First code that is a dictionary entry rather than a literal/clear/eod. */
const MAX_CODE = 4096
const MAX_WIDTH = 12

export interface GifLzwEntryInfo {
  /** The code assigned to the new entry. */
  code: number
  /** The code its string starts with (the previous code). */
  prefix: number
  /** The byte appended to that prefix. */
  suffix: number
}

export interface GifLzwCode {
  kind: 'code' | 'clear' | 'eod'
  code: number
  /** The width in bits this code was read with. */
  width: number
  /** Palette indices the code expands to (empty for clear/eod). */
  pixels: Uint8Array
  /** The dictionary entry this code's processing added (null after clear/eod). */
  entry: GifLzwEntryInfo | null
  /** Bit range within the payload this code was read from. */
  payloadBitStart: number
  payloadBitEnd: number
}

/**
 * Decode an LZW payload (the concatenated sub-block data of one frame)
 * into a stream of codes. `maxPixels` stops the walk at the frame's
 * declared size — encoders pad, decoders must not read past the end.
 */
export function* decodeGifLzw(
  payload: Uint8Array,
  minCodeSize: number,
  maxPixels: number,
): Generator<GifLzwCode> {
  if (minCodeSize < 2 || minCodeSize > 8) {
    throw new Error(`invalid LZW minimum code size ${minCodeSize}`)
  }
  const clearCode = 1 << minCodeSize
  const eodCode = clearCode + 1
  const firstEntry = eodCode + 1

  const prefix = new Int32Array(MAX_CODE)
  const suffix = new Uint8Array(MAX_CODE)
  const reader = new BitReader(payload)

  let width = minCodeSize + 1
  let nextCode = firstEntry
  let prev: Uint8Array | null = null
  let prevCode = -1
  let pixelsOut = 0

  // Scratch for chain-walked expansions; grows to the longest string.
  let scratch = new Uint8Array(4096)

  const expand = (code: number): Uint8Array => {
    let len = 0
    let c = code
    while (c >= firstEntry) {
      if (len >= scratch.length) {
        const grown = new Uint8Array(scratch.length * 2)
        grown.set(scratch)
        scratch = grown
      }
      scratch[len++] = suffix[c]!
      c = prefix[c]!
    }
    if (len >= scratch.length) {
      const grown = new Uint8Array(scratch.length * 2)
      grown.set(scratch)
      scratch = grown
    }
    scratch[len++] = c
    return new Uint8Array(scratch.subarray(0, len).reverse())
  }

  while (true) {
    const payloadBitStart = reader.bitPosition
    const code = reader.readBits(width)
    const readWidth = width
    const payloadBitEnd = reader.bitPosition

    if (code === clearCode) {
      width = minCodeSize + 1
      nextCode = firstEntry
      prev = null
      prevCode = -1
      yield {
        kind: 'clear',
        code,
        width: readWidth,
        pixels: new Uint8Array(0),
        entry: null,
        payloadBitStart,
        payloadBitEnd,
      }
      continue
    }
    if (code === eodCode) {
      yield {
        kind: 'eod',
        code,
        width: readWidth,
        pixels: new Uint8Array(0),
        entry: null,
        payloadBitStart,
        payloadBitEnd,
      }
      return
    }
    if (code > nextCode) {
      throw new Error(`LZW code ${code} exceeds the dictionary (next ${nextCode})`)
    }

    let pixels: Uint8Array
    if (code === nextCode && prev !== null) {
      // KwKwK: the entry being defined right now — prev + prev's first byte.
      pixels = new Uint8Array(prev.length + 1)
      pixels.set(prev)
      pixels[prev.length] = prev[0]!
    } else {
      pixels = expand(code)
    }

    let entry: GifLzwEntryInfo | null = null
    if (prev !== null && nextCode < MAX_CODE) {
      prefix[nextCode] = prevCode
      suffix[nextCode] = pixels[0]!
      entry = { code: nextCode, prefix: prevCode, suffix: pixels[0]! }
      nextCode++
      // Grow when the next entry to add no longer fits the current
      // width. (The encoder's dictionary is one entry ahead of the
      // decoder's — the first code after a clear adds no entry — which
      // makes this look "early" but is exactly right: verified
      // byte-identical against PIL's encoder, growth to 12 bits.)
      if (nextCode >= 1 << width && width < MAX_WIDTH) width++
    }

    prev = pixels
    prevCode = code
    pixelsOut += pixels.length
    yield { kind: 'code', code, width: readWidth, pixels, entry, payloadBitStart, payloadBitEnd }

    if (pixelsOut >= maxPixels) return
  }
}

/**
 * Encode indices with GIF LZW (the greedy algorithm) — the test/sample
 * writer's counterpart. Emits a Clear before hitting the 4096-entry
 * ceiling; `clearEvery` forces extra (deferred-ish) clears for quirk
 * fixtures.
 */
export function encodeGifLzw(pixels: Uint8Array, minCodeSize: number, clearEvery?: number): Uint8Array {
  if (pixels.length === 0) throw new Error('cannot LZW-encode an empty frame')
  const clearCode = 1 << minCodeSize
  const eodCode = clearCode + 1

  const out: number[] = []
  let bitBuffer = 0
  let bitCount = 0
  let width = minCodeSize + 1
  let nextCode = eodCode + 1
  const dict = new Map<number, number>()
  let addsSinceClear = 0

  const emit = (code: number, w: number) => {
    bitBuffer |= code << bitCount
    bitCount += w
    while (bitCount >= 8) {
      out.push(bitBuffer & 0xff)
      bitBuffer >>>= 8
      bitCount -= 8
    }
  }

  emit(clearCode, width)
  let prev = pixels[0]!
  for (let i = 1; i < pixels.length; i++) {
    const k = pixels[i]!
    const key = (prev << 8) | k
    const found = dict.get(key)
    if (found !== undefined) {
      prev = found
      continue
    }
    emit(prev, width)
    if (nextCode < MAX_CODE) {
      dict.set(key, nextCode)
      nextCode++
      addsSinceClear++
      // The DECODER's dictionary is one entry behind ours (its first
      // code after a clear adds no entry), so we must grow our width one
      // add later than the decoder does: strictly AFTER nextCode passes
      // 2^width. (Verified byte-identical against PIL's encoder.)
      if (nextCode > (1 << width) && width < MAX_WIDTH) width++
    }
    if (nextCode >= MAX_CODE - 1 || (clearEvery !== undefined && addsSinceClear >= clearEvery)) {
      // Reset before the ceiling (or on demand, for quirk fixtures).
      emit(clearCode, width)
      dict.clear()
      width = minCodeSize + 1
      nextCode = eodCode + 1
      addsSinceClear = 0
    }
    prev = k
  }
  emit(prev, width)
  emit(eodCode, width)
  if (bitCount > 0) out.push(bitBuffer & 0xff)
  return Uint8Array.from(out)
}
