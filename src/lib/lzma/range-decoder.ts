/**
 * LZMA range decoder (adaptive binary arithmetic coding).
 *
 * Unlike DEFLATE's Huffman codes, every binary decision here is arithmetic:
 * `bound = (range >>> 11) × prob` splits the current range, the side is
 * picked by comparing `code` against it, and the 11-bit probability adapts
 * by ±1/32 toward the observed bit. When the range shrinks below 2²⁴ a
 * renormalization pulls in the next input byte — the only time input is
 * consumed. Bits are therefore NOT individually addressable in the input;
 * this decoder tracks byte positions so steps can anchor to them.
 */

export const PROB_INIT = 1024
export const PROB_BITS = 11
const TOP = 1 << 24

/** Result of one context-coded binary decision. */
export interface RcBitResult {
  bit: 0 | 1
  bound: number
  probBefore: number
  probAfter: number
  /** The RC state at the decision (for the EC interval view). */
  rangeBefore: number
  codeBefore: number
  /** Input bytes consumed by renormalization during this decision. */
  renormBytes: number
}

/** Result of one fixed-probability (0.5) binary decision. */
export interface RcDirectResult {
  bit: 0 | 1
  rangeBefore: number
  codeBefore: number
  /** Input bytes consumed by renormalization during this decision. */
  renormBytes: number
}

export class RangeDecoder {
  range = 0xffffffff
  code = 0
  /** Bytes consumed so far, the 5 initialization bytes included. */
  private consumed = 0

  constructor(
    private readonly bytes: Uint8Array,
    private readonly startByte: number,
    private readonly endByte: number,
  ) {
    // Initialization: the first byte is ignored (valid streams keep it 0),
    // the next four are read big-endian into `code`.
    this.readInit()
  }

  private readByte(): number {
    if (this.startByte + this.consumed >= this.endByte) {
      throw new RangeError('range decoder ran past the end of its data')
    }
    return this.bytes[this.startByte + this.consumed++]!
  }

  private readInit(): void {
    const ignored = this.readByte()
    void ignored
    this.code =
      (this.readByte() * 0x1000000 + this.readByte() * 0x10000 + this.readByte() * 0x100 + this.readByte()) >>> 0
    this.range = 0xffffffff
  }

  /** File-relative byte index of the last consumed byte (for step anchors). */
  get lastByteIndex(): number {
    return this.startByte + this.consumed - 1
  }

  get bytesConsumed(): number {
    return this.consumed
  }

  private normalize(): number {
    let renorm = 0
    while (this.range < TOP) {
      this.range = (this.range << 8) >>> 0
      this.code = ((this.code << 8) | this.readByte()) >>> 0
      renorm++
    }
    return renorm
  }

  /** One context-coded bit; `prob` is a live 11-bit probability cell. */
  bit(probs: Uint16Array, index: number): RcBitResult {
    const consumedBefore = this.consumed
    if (this.range < TOP) this.normalize()
    // The state this decision sees (post any pre-normalization).
    const rangeBefore = this.range
    const codeBefore = this.code
    const probBefore = probs[index]!
    const bound = Math.floor(this.range / 2048) * probBefore
    let bit: 0 | 1
    let probAfter: number
    if (this.code < bound) {
      this.range = bound
      probAfter = probBefore + ((2048 - probBefore) >> 5)
      bit = 0
    } else {
      this.code -= bound
      this.range = (this.range - bound) >>> 0
      probAfter = probBefore - (probBefore >> 5)
      bit = 1
    }
    probs[index] = probAfter
    if (this.range < TOP) this.normalize()
    return {
      bit,
      bound,
      probBefore,
      probAfter,
      rangeBefore,
      codeBefore,
      renormBytes: this.consumed - consumedBefore,
    }
  }

  /** One fixed-probability (0.5) bit, used for distance direct bits. */
  directBit(): RcDirectResult {
    const consumedBefore = this.consumed
    if (this.range < TOP) this.normalize()
    const rangeBefore = this.range
    const codeBefore = this.code
    this.range = this.range >>> 1
    this.code = (this.code - this.range) >>> 0
    // Branchless trick from the reference decoder: the sign of `code`
    // decides the bit, and a mask repairs `code` and the range.
    const t = 0 - (this.code >>> 31)
    this.code = (this.code + (this.range & t)) >>> 0
    const bit: 0 | 1 = t === 0 ? 1 : 0
    if (this.range < TOP) this.normalize()
    return { bit, rangeBefore, codeBefore, renormBytes: this.consumed - consumedBefore }
  }
}

/**
 * Bit-tree decode: walks a complete binary tree of probability cells from
 * the root (index 1), MSB first, until a leaf. Returns `symbol - limit`,
 * i.e. a value in [0, limit).
 */
export function bitTreeDecode(
  rc: RangeDecoder,
  probs: Uint16Array,
  /** Base index of the tree (cell for node m lives at base + m). */
  base: number,
  numBits: number,
  onBit?: (index: number, result: RcBitResult) => void,
): number {
  let symbol = 1
  for (let i = 0; i < numBits; i++) {
    const index = base + symbol
    const result = rc.bit(probs, index)
    onBit?.(index, result)
    symbol = (symbol << 1) | result.bit
  }
  return symbol - (1 << numBits)
}

/**
 * Reverse bit-tree decode: LSB first, always `numBits` bits. Returns the
 * bits collected in reverse order.
 */
export function bitTreeReverseDecode(
  rc: RangeDecoder,
  probs: Uint16Array,
  base: number,
  numBits: number,
  onBit?: (index: number, result: RcBitResult) => void,
): number {
  let m = 1
  let symbol = 0
  for (let i = 0; i < numBits; i++) {
    const index = base + m
    const result = rc.bit(probs, index)
    onBit?.(index, result)
    const bit = result.bit
    m = (m << 1) | bit
    symbol |= bit << i
  }
  return symbol
}
