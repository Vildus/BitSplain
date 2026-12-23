/**
 * FLAC's bitstream reader: FORWARD, MSB-first within each byte
 * (RFC 9639 §5: "All numbers are big-endian coded").
 *
 * Bit positions use a numbering consistent with the Bit stream tab's
 * MSB-first rendering: bit b = byte (b >> 3), display cell (b & 7) — i.e.
 * cell 0 of a byte is its most significant bit. Consecutive MSB-first
 * reads produce contiguous ascending positions, so step bit ranges are
 * contiguous [bitStart, bitEnd) intervals. (The tab highlights cells whose
 * display index falls in the range for MSB-first formats.)
 */

export class MsbBitReader {
  /** Next bit position to read (mirrored/MSB numbering). */
  pos: number

  /** The format name for overrun errors — the reader is shared by
   *  FLAC, AVC and bzip2, and a decode that runs past its data must
   *  name WHOSE bitstream it was (a copy-pasted "FLAC" message once
   *  confused an AVC failure report). */
  constructor(
    private readonly bytes: Uint8Array,
    startByte: number,
    private readonly endByte: number,
    private readonly format = 'the',
  ) {
    this.pos = startByte * 8
  }

  get position(): number {
    return this.pos
  }

  get bytePosition(): number {
    return Math.ceil(this.pos / 8)
  }

  readBit(): number {
    const byte = this.pos >> 3
    if (byte >= this.endByte) throw new Error(`${this.format} bitstream read past the end of its data`)
    const bit = (this.bytes[byte]! >>> (7 - (this.pos & 7))) & 1
    this.pos++
    return bit
  }

  /** Read n bits MSB-first: the first bit read is the value's MSB.
   *  Float-safe beyond 32 bits (side channels of 32-bit audio read 33). */
  readBits(n: number): number {
    let value = 0
    for (let i = 0; i < n; i++) value = value * 2 + this.readBit()
    return value
  }

  /** Signed two's complement read. */
  readSigned(n: number): number {
    const value = this.readBits(n)
    if (n === 0) return 0
    const sign = 2 ** (n - 1)
    return value >= sign ? value - 2 * sign : value
  }

  /** Unary code: count zero bits until a one bit (RFC 9639 §5). */
  readUnary(): number {
    let count = 0
    while (this.readBit() === 0) count++
    return count
  }

  /** Skip to the next byte boundary. */
  alignToByte(): void {
    this.pos = (this.pos + 7) & ~7
  }
}
