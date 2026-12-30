/**
 * AV1's multi-symbol arithmetic decoder (the range decoder from the
 * AV1 spec / libaom's aom_dsp/entdec.c) and the adaptive CDF update.
 *
 * CDFs are stored in libaom's ICDF representation: entry i is
 * 32768 − cumulative probability, the final entry is zero, and one
 * extra slot holds the adaptation count. The selected symbol's
 * probability is derived from adjacent entries for the step log; the
 * full CDF row is only replayed on demand for the EC view.
 */
const CDF_PROB_TOP = 32768
const EC_MIN_PROB = 4
const OD_EC_LOTS_OF_BITS = 0x4000

export class Av1ArithmeticDecoder {
  private readonly bytes: Uint8Array
  private readonly bufStart: number
  private readonly end: number
  private bptr: number
  private dif = 0
  private rng = 0x8000
  private cnt = -15
  private tellOffs = 10 - (32 - 8)
  /** The selected sub-interval of the most recent symbol, in the
   *  pre-normalization range units (low inclusive, high exclusive). */
  private lastInterval = { low: 0, high: 0 }

  constructor(bytes: Uint8Array, start: number, end: number) {
    this.bytes = bytes
    this.bufStart = start
    this.end = end
    this.bptr = start
    this.dif = (1 << 31) - 1
    this.refill()
  }

  private refill(): void {
    let dif = this.dif
    let cnt = this.cnt
    let bptr = this.bptr
    let s = 8 - cnt
    for (; s >= 0 && bptr < this.end; s -= 8, bptr++) {
      dif = (dif ^ ((this.bytes[bptr]! << s) >>> 0)) >>> 0
      cnt += 8
    }
    if (bptr >= this.end) {
      this.tellOffs += OD_EC_LOTS_OF_BITS - cnt
      cnt = OD_EC_LOTS_OF_BITS
    }
    this.dif = dif >>> 0
    this.cnt = cnt
    this.bptr = bptr
  }

  private normalize(dif: number, rng: number): void {
    const ilog = 32 - Math.clz32(rng)
    const d = 16 - ilog
    this.cnt -= d
    this.dif = (((dif + 1) << d) - 1) >>> 0
    this.rng = (rng << d) & 0xffff
    if (this.cnt < 0) this.refill()
  }

  /** Decode one symbol from an ICDF row of `nsyms` symbols (the row
   *  has nsyms+1 entries; the last is the adaptation count). */
  decodeCdf(cdf: Uint16Array, nsyms: number): number {
    const dif = this.dif
    const r = this.rng
    const c = dif >>> 16
    const n = nsyms - 1
    let v = r
    let ret = -1
    do {
      const u = v
      ret++
      v = ((r >> 8) * (cdf[ret]! >> 6) >> 1) + EC_MIN_PROB * (n - ret)
      if (c >= v) {
        this.lastInterval = { low: v, high: u }
        this.normalize((dif - v * 0x10000) >>> 0, u - v)
        return ret
      }
    } while (ret < n)
    // The final ICDF entry is zero, so the loop must exit above.
    throw new Error('AV1 arithmetic decoder ran past the CDF')
  }

  /** Decode one binary symbol with a Q15 probability of 1. */
  decodeBoolQ15(f: number): number {
    const dif = this.dif
    const r = this.rng
    let v = ((r >> 8) * (f >> 6) >> 1) + EC_MIN_PROB
    const vw = v * 0x10000
    let rNew = v
    let bit = 1
    let nextDif = dif
    if (dif >= vw) {
      rNew = r - v
      nextDif = (dif - vw) >>> 0
      bit = 0
    }
    this.lastInterval = bit === 0 ? { low: v, high: r } : { low: 0, high: v }
    this.normalize(nextDif, rNew)
    return bit
  }

  /** L(n): an arithmetic-coded literal, MSB first. */
  decodeLiteral(bits: number): number {
    let value = 0
    for (let i = bits - 1; i >= 0; i--) value |= this.decodeBoolQ15(16384) << i
    return value >>> 0
  }

  /** Bytes read into the window so far (for honest bit anchors). */
  get bytesRead(): number {
    return Math.max(0, Math.min(this.bptr, this.end) - this.bufStart)
  }

  get range(): number {
    return this.rng
  }

  /** The arithmetic offset window (libaom's `dif`). */
  get offset(): number {
    return this.dif
  }

  /** Bits remaining in the current window (libaom's `cnt`). */
  get count(): number {
    return this.cnt
  }

  /** The selected sub-interval of the most recent symbol. */
  get symbolInterval(): { low: number; high: number } {
    return this.lastInterval
  }

  /** Bits used by the decoded symbols so far (libaom's od_ec_dec_tell). */
  tell(): number {
    return (this.bptr - this.bufStart) * 8 - this.cnt + this.tellOffs
  }

  /** Bits used, scaled by 8 (libaom's od_ec_dec_tell_frac). */
  tellFrac(): number {
    let nbits = this.tell() << 3
    let rng = this.rng
    let l = 0
    for (let i = 3; i-- > 0;) {
      rng = Math.floor(rng * rng / 32768)
      const b = rng >>> 16
      l = (l << 1) | b
      rng = Math.floor(rng / 2 ** b)
    }
    return nbits - l
  }
}

/** The adaptive CDF update (libaom update_cdf, ICDF representation). */
export function av1UpdateCdf(cdf: Uint16Array, value: number, nsyms: number): void {
  const count = cdf[nsyms]!
  const rate = 4 + (count >> 4) + (nsyms > 3 ? 1 : 0)
  for (let i = 0; i < nsyms - 1; i++) {
    if (i < value) cdf[i] = cdf[i]! + ((CDF_PROB_TOP - cdf[i]!) >> rate)
    else cdf[i] = cdf[i]! - (cdf[i]! >> rate)
  }
  cdf[nsyms] = count + (count < 32 ? 1 : 0)
}

/** The probability of a decoded symbol in Q15, from the ICDF row. */
export function av1SymbolProbability(cdf: Uint16Array, value: number): number {
  const upper = value > 0 ? cdf[value - 1]! : CDF_PROB_TOP
  return upper - cdf[value]!
}

/** Deep-clone a CDF row (the state must not alias the live array). */
export function cloneCdf(cdf: Uint16Array): Uint16Array {
  return new Uint16Array(cdf)
}