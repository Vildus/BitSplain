/**
 * Brotli's Huffman codes (RFC 7932 3.2-3.5).
 *
 * Bit conventions (matching the reference bit reader): integer fields
 * are read LSB-first (the first stream bit is the LSB of the value),
 * while Huffman CODES are read MSB-first — the first bit read is the
 * code's most significant bit. The static code-length prefix code:
 * 00→0, 01→3, 10→4, 110→2, 1110→1, 1111→5.
 *
 * Code assignment (from huffman.c): within a code length, symbols get
 * codes in the order they APPEARED in the code-length stream (not
 * sorted by value) — except the code-length meta-code, which is
 * sorted by symbol value. Simple codes assign lengths by read order
 * with only partial sorting (see buildSimpleCode). A code with a
 * single symbol consumes ZERO bits per symbol.
 */
import type { DecodeStep } from '../steps'

/** A canonical prefix code. */
export interface BrotliHuffmanCode {
  /** Code length per symbol (0 = absent). */
  lengths: Uint8Array
  /** First code value per length (canonical, MSB-first codes). */
  firstCode: Int32Array
  /** First sorted-symbol index per length. */
  firstIndex: Int32Array
  /** Symbols in code-assignment order, grouped by length. */
  sorted: Uint16Array
  /** Number of symbols. */
  symbolCount: number
  /** For degenerate single-symbol codes: the symbol, read in 0 bits. */
  singleSymbol?: number
}

/** Decode one symbol: MSB-first bit accumulation. */
export function readHuffmanSymbol(
  code: BrotliHuffmanCode,
  readBit: () => number,
): { symbol: number; length: number; codeValue: number } {
  if (code.singleSymbol !== undefined) {
    return { symbol: code.singleSymbol, length: 0, codeValue: 0 }
  }
  let value = 0
  let length = 0
  while (length < 15) {
    value = (value << 1) | readBit()
    length++
    const count = code.firstIndex[length + 1]! - code.firstIndex[length]!
    if (count > 0 && value >= code.firstCode[length]! && value < code.firstCode[length]! + count) {
      const index = code.firstIndex[length]! + value - code.firstCode[length]!
      return { symbol: code.sorted[index]!, length, codeValue: value }
    }
  }
  throw new Error('invalid Huffman code (ran past 15 bits)')
}

/**
 * Build the canonical code from per-symbol lengths. Within a length,
 * codes are assigned to symbols in `order` appearance order when
 * given, otherwise in ascending symbol order. A single symbol is
 * degenerate: it is read in 0 bits.
 */
export function buildCanonicalCode(lengths: Uint8Array, order?: number[]): BrotliHuffmanCode {
  const maxLen = 15
  const counts = new Int32Array(maxLen + 2)
  let total = 0
  for (let i = 0; i < lengths.length; i++) {
    const l = lengths[i]!
    if (l > 0) {
      if (l > maxLen) throw new Error(`code length ${l} exceeds 15`)
      counts[l]++
      total++
    }
  }
  if (total === 0) throw new Error('Huffman code with no symbols')

  // Space check: the code must exactly fill, unless single-symbol
  // (degenerate, 0-bit codes).
  if (total > 1) {
    let space = 0
    for (let l = 1; l <= maxLen; l++) space += counts[l]! * (1 << (maxLen - l))
    if (space !== 1 << maxLen) {
      throw new Error(space > 1 << maxLen ? 'over-subscribed Huffman code' : 'incomplete Huffman code')
    }
  }

  // Symbols per length, in assignment order.
  const perLength: number[][] = Array.from({ length: maxLen + 1 }, () => [])
  if (order) {
    for (const sym of order) {
      const l = lengths[sym]!
      if (l > 0) perLength[l]!.push(sym)
    }
    // Any length>0 symbol missing from order (shouldn't happen) falls
    // back to symbol order.
    for (let i = 0; i < lengths.length; i++) {
      if (lengths[i]! > 0 && !order.includes(i)) perLength[lengths[i]!]!.push(i)
    }
  } else {
    for (let i = 0; i < lengths.length; i++) {
      if (lengths[i]! > 0) perLength[lengths[i]!]!.push(i)
    }
  }

  // Canonical first codes + sorted symbols.
  const firstCode = new Int32Array(maxLen + 2)
  const firstIndex = new Int32Array(maxLen + 2)
  const sorted = new Uint16Array(total)
  let codeValue = 0
  let index = 0
  for (let l = 1; l <= maxLen; l++) {
    codeValue = (codeValue + counts[l - 1]!) << 1
    firstCode[l] = codeValue
    firstIndex[l] = index
    for (const sym of perLength[l]!) sorted[index++] = sym
  }
  firstIndex[maxLen + 1] = index

  if (total === 1) {
    return { lengths, firstCode, firstIndex, sorted, symbolCount: 1, singleSymbol: sorted[0] }
  }
  return { lengths, firstCode, firstIndex, sorted, symbolCount: total }
}

/** The static code-length prefix code (over values 0..5). */
export function buildCodeLengthPrefixCode(): BrotliHuffmanCode {
  const lengths = new Uint8Array([2, 4, 3, 2, 2, 4])
  return buildCanonicalCode(lengths)
}

/**
 * A simple code (RFC 7932 3.4, huffman.c BrotliBuildSimpleHuffmanTable).
 * Lengths are assigned by READ ORDER with partial sorting:
 *   1 symbol  → 0-bit code (degenerate)
 *   2 symbols → 1,1 (sorted)
 *   3 symbols → 1 for the first read; 2,2 for the rest (sorted)
 *   4 symbols, tree-select 0 → 2,2,2,2 (fully sorted)
 *   4 symbols, tree-select 1 → 1,2,3,3 (first two in read order,
 *                  last two sorted)
 */
export function buildSimpleCode(symbols: number[], alphabetSize: number): BrotliHuffmanCode {
  const lengths = new Uint8Array(alphabetSize)
  const n = symbols.length
  const val = [...symbols]
  if (n === 1) {
    // Degenerate: the single symbol is read in 0 bits.
    lengths[val[0]!] = 0
    return {
      lengths,
      firstCode: new Int32Array(17),
      firstIndex: new Int32Array(17),
      sorted: new Uint16Array([val[0]!]),
      symbolCount: 1,
      singleSymbol: val[0]!,
    }
  }
  if (n === 2) {
    const [a, b] = val[0]! < val[1]! ? [val[0]!, val[1]!] : [val[1]!, val[0]!]
    withLength(lengths, a, 1)
    withLength(lengths, b, 1)
    return buildCanonicalCode(lengths, [a, b])
  }
  if (n === 3) {
    const [b, c] = val[1]! < val[2]! ? [val[1]!, val[2]!] : [val[2]!, val[1]!]
    withLength(lengths, val[0]!, 1)
    withLength(lengths, b, 2)
    withLength(lengths, c, 2)
    return buildCanonicalCode(lengths, [val[0]!, b, c])
  }
  // 4 symbols; the tree select decides.
  throw new Error('use buildSimpleCode4 for 4 symbols')
}

/** The two 4-symbol variants (tree-select bit). */
export function buildSimpleCode4(symbols: number[], treeSelect: 0 | 1, alphabetSize: number): BrotliHuffmanCode {
  const lengths = new Uint8Array(alphabetSize)
  const val = [...symbols]
  if (treeSelect === 0) {
    const sorted = [...val].sort((x, y) => x - y)
    for (const s of sorted) withLength(lengths, s, 2)
    return buildCanonicalCode(lengths, sorted)
  }
  const [c, d] = val[2]! < val[3]! ? [val[2]!, val[3]!] : [val[3]!, val[2]!]
  withLength(lengths, val[0]!, 1)
  withLength(lengths, val[1]!, 2)
  withLength(lengths, c, 3)
  withLength(lengths, d, 3)
  return buildCanonicalCode(lengths, [val[0]!, val[1]!, c, d])
}

function withLength(lengths: Uint8Array, symbol: number, length: number): Uint8Array {
  lengths[symbol] = length
  return lengths
}

/** The permuted order in which the 18 code-length code lengths appear. */
export const CODE_LENGTH_CODE_ORDER = [1, 2, 3, 4, 0, 5, 17, 6, 16, 7, 8, 9, 10, 11, 12, 13, 14, 15]

export interface HuffmanReadResult {
  code: BrotliHuffmanCode
  kind: 'simple' | 'complex'
  /** For simple codes: the symbols read. */
  simpleSymbols?: number[]
  /** For 4-symbol simple codes: the tree-select bit. */
  treeSelect?: 0 | 1
  /** For complex codes: the HSKIP value. */
  hskip?: number
  /** For complex codes: the raw symbol code lengths. */
  complexLengths?: Uint8Array
  /** For complex codes: the 18 code-length code lengths. */
  metaLengths?: Uint8Array
  /** For complex codes: symbols in code-assignment (appearance) order. */
  order?: number[]
}

/** Identity + position info for the sub-steps emitted while reading a code. */
export interface HuffmanReadCtx {
  blockIndex: number
  group: string
  treeIndex: number
  /** Current bit position (for the sub-steps' bit ranges). */
  pos: () => number
}

/**
 * Read a Huffman code from the stream (RFC 7932 3.2-3.5): 2-bit header
 * (simple vs complex + skip), then either NSYM+1 raw symbols, or the
 * meta-code + symbol lengths with the 16/17 repeat operators whose
 * repeat counts grow exponentially. Every individual read is emitted
 * as a sub-step (br:meta-length / br:code-length / br:code-length-repeat
 * / br:simple-symbol) so tree construction is scrubbable; the caller
 * summarizes with a br:tree step.
 */
export function* readHuffmanCode(
  alphabetSize: number,
  readBit: () => number,
  readBits: (n: number) => number,
  ctx: HuffmanReadCtx,
): Generator<DecodeStep, HuffmanReadResult> {
  const hskip = readBits(2)

  if (hskip === 1) {
    // Simple code. NSYM (2 bits) then NSYM+1 symbols of maxBits each.
    const nsym = readBits(2)
    const numSymbols = nsym + 1
    const maxBits = Math.max(1, 32 - Math.clz32(alphabetSize - 1))
    const symbols: number[] = []
    for (let i = 0; i < numSymbols; i++) {
      const start = ctx.pos()
      const v = readBits(maxBits)
      if (v >= alphabetSize) throw new Error(`simple code symbol ${v} exceeds alphabet ${alphabetSize}`)
      symbols.push(v)
      yield {
        type: 'br:simple-symbol',
        category: 'table',
        bitStart: start,
        bitEnd: ctx.pos(),
        blockIndex: ctx.blockIndex,
        group: ctx.group,
        treeIndex: ctx.treeIndex,
        readIndex: i,
        maxBits,
        symbol: v,
        description: `Simple code symbol ${i + 1} of ${numSymbols}: ${v} (${maxBits} bits)`,
      }
    }
    for (let i = 0; i < symbols.length; i++) {
      for (let k = i + 1; k < symbols.length; k++) {
        if (symbols[i] === symbols[k]) throw new Error('simple code with duplicate symbols')
      }
    }
    if (numSymbols === 4) {
      const treeSelect = readBits(1) as 0 | 1
      return {
        code: buildSimpleCode4(symbols, treeSelect, alphabetSize),
        kind: 'simple',
        simpleSymbols: symbols,
        treeSelect,
      }
    }
    return { code: buildSimpleCode(symbols, alphabetSize), kind: 'simple', simpleSymbols: symbols }
  }

  // ---- Complex code ----
  // Phase 1: the code-length code — 18 lengths through the static
  // prefix code, in the permuted order (skipping the first hskip
  // entries), stopping when the 32-bit space fills.
  const prefixCode = buildCodeLengthPrefixCode()
  const metaLengths = new Uint8Array(18)
  let numCodes = 0
  let metaSpace = 32
  for (let i = hskip; i < 18; i++) {
    const codeLenIdx = CODE_LENGTH_CODE_ORDER[i]!
    const start = ctx.pos()
    const { symbol: v } = readHuffmanSymbol(prefixCode, readBit)
    metaLengths[codeLenIdx] = v
    yield {
      type: 'br:meta-length',
      category: 'table',
      bitStart: start,
      bitEnd: ctx.pos(),
      blockIndex: ctx.blockIndex,
      group: ctx.group,
      treeIndex: ctx.treeIndex,
      orderIndex: i,
      symbol: codeLenIdx,
      value: v,
      description:
        v === 0
          ? `Code length of symbol ${codeLenIdx}: absent (0)`
          : `Code length of symbol ${codeLenIdx}: ${v} bits`,
    }
    if (v !== 0) {
      metaSpace -= 32 >> v
      numCodes++
      if (metaSpace <= 0) break
    }
  }
  if (!(numCodes === 1 || metaSpace === 0)) {
    throw new Error('invalid code-length code (space not filled)')
  }

  // Phase 2: symbol code lengths through the meta-code, with repeat
  // operators 16 (repeat previous) and 17 (repeat zero). Symbols are
  // collected in appearance order — codes within a length are
  // assigned by appearance, not by symbol value.
  const metaCode = buildCanonicalCode(metaLengths)
  const lengths = new Uint8Array(alphabetSize)
  const order: number[] = []
  let symbol = 0
  let prevCodeLen = 8 // BROTLI_INITIAL_REPEATED_CODE_LENGTH
  let repeat = 0
  let repeatCodeLen = 0
  let codeSpace = 32768
  while (symbol < alphabetSize && codeSpace > 0) {
    const start = ctx.pos()
    const { symbol: codeLen } = readHuffmanSymbol(metaCode, readBit)
    if (codeLen < 16) {
      lengths[symbol] = codeLen
      if (codeLen !== 0) {
        prevCodeLen = codeLen
        codeSpace -= 32768 >> codeLen
        order.push(symbol)
      }
      repeat = 0
      yield {
        type: 'br:code-length',
        category: 'table',
        bitStart: start,
        bitEnd: ctx.pos(),
        blockIndex: ctx.blockIndex,
        group: ctx.group,
        treeIndex: ctx.treeIndex,
        symbolIndex: symbol,
        length: codeLen,
        description:
          codeLen === 0
            ? `Symbol ${symbol}: absent (0)`
            : `Symbol ${symbol}: code length ${codeLen} bits`,
      }
      symbol++
    } else {
      const extraBits = codeLen === 16 ? 2 : 3
      const repeatDelta = readBits(extraBits)
      const newLen = codeLen === 16 ? prevCodeLen : 0
      if (repeatCodeLen !== newLen) {
        repeat = 0
        repeatCodeLen = newLen
      }
      const oldRepeat = repeat
      if (repeat > 0) {
        repeat -= 2
        repeat <<= extraBits
      }
      repeat += repeatDelta + 3
      const delta = repeat - oldRepeat
      if (symbol + delta > alphabetSize) {
        symbol = alphabetSize
        codeSpace = 0xfffff
        break
      }
      if (repeatCodeLen !== 0) {
        for (let k = 0; k < delta; k++) {
          lengths[symbol + k] = repeatCodeLen
          order.push(symbol + k)
        }
        codeSpace -= delta << (15 - repeatCodeLen)
      }
      yield {
        type: 'br:code-length-repeat',
        category: 'table',
        bitStart: start,
        bitEnd: ctx.pos(),
        blockIndex: ctx.blockIndex,
        group: ctx.group,
        treeIndex: ctx.treeIndex,
        code: codeLen as 16 | 17,
        extraBits,
        repeatDelta,
        repeat,
        delta,
        firstSymbol: symbol,
        lastSymbol: symbol + delta,
        length: repeatCodeLen,
        description:
          codeLen === 16
            ? `Repeat previous length ${repeatCodeLen} × ${delta} more (symbols ${symbol}–${symbol + delta - 1})`
            : `Repeat zeros × ${delta} more (symbols ${symbol}–${symbol + delta - 1})`,
      }
      symbol += delta
    }
  }
  if (codeSpace !== 0) {
    throw new Error('invalid Huffman code (symbol space not filled)')
  }
  return {
    code: buildCanonicalCode(lengths, order),
    kind: 'complex',
    hskip,
    complexLengths: lengths,
    metaLengths,
    order,
  }
}
