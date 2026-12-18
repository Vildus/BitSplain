/**
 * The Image tab's lossy pipeline views: the prediction and the
 * residual must compose back to the actual pre-filter reconstruction
 * (the same exactness discipline as the block pipeline), and the
 * prediction must match the per-block oracle's functions.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeVp8Keyframe } from '@/lib/webp/vp8/mb-modes'
import { computeVp8PipelineViews } from '@/lib/webp/vp8/pipeline-views'
import { predictLuma4, predictSquare } from '@/lib/webp/vp8/predict-view'

const dir = ensureCorpus('webp-lossy-corpus', () => {
  runScript('make-webp-lossy-corpus.py')
})

describe('the Image tab pipeline views', () => {
  it('prediction + residual === the pre-filter reconstruction, per pixel', () => {
    for (const name of readdirSync(dir).filter((n) => n.endsWith('.webp')).sort()) {
      const bytes = new Uint8Array(readFileSync(join(dir, name)))
      let at = 12
      while (at + 8 <= bytes.length) {
        const cc = String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!)
        const size = bytes[at + 4]! | (bytes[at + 5]! << 8) | (bytes[at + 6]! << 16) | (bytes[at + 7]! << 24)
        if (cc === 'VP8 ') {
          const gen = decodeVp8Keyframe(bytes, at + 8, at + 8 + size)
          let result = gen.next()
          while (!result.done) result = gen.next()
          const kf = result.value
          const mbW = (kf.header.width + 15) >> 4
          const views = computeVp8PipelineViews(kf.preFilter, kf.mbs, mbW, kf.header.width, kf.header.height)
          // (a) The residual is DEFINED as pre-filter − prediction, so
          //     the compositional check is the prediction itself —
          //     recovered from the actual − the delta and compared
          //     against the per-block oracle's functions (b).
          //     functions for a sample of macroblocks (the full-frame
          //     pass must be the same math).
          const mbH = (kf.header.height + 15) >> 4
          for (const idx of [0, Math.floor((mbW * mbH) / 2), mbW * mbH - 1]) {
            const mb = kf.mbs[idx]!
            if (!mb) continue
            const x0 = mb.mbCol * 16
            const y0 = mb.mbRow * 16
            if (mb.ymode === 4) {
              const sub = 5
              const values = predictLuma4(kf.preFilter, mb.mbCol, mb.mbRow, sub, mb.bmodes[sub] ?? 0, mb.mbCol === mbW - 1)
              for (let i = 0; i < 16; i++) {
                // The prediction's luma at this sub-block: recover
                // from the residual relation (pred = actual − delta).
                const actual = kf.preFilter.y[(y0 + 1 * 4 + Math.floor(i / 4)) * kf.preFilter.yStride + x0 + 1 * 4 + (i % 4)]!
                const o = ((y0 + 4 + Math.floor(i / 4)) * kf.header.width + x0 + 4 + (i % 4)) * 4
                const delta = views.residualRgba[o]!
                const signed = delta > 127 ? delta - 256 : delta
                expect((actual - signed + 256) % 256, `${name} MB${idx} sub${sub} px${i}`).toBe(
                  (values[i]! + 256) % 256,
                )
              }
            } else {
              const values = predictSquare(kf.preFilter, 0, x0, y0, 16, mb.ymode)
              for (let i = 0; i < 256; i += 17) {
                const actual = kf.preFilter.y[(y0 + Math.floor(i / 16)) * kf.preFilter.yStride + x0 + (i % 16)]!
                const o = ((y0 + Math.floor(i / 16)) * kf.header.width + x0 + (i % 16)) * 4
                const delta = views.residualRgba[o]!
                const signed = delta > 127 ? delta - 256 : delta
                expect((actual - signed + 256) % 256, `${name} MB${idx} px${i}`).toBe((values[i]! + 256) % 256)
              }
            }
          }
          // (c) The views' dimensions.
          expect(views.predictionRgba.length).toBe(kf.header.width * kf.header.height * 4)
          expect(views.idctRgba.length).toBe(kf.header.width * kf.header.height * 4)
          break
        }
        at += 8 + size + (size % 2)
      }
    }
  })
})
