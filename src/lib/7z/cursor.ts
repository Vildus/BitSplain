/**
 * 7z's number encoding and the header byte cursor.
 *
 * UINT64 values are variable-length: the first byte's leading one-bits
 * (from the MSB) say how many extra bytes follow; the bits below the
 * first zero are the value's high bits. 0xFF alone means "8 raw
 * little-endian bytes follow". Bit vectors pack one bit per entry,
 * MSB first.
 */

export class ByteCursor {
  at: number

  constructor(
    readonly bytes: Uint8Array,
    start = 0,
  ) {
    this.at = start
  }

  get remaining(): number {
    return this.bytes.length - this.at
  }

  readByte(): number {
    if (this.at >= this.bytes.length) throw new Error('truncated 7z header')
    return this.bytes[this.at++]!
  }

  readBytes(count: number): Uint8Array {
    if (this.remaining < count) throw new Error('truncated 7z header')
    const out = this.bytes.subarray(this.at, this.at + count)
    this.at += count
    return out
  }

  /** 4 bytes, little endian (unsigned — CRCs hit the high bit). */
  readUint32(): number {
    const b = this.readBytes(4)
    return (b[0]! | (b[1]! << 8) | (b[2]! << 16) | (b[3]! << 24)) >>> 0
  }

  /** 8 bytes, little endian (real UINT64). */
  readUint64(): number {
    let value = 0
    const b = this.readBytes(8)
    for (let i = 7; i >= 0; i--) value = value * 256 + b[i]!
    return value
  }

  /**
   * The variable-length UINT64:
   *   0xxxxxxx                        → xxxxxxx
   *   10xxxxxx  y0                    → xxxxxx<<8 | y0
   *   110xxxxx  y0 y1                 → xxxxx<<16 | y1y0
   *   …
   *   11111110  y0..y6                → y6..y0
   *   11111111  y0..y7 (real u64 LE)  → y7..y0
   */
  readNumber(): number {
    const first = this.readByte()
    if (first === 0xff) return this.readUint64()
    let mask = 0x80
    for (let extra = 0; extra < 8; extra++) {
      if ((first & mask) === 0) {
        const high = first & (mask - 1)
        if (extra === 0) return high
        let value = 0
        const b = this.readBytes(extra)
        for (let i = extra - 1; i >= 0; i--) value = value * 256 + b[i]!
        return value + high * 2 ** (8 * extra)
      }
      mask >>= 1
    }
    // All eight bits set — unreachable (that case is 0xFF above).
    throw new Error('invalid 7z number encoding')
  }

  /**
   * A bit vector, `count` entries, MSB first within each byte. With
   * `checkAll`, a non-zero leading byte means all-true (no bits follow).
   */
  readBooleans(count: number, checkAll: boolean): boolean[] {
    if (checkAll && this.readByte() !== 0) return new Array<boolean>(count).fill(true)
    const out: boolean[] = []
    let byte = 0
    let mask = 0
    for (let i = 0; i < count; i++) {
      if (mask === 0) {
        byte = this.readByte()
        mask = 0x80
      }
      out.push((byte & mask) !== 0)
      mask >>= 1
    }
    return out
  }

  /** One UTF-16-LE string, NUL-terminated. */
  readUtf16(): string {
    let out = ''
    for (;;) {
      if (this.remaining < 2) throw new Error('unterminated UTF-16 name in 7z header')
      const c = this.bytes[this.at]! | (this.bytes[this.at + 1]! << 8)
      this.at += 2
      if (c === 0) return out
      out += String.fromCharCode(c)
    }
  }
}

/** Encode a number back into the 7z scheme (tests / round-trips). */
export function writeNumber(value: number): number[] {
  if (value < 0x80) return [value]
  const out: number[] = []
  let v = value
  const bytes: number[] = []
  while (v > 0) {
    bytes.push(v % 256)
    v = Math.floor(v / 256)
  }
  // bytes = little-endian full representation; drop the top byte into
  // the first byte's low bits.
  const top = bytes.pop()!
  const extra = bytes.length
  let first = 0
  for (let i = 0; i < extra; i++) first |= 0x80 >> i
  first |= top
  out.push(first, ...bytes)
  return out
}
