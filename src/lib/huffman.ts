/**
 * Canonical Huffman code construction and decoding (RFC 1951 section 3.2.2).
 *
 * DEFLATE never stores Huffman trees directly; it stores only the code length
 * of every symbol. Codes are then assigned canonically: codes of the same
 * length are consecutive, and longer codes are numerically greater than
 * shorter ones, ordered by symbol within each length.
 */
import { BitReader } from './bit-reader'

export const MAX_HUFFMAN_CODE_LENGTH = 15

export class HuffmanError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HuffmanError'
  }
}

export interface HuffmanTableEntry {
  symbol: number
  /** Canonical code as a binary string, MSB first (as written into the stream). */
  codeBinary: string
  codeLength: number
}

export interface HuffmanTableInfo {
  entries: HuffmanTableEntry[]
  /** Number of symbols that were assigned a code (length > 0). */
  symbolCount: number
  /** True when the code assignment uses every possible code of its lengths. */
  complete: boolean
  /** True when no symbol has a code at all (legal for unused distance tables). */
  empty: boolean
  /** Name of the alphabet this table decodes, for display. */
  alphabet: string
}

/**
 * A decodable canonical Huffman table.
 *
 * Uses the classic "puff"-style per-length counters so decoding walks one bit
 * at a time — which also gives us bit-level instrumentation for free.
 */
export class HuffmanTable {
  private constructor(
    /** Code length per symbol; 0 means the symbol is not used. */
    readonly lengths: Uint8Array,
    /** count[len] = how many codes of that bit length exist. */
    readonly count: Int32Array,
    /** First canonical code of each length (puff: `h.val`). */
    readonly firstCode: Int32Array,
    /** Index into `symbolsSorted` of the first symbol of each length. */
    readonly symbolOffset: Int32Array,
    /** All coded symbols, sorted by (length, symbol). */
    readonly symbolsSorted: Int32Array,
    readonly maxCodeLength: number,
    readonly symbolCount: number,
    readonly complete: boolean,
    readonly empty: boolean,
    /** Canonical code per symbol (numeric, MSB is the first bit written). */
    readonly codes: Int32Array,
  ) {}

  /** Build a table from per-symbol code lengths (lengths may be a sparse symbol space). */
  static fromLengths(lengths: ArrayLike<number>): HuffmanTable {
    const n = lengths.length
    const maxLen = MAX_HUFFMAN_CODE_LENGTH

    const count = new Int32Array(maxLen + 1)
    for (let i = 0; i < n; i++) {
      const len = lengths[i]!
      if (len < 0 || len > maxLen) {
        throw new HuffmanError(`invalid code length ${len} for symbol ${i}`)
      }
      count[len]++
    }
    count[0] = 0

    // Over-subscription check: a code of length L consumes 2^-L of the code
    // space; the Kraft sum must never exceed 1.
    let left = 1
    for (let len = 1; len <= maxLen; len++) {
      left <<= 1
      left -= count[len]!
      if (left < 0) {
        throw new HuffmanError(`over-subscribed Huffman code (length ${len} has too many codes)`)
      }
    }

    const symbolCount = n === 0 ? 0 : count.reduce((a, b) => a + b, 0)

    // First code of each length and the symbol layout (RFC 1951 3.2.2).
    const firstCode = new Int32Array(maxLen + 2)
    const symbolOffset = new Int32Array(maxLen + 2)
    let code = 0
    let offset = 0
    for (let len = 1; len <= maxLen; len++) {
      code = (code + count[len - 1]!) << 1
      firstCode[len] = code
      symbolOffset[len] = offset
      offset += count[len]!
    }
    // Guard entry for the length after the longest used one.
    firstCode[maxLen + 1] = 0x7fffffff
    symbolOffset[maxLen + 1] = offset

    const symbolsSorted = new Int32Array(symbolCount)
    const nextIndexByLen = Int32Array.from(symbolOffset)
    for (let symbol = 0; symbol < n; symbol++) {
      const len = lengths[symbol]!
      if (len > 0) {
        symbolsSorted[nextIndexByLen[len]!] = symbol
        nextIndexByLen[len]!++
      }
    }

    // Canonical code per symbol, for display.
    const codes = new Int32Array(n)
    const cursor = Int32Array.from(symbolOffset)
    for (let len = 1; len <= maxLen; len++) {
      for (let i = 0; i < count[len]!; i++) {
        const symbol = symbolsSorted[cursor[len]! + i]!
        codes[symbol] = firstCode[len]! + i
      }
    }

    const empty = symbolCount === 0
    const complete = left === 0 && !empty

    return new HuffmanTable(
      Uint8Array.from(lengths as ArrayLike<number>),
      count,
      firstCode,
      symbolOffset,
      symbolsSorted,
      maxLen,
      symbolCount,
      complete,
      empty,
      codes,
    )
  }

  /**
   * Decode one symbol, reading bit by bit (canonical codes arrive MSB first).
   * Returns the symbol, or -1 if the accumulated bits cannot be any code
   * (only possible for incomplete tables).
   */
  decode(reader: BitReader): number {
    return this.decodeWithLength(reader).symbol
  }

  /**
   * Like `decode`, but also reports how many bits the code consumed —
   * VP8L single-leaf codes consume zero bits (handled by the caller) and
   * the WebP bit-field annotation needs the code/data boundary.
   */
  decodeWithLength(reader: BitReader): { symbol: number; codeLength: number } {
    let code = 0
    let first = 0
    let index = 0
    for (let len = 1; len <= this.maxCodeLength; len++) {
      code |= reader.readBit()
      const c = this.count[len]!
      if (code - first < c) {
        return { symbol: this.symbolsSorted[index + (code - first)]!, codeLength: len }
      }
      index += c
      first = (first + c) << 1
      code <<= 1
    }
    throw new HuffmanError('invalid Huffman code (ran out of code lengths)')
  }

  /** Serializable description used by steps and the UI. */
  toInfo(alphabet: string): HuffmanTableInfo {
    const entries: HuffmanTableEntry[] = []
    for (let len = 1; len <= this.maxCodeLength; len++) {
      for (let i = 0; i < this.count[len]!; i++) {
        const symbol = this.symbolsSorted[this.symbolOffset[len]! + i]!
        entries.push({
          symbol,
          codeBinary: (this.codes[symbol]! >>> 0).toString(2).padStart(len, '0'),
          codeLength: len,
        })
      }
    }
    return {
      entries,
      symbolCount: this.symbolCount,
      complete: this.complete,
      empty: this.empty,
      alphabet,
    }
  }
}
