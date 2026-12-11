/**
 * FSE (Finite State Entropy) engine — RFC 8878 §4.1.
 *
 * Two halves:
 * 1. Table descriptions are read FORWARD with an LSB-first bitstream
 *    (§4.1.1): accuracy log, then normalized probabilities with the
 *    variable-bit encoding and zero-run repeat flags.
 * 2. Decoding uses a state machine over a REVERSE bitstream: each state
 *    maps to (symbol, nbBits, baseline); the next state is
 *    baseline + readBits(nbBits).
 */
import { ReverseBitReader } from './reverse-bit-reader'

export const FSE_MIN_ACCURACY = 5
export const FSE_MAX_ACCURACY = 9

/**
 * Forward LSB-first bit reader for FSE table descriptions. Reads beyond the
 * end of the range return zero bits (matching the reference's clamped
 * lookahead); the consumed byte count is tracked like the reference.
 */
export class LsbForwardReader {
  private bitPos: number

  constructor(
    private readonly bytes: Uint8Array,
    readonly start: number,
    readonly end: number,
  ) {
    this.bitPos = 0
  }

  private readBit(): number {
    const absolute = this.start + (this.bitPos >>> 3)
    const bit = this.bitPos & 7
    this.bitPos++
    if (absolute >= this.end) return 0
    return (this.bytes[absolute]! >>> bit) & 1
  }

  readBits(n: number): number {
    let value = 0
    for (let i = 0; i < n; i++) {
      value |= this.readBit() << i
    }
    return value >>> 0
  }

  peekBits(n: number): number {
    let value = 0
    for (let i = 0; i < n; i++) {
      const q = this.bitPos + i
      const absolute = this.start + (q >>> 3)
      if (absolute >= this.end) break
      value |= ((this.bytes[absolute]! >>> (q & 7)) & 1) << i
    }
    return value >>> 0
  }

  /** Absolute bit position of the next bit (for step anchoring). */
  get absoluteBitPosition(): number {
    return this.start * 8 + this.bitPos
  }

  /** Bytes consumed so far (rounded up, like the reference). */
  get bytesConsumed(): number {
    return (this.bitPos + 7) >>> 3
  }
}

export class FseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FseError'
  }
}

/** One recorded read while walking an FSE table description. */
export interface FseCountRecord {
  kind: 'accuracy' | 'count' | 'zero-run'
  symbol?: number
  count?: number
  runLength?: number
  bitStart: number
  bitEnd: number
}

/** One recorded symbol decode + state update from an FSE stream. */
export interface FseStreamRecord {  stateIndex: 1 | 2
  /** The FSE state value before the update. */
  state: number
  symbol: number
  nbBits: number
  baseline: number
  extraBits: number
  nextState: number
  bitStart: number
  bitEnd: number
}

export interface NormalizedCounts {
  accuracyLog: number
  /** Normalized probability per symbol; -1 = "less than one", 0 = unused. */
  counts: number[]
  /** Index of the last symbol with a nonzero count. */
  maxSymbol: number
}

/**
 * Read an FSE table description (normalized counts) from a forward
 * LSB-first bitstream (RFC 8878 §4.1.1) — a faithful port of the reference
 * FSE_readNCount.
 */
export function readNormalizedCounts(
  reader: LsbForwardReader,
  maxSymbolValue: number,
  maxAccuracyLog: number,
  onRead?: (record: FseCountRecord) => void,
): NormalizedCounts {
  // 4 bits: accuracy log - 5.
  const accuracyBitStart = reader.absoluteBitPosition
  const accuracyLog = reader.readBits(4) + FSE_MIN_ACCURACY
  onRead?.({
    kind: 'accuracy',
    bitStart: accuracyBitStart,
    bitEnd: reader.absoluteBitPosition,
  })
  if (accuracyLog > Math.min(maxAccuracyLog, FSE_MAX_ACCURACY)) {
    throw new FseError(`FSE accuracy log ${accuracyLog} exceeds the maximum ${maxAccuracyLog}`)
  }
  if (accuracyLog < FSE_MIN_ACCURACY) {
    throw new FseError(`FSE accuracy log ${accuracyLog} below the minimum ${FSE_MIN_ACCURACY}`)
  }

  const counts: number[] = []
  let remaining = (1 << accuracyLog) + 1
  let threshold = 1 << accuracyLog
  let nbBits = accuracyLog + 1
  let symbol = 0
  let previous0 = false

  while (remaining > 1 && symbol <= maxSymbolValue) {
    if (previous0) {
      // Run of zero probabilities: 2-bit flags; 0b11 extends by 3 more zeros.
      const runStartSymbol = symbol
      const runBitStart = reader.absoluteBitPosition
      while (true) {
        const pair = reader.readBits(2)
        if (pair === 3) {
          symbol += 3
        } else {
          symbol += pair
          break
        }
      }
      onRead?.({
        kind: 'zero-run',
        symbol: runStartSymbol,
        runLength: symbol - runStartSymbol,
        bitStart: runBitStart,
        bitEnd: reader.absoluteBitPosition,
      })
      previous0 = false
      if (symbol > maxSymbolValue) break
    }
    {
      // Variable-width probability: small values use one bit fewer
      // (RFC 8878 Table 20).
      const max = 2 * threshold - 1 - remaining
      const countBitStart = reader.absoluteBitPosition
      const lowBits = reader.peekBits(nbBits - 1)
      let value: number
      if (lowBits < max) {
        reader.readBits(nbBits - 1)
        value = lowBits
      } else {
        const high = reader.readBits(nbBits)
        value = high
        if (value >= threshold) value -= max
      }
      value-- // value 0 encodes the "less than one" probability -1.
      const count = value
      onRead?.({
        kind: 'count',
        symbol,
        count,
        bitStart: countBitStart,
        bitEnd: reader.absoluteBitPosition,
      })
      remaining -= count < 0 ? -count : count
      if (remaining < 0) {
        throw new FseError('FSE normalized counts overflow the accuracy log budget')
      }
      counts[symbol] = count
      symbol++
      previous0 = count === 0
      while (remaining < threshold) {
        nbBits--
        threshold >>>= 1
      }
    }
  }

  if (remaining !== 1) {
    throw new FseError('FSE normalized counts do not sum to the accuracy log budget')
  }
  // Symbols past the last read one have zero probability.
  for (let s = 0; s <= maxSymbolValue; s++) counts[s] ??= 0

  let maxSymbol = 0
  for (let s = 0; s <= maxSymbolValue; s++) {
    if (counts[s] !== 0) maxSymbol = s
  }
  return { accuracyLog, counts, maxSymbol }
}

export interface FseStateEntry {
  symbol: number
  nbBits: number
  /** Next state = baseline + readBits(nbBits). */
  baseline: number
}

export interface FseTableInfo {
  accuracyLog: number
  states: FseStateEntry[]
  /** Probability per symbol (-1 = less than one). */
  counts: number[]
  maxSymbol: number
}

/**
 * An FSE decoding table built from normalized counts (RFC 8878 §4.1.1):
 * "less than one" symbols take one cell at the end of the table; the rest
 * are spread with the classic (tableSize/2 + tableSize/8 + 3) step; each
 * symbol's cells get nbBits/baseline so that its probability range maps
 * onto the state space.
 */
export class FseTable {
  readonly tableSize: number
  readonly states: FseStateEntry[]
  readonly counts: number[]
  readonly maxSymbol: number

  private constructor(
    readonly accuracyLog: number,
    states: FseStateEntry[],
    counts: number[],
    maxSymbol: number,
  ) {
    this.tableSize = 1 << accuracyLog
    this.states = states
    this.counts = counts
    this.maxSymbol = maxSymbol
  }

  /** Build a table from a distribution (-1 entries allowed). */
  static fromCounts(accuracyLog: number, counts: number[], maxSymbol: number): FseTable {
    const tableSize = 1 << accuracyLog
    if (accuracyLog < FSE_MIN_ACCURACY || accuracyLog > FSE_MAX_ACCURACY) {
      throw new FseError(`invalid FSE accuracy log ${accuracyLog}`)
    }    const symbols = new Int32Array(tableSize).fill(-1)

    // "Less than one" symbols occupy single cells at the end of the table.
    let highThreshold = tableSize - 1
    let total = 0
    for (let s = 0; s <= maxSymbol; s++) {
      const count = counts[s] ?? 0
      if (count === -1) {
        symbols[highThreshold--] = s
        total += 1
      } else if (count > 0) {
        total += count
      }
    }
    if (total !== tableSize) {
      throw new FseError(
        `FSE distribution does not sum to the table size (${total} != ${tableSize})`,
      )
    }

    // Spread the remaining symbols (RFC 8878 §4.1.1).
    const step = (tableSize >>> 1) + (tableSize >>> 3) + 3
    const mask = tableSize - 1
    let position = 0
    for (let s = 0; s <= maxSymbol; s++) {
      const count = counts[s] ?? 0
      for (let i = 0; i < count; i++) {
        symbols[position] = s
        position = (position + step) & mask
        while (position > highThreshold) {
          position = (position + step) & mask
        }
      }
    }
    if (position !== 0) {
      throw new FseError('FSE spread did not complete a full cycle')
    }

    // nbBits/baseline per state (faithful port of the reference):
    // each symbol's cells get successive nextState values starting at its
    // count (or 1 for "less than one"); nbBits = AL - highbit(nextState);
    // baseline = (nextState << nbBits) - tableSize.
    const symbolNext = new Int32Array(maxSymbol + 1)
    for (let s = 0; s <= maxSymbol; s++) {
      const count = counts[s] ?? 0
      symbolNext[s] = count === -1 ? 1 : Math.max(count, 1)
    }
    const states: FseStateEntry[] = new Array(tableSize)
    for (let u = 0; u < tableSize; u++) {
      const symbol = symbols[u]!
      const nextState = symbolNext[symbol]++
      const nbBits = accuracyLog - highbit32(nextState)
      const baseline = (nextState << nbBits) - tableSize
      states[u] = { symbol, nbBits, baseline }
    }

    return new FseTable(accuracyLog, states, counts.slice(0, maxSymbol + 1), maxSymbol)
  }

  /**
   * A degenerate table for RLE_Mode: one symbol, one state, zero bits —
   * every sequence uses the same symbol without consuming bits.
   */
  static rle(symbol: number): FseTable {
    return new FseTable(
      0,
      [{ symbol, nbBits: 0, baseline: 0 }],
      [1],
      symbol,
    )
  }

  /** Serializable description for steps and the UI. */
  toInfo(): FseTableInfo {
    return {
      accuracyLog: this.accuracyLog,
      states: this.states,
      counts: this.counts,
      maxSymbol: this.maxSymbol,
    }
  }
}

function highbit32(value: number): number {
  return 31 - Math.clz32(value)
}

/** A decoding state over a reverse bitstream. */
export class FseState {
  state: number

  constructor(
    private readonly table: FseTable,
    reader: ReverseBitReader,
  ) {
    this.state = reader.readBits(table.accuracyLog)
  }

  /** The symbol for the current state (no bits consumed). */
  get symbol(): number {
    return this.table.states[this.state]!.symbol
  }

  /** Decode the symbol and update the state (consumes nbBits). */
  update(reader: ReverseBitReader): number {
    const entry = this.table.states[this.state]!
    const extra = reader.readBits(entry.nbBits)
    this.state = entry.baseline + extra
    return entry.symbol
  }
}

/**
 * Decode an FSE-compressed Huffman-weights payload (RFC 8878 §4.2.1.2):
 * a single reverse bitstream with two interleaved states sharing one
 * distribution. Terminates on bitstream exhaustion (zero-padded reads),
 * emitting one final symbol from the other state.
 */
/** The two states' initialization of a two-state FSE stream. */
export interface TwoStateInitRecord {
  state1: number
  state2: number
  symbol1: number
  symbol2: number
  bitStart: number
  bitEnd: number
  /** Bits each state's init read (the table's accuracy log). */
  initBits: number
}

export function decodeTwoStateFseStream(
  table: FseTable,
  reader: ReverseBitReader,
  maxSymbols: number,
  onSymbol?: (record: FseStreamRecord) => void,
  onInit?: (record: TwoStateInitRecord) => void,
): number[] {
  const output: number[] = []
  const initBitEnd = reader.absoluteBitPosition
  const state1 = new FseState(table, reader)
  const state2 = new FseState(table, reader)
  const init: TwoStateInitRecord = {
    state1: state1.state,
    state2: state2.state,
    symbol1: state1.symbol,
    symbol2: state2.symbol,
    bitStart: reader.absoluteBitPosition,
    bitEnd: initBitEnd,
    initBits: table.accuracyLog,
  }
  onInit?.(init)

  const update = (state: FseState, stateIndex: 1 | 2): number => {
    const entry = table.states[state.state]!
    const bitEnd = reader.absoluteBitPosition
    const extraBits = reader.readBits(entry.nbBits)
    const bitStart = reader.absoluteBitPosition
    const prevState = state.state
    state.state = entry.baseline + extraBits
    onSymbol?.({
      stateIndex,
      state: prevState,
      symbol: entry.symbol,
      nbBits: entry.nbBits,
      baseline: entry.baseline,
      extraBits,
      nextState: state.state,
      bitStart,
      bitEnd,
    })
    return entry.symbol
  }

  // Terminate on OVERFLOW only (a read needed zero-padding) — a state whose
  // update consumes 0 bits is legal, so mere exhaustion is not the end.
  while (output.length < maxSymbols) {
    output.push(update(state1, 1))
    if (reader.hasOverflowed) {
      output.push(update(state2, 2))
      break
    }
    output.push(update(state2, 2))
    if (reader.hasOverflowed) {
      output.push(update(state1, 1))
      break
    }
  }
  if (output.length > maxSymbols) {
    throw new FseError('FSE weight stream produced too many symbols')
  }
  return output
}
