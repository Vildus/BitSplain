/**
 * JPEG's entropy-coded bitstream reader: MSB-first within bytes,
 * `FF` bytes stuffed as `FF00` (an unstuffed FF introduces a marker),
 * and restart markers (FFD0–D7) that the scan loop consumes at MCU
 * boundaries — the reader stops there instead of reading past them.
 *
 * The FF00 rule: an FF in the entropy data is always followed by 00,
 * and the FF itself IS a data byte — only the 00 is discarded. The
 * reader keeps the FF and skips the 00 once its bits are consumed.
 *
 * Truncated streams zero-fill (libjpeg's behavior — the classic
 * "half-decoded JPEG"), flagged via `truncated`.
 */

export class JpegBitReader {
  /** Byte offset of the byte currently being consumed. */
  byteAt: number
  /** Bits consumed within the current byte (0-7). */
  private bitAt = 0
  /** The current byte is a stuffed FF: skip its trailing 00 after use. */
  private pendingSkip = false
  truncated = false

  constructor(
    readonly bytes: Uint8Array,
    start: number,
    /** End of the entropy data (the byte after the last, per the scan walker). */
    readonly end: number,
  ) {
    this.byteAt = start
  }

  /** Absolute bit position of the next bit (for step anchoring). */
  get bitPosition(): number {
    return this.byteAt * 8 + this.bitAt
  }

  /**
   * The restart marker number ahead (0-7), or -1. Only meaningful at a
   * byte boundary; consumes nothing.
   */
  peekRestart(): number {
    if (this.bitAt !== 0 || this.byteAt >= this.end) return -1
    if (this.bytes[this.byteAt] !== 0xff) return -1
    const next = this.bytes[this.byteAt + 1] ?? -1
    if (next >= 0xd0 && next <= 0xd7) return next - 0xd0
    return -1
  }

  /** Consume the restart marker ahead (byte-aligned). */
  consumeRestart(): void {
    this.byteAt += 2
    this.bitAt = 0
    this.pendingSkip = false
  }

  /** Pad to the byte boundary (encoders pad with 1 bits before RST). */
  alignToByte(): void {
    if (this.bitAt > 0 || this.pendingSkip) {
      this.bitAt = 0
      this.byteAt += this.pendingSkip ? 2 : 1
      this.pendingSkip = false
    }
  }

  get exhausted(): boolean {
    return this.byteAt >= this.end && this.bitAt === 0
  }

  /** Read one bit, MSB first. Zero-fills past the end (truncation). */
  readBit(): number {
    if (this.bitAt === 0) {
      if (this.byteAt >= this.end) {
        this.truncated = true
        return 0
      }
      if (this.bytes[this.byteAt] === 0xff) {
        const after = this.bytes[this.byteAt + 1] ?? -1
        if (after === 0x00) {
          this.pendingSkip = true // the FF is data; the 00 is discarded
        } else {
          // A marker mid-MCU: truncated data — zero-fill from here.
          this.truncated = true
          this.byteAt = this.end
          return 0
        }
      }
    }
    const bit = (this.bytes[this.byteAt]! >>> (7 - this.bitAt)) & 1
    this.bitAt++
    if (this.bitAt === 8) {
      this.bitAt = 0
      this.byteAt += this.pendingSkip ? 2 : 1
      this.pendingSkip = false
    }
    return bit
  }

  /** Read n bits, MSB first (n ≤ 16). */
  readBits(n: number): number {
    let value = 0
    for (let i = 0; i < n; i++) value = (value << 1) | this.readBit()
    return value
  }
}
