/**
 * AAC's MSB-first bit reader (ISO/IEC 14496-3 packs fields big-endian,
 * like FLAC/MP3). Bits are addressed in the file's own byte coordinates,
 * so every step stays anchored to the bytes it really read.
 */
export class AacBitReader {
  pos: number
  readonly endBit: number

  constructor(
    private readonly bytes: Uint8Array,
    startByte: number,
    endByte: number,
    private readonly label = 'AAC',
  ) {
    this.pos = startByte * 8
    this.endBit = endByte * 8
  }

  get bitsRemaining(): number {
    return Math.max(0, this.endBit - this.pos)
  }

  readBit(): number {
    if (this.pos >= this.endBit) throw new Error(`${this.label} bitstream read past its end`)
    const byte = this.bytes[this.pos >> 3] ?? 0
    const bit = (byte >>> (7 - (this.pos & 7))) & 1
    this.pos++
    return bit
  }

  readBits(n: number): number {
    if (n < 0 || n > 32) throw new Error(`${this.label}: cannot read ${n} bits at once`)
    if (this.pos + n > this.endBit) throw new Error(`${this.label} bitstream read past its end`)
    let value = 0
    for (let i = 0; i < n; i++) value = value * 2 + this.readBit()
    return n === 32 ? value >>> 0 : value
  }

  skipBits(n: number): void {
    if (n < 0 || this.pos + n > this.endBit) {
      throw new Error(`${this.label} bitstream skip past its end`)
    }
    this.pos += n
  }

  alignToByte(): void {
    this.pos = (this.pos + 7) & ~7
  }

  get bytePosition(): number {
    return Math.ceil(this.pos / 8)
  }
}