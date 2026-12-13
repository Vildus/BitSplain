/**
 * The Opus range ENCODER (RFC 6716 §5.1) — the test oracle for the
 * decoder (round-trips, like the GIF writer). Ported faithfully from
 * libopus entenc.c. Not used in production code paths.
 *
 * Range-coded bytes are written from the START of the buffer; raw bits
 * accumulate in a window and are flushed to the END at done() time. The
 * finalization picks an end value inside [val, val+rng) whose trailing
 * bits are free, so the last partial raw-bits byte can be ORed into the
 * buffer without corrupting the range coder data.
 */
import { ecIlog } from './ec'

const EC_CODE_TOP = 0x80000000 // 2^31 as a NUMBER — `1 << 31` would be the negative int32!
const EC_CODE_SHIFT = 23
const EC_CODE_BOT = 1 << 23
const EC_SYM_MAX = 0xff
const EC_WINDOW_SIZE = 32

export class EcEncoder {
  private rng = EC_CODE_TOP
  private val = 0
  private rem: number = -1
  private ext = 0
  /** libopus-exact: EC_CODE_BITS+1 = 33, so tell(init) = 33 − ilog(2^31) = 1. */
  private nBitsTotal = 33
  /** Range bytes written from the start. */
  private offs = 0
  /** Raw-bit bytes flushed to the end. */
  private endOffs = 0
  private endWindow = 0
  private nendBits = 0
  private error = false

  constructor(private readonly buf: Uint8Array) {}

  /** The bit usage (ec_tell) — must match the decoder's exactly. */
  get tell(): number {
    return this.nBitsTotal - ecIlog(this.rng)
  }

  /** The minimum frame size: range bytes + raw-bit bytes. */
  get minFrameBytes(): number {
    return this.offs + this.endOffs + (this.nendBits % 8 > 0 ? 1 : 0)
  }

  private writeByte(value: number): void {
    if (this.offs + this.endOffs >= this.buf.length) {
      this.error = true
      return
    }
    this.buf[this.offs++] = value
  }

  private writeByteAtEnd(value: number): void {
    if (this.offs + this.endOffs >= this.buf.length) {
      this.error = true
      return
    }
    this.buf[this.buf.length - ++this.endOffs] = value
  }

  /** Carry propagation + output buffering (ec_enc_carry_out). */
  private carryOut(c: number): void {
    if (c !== EC_SYM_MAX) {
      const carry = c >> 8
      if (this.rem >= 0) this.writeByte(this.rem + carry)
      if (this.ext > 0) {
        const sym = (EC_SYM_MAX + carry) & EC_SYM_MAX
        do {
          this.writeByte(sym)
        } while (--this.ext > 0)
      }
      this.rem = c & EC_SYM_MAX
    } else {
      this.ext++
    }
  }

  private normalize(): void {
    while (this.rng <= EC_CODE_BOT) {
      this.carryOut(this.val >>> EC_CODE_SHIFT)
      this.val = (this.val << 8) & (EC_CODE_TOP - 1)
      // Multiplication, NOT <<=: a signed int32 shift of ~2^23 wraps
      // negative and the loop would never exit.
      this.rng *= 256
      this.nBitsTotal += 8
    }
  }

  /** Encode symbol k with (fl, fh, ft) (ec_encode). */
  encode(fl: number, fh: number, ft: number): void {
    const r = Math.floor(this.rng / ft)
    if (fl > 0) {
      this.val = this.val + this.rng - r * (ft - fl)
      this.rng = r * (fh - fl)
    } else {
      this.rng = this.rng - r * (ft - fh)
    }
    this.normalize()
  }

  /** Encode a binary symbol (ec_enc_bit_logp). */
  encodeBitLogp(bit: 0 | 1, logp: number): void {
    const ft = 1 << logp
    if (bit === 0) this.encode(0, ft - 1, ft)
    else this.encode(ft - 1, ft, ft)
  }

  /** Encode a symbol by icdf table (ec_enc_icdf). */
  encodeIcdf(symbol: number, icdf: Uint8Array, ftb: number): void {
    const r = this.rng >>> ftb
    if (symbol > 0) {
      this.val = this.val + this.rng - r * icdf[symbol - 1]!
      this.rng = r * (icdf[symbol - 1]! - icdf[symbol]!)
    } else {
      this.rng = this.rng - r * icdf[symbol]!
    }
    this.normalize()
  }

  /** Encode one of ft equiprobable values (ec_enc_uint). */
  encodeUint(value: number, ft: number): void {
    if (ft <= 1) return
    const ftb = ecIlog(ft - 1)
    if (ftb > 8) {
      const shift = ftb - 8
      const top = value >>> shift
      this.encode(top, top + 1, ((ft - 1) >> shift) + 1)
      this.encodeBits(value & ((1 << shift) - 1), shift)
    } else {
      this.encode(value, value + 1, ft)
    }
  }

  /** Raw bits into the end window (ec_enc_bits) — flushed at done(). */
  encodeBits(value: number, bits: number): void {
    let window = this.endWindow
    let used = this.nendBits
    if (used + bits > EC_WINDOW_SIZE) {
      do {
        this.writeByteAtEnd(window & EC_SYM_MAX)
        window >>>= 8
        used -= 8
      } while (used >= 8)
    }
    window |= value << used
    used += bits
    this.endWindow = window
    this.nendBits = used
    this.nBitsTotal += bits
  }

  /** Finalize (ec_enc_done) — flush the end value, the carry buffer,
   *  and the raw-bits window; clear the space between. All arithmetic
   *  unsigned-safe (JS bitwise ops are int32 — `& ~msk` on values near
   *  2^31 would wrap negative). */
  done(): void {
    // The minimum bits that ensure correct decoding regardless of what
    // follows: an end value whose low bits are free.
    let l = 32 - ecIlog(this.rng)
    let pow2 = 2 ** (31 - l) // msk + 1; msk = pow2 − 1 (contiguous low bits)
    let end = Math.floor((this.val + pow2 - 1) / pow2) * pow2 // (val+msk) & ~msk
    if (end + pow2 - 1 >= this.val + this.rng) {
      // (end | msk) >= val + rng — the rounded value busts the range.
      l++
      pow2 /= 2
      end = Math.floor((this.val + pow2 - 1) / pow2) * pow2
    }
    while (l > 0) {
      this.carryOut(Math.floor(end / 2 ** 23))
      end = (end * 256) & (EC_CODE_TOP - 1)
      l -= 8
    }
    // Flush the carry buffer.
    if (this.rem >= 0 || this.ext > 0) this.carryOut(0)
    // Flush the raw-bits window's whole bytes to the end.
    let window = this.endWindow
    let used = this.nendBits
    while (used >= 8) {
      this.writeByteAtEnd(window & EC_SYM_MAX)
      window >>>= 8
      used -= 8
    }
    // Clear the space between the range data and the raw bits; OR the
    // remaining partial raw-bits byte into the byte before them.
    if (!this.error) {
      this.buf.fill(0, this.offs, this.buf.length - this.endOffs)
      if (used > 0) {
        if (this.endOffs >= this.buf.length) {
          this.error = true
        } else {
          l = -l
          // Don't add too many extra bits to the last byte if we busted —
          // the range coder data matters more.
          if (this.offs + this.endOffs >= this.buf.length && l < used) {
            window &= (1 << l) - 1
            this.error = true
          }
          this.buf[this.buf.length - this.endOffs - 1]! |= window & EC_SYM_MAX
        }
      }
    }
  }
}
