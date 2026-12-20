/**
 * The CABAC arithmetic decoding engine (§9.3.3.2) — the spec's
 * formulation: codIRange / codIOffset (9-bit) over the RBSP's
 * MSB-first bit stream, with the while-loop renormalization (each
 * doubling consumes exactly one bit). Verified bin-for-bin against
 * JM 19.0's window formulation (the dev-time mirror harness; the
 * fixture is pinned in tests/unit/avc-cabac.spec.ts).
 *
 * The state-63 edge: RANGE_TAB_LPS[63] is {2,2,2,2} (the absorbing
 * state) — the while-loop renorm (the spec's) shifts rLPS=2 up by 7;
 * JM's table-driven shortcut uses 6. The spec form is implemented
 * (ffmpeg follows it); the divergence only matters after an LPS at
 * state 63, which requires 62 consecutive MPS transitions first.
 */
import type { MsbBitReader } from '../msb-bit-reader'
import { RANGE_TAB_LPS, TRANS_IDX_LPS, TRANS_IDX_MPS } from './cabac-tables'

/** One adaptive binary context (§9.3.1): the 6-bit probability state
 *  and the most probable symbol it currently favors. */
export interface CabacContext {
  state: number
  valMps: 0 | 1
}

/** One decoded bin's engine trace — the EC view's payload (the
 *  interval arithmetic, renormalization bits). Kept per-bin by the
 *  caller when a step wants it (VP8's bool-record treatment). */
export interface CabacBinRecord {
  kind: 'decision' | 'bypass' | 'terminate'
  bin: 0 | 1
  /** The context's state before the bin (decisions only). */
  stateBefore: number
  valMps: 0 | 1
  /** codIRange / codIOffset before the bin. */
  rangeBefore: number
  offsetBefore: number
  /** The LPS sub-interval (decisions only). */
  rLps: number
  /** How many renormalization bits this bin consumed. */
  renormBits: number
}

/** The arithmetic decoding engine. The caller owns the bit reader
 *  (over the RBSP copy, emulation-prevention already removed) and
 *  the contexts; the engine owns codIRange/codIOffset. */
export class CabacDecoder {
  /** 9-bit: the current interval's size, always in [256, 510] after
   *  each bin (the renormalization invariant). */
  codIRange: number
  /** 9-bit: the position inside [0, codIRange). */
  codIOffset: number

  constructor(private readonly r: MsbBitReader) {
    this.codIRange = 510
    // §9.3.1.2: read 9 bits (the stop bit's prefix).
    this.codIOffset = this.r.readBits(9)
  }

  /** DecodeDecision (§9.3.3.2.1): the context-adaptive bin. */
  decodeDecision(ctx: CabacContext, record?: CabacBinRecord): 0 | 1 {
    const rangeBefore = this.codIRange
    const offsetBefore = this.codIOffset
    const qCodIRangeIdx = (this.codIRange >> 6) & 3
    const rLPS = RANGE_TAB_LPS[ctx.state]![qCodIRangeIdx]!
    this.codIRange -= rLPS
    let bin: 0 | 1
    const stateBefore = ctx.state
    const valMps = ctx.valMps
    if (this.codIOffset >= this.codIRange) {
      // The LPS: the upper sub-interval.
      bin = (1 - ctx.valMps) as 0 | 1
      this.codIOffset -= this.codIRange
      this.codIRange = rLPS
      if (ctx.state === 0) ctx.valMps = (1 - ctx.valMps) as 0 | 1
      ctx.state = TRANS_IDX_LPS[ctx.state]!
    } else {
      // The MPS: the lower sub-interval.
      bin = ctx.valMps
      ctx.state = TRANS_IDX_MPS[ctx.state]!
    }
    const renormBits = this.renormD()
    if (record) {
      record.kind = 'decision'
      record.bin = bin
      record.stateBefore = stateBefore
      record.valMps = valMps
      record.rangeBefore = rangeBefore
      record.offsetBefore = offsetBefore
      record.rLps = rLPS
      record.renormBits = renormBits
    }
    return bin
  }

  /** DecodeBypass (§9.3.3.2.3): the equal-probability bin. */
  decodeBypass(record?: CabacBinRecord): 0 | 1 {
    const rangeBefore = this.codIRange
    const offsetBefore = this.codIOffset
    this.codIOffset = this.codIOffset * 2 + this.r.readBit()
    let bin: 0 | 1
    if (this.codIOffset >= this.codIRange) {
      bin = 1
      this.codIOffset -= this.codIRange
    } else {
      bin = 0
    }
    if (record) {
      record.kind = 'bypass'
      record.bin = bin
      record.stateBefore = -1
      record.valMps = 0
      record.rangeBefore = rangeBefore
      record.offsetBefore = offsetBefore
      record.rLps = 0
      record.renormBits = 1
    }
    return bin
  }

  /** DecodeTerminate (§9.3.3.2.4): the end_of_slice_flag bin — 1
   *  ends the slice (no renormalization, no bits consumed). */
  decodeTerminate(record?: CabacBinRecord): 0 | 1 {
    const rangeBefore = this.codIRange
    const offsetBefore = this.codIOffset
    this.codIRange -= 2
    if (this.codIOffset >= this.codIRange) {
      if (record) {
        record.kind = 'terminate'
        record.bin = 1
        record.stateBefore = -1
        record.valMps = 0
        record.rangeBefore = rangeBefore
        record.offsetBefore = offsetBefore
        record.rLps = 2
        record.renormBits = 0
      }
      return 1
    }
    let renormBits = 0
    if (this.codIRange < 256) {
      this.codIRange <<= 1
      this.codIOffset = this.codIOffset * 2 + this.r.readBit()
      renormBits = 1
    }
    if (record) {
      record.kind = 'terminate'
      record.bin = 0
      record.stateBefore = -1
      record.valMps = 0
      record.rangeBefore = rangeBefore
      record.offsetBefore = offsetBefore
      record.rLps = 2
      record.renormBits = renormBits
    }
    return 0
  }

  /** RenormD (§9.3.3.2.3): double the interval until it is a full
   *  9-bit range again; every doubling consumes one bit. Returns the
   *  number of shifts. */
  private renormD(): number {
    let shifts = 0
    while (this.codIRange < 256) {
      this.codIRange <<= 1
      this.codIOffset = this.codIOffset * 2 + this.r.readBit()
      shifts++
    }
    return shifts
  }
}
