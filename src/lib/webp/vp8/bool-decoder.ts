/**
 * The VP8 boolean decoder (RFC 6386 §7) — an LZMA-style binary
 * arithmetic coder over 8-bit probabilities. Plain recording, the
 * LZMA lesson: one step per meaningful SYMBOL, the bool decisions
 * carried inside as records, walkable on the EC tab.
 *
 * The state is (value, range): `split = 1 + ((range−1)·prob >> 8)`
 * divides the range; the code's position against `split << 8` picks
 * the bit. Renormalization (range < 128) shifts both up and pulls
 * the next input byte — the only consumption.
 */
import type { DecodeStep } from '../../steps'

/** One boolean decision INSIDE a symbol step. */
export interface Vp8BoolRecord {
  /** The 8-bit probability of a 1 (128 = fair coin). */
  prob: number
  bit: 0 | 1
  /** The decoder state at the decision (for the interval view). */
  rangeBefore: number
  valueBefore: number
  split: number
  /** Input bytes consumed by renormalization during this decision. */
  renormBytes: number
  /** Human context, e.g. "filter type" or "token update gate". */
  context: string
  /** The input bytes this decision's renormalization anchored to. */
  bitStart: number
  bitEnd: number
}

/**
 * The instrumented bool decoder. `decision` records into the current
 * collector; the symbol-step emitter calls `takeBools()` once.
 */
export class Vp8BoolDecoder {
  range = 255
  private value: number
  private bitCount = 0
  private offs: number
  /** Bytes consumed since the last anchored record. */
  private anchorOffs: number
  /** The current symbol's decisions. */
  private bools: Vp8BoolRecord[] = []
  /** When true, decisions are not recorded (the token decode —
   *  millions of bools on real files; the EC-tab walk for tokens
   *  re-derives them on demand via the row snapshots). */
  quiet = false

  snapshot(): Vp8BoolSnapshot {
    return {
      range: this.range,
      value: this.value,
      bitCount: this.bitCount,
      offs: this.offs,
      anchorOffs: this.anchorOffs,
      quiet: this.quiet,
    }
  }

  restore(s: Vp8BoolSnapshot): void {
    this.range = s.range
    this.value = s.value
    this.bitCount = s.bitCount
    this.offs = s.offs
    this.anchorOffs = s.anchorOffs
    this.quiet = s.quiet
    this.bools = []
  }

  constructor(
    private readonly bytes: Uint8Array,
    /** First byte of the bool-coded data (absolute file offset). */
    readonly startByte: number,
    /** End of the bool-coded data (exclusive, absolute). */
    readonly endByte: number,
  ) {
    this.offs = startByte
    this.value = (this.readByte() << 8) | this.readByte()
    this.anchorOffs = this.offs
  }

  private readByte(): number {
    if (this.offs >= this.endByte) return 0
    return this.bytes[this.offs++]!
  }

  get bytesConsumed(): number {
    return this.offs - this.startByte
  }

  /** Byte position of the next unconsumed input (for anchoring). */
  bytePos(): number {
    return this.offs
  }

  private anchor(): { bitStart: number; bitEnd: number } {
    const start = this.anchorOffs
    this.anchorOffs = this.offs
    // No renormalization since the last anchor: an EMPTY span — the
    // decision consumed nothing, and a made-up single bit would lie
    // (the coder pulls whole bytes, only on renormalization).
    if (this.offs === start) return { bitStart: start * 8, bitEnd: start * 8 }
    return { bitStart: start * 8, bitEnd: this.offs * 8 }
  }

  /** Take the accumulated records (each symbol step calls this once). */
  takeBools(): Vp8BoolRecord[] {
    const out = this.bools
    this.bools = []
    return out
  }

  /** The bit span of the currently collected bools — the bytes their
   *  renormalization actually pulled (the honest anchor for a step:
   *  "these are the bytes this field consumed"). Empty when nothing
   *  was consumed: no highlight is the truth, and the view does not
   *  move (the read position never advanced). */
  collectedSpan(): { bitStart: number; bitEnd: number } {
    const span = this.spanOf(this.bools)
    return span ?? { bitStart: this.offs * 8, bitEnd: this.offs * 8 }
  }

  /** The records collected for the current symbol (for per-part bit
   *  field grouping before they are taken). */
  peekBools(): readonly Vp8BoolRecord[] {
    return this.bools
  }

  private spanOf(records: readonly Vp8BoolRecord[]): { bitStart: number; bitEnd: number } | null {
    if (records.length === 0) return null
    let start = Number.POSITIVE_INFINITY
    let end = 0
    for (const b of records) {
      if (b.bitStart < start) start = b.bitStart
      if (b.bitEnd > end) end = b.bitEnd
    }
    return { bitStart: start, bitEnd: end }
  }

  /** One context-coded boolean decision, recorded into the symbol. */
  decision(prob: number, context: string): 0 | 1 {
    const rangeBefore = this.range
    const valueBefore = this.value
    const split = 1 + (((this.range - 1) * prob) >> 8)
    let bit: 0 | 1
    if (this.value >= split << 8) {
      bit = 1
      this.range -= split
      this.value -= split << 8
    } else {
      bit = 0
      this.range = split
    }
    const consumedBefore = this.offs
    while (this.range < 128) {
      this.range <<= 1
      // No mask: the value legitimately reaches 17+ bits transiently
      // (the shift and the byte pull keep value < range << 8 after
      // each decode, but during renorm both grow together).
      this.value <<= 1
      this.bitCount++
      if (this.bitCount === 8) {
        this.value |= this.readByte()
        this.bitCount = 0
      }
    }
    // The anchor bookkeeping ALWAYS runs (the EC replay's quiet phase
    // must keep the anchor advancing so the re-recorded spans are
    // honest); only the record push is quiet.
    const { bitStart, bitEnd } = this.anchor()
    if (!this.quiet) {
      this.bools.push({
        prob,
        bit,
        rangeBefore,
        valueBefore,
        split,
        renormBytes: this.offs - consumedBefore,
        context,
        bitStart,
        bitEnd,
      })
    }
    return bit
  }

  /** A literal (fixed-probability 128) bit. */
  literal(context: string): 0 | 1 {
    return this.decision(128, context)
  }

  /** An n-bit literal, MSB first (e.g. the 8-bit token probabilities). */
  literalBits(n: number, context: string): number {
    let v = 0
    for (let i = 0; i < n; i++) v = (v << 1) | this.literal(context)
    return v
  }

  /** A magnitude+sign delta: n bits, then the sign flips it negative. */
  signed(n: number, context: string): number {
    const v = this.literalBits(n, context)
    if (this.literal(`${context} sign`)) return -v
    return v
  }

  /** A uniform tree over 2^n leaves (the partition count etc.) */
  uniform(n: number, context: string): number {
    let v = 0
    for (let i = n - 1; i >= 0; i--) v = v | (this.literal(context) << i)
    return v
  }
}

/** The decoder state, for snapshots (the EC replay restores a row's
 *  state and re-records just the target macroblock's tokens). */
export interface Vp8BoolSnapshot {
  range: number
  value: number
  bitCount: number
  offs: number
  anchorOffs: number
  quiet: boolean
}

/** Attach a symbol step's bool records; ergonomic builder. */
export function withBools<T extends DecodeStep>(step: T, dec: Vp8BoolDecoder): T & { bools: Vp8BoolRecord[] } {
  return { ...step, bools: dec.takeBools() }
}
