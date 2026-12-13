/**
 * The PVQ codeword machinery (cwrs.c): pulse-vector reconstruction from a
 * codeword index, the residual normalisation, and the spreading rotation.
 *
 * The cwrsi vectors below were generated with a harness compiled against
 * libopus 1.6.1's celt/cwrs.c (the same implementation the corpus encoder
 * used), so they pin our port to the reference behaviour — including the
 * n=16 leaves, whose code paths (u-row tables above 2^31) are the ones the
 * corpus first exercises.
 */
import { describe, expect, it } from 'vitest'

import { decodePulses, expRotation } from '@/lib/opus/celt/pvq'
import type { EcDecoder } from '@/lib/opus/ec'

/** A stub EC decoder returning a fixed codeword index. */
function stubDecoder(idx: number): EcDecoder {
  return {
    *decodeUint(_ft: number, _ctx: string): Generator<unknown, number, unknown> {
      return idx
    },
  } as unknown as EcDecoder
}

function drive<T>(gen: Generator<unknown, T, unknown>): T {
  let res = gen.next()
  while (!res.done) res = gen.next(res.value as never)
  return res.value
}

describe('cwrsi (libopus cwrs.c oracle vectors)', () => {
  // [n, k, index, expected pulse vector, expected Ryy] — from the compiled reference.
  const cases: Array<[number, number, number, number[], number]> = [
    [16, 6, 463989, [0, 0, 1, 0, 2, 0, -1, 0, 1, 0, 0, 0, 0, 0, 1, 0], 8],
    [16, 11, 693057817, [0, 0, -2, 1, 0, 0, -1, 1, -1, -1, 0, -1, 0, 0, 1, -2], 15],
    [16, 7, 5306572, [0, -1, 1, 1, 2, -1, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0], 9],
    [16, 8, 15286297, [0, 0, 0, 0, 0, 0, 0, -1, 1, 1, 0, 1, 0, 2, 1, -1], 10],
    [16, 4, 24170, [0, 0, 0, 0, 0, 0, 0, -1, -1, 1, 0, -1, 0, 0, 0, 0], 4],
    [8, 36, 5, [35, 0, 0, 0, 0, 1, 0, 0], 1226],
    [8, 40, 999999, [1, 26, 3, -3, 1, 2, 0, -4], 716],
    [4, 64, 72248, [26, 7, 25, -6], 1386],
    [4, 28, 16896, [5, -6, 6, 11], 218],
    [4, 28, 5120, [12, 8, 0, -8], 272],
    [2, 128, 118, [69, -59], 8242],
  ]

  for (const [n, k, idx, ref, ryy] of cases) {
    it(`reconstructs n=${n} k=${k} idx=${idx}`, () => {
      const { iy, yy } = drive(decodePulses(n, k, stubDecoder(idx), 'test'))
      expect(iy).toEqual(ref)
      // Ryy is the pulse-vector energy the normalisation divides by.
      expect(yy).toBe(ryy)
    })
  }
})

describe('exp_rotation (vq.c)', () => {
  it('is norm-preserving for every spread mode', () => {
    for (const spread of [1, 2, 3]) {
      const x = [0.5, -0.3, 0.8, 0.1, -0.9, 0.25, 0.6, -0.4, 0.3, -0.2, 0.7, 0.15, -0.55, 0.45, -0.65, 0.35]
      const normBefore = Math.hypot(...x)
      expRotation(x, x.length, 1, 1, 6, spread)
      expRotation(x, x.length, -1, 1, 6, spread)
      // Forward + inverse is the identity…
      expect(Math.hypot(...x)).toBeCloseTo(normBefore, 12)
      // …and a single pass alone never changes the norm (a true rotation).
      expRotation(x, x.length, 1, 1, 6, spread)
      expect(Math.hypot(...x)).toBeCloseTo(normBefore, 12)
    }
  })

  it('leaves the vector untouched with spread=none or 2k≥len', () => {
    const x = [0.3, -0.7, 0.2, 0.9]
    expRotation(x, 4, 1, 1, 2, 0)
    expect(x).toEqual([0.3, -0.7, 0.2, 0.9])
    expRotation(x, 4, 1, 1, 4, 2)
    expect(x).toEqual([0.3, -0.7, 0.2, 0.9])
  })
})
