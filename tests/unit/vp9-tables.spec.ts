/** Generated-table and transform spot checks. The tables are
 *  extracted from the pinned libvpx source (never hand-transcribed);
 *  these assertions catch a generator/source mismatch without needing
 *  the source tree at test time. */
import { describe, expect, it } from 'vitest'

import {
  DEFAULT_SCAN_4X4,
  DEFAULT_SCAN_8X8,
  VP9_AC_QLOOKUP,
  VP9_DC_QLOOKUP,
  VP9_FILTER_KERNELS,
  VP9_KF_PARTITION_PROBS,
  VP9_SCAN_ORDERS,
} from '@/lib/vp9/tables'
import {
  iadst4,
  iadst8,
  iadst16,
  idct4,
  idct8,
  idct16,
  idct32,
} from '@/lib/vp9/transforms'
import { cloneVp9FrameContext, defaultVp9FrameContext } from '@/lib/vp9/state'

function hash(out: Int32Array): string {
  let h = 1469598103934665603n
  for (let i = 0; i < out.length; i++) {
    h ^= BigInt(out[i]! & 0xffff)
    h = BigInt.asUintN(64, h * 1099511628211n)
  }
  return h.toString()
}

function run(fn: (i: ArrayLike<number>, o: Int32Array) => void, n: number): string {
  let st = 123456789 >>> 0
  const input = new Int32Array(1024)
  for (let i = 0; i < n; i++) {
    st = (Math.imul(st, 1664525) + 1013904223) >>> 0
    input[i] = ((st >>> 8) % 4001) - 2000
  }
  const out = new Int32Array(1024)
  fn(input, out)
  return hash(out.subarray(0, n))
}

describe('VP9 generated tables', () => {
  it('keeps the scan orders and quantizer lookups in libvpx order', () => {
    expect(DEFAULT_SCAN_4X4.slice(0, 8)).toEqual([0, 4, 1, 5, 8, 2, 12, 9])
    expect(DEFAULT_SCAN_8X8.slice(0, 8)).toEqual([0, 8, 1, 16, 9, 2, 17, 24])
    expect(VP9_SCAN_ORDERS[0]![0]!.scan).toBe(DEFAULT_SCAN_4X4)
    expect(VP9_DC_QLOOKUP[0]).toBe(4)
    expect(VP9_DC_QLOOKUP[255]).toBe(1336)
    expect(VP9_AC_QLOOKUP[0]).toBe(4)
    expect(VP9_AC_QLOOKUP[255]).toBe(1828)
    expect(VP9_KF_PARTITION_PROBS.length).toBe(16)
    expect(VP9_FILTER_KERNELS.length).toBeGreaterThanOrEqual(4)
  })

  it('deep-clones frame contexts (a shared clone poisoned every context once)', () => {
    const c = defaultVp9FrameContext()
    const d = cloneVp9FrameContext(c)
    const original = c.coefProbs[0]![0]![0]![0]![0]![2]
    d.coefProbs[0]![0]![0]![0]![0]![2] = 999
    expect(c.coefProbs[0]![0]![0]![0]![0]![2]).toBe(original)
    expect(d.coefProbs[0]![0]![0]![0]![0]![2]).toBe(999)
    expect(original).toBe(183)
  })

  it('matches the generated inverse-transform butterflies', () => {
    expect(run(iadst4, 4)).toBe('8611980839597249058')
    expect(run(idct4, 4)).toBe('9764954159253764475')
    expect(run(iadst8, 8)).toBe('7084225627395883812')
    expect(run(idct8, 8)).toBe('11667626906648420423')
    expect(run(iadst16, 16)).toBe('9160516918794050489')
    expect(run(idct16, 16)).toBe('13891270504121058579')
    expect(run(idct32, 32)).toBe('15597005747838021651')
  })
})
