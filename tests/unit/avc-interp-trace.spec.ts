/**
 * The interpolation trace (the Motion tab's interpolation view data):
 * lumaInterpolationTrace must derive EXACTLY the sample mcLumaBlock
 * produces — every one of the 16 quarter-pel phases, the six-tap
 * Wiener (b/h), the diagonal j, and the quarter-pel lerps. The trace
 * is the view's data; mcLumaBlock is the decoder's math — divergence
 * between them would be the UI lying about the decode.
 */
import { describe, expect, it } from 'vitest'

import type { AvcDecodedFrame } from '@/lib/avc/reconstruct'
import {
  chromaInterpolationTrace,
  lumaInterpolationTrace,
  mcChromaBlock,
  mcLumaBlock,
  sampleOfRef,
} from '@/lib/avc/motion'

/** A deterministic pseudo-random reference frame. */
function makeFrame(seed: number): AvcDecodedFrame {
  let s = seed
  const rnd = (): number => {
    s = (s * 1103515245 + 12345) & 0x7fffffff
    return s
  }
  const mbW = 12
  const mbH = 9
  const w = mbW * 16
  const h = mbH * 16
  const y = new Uint8Array(w * h)
  for (let i = 0; i < w * h; i++) y[i] = 40 + (rnd() % 180)
  // A smooth-ish gradient region too (the filter's negative weights
  // must clip on real content).
  for (let yy = 0; yy < h; yy++) for (let x = 0; x < w; x++) {
    if ((x + yy) % 7 === 0) y[yy * w + x] = (y[yy * w + x]! + 200) & 0xff
  }
  return { y, cb: new Uint8Array(w * h), cr: new Uint8Array(w * h), mbW, mbH } as AvcDecodedFrame
}

describe('lumaInterpolationTrace (the interpolation view)', () => {
  it('every quarter-pel phase derives the sample mcLumaBlock produces', () => {
    const ref = makeFrame(42)
    // All 16 phases (fx, fy in 0..3), via motions spanning negative
    // and positive integers (the floor division and the always-
    // non-negative fraction are part of the contract).
    for (let fx = 0; fx < 4; fx++) {
      for (let fy = 0; fy < 4; fy++) {
        for (const [intX, intY] of [[3, 2], [-5, -3], [10, -7], [-2, 11]] as const) {
          const mvx = intX * 4 + fx
          const mvy = intY * 4 + fy
          const block = mcLumaBlock(ref, 40, 24, 1, 1, mvx, mvy)
          const trace = lumaInterpolationTrace(ref, 40, 24, mvx, mvy)
          expect(trace, `phase ${fx}/${fy}`).not.toBeNull()
          expect(trace!.result, `phase ${fx}/${fy} mv (${mvx},${mvy}): the trace's sample equals the block's output`).toBe(block[0])
          expect(trace!.fx).toBe(fx)
          expect(trace!.fy).toBe(fy)
        }
      }
    }
  })

  it('the trace names its kind honestly: copy, filter, or average', () => {
    const ref = makeFrame(7)
    expect(lumaInterpolationTrace(ref, 40, 24, 12, 8)!.kind).toBe('copy')
    expect(lumaInterpolationTrace(ref, 40, 24, 14, 8)!.kind).toBe('filter')
    expect(lumaInterpolationTrace(ref, 40, 24, 13, 8)!.kind).toBe('average')
    // The pure halves are one filter; the diagonal is a filter.
    expect(lumaInterpolationTrace(ref, 40, 24, 14, 10)!.terms[0]!.kind).toBe('diag')
    expect(lumaInterpolationTrace(ref, 40, 24, 14, 8)!.terms[0]!.kind).toBe('sixtap')
  })

  it('a six-tap term carries the six real samples, weights, and products', () => {
    const ref = makeFrame(99)
    const trace = lumaInterpolationTrace(ref, 40, 24, 14, 8)!
    const term = trace.terms[0]!
    if (term.kind !== 'sixtap') throw new Error('expected the horizontal half-sample')
    expect(term.taps.length).toBe(6)
    expect(term.taps.map((t) => t.weight)).toEqual([1, -5, 20, 20, -5, 1])
    // The samples are the real reference reads at x−2..x+3, row y.
    for (let i = 0; i < 6; i++) {
      const t = term.taps[i]!
      expect(t.sample).toBe(sampleOfRef(ref, trace.refX - 2 + i, trace.refY))
      expect(t.product).toBe(t.weight * t.sample)
    }
    // The filter's arithmetic: (Σ products + 16) >> 5, clipped.
    const sum = term.taps.reduce((a, t) => a + t.product, 0)
    expect(term.sum).toBe(sum)
    expect(term.value).toBe(Math.min(255, Math.max(0, (sum + 16) >> 5)))
  })

  it('an average names BOTH neighbors and rounds up ((a + b + 1) >> 1)', () => {
    const ref = makeFrame(1234)
    const trace = lumaInterpolationTrace(ref, 40, 24, 13, 8)!
    expect(trace.kind).toBe('average')
    expect(trace.terms.length).toBe(2)
    const [a, b] = trace.terms.map((t) => (t.kind === 'sample' || t.kind === 'sixtap' ? t.value : t.value))
    expect(trace.result).toBe((a + b + 1) >> 1)
  })
})

describe('chromaInterpolationTrace (the 2×2 eighth-pel view)', () => {
  it('every eighth-pel phase derives the sample mcChromaBlock produces', () => {
    const ref = makeFrame(2024)
    // Give the chroma planes real content.
    for (let i = 0; i < ref.cb.length; i++) {
      ref.cb[i] = (i * 7 + 31) & 0xff
      ref.cr[i] = (i * 11 + 90) & 0xff
    }
    const cw = ref.mbW * 8
    const ch = ref.mbH * 8
    for (let fx = 0; fx < 8; fx++) {
      for (let fy = 0; fy < 8; fy++) {
        for (const [intX, intY] of [[3, 2], [-5, -3], [10, -7]] as const) {
          const mvx = intX * 8 + fx
          const mvy = intY * 8 + fy
          for (const plane of ['cb', 'cr'] as const) {
            const data = plane === 'cb' ? ref.cb : ref.cr
            const block = mcChromaBlock(data, cw, ch, 20, 12, 1, 1, mvx, mvy)
            const trace = chromaInterpolationTrace(ref, plane, 20, 12, mvx, mvy)
            expect(trace.result, `${plane} phase ${fx}/${fy}`).toBe(block[0])
            expect(trace.fx).toBe(fx)
            expect(trace.fy).toBe(fy)
            expect(trace.taps.map((t) => t.weight)).toEqual([
              (8 - fx) * (8 - fy),
              fx * (8 - fy),
              (8 - fx) * fy,
              fx * fy,
            ])
            expect(trace.taps.reduce((a, t) => a + t.weight, 0)).toBe(64)
            expect(trace.result).toBe((trace.sum + 32) >> 6)
          }
        }
      }
    }
  })
})
