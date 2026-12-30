/** The AV1 Motion tab's interpolation derivation must be the same
 *  sample the reconstructor produces, for every filter/phase/block
 *  shape — a wrong trace would be a pretty but dishonest UI. */
import { describe, expect, it } from 'vitest'
import { predictInterPlane, traceAv1InterSample } from '@/lib/av1/inter-predict'

function makeReference(seed: number): Uint8Array {
  const out = new Uint8Array(64 * 64)
  let x = seed >>> 0
  for (let i = 0; i < out.length; i++) {
    x = (x * 1664525 + 1013904223) >>> 0
    out[i] = x & 0xff
  }
  return out
}

describe('AV1 interpolation trace', () => {
  it('matches predictInterPlane for every filter, phase and block shape', () => {
    const ref = makeReference(0x12345678)
    const W = 64
    const H = 64
    for (const bw of [4, 8, 16, 32]) {
      for (const bh of [4, 8, 16, 32]) {
        for (const fx of [0, 1, 2, 3]) {
          for (const fy of [0, 1, 2, 3]) {
            for (const mv of [{ row: 0, col: 0 }, { row: 3, col: 5 }, { row: -7, col: 11 }, { row: 16, col: -9 }]) {
              const dst = new Uint8Array(W * H)
              predictInterPlane(ref, W, H, dst, W, 8, 8, bw, bh, mv, 0, 0, fx, fy)
              for (const sy of [0, Math.floor(bh / 2), bh - 1]) {
                for (const sx of [0, Math.floor(bw / 2), bw - 1]) {
                  const trace = traceAv1InterSample({
                    ref,
                    refWidth: W,
                    refHeight: H,
                    refFrame: 1,
                    dstX: 8,
                    dstY: 8,
                    blockWidth: bw,
                    blockHeight: bh,
                    sampleX: sx,
                    sampleY: sy,
                    mv,
                    ssX: 0,
                    ssY: 0,
                    interpFilter: fx,
                    interpFilterY: fy,
                  })
                  expect(trace.result).toBe(dst[(8 + sy) * W + 8 + sx])
                }
              }
            }
          }
        }
      }
    }
  })
})
