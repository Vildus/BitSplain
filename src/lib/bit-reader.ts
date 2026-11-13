/**
 * LSB-first bit reader over a byte array, as required by DEFLATE (RFC 1951
 * section 3.1.1: "data elements other than Huffman codes are packed starting
 * with the least-significant bit of the data element" and Huffman codes are
 * packed starting with the most-significant bit of the code).
 *
 * The reader is instrumented: it tracks the absolute bit position so every
 * decode step can be anchored to an exact bit range of the input file.
 */
export class BitReaderError extends Error {
  constructor(
    message: string,
    public readonly bitPosition: number,
  ) {
    super(`${message} (at bit ${bitPosition})`)
    this.name = 'BitReaderError'
  }
}

export class BitReader {
  private pos: number
  readonly length: number

  constructor(
    private readonly bytes: Uint8Array,
    /** Bit position to start reading from (for embedding readers in larger streams). */
    startBit = 0,
    /** Number of readable bits (defaults to the whole buffer). */
    readableBits?: number,
  ) {
    this.pos = startBit
    this.length = readableBits ?? bytes.length * 8
  }

  /** Absolute bit position of the next bit to read. */
  get bitPosition(): number {
    return this.pos
  }

  get bitsRemaining(): number {
    return this.length - this.pos
  }

  get exhausted(): boolean {
    return this.pos >= this.length
  }

  /** Read a single bit, LSB-first within each byte. */
  readBit(): number {
    if (this.pos >= this.length) {
      throw new BitReaderError('Unexpected end of input', this.pos)
    }
    const byteIndex = this.pos >>> 3
    const bit = (this.bytes[byteIndex]! >>> (this.pos & 7)) & 1
    this.pos++
    return bit
  }

  /**
   * Read `n` bits LSB-first (i.e. the first bit read is the least significant
   * bit of the result). This is how DEFLATE packs all non-Huffman integers.
   */
  readBits(n: number): number {
    if (n === 0) return 0
    if (n > 32) throw new Error('readBits supports at most 32 bits')
    if (this.bitsRemaining < n) {
      throw new BitReaderError('Unexpected end of input', this.pos)
    }
    let value = 0
    for (let i = 0; i < n; i++) {
      const byteIndex = this.pos >>> 3
      value |= ((this.bytes[byteIndex]! >>> (this.pos & 7)) & 1) << i
      this.pos++
    }
    return value >>> 0
  }

  /** Peek at bits without consuming (LSB-first, same packing as readBits). */
  peekBits(n: number): number {
    if (n === 0) return 0
    if (this.pos + n > this.length) {
      throw new BitReaderError('Unexpected end of input', this.pos)
    }
    let value = 0
    for (let i = 0; i < n; i++) {
      const bitPos = this.pos + i
      const byteIndex = bitPos >>> 3
      value |= ((this.bytes[byteIndex]! >>> (bitPos & 7)) & 1) << i
    }
    return value >>> 0
  }

  /** Discard bits until the next byte boundary (used before stored blocks and the gzip trailer). */
  alignToByte(): number {
    const skipped = (8 - (this.pos & 7)) & 7
    this.pos += skipped
    return skipped
  }

  /** Byte position of the next bit (rounded up). */
  get bytePosition(): number {
    return Math.ceil(this.pos / 8)
  }

  /** The byte containing the next bit (without consuming anything). */
  get currentByteIndex(): number {
    return this.pos >>> 3
  }

  /** Read `length` raw bytes starting at the current byte-aligned position. */
  readAlignedBytes(length: number): Uint8Array {
    if (this.pos & 7) {
      throw new BitReaderError('readAlignedBytes requires byte alignment', this.pos)
    }
    const byteIndex = this.pos >>> 3
    if (byteIndex + length > this.bytes.length) {
      throw new BitReaderError('Unexpected end of input reading raw bytes', this.pos)
    }
    this.pos += length * 8
    return this.bytes.subarray(byteIndex, byteIndex + length)
  }
}
