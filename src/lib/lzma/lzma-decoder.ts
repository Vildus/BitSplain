/**
 * The LZMA core decoder: one range-coded LZ77 stream.
 *
 * Shared by the .lzma container (whole-file stream) and LZMA2 (per-chunk
 * streams with persistent dictionary). Everything the decoder does is a
 * `DecodeStep`: every binary range-coder decision (with the probability
 * before → after), every literal, every match/rep.
 *
 * The LZMA model (LZMA SDK / xz-embedded naming):
 *  - 12-state packet state machine (LIT / MATCH / REP history)
 *  - 4 rep distances (most-recent-first, LRU shuffle)
 *  - literal coder: 0x300 probability cells per (lc+lp) context,
 *    with a match-byte pseudo-tree after matches
 *  - length coder: choice → low/mid/high trees
 *  - distance coder: 6-bit slot, reverse SpecPos tree or direct
 *    bits + 4-bit align tree
 */
import type { DecodeStep, LzmaProbVariable } from '../steps'
import type { OutputBuffer } from '../output-buffer'
import { RangeDecoder } from './range-decoder'

export interface LzmaProps {
  lc: number
  lp: number
  pb: number
}

export function decodePropsByte(props: number): LzmaProps {
  if (props > 224) throw new Error(`invalid LZMA properties byte ${props} (> 224)`)
  const lc = props % 9
  const rest = (props - lc) / 9
  const lp = rest % 5
  const pb = (rest - lp) / 5
  return { lc, lp, pb }
}

export function propsByte(props: LzmaProps): number {
  return (props.pb * 5 + props.lp) * 9 + props.lc
}

/** Length coder probability layout (match and rep-match each get one set). */
export class LzmaLenProbs {
  choice = new Uint16Array(1)
  choice2 = new Uint16Array(1)
  /** [posState][tree node] — 16 posStates × 8-node trees. */
  low = new Uint16Array(16 * 8)
  mid = new Uint16Array(16 * 8)
  high = new Uint16Array(256)
}

/** All adaptive state that survives across LZMA2 chunks (until a reset). */
export class LzmaState {
  props: LzmaProps
  /** LZMA packet state, 0-11. */
  state = 0
  /** Most recent distances first, 0-based (rep0 is the last match). */
  reps: [number, number, number, number] = [0, 1, 2, 3]
  /** Bytes decoded since the last dictionary reset (posState base). */
  position = 0

  isMatch = new Uint16Array(12 * 16)
  isRep = new Uint16Array(12)
  isRepG0 = new Uint16Array(12)
  isRepG1 = new Uint16Array(12)
  isRepG2 = new Uint16Array(12)
  isRep0Long = new Uint16Array(12 * 16)
  literal = new Uint16Array(0x300)
  posSlot = new Uint16Array(4 * 64)
  specPos = new Uint16Array(115)
  align = new Uint16Array(16)
  len = new LzmaLenProbs()
  repLen = new LzmaLenProbs()

  constructor(props: LzmaProps) {
    this.props = props
    this.resetProps(props)
  }

  /** Properties reset (LZMA2 levels 2-3): resizes the literal array. */
  resetProps(props: LzmaProps): void {
    this.props = props
    this.literal = new Uint16Array(0x300 << (props.lc + props.lp))
    this.resetState()
  }

  /** State reset (LZMA2 levels 1-3): everything but the dictionary. */
  resetState(): void {
    this.state = 0
    this.reps = [0, 1, 2, 3]
    this.resetProbs()
  }

  resetProbs(): void {
    for (const array of [
      this.isMatch,
      this.isRep,
      this.isRepG0,
      this.isRepG1,
      this.isRepG2,
      this.isRep0Long,
      this.literal,
      this.posSlot,
      this.specPos,
      this.align,
      this.len.choice,
      this.len.choice2,
      this.len.low,
      this.len.mid,
      this.len.high,
      this.repLen.choice,
      this.repLen.choice2,
      this.repLen.low,
      this.repLen.mid,
      this.repLen.high,
    ]) {
      array.fill(1024)
    }
  }

  /** Dictionary reset (LZMA2 level 3 / uncompressed control 0x01). */
  resetDict(): void {
    this.position = 0
  }
}

export interface LzmaRunOptions {
  /** The entire input file. */
  bytes: Uint8Array
  /** File offset where this run's data starts (the 5 RC init bytes). */
  startByte: number
  /** End of this run's data (exclusive), as a file offset. */
  endByte: number
  out: OutputBuffer
  state: LzmaState
  /** Decoded size for this run; null = run ends with the EOS marker. */
  size: number | null
  /** Whether the end-of-stream marker (distance 0xFFFFFFFF) ends the run. */
  endMarkerAllowed: boolean
  /** Global output position this run starts at. */
  outputStart: number
}

/**
 * Decode one range-coded LZMA run. Mutates `state` and appends to `out`.
 * Returns whether the run ended with an explicit end-of-stream marker.
 *
 * Every binary decision is a step, anchored to the input byte it last
 * consumed (range coder renormalizations are the only input consumption).
 */
export function* decodeLzmaRun(options: LzmaRunOptions): Generator<DecodeStep, boolean> {
  const { bytes, startByte, endByte, out, state, outputStart } = options
  const rc = new RangeDecoder(bytes, startByte, endByte)

  /**
   * Anchor a step at the bytes the range coder actually pulled in since
   * the previous anchored step — renormalization is the only input
   * consumption. At least the last consumed byte is always highlighted,
   * so every step shows something in the Bit Stream view (an empty
   * [bit, bit) range highlighted nothing at all).
   */
  let lastAnchorConsumed = rc.bytesConsumed // past the 5 RC init bytes
  const anchorBits = (): { bitStart: number; bitEnd: number } => {
    const bitEnd = (rc.lastByteIndex + 1) * 8
    const span = Math.max(rc.bytesConsumed - lastAnchorConsumed, 1)
    lastAnchorConsumed = rc.bytesConsumed
    return { bitStart: bitEnd - span * 8, bitEnd }
  }

  /** One context-coded binary decision, as a step-yielding generator. */
  const decision = function* (
    probs: Uint16Array,
    index: number,
    variable: LzmaProbVariable,
    context: string,
    note: string,
  ): Generator<DecodeStep, 0 | 1> {
    const result = rc.bit(probs, index)
    const { bitStart, bitEnd } = anchorBits()
    yield {
      type: 'lzma:bit',
      category: 'probability',
      bitStart,
      bitEnd,
      variable,
      index,
      probBefore: result.probBefore,
      probAfter: result.probAfter,
      bit: result.bit,
      bound: result.bound,
      renormBytes: result.renormBytes,
      context,
      description: `${note}: bit ${result.bit}, prob ${result.probBefore} → ${result.probAfter}${result.renormBytes ? `, renormalized ${result.renormBytes} byte${result.renormBytes > 1 ? 's' : ''}` : ''}`,
    }
    return result.bit
  }

  /** One fixed-probability (0.5) direct bit. */
  const directBit = function* (note: string): Generator<DecodeStep, 0 | 1> {
    const result = rc.directBit()
    const { bitStart, bitEnd } = anchorBits()
    yield {
      type: 'lzma:bit',
      category: 'probability',
      bitStart,
      bitEnd,
      variable: 'direct',
      index: 0,
      probBefore: 1024,
      probAfter: 1024,
      bit: result.bit,
      bound: 0,
      renormBytes: result.renormBytes,
      context: 'direct bit (fixed 0.5)',
      description: `${note}: bit ${result.bit} (fixed 0.5 probability)`,
    }
    return result.bit
  }

  /** Bit-tree decode (MSB first) where every node decision is a step. */
  const tree = function* (
    probs: Uint16Array,
    base: number,
    numBits: number,
    variable: LzmaProbVariable,
    context: string,
  ): Generator<DecodeStep, number> {
    let symbol = 1
    for (let i = 0; i < numBits; i++) {
      const bit = yield* decision(probs, base + symbol, variable, context, `tree node ${symbol.toString(2)}`)
      symbol = (symbol << 1) | bit
    }
    return symbol - (1 << numBits)
  }

  /** Reverse bit-tree decode (LSB first), every node decision a step. */
  const treeReverse = function* (
    probs: Uint16Array,
    base: number,
    numBits: number,
    variable: LzmaProbVariable,
    context: string,
  ): Generator<DecodeStep, number> {
    let m = 1
    let symbol = 0
    for (let i = 0; i < numBits; i++) {
      const bit = yield* decision(probs, base + m, variable, context, `reverse tree node ${m}`)
      m = (m << 1) | bit
      symbol |= bit << i
    }
    return symbol
  }

  /** Literal tree bits (shared by the normal and match-byte trees). */
  const literalTreeBits = function* (
    probs: Uint16Array,
    litBase: number,
    symbolStart: number,
  ): Generator<DecodeStep, number> {
    let symbol = symbolStart
    while (symbol < 0x100) {
      const bit = yield* decision(
        probs,
        litBase + symbol,
        'literal',
        'literal tree',
        `literal bit, node ${symbol}`,
      )
      symbol = (symbol << 1) | bit
    }
    return symbol & 0xff
  }

  /** Length coder: choice → low/mid/high (2-9 / 10-17 / 18-273). */
  const decodeLen = function* (
    probs: LzmaLenProbs,
    variable: 'len' | 'repLen',
    posState: number,
  ): Generator<DecodeStep, number> {
    const prefix = variable === 'len' ? 'len' : 'repLen'
    const choice = yield* decision(
      probs.choice,
      0,
      `${prefix}Choice` as LzmaProbVariable,
      'length coder',
      'length: 2-9 (low) or longer?',
    )
    if (choice === 0) {
      return (yield* tree(probs.low, posState * 8, 3, `${prefix}Low` as LzmaProbVariable, `length low tree, posState ${posState}`)) + 2
    }
    const choice2 = yield* decision(
      probs.choice2,
      0,
      `${prefix}Choice2` as LzmaProbVariable,
      'length coder',
      'length: 10-17 (mid) or 18+ (high)?',
    )
    if (choice2 === 0) {
      return (yield* tree(probs.mid, posState * 8, 3, `${prefix}Mid` as LzmaProbVariable, `length mid tree, posState ${posState}`)) + 10
    }
    return (yield* tree(probs.high, 0, 8, `${prefix}High` as LzmaProbVariable, 'length high tree')) + 18
  }

  let outPos = outputStart
  const limit = options.size === null ? Number.POSITIVE_INFINITY : outputStart + options.size
  let endedWithMarker = false

  while (outPos < limit) {
    const posState = state.position & ((1 << state.props.pb) - 1)

    // ---- packet header ----
    const isMatchBit = yield* decision(
      state.isMatch,
      (state.state << 4) + posState,
      'isMatch',
      `state ${state.state}, posState ${posState}`,
      `literal or match (state ${state.state})`,
    )

    if (isMatchBit === 0) {
      // ================ LITERAL ================
      const dict = out.bytes()
      // The literal context looks at the previous byte *within the current
      // dictionary* — after a dictionary reset (new xz block) there is none.
      const prevByte = state.position > 0 ? dict[outPos - 1]! : 0
      const lpBits = state.position & ((1 << state.props.lp) - 1)
      const litState = (lpBits << state.props.lc) + (prevByte >>> (8 - state.props.lc))
      const litBase = litState * 0x300
      let byte: number

      if (state.state >= 7) {
        // Match-byte mode: the literal is coded against the byte a short
        // rep would have produced — a pseudo-tree with 3 cells per node.
        const sourceByte = dict[outPos - state.reps[0] - 1]!
        let matchByte = sourceByte
        let symbol = 1
        let diverged = false
        while (symbol < 0x100 && !diverged) {
          const matchBit = (matchByte >>> 7) & 1
          matchByte = (matchByte << 1) & 0xff
          const bit = yield* decision(
            state.literal,
            litBase + ((1 + matchBit) << 8) + symbol,
            'literal',
            `match-byte tree, matchBit ${matchBit}`,
            `literal bit (match-byte mode, matchBit ${matchBit})`,
          )
          symbol = (symbol << 1) | bit
          if (matchBit !== bit) diverged = true
        }
        if (diverged) {
          byte = yield* literalTreeBits(state.literal, litBase, symbol)
        } else {
          byte = symbol & 0xff
        }
        out.pushByte(byte)
        state.position++
        state.state = state.state < 4 ? 0 : state.state < 10 ? state.state - 3 : state.state - 6
        yield {
          type: 'lzma:literal',
          category: 'literal',
          ...anchorBits(),
          byte,
          outputStart: outPos,
          litState,
          matchByteMode: true,
          matchByte,
          description: `Literal 0x${byte.toString(16).padStart(2, '0')} in match-byte mode against 0x${matchByte.toString(16).padStart(2, '0')}`,
        }
        outPos++
        continue
      }

      byte = yield* literalTreeBits(state.literal, litBase, 1)
      out.pushByte(byte)
      state.position++
      state.state = state.state < 4 ? 0 : state.state < 10 ? state.state - 3 : state.state - 6
      yield {
        type: 'lzma:literal',
        category: 'literal',
        ...anchorBits(),
        byte,
        outputStart: outPos,
        litState,
        matchByteMode: false,
        description: `Literal 0x${byte.toString(16).padStart(2, '0')}`,
      }
      outPos++
      continue
    }

    // ================ MATCH / REP ================
    const stateBefore = state.state
    let length: number
    let distance: number
    let repIndex: number
    let short = false

    const isRepBit = yield* decision(state.isRep, state.state, 'isRep', `state ${state.state}`, 'fresh match or rep?')

    if (isRepBit === 1) {
      // ---- *REP packet ----
      const repG0Bit = yield* decision(state.isRepG0, state.state, 'isRepG0', `state ${state.state}`, 'rep0 or older rep?')
      if (repG0Bit === 0) {
        const rep0LongBit = yield* decision(
          state.isRep0Long,
          (state.state << 4) + posState,
          'isRep0Long',
          `state ${state.state}, posState ${posState}`,
          'short rep (1 byte) or long rep0?',
        )
        if (rep0LongBit === 0) {
          // SHORTREP: implicit 1-byte copy from rep0.
          distance = state.reps[0]!
          repIndex = 0
          short = true
          length = 1
          state.state = state.state < 7 ? 9 : 11
          out.pushRepeating(distance + 1, 1)
          state.position++
          yield {
            type: 'lzma:match',
            category: 'sequence',
            ...anchorBits(),
            length,
            distance,
            repIndex,
            short,
            repsAfter: [...state.reps] as [number, number, number, number],
            stateBefore,
            stateAfter: state.state,
            outputStart: outPos,
            description: `Short rep: 1 byte from distance ${distance + 1} (rep0)`,
          }
          outPos++
          continue
        }
        repIndex = 0
        distance = state.reps[0]!
      } else {
        const repG1Bit = yield* decision(state.isRepG1, state.state, 'isRepG1', `state ${state.state}`, 'rep1 or older?')
        if (repG1Bit === 0) {
          repIndex = 1
          distance = state.reps[1]!
          state.reps[1] = state.reps[0]!
          state.reps[0] = distance
        } else {
          const repG2Bit = yield* decision(state.isRepG2, state.state, 'isRepG2', `state ${state.state}`, 'rep2 or rep3?')
          if (repG2Bit === 0) {
            repIndex = 2
            distance = state.reps[2]!
            state.reps[2] = state.reps[1]!
            state.reps[1] = state.reps[0]!
            state.reps[0] = distance
          } else {
            repIndex = 3
            distance = state.reps[3]!
            state.reps[3] = state.reps[2]!
            state.reps[2] = state.reps[1]!
            state.reps[1] = state.reps[0]!
            state.reps[0] = distance
          }
        }
      }
      length = yield* decodeLen(state.repLen, 'repLen', posState)
      state.state = state.state < 7 ? 8 : 11
    } else {
      // ---- MATCH (fresh distance) ----
      repIndex = -1
      state.reps[3] = state.reps[2]!
      state.reps[2] = state.reps[1]!
      state.reps[1] = state.reps[0]!
      length = yield* decodeLen(state.len, 'len', posState)

      // Distance: 6-bit slot first, then slot-specific low bits.
      const lenToPosState = Math.min(length - 2, 3)
      const slot = yield* tree(
        state.posSlot,
        lenToPosState * 64,
        6,
        'posSlot',
        `distance slot tree (lenToPosState ${lenToPosState})`,
      )
      if (slot < 4) {
        distance = slot
      } else {
        const numDirectBits = (slot >>> 1) - 1
        // `<< 30` overflows int32 — keep the base unsigned.
        const slotBase = (((2 | (slot & 1)) << numDirectBits) >>> 0) as number
        if (slot < 14) {
          distance = slotBase + (yield* treeReverse(
            state.specPos,
            slotBase - slot,
            numDirectBits,
            'specPos',
            `distance low bits (slot ${slot})`,
          ))
        } else {
          let direct = 0
          for (let i = 0; i < numDirectBits - 4; i++) {
            const bit = yield* directBit(`distance direct bit ${i} of ${numDirectBits - 4}`)
            direct = (direct << 1) | bit
          }
          const align = yield* treeReverse(state.align, 0, 4, 'align', 'distance align bits')
          distance = slotBase + (direct << 4) + align
        }
      }
      state.reps[0] = distance
      state.state = state.state < 7 ? 7 : 10
    }

    // End-of-stream marker: a fresh match with distance 0xFFFFFFFF.
    if (repIndex === -1 && distance === 0xffffffff) {
      if (options.endMarkerAllowed && options.size === null) {
        endedWithMarker = true
        yield {
          type: 'lzma:eos',
          category: 'structure',
          ...anchorBits(),
          description: 'End-of-stream marker (fresh match with distance 0xFFFFFFFF)',
        }
        break
      }
      throw new Error('unexpected end-of-stream marker')
    }

    if (distance + 1 > Math.max(state.position, 0)) {
      throw new Error(
        `match distance ${distance + 1} exceeds the ${state.position} bytes in the current dictionary`,
      )
    }
    out.pushRepeating(distance + 1, length)
    state.position += length
    yield {
      type: 'lzma:match',
      category: 'sequence',
      ...anchorBits(),
      length,
      distance,
      repIndex,
      short,
      repsAfter: [...state.reps] as [number, number, number, number],
      stateBefore,
      stateAfter: state.state,
      outputStart: outPos,
      description: `${short ? 'Short rep' : repIndex >= 0 ? `Long rep[${repIndex}]` : 'Match'}: length ${length}, distance ${distance + 1}${repIndex >= 0 ? ` (rep${repIndex})` : ''}`,
    }
    outPos += length
  }

  if (options.size !== null && outPos !== limit) {
    throw new Error(`run produced ${outPos - outputStart} bytes, expected ${options.size}`)
  }

  return endedWithMarker
}
