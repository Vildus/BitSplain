/**
 * AVC's Exp-Golomb reader (ITU-T H.264 §9.1) — the header act's bit
 * machinery. Codes are MSB-first (like FLAC's bitstream): ue(v) is a
 * run of k zero bits, a 1, then k information bits — the value is
 * 2^k − 1 + those bits; se(v) maps it to signed via the standard
 * table. Every read tracks its exact bit range so the parser's steps
 * carry REAL bit layouts (the code's zeros + one + info bits).
 */
import { MsbBitReader } from '../msb-bit-reader'

export interface AvcRead {
  value: number
  bitStart: number
  bitEnd: number
}

export class ExpGolombReader {
  private readonly r: MsbBitReader

  constructor(
    bytes: Uint8Array,
    /** Absolute byte offset of the RBSP start (after the NAL header). */
    startByte: number,
    endByte: number,
  ) {
    this.r = new MsbBitReader(bytes, startByte, endByte, 'AVC')
  }

  get position(): number {
    return this.r.position
  }

  readBits(n: number): AvcRead {
    const bitStart = this.r.position
    let value = 0
    for (let i = 0; i < n; i++) value = (value << 1) | this.r.readBit()
    return { value, bitStart, bitEnd: this.r.position }
  }

  readBit(): AvcRead {
    return this.readBits(1)
  }

  /** ue(v): k zeros, a 1, then k info bits — value 2^k − 1 + info. */
  readUe(): AvcRead {
    const bitStart = this.r.position
    let zeros = 0
    while (this.r.readBit() === 0) {
      zeros++
      if (zeros > 31) throw new Error('Exp-Golomb code longer than 32 bits — corrupt stream?')
    }
    let info = 0
    for (let i = 0; i < zeros; i++) info = (info << 1) | this.r.readBit()
    return { value: (1 << zeros) - 1 + info, bitStart, bitEnd: this.r.position }
  }

  /** se(v): the standard signed mapping of ue(v) — codeNum 0 → 0,
   *  1 → 1, 2 → −1, 3 → 2, 4 → −2, … (odd → (k+1)/2, even → −k/2). */
  readSe(): AvcRead {
    const ue = this.readUe()
    const k = ue.value
    // (0 - k/2) avoids -(0/2) === -0 — se(0) must be +0.
    const value = k % 2 === 0 ? 0 - k / 2 : (k + 1) / 2
    return { value, bitStart: ue.bitStart, bitEnd: ue.bitEnd }
  }
}
