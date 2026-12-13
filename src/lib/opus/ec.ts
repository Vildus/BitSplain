/**
 * The Opus entropy coder — the range DECODER (RFC 6716 §4.1), LZMA-style:
 * bits are not individually addressable, so every decode is a step
 * anchored at the bytes its renormalization pulled in.
 *
 * The state is (val, rng): val is (the high end of the current range) −
 * (the coded value) − 1, rng the range size. Symbols decode via
 * (fl, fh, ft) contexts; raw bits (fine energy etc.) are packed from the
 * END of the frame, LSB-first, and may overlap the range coder's tail.
 */
import type { DecodeStep } from '../steps'

const EC_CODE_BOT = 1 << 23 // renormalize while rng <= this
const EC_SYM_MAX = 0xff

/** ilog(n): bits needed to store a positive integer (0 for n <= 0). */
export function ecIlog(value: number): number {
  let bits = 0
  while (value > 0) {
    bits++
    value >>>= 1
  }
  return bits
}

/**
 * The instrumented range decoder. Methods are generators: each yields
 * one `celt:ec` step anchored at the bytes consumed since the previous
 * anchored step (minimum one) and RETURNS the decoded value.
 */
export class EcDecoder {
  private rng: number
  private val: number
  private offs: number
  /** The bit buffered between renormalization reads. */
  private leftover: number
  /** Bytes consumed since the last anchored step. */
  private anchorOffs: number
  /** Raw bits consumed from the frame's end so far. */
  private endBits = 0
  /** Renormalizations so far (the tell counts these, not bytes read —
   *  zero-filled reads past the frame end still count their 8 bits). */
  private renorms = 0

  /** After construction: rng > 2^23 (the init renormalization ran). */
  readonly initRng: number
  readonly initVal: number
  /** Bytes the initialization consumed (b0 + renormalization). */
  readonly initBytes: number

  constructor(
    private readonly bytes: Uint8Array,
    /** First byte of the frame (absolute file offset). */
    readonly startByte: number,
    /** End of the frame (exclusive, absolute file offset). */
    readonly endByte: number,
    private readonly packetIndex: number,
  ) {
    this.offs = startByte
    const b0 = this.readByte()
    this.rng = 128
    this.val = 127 - (b0 >> 1)
    this.leftover = b0 & 1
    this.anchorOffs = this.offs
    this.normalize()
    this.initRng = this.rng
    this.initVal = this.val
    this.initBytes = this.offs - startByte
  }

  /** Bytes consumed so far (renormalization only — raw bits are extra). */
  get bytesConsumed(): number {
    return this.offs - this.startByte
  }

  /** The value returned by the last decode (test convenience). */
  lastValue: number | null = null

  /** The range coder's bit usage, whole bits (ec_tell, libopus-exact). */
  get tell(): number {
    // libopus: nbits_total = 9 at init, +8 per renormalization (even
    // zero-filled ones past the frame end), − ilog(rng); raw bits add
    // directly. The init renormalization's 3 shifts are included in
    // `renorms`, giving the encoder-matching 33 before any symbol.
    return 9 + 8 * this.renorms - ecIlog(this.rng) + this.endBits
  }

  /** True when the decoder has read past the end (zero-filled). */
  get hasOverflowed(): boolean {
    return this.offs > this.endByte
  }

  /**
   * ec_tell_frac: the bit usage to 1/8th-bit precision (entcode.c) —
   * the allocation machinery budgets with this. Must match the
   * encoder's exactly.
   */
  get tellFrac(): number {
    const nbits = (9 + 8 * this.renorms + this.endBits) << 3
    let l = ecIlog(this.rng)
    let r = this.rng >>> (l - 16)
    for (let i = 0; i < 3; i++) {
      r = (r * r) >> 15
      const b = r >>> 16
      l = (l << 1) | b
      r >>>= b
    }
    return nbits - l
  }

  private readByte(): number {
    // Past the end: zero, WITHOUT advancing (libopus's ec_read_byte —
    // the anchors and the tell must stay inside the frame).
    if (this.offs >= this.endByte) return 0
    return this.bytes[this.offs++]!
  }

  private normalize(): void {
    while (this.rng <= EC_CODE_BOT) {
      // Multiplication, NOT <<=: shifting 2^23 by 8 as a signed int32
      // yields -2^31 (negative → the loop would never exit).
      this.rng *= 256
      this.renorms++
      const byte = this.readByte()
      const sym = (this.leftover << 7) | (byte >> 1)
      this.leftover = byte & 1
      this.val = ((this.val << 8) + (EC_SYM_MAX - sym)) & 0x7fffffff
    }
  }

  /** fs = ft − min(val/(rng/ft) + 1, ft) — the decoded frequency slot. */
  private decodeSlot(ft: number): number {
    const r = Math.floor(this.rng / ft)
    return ft - Math.min(Math.floor(this.val / r) + 1, ft)
  }

  private update(fl: number, fh: number, ft: number): void {
    const r = Math.floor(this.rng / ft)
    this.val -= r * (ft - fh)
    this.rng = fl > 0 ? r * (fh - fl) : this.rng - r * (ft - fh)
    this.normalize()
  }

  /** The anchor range for the next step (bytes since the last anchor). */
  private anchor(): { bitStart: number; bitEnd: number; renormBytes: number } {
    const start = this.anchorOffs
    // At least one byte — but never past the frame's end (a decoder that
    // has consumed everything anchors degenerately at its last byte).
    const end = Math.max(this.offs, Math.min(start + 1, this.endByte))
    this.anchorOffs = this.offs
    return { bitStart: start * 8, bitEnd: end * 8, renormBytes: this.offs - start }
  }

  /** One context-coded binary decision (ec_dec_bit_logp). */
  *decodeBitLogp(logp: number, context: string): Generator<DecodeStep, 0 | 1> {
    const ft = 1 << logp
    const bit = this.decodeSlot(ft) >= ft - 1 ? 1 : 0
    if (bit === 0) {
      this.update(0, ft - 1, ft)
    } else {
      this.update(ft - 1, ft, ft)
    }
    const anchor = this.anchor()
    yield {
      type: 'celt:ec',
      category: 'celt',
      ...anchor,
      packetIndex: this.packetIndex,
      method: 'bit',
      value: bit,
      context,
      rng: this.rng,
      description: `EC bit (${context}): ${bit} (probability of 1 was 1/2^${logp}), rng → ${this.rng}`,
    }
    this.lastValue = bit
    return bit
  }

  /** One symbol from an icdf table (ec_dec_icdf) — ft = 1<<ftb. */
  *decodeIcdf(icdf: Uint8Array, ftb: number, context: string): Generator<DecodeStep, number> {
    const ft = 1 << ftb
    const fs = this.decodeSlot(ft)
    let symbol = 0
    while (symbol < icdf.length && fs >= ft - icdf[symbol]!) symbol++
    const fl = symbol > 0 ? ft - icdf[symbol - 1]! : 0
    const fh = ft - icdf[symbol]!
    this.update(fl, fh, ft)
    const anchor = this.anchor()
    yield {
      type: 'celt:ec',
      category: 'celt',
      ...anchor,
      packetIndex: this.packetIndex,
      method: 'icdf',
      value: symbol,
      context,
      rng: this.rng,
      description: `EC symbol (${context}): ${symbol} from a ${icdf.length}-symbol icdf table, rng → ${this.rng}`,
    }
    this.lastValue = symbol
    return symbol
  }

  /** One of ft equiprobable values (ec_dec_uint). */
  *decodeUint(ft: number, context: string): Generator<DecodeStep, number> {
    let value: number
    if (ft <= 1) {
      value = 0
    } else {
      const ftb = ecIlog(ft - 1)
      if (ftb <= 8) {
        value = this.decodeSlot(ft)
        this.update(value, value + 1, ft)
      } else {
        const shift = ftb - 8
        const top = this.decodeSlot(((ft - 1) >> shift) + 1)
        this.update(top, top + 1, ((ft - 1) >> shift) + 1)
        value = (top << shift) + (yield* this.decodeBits(shift, context))
      }
    }
    const anchor = this.anchor()
    yield {
      type: 'celt:ec',
      category: 'celt',
      ...anchor,
      packetIndex: this.packetIndex,
      method: 'uint',
      value,
      context,
      rng: this.rng,
      description: `EC uint (${context}): ${value} of ${ft}, rng → ${this.rng}`,
    }
    this.lastValue = value
    return value
  }

  /**
   * Raw bits, packed from the END of the frame backwards, LSB-first
   * within each byte (ec_dec_bits). May overlap the range coder's tail.
   */
  *decodeBits(bits: number, context: string): Generator<DecodeStep, number> {
    let value = 0
    for (let i = 0; i < bits; i++) {
      const bitIndex = this.endBits + i
      const byte = this.endByte - 1 - (bitIndex >> 3)
      const bit = byte >= this.startByte ? (this.bytes[byte]! >> (bitIndex & 7)) & 1 : 0
      value |= bit << i
    }
    this.endBits += bits
    // Anchor: the bytes these bits live in.
    const from = this.endByte - Math.ceil(this.endBits / 8)
    const to = this.endByte - Math.floor((this.endBits - bits) / 8)
    yield {
      type: 'celt:ec',
      category: 'celt',
      bitStart: from * 8,
      bitEnd: Math.max(to, from + 1) * 8,
      packetIndex: this.packetIndex,
      method: 'raw-bits',
      value,
      context,
      rng: this.rng,
      description: `EC raw bits (${context}): ${bits} bits → ${value}, packed from the frame's end`,
    }
    this.lastValue = value
    return value
  }

  /**
   * ec_decode_bin(dec, 15): the raw slot value in [0, 32768) WITHOUT
   * updating — laplace.c computes its own (fl, fs) and finishes with
   * updateBin15. Matches libopus's ec_decode_bin / ec_dec_update pair.
   */
  decodeBin15(): number {
    return 32768 - Math.min(Math.floor(this.val / (this.rng >>> 15)) + 1, 32768)
  }

  updateBin15(fl: number, fh: number): void {
    this.update(fl, fh, 32768)
  }

  /** The initialization step (b0 + the renormalization's 3-ish bytes). */
  *initStep(): Generator<DecodeStep, void> {
    yield {
      type: 'celt:ec-init',
      category: 'celt',
      bitStart: this.startByte * 8,
      bitEnd: this.offs * 8,
      packetIndex: this.packetIndex,
      rng: this.initRng,
      bytesConsumed: this.initBytes,
      description: `Range coder init: rng = 2^7, val = 127 − (first byte >> 1), then renormalize — ${this.initBytes} bytes read, rng → ${this.initRng}`,
    }
  }
}
