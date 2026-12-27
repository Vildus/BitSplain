/**
 * The VP9 boolean arithmetic decoder (the VP9 bitstream spec's
 * entropy coder). Like VP8's it is a binary range coder, but the
 * probabilities are 15-bit (0..32767) and the range is 8-bit.
 *
 * The implementation keeps a 16-bit window of the MSB-first input
 * stream: `split = (range * prob + (256 - prob)) >> 8`, compare
 * `value` against `split << 8`, then renormalize by shifting in one
 * bit at a time. This is the same arithmetic as libvpx's
 * vpx_reader; the window is always the next 16 valid bits, so byte
 * consumption stays exact without libvpx's read-ahead bookkeeping.
 */

import type { Vp9BoolRecord } from '../steps'
export type { Vp9BoolRecord } from '../steps'

export interface Vp9BoolSnapshot {
  range: number
  value: number
  bitPos: number
  anchorBit: number
  quiet: boolean
}

export class Vp9BoolDecoder {
  range = 255
  private value = 0
  /** Absolute bit position of the next bit to shift in (the window
   *  already holds the 16 bits before this). */
  private bitPos: number
  private anchorBit: number
  private eventStart = 0
  private bools: Vp9BoolRecord[] = []
  quiet = false

  constructor(
    private readonly bytes: Uint8Array,
    readonly startByte: number,
    readonly endByte: number,
  ) {
    this.bitPos = startByte * 8
    this.value = this.readBits(16)
    // The first 16 bits are preloaded into the window; the first
    // decision's anchor starts at the partition's first byte.
    this.anchorBit = startByte * 8
  }

  private readBits(n: number): number {
    let value = 0
    for (let i = 0; i < n; i++) {
      const at = this.bitPos++
      const byte = at >> 3
      const bit = byte < this.endByte ? (this.bytes[byte]! >>> (7 - (at & 7))) & 1 : 0
      value = value * 2 + bit
    }
    return value
  }

  private nextBit(): number {
    const at = this.bitPos++
    const byte = at >> 3
    return byte < this.endByte ? (this.bytes[byte]! >>> (7 - (at & 7))) & 1 : 0
  }

  snapshot(): Vp9BoolSnapshot {
    return {
      range: this.range,
      value: this.value,
      bitPos: this.bitPos,
      anchorBit: this.anchorBit,
      quiet: this.quiet,
    }
  }

  restore(s: Vp9BoolSnapshot): void {
    this.range = s.range
    this.value = s.value
    this.bitPos = s.bitPos
    this.anchorBit = s.anchorBit
    this.quiet = s.quiet
    this.bools = []
  }

  /** The marker bit every VP9 bool partition starts with (must be 0). */
  readMarker(): void {
    const bit = this.decision(128, 'marker')
    if (bit !== 0) throw new Error('VP9 bool partition has a non-zero marker bit')
  }

  takeBools(): Vp9BoolRecord[] {
    const out = this.bools
    this.bools = []
    return out
  }

  /** Start an honest byte-span for a hot (quiet) symbol event: the
   *  next decisions' renorm anchors accumulate until eventEnd(). */
  beginEvent(): void {
    this.eventStart = this.anchorBit
  }

  eventEnd(): { bitStart: number; bitEnd: number } {
    return { bitStart: this.eventStart, bitEnd: this.anchorBit }
  }

  peekBools(): readonly Vp9BoolRecord[] {
    return this.bools
  }

  private anchor(): { bitStart: number; bitEnd: number } {
    const start = this.anchorBit
    this.anchorBit = this.bitPos
    return { bitStart: start, bitEnd: this.bitPos }
  }

  /** The span of bytes the collected bools actually consumed. */
  collectedSpan(): { bitStart: number; bitEnd: number } {
    if (this.bools.length === 0) {
      return { bitStart: this.bitPos, bitEnd: this.bitPos }
    }
    let start = Number.POSITIVE_INFINITY
    let end = 0
    for (const b of this.bools) {
      if (b.bitStart < start) start = b.bitStart
      if (b.bitEnd > end) end = b.bitEnd
    }
    return { bitStart: start, bitEnd: end }
  }

  decision(prob: number, context: string): 0 | 1 {
    const rangeBefore = this.range
    const valueBefore = this.value
    const split = (this.range * prob + (256 - prob)) >> 8
    const bigSplit = split << 8
    let bit: 0 | 1
    if (this.value >= bigSplit) {
      bit = 1
      this.range -= split
      this.value -= bigSplit
    } else {
      bit = 0
      this.range = split
    }
    const consumedBefore = this.bitPos
    while (this.range < 128) {
      this.range <<= 1
      this.value = ((this.value << 1) & 0xffff) | this.nextBit()
    }
    const { bitStart, bitEnd } = this.anchor()
    if (!this.quiet) {
      this.bools.push({
        prob,
        bit,
        rangeBefore,
        valueBefore,
        split,
        renormBytes: Math.ceil((this.bitPos - consumedBefore) / 8),
        context,
        bitStart,
        bitEnd,
      })
    }
    return bit
  }

  literal(context: string): 0 | 1 {
    return this.decision(128, context)
  }

  literalBits(n: number, context: string): number {
    let v = 0
    for (let i = 0; i < n; i++) v = (v << 1) | this.literal(context)
    return v >>> 0
  }

  signed(n: number, context: string): number {
    const v = this.literalBits(n, context)
    return this.literal(`${context} sign`) ? -v : v
  }

  tree(tree: readonly number[], probs: readonly number[], context: string): number {
    let i = 0
    for (;;) {
      const bit = this.decision(probs[i >> 1]!, `${context} [${i >> 1}]`)
      const v = bit === 1 ? tree[i + 1]! : tree[i]!
      if (v <= 0) return -v
      i = v
    }
  }
}

export function withBools<T extends { bools?: Vp9BoolRecord[] }>(
  step: T,
  dec: Vp9BoolDecoder,
): T & { bools: Vp9BoolRecord[] } {
  return { ...step, bools: dec.takeBools() }
}
