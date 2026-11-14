/**
 * Growable output buffer with LZ77 back-reference copy support.
 * Shared by every decoder (gzip members, zip entries, …).
 */
export class OutputBuffer {
  private buf: Uint8Array
  private len = 0

  constructor(initialCapacity = 1 << 16) {
    this.buf = new Uint8Array(initialCapacity)
  }

  get length(): number {
    return this.len
  }

  pushByte(byte: number): void {
    this.ensure(1)
    this.buf[this.len++] = byte & 0xff
  }

  pushBytes(src: Uint8Array): void {
    this.ensure(src.length)
    this.buf.set(src, this.len)
    this.len += src.length
  }

  /**
   * Copy `length` bytes from `distance` back, byte by byte — overlapping
   * copies (distance < length) are the LZ77 "run length" trick.
   */
  pushRepeating(distance: number, length: number): void {
    this.ensure(length)
    const start = this.len - distance
    for (let i = 0; i < length; i++) {
      this.buf[this.len + i] = this.buf[start + i]!
    }
    this.len += length
  }

  bytes(): Uint8Array {
    return this.buf.subarray(0, this.len)
  }

  private ensure(extra: number): void {
    if (this.len + extra <= this.buf.length) return
    let capacity = this.buf.length
    while (capacity < this.len + extra) capacity *= 2
    const grown = new Uint8Array(capacity)
    grown.set(this.buf.subarray(0, this.len))
    this.buf = grown
  }
}
