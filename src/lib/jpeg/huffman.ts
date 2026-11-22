/**
 * JPEG Huffman decoding (T.81 section F.2): DHT segments give the
 * number of codes of each length (1-16 bits) plus the symbol list in
 * code order — the canonical assignment. Decoding walks bits MSB-first
 * until the accumulated code matches one of the assigned codes.
 *
 * Plain data (no methods): the model lives inside a Pinia store, whose
 * UnwrapRef would mangle class methods.
 */

export interface JpegHuffmanTable {
  /** 0 = DC, 1 = AC. */
  tc: number
  /** Table destination (0-3). */
  th: number
  /** Number of codes of each length (1-16). */
  counts: number[]
  /** Symbols in code order. */
  symbols: number[]
  /** (length << 16) | code → symbol. */
  lookup: Map<number, number>
}

export function buildJpegHuffman(
  tc: number,
  th: number,
  counts: number[],
  symbols: number[],
): JpegHuffmanTable {
  const lookup = new Map<number, number>()
  let code = 0
  let symbolIndex = 0
  for (let length = 1; length <= 16; length++) {
    for (let i = 0; i < counts[length - 1]!; i++) {
      lookup.set((length << 16) | code, symbols[symbolIndex]!)
      symbolIndex++
      code++
    }
    code <<= 1
  }
  if (symbolIndex !== symbols.length) {
    throw new Error(
      `DHT table ${tc}/${th}: ${symbols.length} symbols but counts sum to ${symbolIndex}`,
    )
  }
  return { tc, th, counts, symbols, lookup }
}

/**
 * Decode one symbol from the table: read bits until the accumulated
 * (length, code) matches. `readBit` is passed so callers can anchor
 * steps to their reader. Returns the symbol and the code length.
 */
export function decodeHuffmanSymbol(
  table: JpegHuffmanTable,
  readBit: () => number,
): { symbol: number; length: number } {
  let code = 0
  for (let length = 1; length <= 16; length++) {
    code = (code << 1) | readBit()
    const symbol = table.lookup.get((length << 16) | code)
    if (symbol !== undefined) return { symbol, length }
  }
  throw new Error('invalid Huffman code (ran past 16 bits)')
}

/** The magnitude category of a value: the number of bits to encode it. */
export function magnitudeCategory(value: number): number {
  let abs = Math.abs(value)
  let category = 0
  while (abs > 0) {
    category++
    abs >>= 1
  }
  return category
}

/** Extend an s-bit amplitude to its signed value (T.81 F.2.2.1). */
export function huffExtend(amplitude: number, category: number): number {
  if (category === 0) return 0
  const threshold = 1 << (category - 1)
  if (amplitude < threshold) return amplitude - (2 * threshold - 1)
  return amplitude
}
