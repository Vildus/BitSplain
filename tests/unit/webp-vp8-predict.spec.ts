/**
 * The prediction-view oracle: the plane-based prediction (used by
 * the DCT tab's block pipeline) + the IDCT of the residual
 * coefficients must reproduce the ACTUAL reconstruction (the
 * pre-filter plane crop) for every block of every fixture — the
 * prediction formulas and the reconstruction can never drift
 * apart, and the edge rules must mirror the cache initialization.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeVp8Keyframe } from '@/lib/webp/vp8/mb-modes'
import { predictLuma4, predictSquare } from '@/lib/webp/vp8/predict-view'
import { vp8IdctAdd, vp8TransformForCode } from '@/lib/webp/vp8/reconstruct'

const dir = ensureCorpus('webp-lossy-corpus', () => {
  runScript('make-webp-lossy-corpus.py')
})

function readFixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(dir, name)))
}

function vp8Payload(bytes: Uint8Array): { start: number; end: number } {
  let at = 12
  while (at + 8 <= bytes.length) {
    const cc = String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!)
    const size = bytes[at + 4]! | (bytes[at + 5]! << 8) | (bytes[at + 6]! << 16) | (bytes[at + 7]! << 24)
    if (cc === 'VP8 ') return { start: at + 8, end: at + 8 + size }
    at += 8 + size + (size % 2)
  }
  throw new Error('no VP8 chunk')
}

describe('the plane-based prediction view (the block pipeline oracle)', () => {
  it('prediction + IDCT(residuals) === the actual reconstruction, every block', () => {
    for (const name of readdirSync(dir).filter((n) => n.endsWith('.webp')).sort()) {
      const bytes = readFixture(name)
      const { start, end } = vp8Payload(bytes)
      const gen = decodeVp8Keyframe(bytes, start, end)
      let result = gen.next()
      while (!result.done) result = gen.next()
      const kf = result.value
      const mbW = (kf.header.width + 15) >> 4
      const mbH = (kf.header.height + 15) >> 4
      const pre = kf.preFilter
      const B_PRED = 4

      /** The pre-filter crop of a 4×4 block. */
      const crop = (plane: 0 | 1 | 2, x0: number, y0: number): number[] => {
        const w = plane === 0 ? pre.yStride : pre.uvStride
        const buf = plane === 0 ? pre.y : plane === 1 ? pre.u : pre.v
        return Array.from({ length: 16 }, (_, i) => buf[(y0 + Math.floor(i / 4)) * w + x0 + (i % 4)]!)
      }

      let checked = 0
      for (let mbRow = 0; mbRow < mbH; mbRow++) {
        for (let mbCol = 0; mbCol < mbW; mbCol++) {
          const mb = kf.mbs[mbRow * mbW + mbCol]!
          const res = kf.residuals[mbRow * mbW + mbCol]
          // A skipped macroblock: the prediction IS the output.
          if (!res) {
            if (mb.ymode === B_PRED) {
              for (let n = 0; n < 16; n++) {
                const pred = predictLuma4(pre, mbCol, mbRow, n, mb.bmodes[n] ?? 0, mbCol === mbW - 1)
                const actual = crop(0, mbCol * 16 + (n % 4) * 4, mbRow * 16 + Math.floor(n / 4) * 4)
                expect(pred, `${name} MB(${mbRow},${mbCol}) Y${n} (skipped)`).toEqual(actual)
                checked++
              }
            } else {
              const pred = predictSquare(pre, 0, mbCol * 16, mbRow * 16, 16, mb.ymode)
              const actual = Array.from({ length: 16 * 16 }, (_, i) =>
                pre.y[(mbRow * 16 + Math.floor(i / 16)) * pre.yStride + mbCol * 16 + (i % 16)]!,
              )
              expect(pred, `${name} MB(${mbRow},${mbCol}) luma (skipped)`).toEqual(actual)
              checked++
            }
            continue
          }
          // The luma blocks: prediction + IDCT === the crop.
          for (let n = 0; n < 16; n++) {
            let prediction: number[]
            if (mb.ymode === B_PRED) {
              prediction = predictLuma4(pre, mbCol, mbRow, n, mb.bmodes[n] ?? 0, mbCol === mbW - 1)
            } else {
              const full = predictSquare(pre, 0, mbCol * 16, mbRow * 16, 16, mb.ymode)
              const ox = (n % 4) * 4
              const oy = Math.floor(n / 4) * 4
              prediction = Array.from({ length: 16 }, (_, i) => full[(oy + Math.floor(i / 4)) * 16 + ox + (i % 4)]!)
            }
            const coeffs = Array.from(res.coeffs.subarray(n * 16, n * 16 + 16))
            // The block's transform choice: 0 = no transform (skip
            // the IDCT — the prediction alone is the output).
            const code = (res.nonZeroY >>> (30 - 2 * n)) & 3
            const x0 = mbCol * 16 + (n % 4) * 4
            const y0 = mbRow * 16 + Math.floor(n / 4) * 4
            const actual = crop(0, x0, y0)
            if (code === 0) {
              expect(prediction, `${name} MB(${mbRow},${mbCol}) Y${n} (no transform)`).toEqual(actual)
            } else {
              const sum = vp8TransformForCode(code, coeffs, prediction)
              expect(sum, `${name} MB(${mbRow},${mbCol}) Y${n} (code ${code})`).toEqual(actual)
            }
            void vp8IdctAdd
            checked++
          }
          // The chroma quadrants (the plane map: 2 = U, 3 = V → the
          // plane-array index 1 = u, 2 = v).
          for (const [plane, off] of [[2, 256], [3, 320]] as const) {
            const full = predictSquare(pre, (plane - 1) as 1 | 2, mbCol * 8, mbRow * 8, 8, mb.uvmode)
            for (let k = 0; k < 4; k++) {
              const ox = (k % 2) * 4
              const oy = Math.floor(k / 2) * 4
              const prediction = Array.from({ length: 16 }, (_, i) => full[(oy + Math.floor(i / 4)) * 8 + ox + (i % 4)]!)
              const x0 = mbCol * 8 + (k % 2) * 4
              const y0 = mbRow * 8 + Math.floor(k / 2) * 4
              const actual = crop((plane - 1) as 1 | 2, x0, y0)
              const bits = plane === 2 ? res.nonZeroUV & 0xff : (res.nonZeroUV >>> 8) & 0xff
              const code = (bits >>> (6 - 2 * k)) & 3
              if (code === 0) {
                expect(prediction, `${name} MB(${mbRow},${mbCol}) ${plane === 2 ? 'U' : 'V'}${k} (no transform)`).toEqual(actual)
              } else {
                const coeffs = Array.from(res.coeffs.subarray(off + k * 16, off + k * 16 + 16))
                const sum = vp8TransformForCode(code, coeffs, prediction)
                expect(sum, `${name} MB(${mbRow},${mbCol}) ${plane === 2 ? 'U' : 'V'}${k} (code ${code})`).toEqual(actual)
              }
              checked++
            }
          }
        }
      }
      expect(checked, `${name}: blocks checked`).toBeGreaterThan(0)
    }
  })
})
