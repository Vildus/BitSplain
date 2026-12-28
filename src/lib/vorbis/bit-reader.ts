/**
 * Vorbis bit reading: LSB-first within each byte (Vorbis I §2.1.4).
 * The logical packet bytes may be assembled from several Ogg pages, so
 * the reader also maps packet-local bit positions back to file bits for
 * step anchors.
 */
export class VorbisBitReader {
  pos = 0
  overran = false

  constructor(
    readonly bytes: Uint8Array,
    private readonly mapBit: (localBit: number) => number = (bit) => bit,
    private readonly mapEndBit: (localBit: number) => number = mapBit,
  ) {}

  get lengthBits(): number {
    return this.bytes.length * 8
  }

  get remaining(): number {
    return Math.max(0, this.lengthBits - this.pos)
  }

  readBit(): number {
    if (this.pos >= this.lengthBits) {
      this.overran = true
      return 0
    }
    const bit = (this.bytes[this.pos >>> 3]! >>> (this.pos & 7)) & 1
    this.pos++
    return bit
  }

  readBits(n: number): number {
    let value = 0
    for (let i = 0; i < n; i++) value += this.readBit() * 2 ** i
    return value
  }

  readSigned(n: number): number {
    if (n === 0) return 0
    const value = this.readBits(n)
    const sign = 2 ** (n - 1)
    return value >= sign ? value - 2 * sign : value
  }

  skip(n: number): void {
    if (n <= 0) return
    if (n > this.remaining) {
      this.pos = this.lengthBits
      this.overran = true
      return
    }
    this.pos += n
  }

  /** File bit position of a packet-local bit (start of a field). */
  fileBit(localBit: number): number {
    return this.mapBit(localBit)
  }

  /** Exclusive file bit end of a packet-local range. At a fragment
   *  boundary this is the previous fragment's end, never the next
   *  page's header. */
  fileBitEnd(localBit: number): number {
    return this.mapEndBit(localBit)
  }

  /** File bit range of the bits consumed so far (start..current). */
  range(start: number): [number, number] {
    return [this.mapBit(start), this.mapEndBit(this.pos)]
  }
}

/** ilog(n): the number of bits needed to represent n (Vorbis's helper). */
export function ilog(n: number): number {
  if (n <= 0) return 0
  let bits = 0
  let value = n >>> 0
  while (value !== 0) {
    bits++
    value >>>= 1
  }
  return bits
}