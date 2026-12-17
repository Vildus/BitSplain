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
import type { DecodeStep, EcMeaning, EcMeaningSpec } from '../steps'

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
/** ec_tell_frac's correction thresholds (entcode.c). */
const TELL_FRAC_CORRECTION = [35733, 38967, 42495, 46340, 50535, 55109, 60097, 65535]

export class EcDecoder {
  /** The current range (ec_dec's rng) — the folding seed after a frame. */
  rng: number
  private val: number
  private offs: number
  /** The bit buffered between renormalization reads. */
  private leftover: number
  /** Bytes consumed since the last anchored step. */
  private anchorOffs: number
  /** Raw bits consumed from the frame's end so far. */
  private endBits = 0
  /** The silence-path tell bias (nbits_total's "pretend read" bump). */
  private tellBias = 0
  /** Renormalizations so far (the tell counts these, not bytes read —
   *  zero-filled reads past the frame end still count their 8 bits). */
  private renorms = 0

  /** Shrink the readable end (opus_decoder.c's redundancy trimming:
   *  dec.storage -= redundancy_bytes — the redundant frame's bytes at
   *  the packet's end leave the main decoder's budget). */
  shrinkEnd(newEnd: number): void {
    this.endByte = newEnd
  }

  /** After construction: rng > 2^23 (the init renormalization ran). */
  readonly initRng: number
  readonly initVal: number
  /** Bytes the initialization consumed (b0 + renormalization). */
  readonly initBytes: number

  constructor(
    private readonly bytes: Uint8Array,
    /** First byte of the frame (absolute file offset). */
    readonly startByte: number,
    /** End of the frame (exclusive, absolute file offset) — shrunk by
     *  in-band redundancy (dec.storage -= redundancy_bytes). */
    public endByte: number,
    readonly packetIndex: number,
    /** Which decoder these steps belong to — the CELT or SILK flavor
     *  of the same range coder (RFC 6716 shares it between them). */
    readonly flavor: 'celt' | 'silk' = 'celt',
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

  /** The step type/category this decoder's steps carry. */
  private get stepType(): 'celt:ec' | 'silk:ec' {
    return this.flavor === 'silk' ? 'silk:ec' : 'celt:ec'
  }

  /** The range coder's bit usage, whole bits (ec_tell, libopus-exact). */
  get tell(): number {
    // libopus: nbits_total = 9 at init, +8 per renormalization (even
    // zero-filled ones past the frame end), − ilog(rng); raw bits add
    // directly. The init renormalization's 3 shifts are included in
    // `renorms`, giving the encoder-matching 33 before any symbol.
    return 9 + 8 * this.renorms - ecIlog(this.rng) + this.endBits + this.tellBias
  }

  /** The approximate absolute bit position of the decoder in the file —
   *  for anchoring the band/synthesis steps (the tell's +9 base and the
   *  raw-bits offset are constant enough for visualization). */
  bitPos(): number {
    return this.startByte * 8 + this.tell
  }

  /** True when the decoder has read past the end (zero-filled). */
  get hasOverflowed(): boolean {
    return this.offs > this.endByte
  }

  /**
   * ec_tell_frac: the bit usage to 1/8th-bit precision (entcode.c's
   * active `#if 1` variant — the linear approximation with the
   * correction lookup). The allocation machinery budgets with this.
   */
  get tellFrac(): number {
    const nbits = (9 + 8 * this.renorms + this.endBits) << 3
    const l = ecIlog(this.rng)
    const r = this.rng >>> (l - 16)
    let b = (r >> 12) - 8
    b += r > TELL_FRAC_CORRECTION[b] ? 1 : 0
    return nbits - ((l << 3) + b) + this.tellBias * 8
  }

  /**
   * The silence path's "pretend we've read all the remaining bits":
   * biases the tell to the frame's full size (libopus bumps
   * nbits_total), so every budget guard below fails exactly like
   * the C decoder's. Range reads still advance the rng — the
   * encoder left the matching state behind.
   */
  drain(): void {
    this.tellBias = (this.endByte - this.startByte) * 8 - this.tell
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

  /** The anchor range for an externally emitted step (laplace). */
  anchorForStep(): { bitStart: number; bitEnd: number; renormBytes: number } {
    return this.anchor()
  }

  /** The anchor range for the next step (bytes since the last anchor).
   *  A range-coder read that triggered no renormalization consumed
   *  nothing from the byte stream — such steps highlight no bits. */
  private anchor(): { bitStart: number; bitEnd: number; renormBytes: number } {
    const start = this.anchorOffs
    const renorm = this.offs - start
    this.anchorOffs = this.offs
    if (renorm === 0) return { bitStart: start * 8, bitEnd: start * 8, renormBytes: 0 }
    // Never past the frame's end (a decoder that has consumed everything
    // anchors degenerately at its last byte).
    const end = Math.min(this.offs, this.endByte)
    return { bitStart: start * 8, bitEnd: end * 8, renormBytes: renorm }
  }

  /** One context-coded binary decision (ec_dec_bit_logp). */
  *decodeBitLogp(logp: number, context: string, spec?: EcMeaningSpec): Generator<DecodeStep, 0 | 1> {
    const ft = 1 << logp
    const bit = this.decodeSlot(ft) >= ft - 1 ? 1 : 0
    if (bit === 0) {
      this.update(0, ft - 1, ft)
    } else {
      this.update(ft - 1, ft, ft)
    }
    const anchor = this.anchor()
    const slot = this.decodeSlot(ft)
    const meaning: EcMeaning | undefined = spec
      ? { label: spec.bits?.[bit] ?? (bit ? 'yes' : 'no'), destination: spec.destination }
      : undefined
    yield {
      type: this.stepType,
      category: this.flavor,
      ...anchor,
      packetIndex: this.packetIndex,
      method: 'bit',
      value: bit,
      context,
      rng: this.rng,
      fl: bit === 0 ? 0 : ft - 1,
      fh: bit === 0 ? ft - 1 : ft,
      ft,
      slot,
      logp,
      meaning,
      description: `${context}: ${meaning ? meaning.label : bit} — the window landed ${bit === 0 ? 'below' : 'at'} the P(1) = 1/${ft} cutoff`,
    }
    this.lastValue = bit
    return bit
  }

  /** One symbol from an icdf table (ec_dec_icdf) — ft = 1<<ftb. */
  *decodeIcdf(
    icdf: Uint8Array,
    ftb: number,
    context: string,
    spec?: EcMeaningSpec,
  ): Generator<DecodeStep, number> {
    const ft = 1 << ftb
    const fs = this.decodeSlot(ft)
    let symbol = 0
    while (symbol < icdf.length && fs >= ft - icdf[symbol]!) symbol++
    const fl = symbol > 0 ? ft - icdf[symbol - 1]! : 0
    const fh = ft - icdf[symbol]!
    this.update(fl, fh, ft)
    const anchor = this.anchor()
    const meaning: EcMeaning | undefined = spec
      ? {
          label: spec.alphabet?.[symbol] ?? spec.valueLabel ?? `symbol ${symbol}`,
          destination: spec.destination,
          alphabet: spec.alphabet,
        }
      : undefined
    yield {
      type: this.stepType,
      category: this.flavor,
      ...anchor,
      packetIndex: this.packetIndex,
      method: 'icdf',
      value: symbol,
      context,
      rng: this.rng,
      fl,
      fh,
      ft,
      slot: fs,
      meaning,
      description: `${context}: ${meaning ? meaning.label : `symbol ${symbol} of ${icdf.length}`} — the window landed in its interval [${fl}, ${fh}) of ${ft}`,
    }
    this.lastValue = symbol
    return symbol
  }

  /**
   * A raw ec_decode/ec_dec_update pair (compute_theta's step and
   * triangular pdfs): the slot is peeked first, the update interval
   * is derived from it, then the range is narrowed.
   */
  *decodeRaw<T>(
    ft: number,
    context: string,
    derive: (slot: number) => { fl: number; fh: number; value: T },
    spec?: EcMeaningSpec,
  ): Generator<DecodeStep, T> {
    const slot = this.decodeSlot(ft)
    const { fl, fh, value } = derive(slot)
    this.update(fl, fh, ft)
    const anchor = this.anchor()
    const meaning: EcMeaning | undefined = spec
      ? { label: spec.valueLabel ?? String(value), destination: spec.destination }
      : undefined
    yield {
      type: this.stepType,
      category: this.flavor,
      ...anchor,
      packetIndex: this.packetIndex,
      method: 'range',
      value: value as number,
      context,
      rng: this.rng,
      fl,
      fh,
      ft,
      slot,
      meaning,
      description: `${context}: ${value}${meaning ? ` — ${meaning.label}` : ''} (the window landed at slot ${slot}, narrowing to [${fl}, ${fh}) of ${ft})`,
    }
    this.lastValue = value as number
    return value
  }

  /** One of ft equiprobable values (ec_dec_uint). */
  *decodeUint(ft: number, context: string, spec?: EcMeaningSpec): Generator<DecodeStep, number> {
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
        const top = this.decodeSlot((ft - 1 >>> shift) + 1)
        this.update(top, top + 1, (ft - 1 >>> shift) + 1)
        // Multiplication, not <<: top·2^shift exceeds 2^31 for the
        // largest PVQ codeword counts. The LOW bits come from the
        // frame-end raw-bits region (libopus's ec_dec_uint split).
        value =
          top * (1 << shift) +
          (yield* this.decodeBits(shift, context, {
            valueLabel: `the LOW ${shift} bits of the value (ec_dec_uint\'s split — the top was range-coded)`,
            destination: spec?.destination,
          }))
      }
    }
    const anchor = this.anchor()
    const meaning: EcMeaning | undefined = spec
      ? { label: spec.valueLabel ?? String(value), destination: spec.destination }
      : undefined
    yield {
      type: this.stepType,
      category: this.flavor,
      ...anchor,
      packetIndex: this.packetIndex,
      method: 'uint',
      value,
      context,
      rng: this.rng,
      meaning,
      ...(ft > 1
        ? (() => {
            const ftb2 = ecIlog(ft - 1)
            if (ftb2 <= 8) return { fl: value, fh: value + 1, ft, slot: value }
            const shift2 = ftb2 - 8
            const topFt = (ft - 1 >>> shift2) + 1
            return { fl: value >>> shift2, fh: (value >>> shift2) + 1, ft: topFt, slot: value >>> shift2 }
          })()
        : {}),
      description: `${context}: ${value}${meaning ? ` — ${meaning.label}` : ` of ${ft} equiprobable`}`,
    }
    this.lastValue = value
    return value
  }

  /**
   * Raw bits, packed from the END of the frame backwards, LSB-first
   * within each byte (ec_dec_bits). May overlap the range coder's tail.
   */
  *decodeBits(bits: number, context: string, spec?: EcMeaningSpec): Generator<DecodeStep, number> {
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
    const meaning: EcMeaning | undefined = spec
      ? { label: spec.valueLabel ?? String(value), destination: spec.destination }
      : undefined
    yield {
      type: this.stepType,
      category: this.flavor,
      bitStart: from * 8,
      bitEnd: Math.max(to, from + 1) * 8,
      packetIndex: this.packetIndex,
      method: 'raw-bits',
      value,
      context,
      rng: this.rng,
      meaning,
      description: `${context}: ${bits} raw bits → ${value}${meaning ? ` — ${meaning.label}` : ', packed from the frame\'s end'}`,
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
      type: this.flavor === 'silk' ? 'silk:ec-init' : 'celt:ec-init',
      category: this.flavor,
      bitStart: this.startByte * 8,
      bitEnd: this.offs * 8,
      packetIndex: this.packetIndex,
      rng: this.initRng,
      bytesConsumed: this.initBytes,
      description: `Range coder init: rng = 2^7, val = 127 − (first byte >> 1), then renormalize — ${this.initBytes} bytes read, rng → ${this.initRng}`,
    }
  }
}
