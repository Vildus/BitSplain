/**
 * Reverse bit reader — zstd's bitstream convention (RFC 8878 §4.1 / §4.2.2):
 * bitstreams are read BACKWARDS, starting from the last byte and walking
 * toward the beginning, consuming each byte's bits MSB-first.
 *
 * The writer ends with a single 1 bit followed by zero padding, so the
 * reader first skips that padding + the 1-bit flag (the last byte can
 * never be zero).
 *
 * Reads that go past the beginning of the range return zero bits ("it is
 * assumed that extra bits are zero") — the FSE weights decoder relies on
 * this to detect the end of its stream.
 */
export class ReverseBitReader {
  /** Bits consumed so far, counting from the very end of the range. */
  private consumed = 0
  /** True once a read needed more bits than were available. */
  private overflowed = false

  readonly totalBits: number
  readonly startByte: number
  readonly endByte: number

  constructor(
    private readonly bytes: Uint8Array,
    /** First byte of the stream (inclusive). */
    start: number,
    /** End of the stream (exclusive). */
    end: number,
  ) {
    if (end <= start) {
      this.totalBits = 0
      this.startByte = start
      this.endByte = end
      return
    }
    this.startByte = start
    this.endByte = end
    this.totalBits = (end - start) * 8
    // Skip zero padding + the final 1-bit flag in the last byte.
    let last = bytes[end - 1]!
    if (last === 0) {
      // Corrupt stream (the last byte cannot be zero) — treat as empty.
      this.totalBits = 0
      return
    }
    let flag = 0
    while (((last >>> (7 - flag)) & 1) === 0) flag++
    this.consumed = flag + 1
  }

  get bitsRemaining(): number {
    return Math.max(0, this.totalBits - this.consumed)
  }

  /** True when the last read ran out of bits (they were padded with zeros). */
  get hasOverflowed(): boolean {
    return this.overflowed
  }

  /** Number of bits remaining; also false once overflowed. */
  get exhausted(): boolean {
    return this.consumed >= this.totalBits
  }

  /**
   * Absolute bit position of the next bit to read (for step anchoring):
   * bit 0 is the LSB of byte 0 of the whole file, like everywhere else.
   */
  get absoluteBitPosition(): number {
    return this.endByte * 8 - this.consumed
  }

  /** Bit range (absolute) covered by the last `n` consumed bits. */
  lastReadRange(n: number): [number, number] {
    return [this.endByte * 8 - this.consumed, this.endByte * 8 - this.consumed + n]
  }

  private readBit(): number {
    if (this.consumed >= this.totalBits) {
      this.overflowed = true
      return 0
    }
    const q = this.consumed
    this.consumed++
    const byteIndex = this.endByte - 1 - (q >>> 3)
    return (this.bytes[byteIndex]! >>> (7 - (q & 7))) & 1
  }

  /** Read up to 32 bits, MSB first (the first bit read is the value's MSB). */
  readBits(n: number): number {
    if (n === 0) return 0
    let value = 0
    for (let i = 0; i < n; i++) {
      value = (value << 1) | this.readBit()
    }
    return value >>> 0
  }

  /** Peek the next n bits without consuming. Missing bits (past the end)
   * are zero — the padding convention the reference relies on near the
   * start of a short stream. */
  peekBits(n: number): number {
    if (n === 0) return 0
    let value = 0
    for (let i = 0; i < n; i++) {
      const q = this.consumed + i
      let bit = 0
      if (q < this.totalBits) {
        const byteIndex = this.endByte - 1 - (q >>> 3)
        bit = (this.bytes[byteIndex]! >>> (7 - (q & 7))) & 1
      }
      value = (value << 1) | bit
    }
    return value >>> 0
  }

  consume(n: number): void {
    this.consumed += n
  }
}
