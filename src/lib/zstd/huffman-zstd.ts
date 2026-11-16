/**
 * Zstandard Huffman coding (RFC 8878 §4.2) — different from DEFLATE's:
 * trees are described by per-symbol WEIGHTS (max code length 11), the
 * weights may themselves be FSE-compressed, and the coded streams are read
 * BACKWARD (MSB-first from the end of each stream).
 */
import {
  FseTable,
  LsbForwardReader,
  readNormalizedCounts,
  decodeTwoStateFseStream,
  type FseStreamRecord,
  type FseTableInfo,
} from './fse'
import { ReverseBitReader } from './reverse-bit-reader'

export const HUF_MAX_BITS = 11
/** Max symbol value for the FSE-compressed weights table. */
const HUF_WEIGHT_FSE_MAX_SYMBOL = 12
const HUF_WEIGHT_FSE_MAX_ACCURACY = 6

export class ZstdHuffmanError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ZstdHuffmanError'
  }
}

export interface ZstdHuffmanTableInfo {
  maxBits: number
  /** Weight per symbol (0 = absent). */
  weights: number[]
  /** Code length per symbol. */
  lengths: number[]
  /** Canonical code per symbol, MSB-first binary ('' for unused symbols). */
  codes: string[]
  /** Entries sorted shortest-code-first (weight desc, then symbol) — like DEFLATE. */
  entries: { symbol: number; weight: number; codeLength: number; codeBinary: string }[]
  symbolCount: number
}

/**
 * A zstd Huffman decoding table: a flat lookup of 2^maxBits entries indexed
 * by the next maxBits bits (MSB-first) — each entry gives the symbol and
 * its code length. Codes are assigned by weight rank (RFC 8878 §4.2.1.3):
 * weight-w symbols occupy table slots of width 2^(w-1), starting at
 * rank[w], assigned in symbol order.
 */
export class ZstdHuffmanTable {
  /** Canonical code per symbol (MSB-first binary), set after construction. */
  codes: string[] = []

  private constructor(
    readonly maxBits: number,
    /** Flat lookup: 2^maxBits entries, indexed by the next maxBits bits. */
    readonly symbols: Int16Array,
    readonly lengths: Uint8Array,
    readonly weights: number[],
    readonly codeLengths: number[],
  ) {}

  /** Build from a complete weight array (last symbol's weight included). */
  static fromWeights(weights: number[]): ZstdHuffmanTable {
    let total = 0
    for (const weight of weights) {
      if (weight < 0 || weight > HUF_MAX_BITS) {
        throw new ZstdHuffmanError(`invalid Huffman weight ${weight}`)
      }
      total += weight === 0 ? 0 : 1 << (weight - 1)
    }
    if (total === 0) {
      throw new ZstdHuffmanError('Huffman tree has no symbols')
    }
    // A completed weights list sums to exactly 2^maxBits — an exact power
    // of two (the formula must not round up again for those).
    const highbit = 31 - Math.clz32(total)
    const maxBits = total === 1 << highbit ? highbit : highbit + 1
    if (maxBits > HUF_MAX_BITS) {
      throw new ZstdHuffmanError(`Huffman tree depth ${maxBits} exceeds the 11-bit maximum`)
    }
    if (total > 1 << maxBits) {
      throw new ZstdHuffmanError('Huffman weights overflow the code space')
    }

    // Count symbols per weight and assign table ranks (weight ascending).
    const counts = new Int32Array(maxBits + 1)
    for (const weight of weights) counts[weight]++
    const rank = new Int32Array(maxBits + 1)
    let start = 0
    for (let w = 1; w <= maxBits; w++) {
      rank[w] = start
      start += counts[w] << (w - 1)
    }
    if (start !== 1 << maxBits) {
      throw new ZstdHuffmanError('Huffman weights do not complete the code space')
    }

    const tableSize = 1 << maxBits
    const symbols = new Int16Array(tableSize).fill(-1)
    const lengths = new Uint8Array(tableSize)
    const codes: string[] = new Array(weights.length).fill('')
    const seenInWeight = new Int32Array(maxBits + 1)
    for (let symbol = 0; symbol < weights.length; symbol++) {
      const weight = weights[symbol]!
      if (weight === 0) continue
      const slotWidth = 1 << (weight - 1)
      const position = rank[weight] + seenInWeight[weight]! * slotWidth
      seenInWeight[weight]!++
      const codeLength = maxBits + 1 - weight
      for (let i = 0; i < slotWidth; i++) {
        symbols[position + i] = symbol
        lengths[position + i] = codeLength
      }
      // The code is the top codeLength bits of the slot position.
      codes[symbol] = (position >>> (weight - 1)).toString(2).padStart(codeLength, '0')
    }

    const codeLengths = weights.map((w) => (w === 0 ? 0 : maxBits + 1 - w))
    const table = new ZstdHuffmanTable(maxBits, symbols, lengths, weights, codeLengths)
    table.codes = codes
    return table
  }

  /** Decode one symbol from a reverse bitstream. */
  decode(reader: ReverseBitReader): number {
    const index = reader.peekBits(this.maxBits)
    const symbol = this.symbols[index]!
    const length = this.lengths[index]!
    if (symbol < 0) {
      throw new ZstdHuffmanError('invalid Huffman code in stream')
    }
    reader.consume(length)
    return symbol
  }

  toInfo(): ZstdHuffmanTableInfo {
    const entries = this.weights
      .map((weight, symbol) => ({
        symbol,
        weight,
        codeLength: this.codeLengths[symbol]!,
        codeBinary: this.codes[symbol] ?? '',
      }))
      .filter((e) => e.weight > 0)
      // Shortest codes first (heaviest weight first), like DEFLATE's
      // (length, symbol) ordering — long codes at the bottom.
      .sort((a, b) => b.weight - a.weight || a.symbol - b.symbol)
    return {
      maxBits: this.maxBits,
      weights: [...this.weights],
      lengths: [...this.codeLengths],
      codes: [...this.codes],
      entries,
      symbolCount: this.weights.filter((w) => w > 0).length,
    }
  }
}

export interface HuffmanDescriptionResult {
  table: ZstdHuffmanTable
  /** Total bytes consumed by the tree description. */
  bytesConsumed: number
  /** Per-weight decode records (FSE-compressed weights only). */
  weightRecords?: FseStreamRecord[]
  /** The FSE table used to compress the weights (FSE-compressed weights only). */
  weightsFseTable?: FseTableInfo
}

/**
 * Read a Huffman_Tree_Description (RFC 8878 §4.2.1) from the start of a
 * literals section: headerByte, then either raw 4-bit weights or an
 * FSE-compressed weight stream.
 */
export function readHuffmanTable(
  bytes: Uint8Array,
  start: number,
  end: number,
): HuffmanDescriptionResult {
  const headerByte = bytes[start]!
  if (headerByte >= 128) {
    // Raw weights: 4 bits each, high nibble first.
    const weightCount = headerByte - 127
    const weights: number[] = []
    const byteCount = (weightCount + 1) >>> 1
    for (let i = 0; i < byteCount; i++) {
      const byte = bytes[start + 1 + i]!
      weights.push(byte >>> 4)
      weights.push(byte & 0xf)
    }
    weights.length = weightCount
    return { table: completeAndBuild(weights), bytesConsumed: 1 + byteCount }
  }

  // FSE-compressed weights: headerByte is the compressed size of the
  // [table description + reverse bitstream] region.
  const regionSize = headerByte
  const region = { start: start + 1, end: start + 1 + regionSize }
  if (region.end > end) {
    throw new ZstdHuffmanError('FSE weight region extends past the block')
  }
  // The table description is read forward…
  const headerReader = new LsbForwardReader(bytes, region.start, region.end)
  const normalized = readNormalizedCounts(headerReader, HUF_WEIGHT_FSE_MAX_SYMBOL, HUF_WEIGHT_FSE_MAX_ACCURACY)
  const tableDescBytes = headerReader.bytesConsumed
  // …and the weight symbols come from the remainder, read backward.
  const fseTable = FseTable.fromCounts(
    normalized.accuracyLog,
    normalized.counts,
    normalized.maxSymbol,
  )
  const bitReader = new ReverseBitReader(
    bytes,
    region.start + tableDescBytes,
    region.end,
  )
  const weightRecords: FseStreamRecord[] = []
  const weights = decodeTwoStateFseStream(fseTable, bitReader, 255, (record) =>
    weightRecords.push(record),
  )
  return {
    table: completeAndBuild(weights),
    bytesConsumed: 1 + regionSize,
    weightRecords,
    weightsFseTable: fseTable.toInfo(),
  }
}

/**
 * Complete the weight list with the final symbol's weight (RFC 8878
 * §4.2.1.3): the sum of 2^(weight-1) completes to the next power of two.
 */
function completeAndBuild(weights: number[]): ZstdHuffmanTable {
  let total = 0
  for (const weight of weights) {
    if (weight < 0 || weight > HUF_MAX_BITS) {
      throw new ZstdHuffmanError(`invalid Huffman weight ${weight}`)
    }
    total += weight === 0 ? 0 : 1 << (weight - 1)
  }
  if (total === 0) {
    throw new ZstdHuffmanError('Huffman tree has no symbols')
  }
  const maxBits = 32 - Math.clz32(total)
  const rest = (1 << maxBits) - total
  const lastWeight = 32 - Math.clz32(rest)
  if (1 << (lastWeight - 1) !== rest) {
    throw new ZstdHuffmanError('Huffman weights do not complete to a power of two')
  }
  return ZstdHuffmanTable.fromWeights([...weights, lastWeight])
}

/**
 * Decode a Huffman-coded literals stream (RFC 8878 §4.2.2): read backward
 * from the end, `symbolCount` symbols.
 */
/** One recorded literal decode from a Huffman stream. */
export interface HuffmanLiteralRecord {
  symbol: number
  codeBinary: string
  codeLength: number
  bitStart: number
  bitEnd: number
}

export function decodeHuffmanStream(
  table: ZstdHuffmanTable,
  bytes: Uint8Array,
  start: number,
  end: number,
  symbolCount: number,
  onSymbol?: (record: HuffmanLiteralRecord, index: number) => void,
): Uint8Array {
  const reader = new ReverseBitReader(bytes, start, end)
  const output = new Uint8Array(symbolCount)
  for (let i = 0; i < symbolCount; i++) {
    const bitEnd = reader.absoluteBitPosition
    const index = reader.peekBits(table.maxBits)
    const symbol = table.symbols[index]!
    const length = table.lengths[index]!
    if (symbol < 0) {
      throw new ZstdHuffmanError('invalid Huffman code in stream')
    }
    reader.consume(length)
    onSymbol?.(
      {
        symbol,
        codeBinary: (index >>> (table.maxBits - length)).toString(2).padStart(length, '0'),
        codeLength: length,
        bitStart: reader.absoluteBitPosition,
        bitEnd,
      },
      i,
    )
    output[i] = symbol
  }
  return output
}
