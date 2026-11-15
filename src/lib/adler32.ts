/**
 * Adler-32 (RFC 1950 §8.2) — the checksum at the end of every zlib stream.
 * Stored big-endian; computed over the decompressed data.
 */
export class Adler32 {
  private a = 1
  private b = 0

  update(data: Uint8Array): this {
    let a = this.a
    let b = this.b
    // The largest n before 65521 * n + 65520 overflows a double is 5552 —
    // process in safe blocks (the classic zlib optimization).
    for (let i = 0; i < data.length; ) {
      const blockEnd = Math.min(i + 5552, data.length)
      for (; i < blockEnd; i++) {
        a += data[i]!
        b += a
      }
      a %= 65521
      b %= 65521
    }
    this.a = a
    this.b = b
    return this
  }

  finish(): number {
    return ((this.b << 16) | this.a) >>> 0
  }
}

export function adler32(data: Uint8Array): number {
  return new Adler32().update(data).finish()
}
