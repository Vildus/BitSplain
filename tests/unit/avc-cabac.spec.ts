/**
 * The CABAC arithmetic engine (§9.3.3.2): verified bin-for-bin against
 * JM 19.0 — the dev-time mirror harness (a line-by-line Python port
 * of JM's ldecod/src/biaridecod.c window formulation) drove the same
 * deterministic LCG byte stream and context schedule; the resulting
 * 200-bin sequence + engine state is pinned here. The mirror and this
 * engine implement the spec in two different formulations (JM's
 * Dvalue/DbitsLeft lookahead window vs the spec's codIRange/codIOffset
 * with the while-loop renormalization), so agreement is a real
 * cross-check. The end-to-end oracle (ffmpeg's full decode of the
 * corpus's high-cabac fixture) lands with the slice-data walk.
 */
import { describe, expect, it } from 'vitest'

import { CabacDecoder, type CabacContext } from '@/lib/avc/cabac'
import { RANGE_TAB_LPS, TRANS_IDX_LPS, TRANS_IDX_MPS } from '@/lib/avc/cabac-tables'
import { MsbBitReader } from '@/lib/msb-bit-reader'

/** The mirror harness's exact LCG (C's rand-style, unsigned 32-bit). */
function lcg() {
  let seed = 12345
  return (): number => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
    return (seed >>> 16) & 0x7fff
  }
}

/** The JM mirror's fixture: 200 mixed decision/bypass bins over the
 * LCG stream, then a terminate (range 488 after the bins, 486 after
 * the terminating bin's −2). NOTE: the mirror parses its tables from
 * JM's header — its first draft hand-typed them and got row 62 of
 * Table 9-44 wrong (the exact BETA-table mistake AGENTS.md records),
 * which this cross-check caught at bin 63 of all places. */
const EXPECTED_BINS =
  '11011111101001001111111110111010111111111110010000000000110001111010110100000000000000010100000110010000101100100110101011000000100010000101001110110110000000000000000000000001000011100100111100000100'
const EXPECTED_RANGE_AFTER_BINS = 488
const EXPECTED_RANGE_AFTER_TERMINATE = 486

describe('the CABAC engine tables (generated from JM)', () => {
  it('the spec spot-rows hold', () => {
    // Table 9-44's first and last rows, and monotonicity down the
    // states (the generator asserts these too — the test pins them
    // against drift).
    expect(RANGE_TAB_LPS[0]).toEqual([128, 176, 208, 240])
    expect(RANGE_TAB_LPS[63]).toEqual([2, 2, 2, 2])
    for (let col = 0; col < 4; col++) {
      for (let i = 0; i < 63; i++) {
        expect(RANGE_TAB_LPS[i]![col]).toBeGreaterThanOrEqual(RANGE_TAB_LPS[i + 1]![col])
      }
    }
    // Tables 9-45a/b.
    expect(TRANS_IDX_MPS.slice(0, 62)).toEqual(Array.from({ length: 62 }, (_, i) => i + 1))
    expect(TRANS_IDX_MPS[62]).toBe(62)
    expect(TRANS_IDX_LPS[0]).toBe(0)
    expect(TRANS_IDX_LPS[62]).toBe(38)
    expect(TRANS_IDX_LPS[63]).toBe(63)
  })
})

describe('the CABAC arithmetic engine (§9.3.3.2)', () => {
  it('matches JM bin-for-bin on the pinned fixture', () => {
    const rnd = lcg()
    const buf = new Uint8Array(4096)
    for (let i = 0; i < 4096; i++) buf[i] = (rnd() >> 7) & 0xff

    const reader = new MsbBitReader(buf, 0, buf.length)
    const dec = new CabacDecoder(reader)
    const ctx: CabacContext = { state: 0, valMps: 0 }
    const bins: string[] = []
    let mode = 0
    for (let i = 0; i < 200; i++) {
      if (mode === 0) {
        bins.push(String(dec.decodeDecision(ctx)))
        if (ctx.state === 63 || (rnd() & 15) === 0) mode = 1
      } else {
        bins.push(String(dec.decodeBypass()))
        if ((rnd() & 7) === 0) mode = 0
      }
      if ((rnd() & 31) === 0) {
        ctx.state = rnd() % 64
        ctx.valMps = (rnd() & 1) as 0 | 1
      }
    }
    expect(bins.join('')).toBe(EXPECTED_BINS)
    expect(dec.codIRange).toBe(EXPECTED_RANGE_AFTER_BINS)
    // The terminate bin on the same stream state (0 = not the end).
    expect(dec.decodeTerminate()).toBe(0)
    expect(dec.codIRange).toBe(EXPECTED_RANGE_AFTER_TERMINATE)
    // The renormalization invariant: the range is a full 9-bit
    // interval after every bin.
    expect(dec.codIRange).toBeGreaterThanOrEqual(256)
    expect(dec.codIRange).toBeLessThanOrEqual(510)
    expect(dec.codIOffset).toBeLessThan(dec.codIRange)
  })

  it('the renormalization invariant holds after every single bin', () => {
    const rnd = lcg()
    const buf = new Uint8Array(4096)
    for (let i = 0; i < 4096; i++) buf[i] = (rnd() >> 7) & 0xff
    const reader = new MsbBitReader(buf, 0, buf.length)
    const dec = new CabacDecoder(reader)
    const ctx: CabacContext = { state: 30, valMps: 1 }
    for (let i = 0; i < 5000; i++) {
      if ((i & 3) === 3) dec.decodeBypass()
      else dec.decodeDecision(ctx)
      expect(dec.codIRange).toBeGreaterThanOrEqual(256)
      expect(dec.codIRange).toBeLessThanOrEqual(510)
      expect(dec.codIOffset).toBeLessThan(dec.codIRange)
    }
  })
})
