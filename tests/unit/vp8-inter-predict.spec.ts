/**
 * VP8 inter prediction, pinned against the reconstruction: the lazy
 * Image-tab pipeline's prediction planes and the DCT tab's per-block
 * predictor must be EXACTLY the samples the reconstructor added the
 * inverse transform to (pre-filter crops), and the chroma MV rounding
 * must be libvpx's integer arithmetic.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeMkv } from '@/lib/mkv/mkv-model'
import { decodeVp8VideoFrame, vp8ReferenceFrames, type Vp8VideoSampleModel } from '@/lib/webp/vp8/video-frame'
import { computeVp8PipelineViews } from '@/lib/webp/vp8/pipeline-views'
import { vp8IdctAdd } from '@/lib/webp/vp8/reconstruct'
import {
  interChromaMv,
  predictInterBlock,
  splitChromaMv,
  type Vp8InterMbInfo,
} from '@/lib/webp/vp8/inter-predict'

const dir = ensureCorpus('mkv-corpus', () => {
  runScript('make-mkv-corpus.py')
})

function decodeThrough(name: string, target: number): Vp8VideoSampleModel {
  const bytes = new Uint8Array(readFileSync(join(dir, `${name}.webm`)))
  const model = decodeMkv(bytes, `${name}.webm`)
  const track = model.tracks.find((t) => t.codecId === 'V_VP8')!
  let state
  let sample: Vp8VideoSampleModel | null = null
  for (let i = 0; i <= target; i++) {
    const s = track.samples[i]!
    const decoded = decodeVp8VideoFrame(bytes, s.byteStart, s.byteStart + s.size, state, i)
    state = decoded.state
    sample = decoded.sample
  }
  return sample!
}

/** The pipeline and the DCT helper must produce the reconstructor's
 *  prediction exactly, and prediction + IDCT must reproduce the
 *  pre-filter planes (the exactness boundary of both views). */
function checkFramePrediction(frame: Vp8VideoSampleModel): { blocks: number; mbs: number } {
  const refs = vp8ReferenceFrames(frame)
  expect(refs).not.toBeNull()
  const views = computeVp8PipelineViews(
    frame.preFilter,
    frame.mbs,
    frame.mbW,
    frame.width,
    frame.height,
    { refs: refs!, version: frame.header.version, fullPixel: frame.header.version === 3 },
  )
  let blocks = 0
  let mbs = 0
  for (let i = 0; i < frame.mbs.length; i++) {
    const mb = frame.mbs[i]!
    const refFrame = mb.refFrame ?? 0
    if (refFrame === 0) continue
    mbs++
    const res = frame.residuals[i]
    const mv = mb.mv ?? { row: 0, col: 0 }
    const mvs =
      mb.interMode === 9 && mb.mv4?.length === 16
        ? mb.mv4
        : new Array(16).fill(null).map(() => ({ row: mv.row, col: mv.col }))
    const uvMvs = mb.uvMvs?.length ? mb.uvMvs : [interChromaMv(mv)]
    const info: Vp8InterMbInfo = { isInter: true, refFrame, mvs, uvMvs, needClamp: false }
    for (let n = 0; n < 16; n++) {
      const pred = predictInterBlock(info, refs!, mb.mbCol, mb.mbRow, 0, n, frame.header.version, false)
      const x0 = mb.mbCol * 16 + (n % 4) * 4
      const y0 = mb.mbRow * 16 + Math.floor(n / 4) * 4
      for (let k = 0; k < 16; k++) {
        expect(views.predictionPlanes.y[(y0 + Math.floor(k / 4)) * frame.preFilter.yStride + x0 + (k % 4)]).toBe(pred[k])
      }
      const coeffs = res ? Array.from(res.coeffs.subarray(n * 16, n * 16 + 16)) : new Array(16).fill(0)
      const out = vp8IdctAdd(coeffs, pred)
      for (let k = 0; k < 16; k++) {
        expect(out[k]).toBe(
          frame.preFilter.y[(y0 + Math.floor(k / 4)) * frame.preFilter.yStride + x0 + (k % 4)],
        )
      }
      blocks++
    }
    for (const plane of [1, 2] as const) {
      for (let n = 0; n < 4; n++) {
        const pred = predictInterBlock(
          info,
          refs!,
          mb.mbCol,
          mb.mbRow,
          plane,
          n,
          frame.header.version,
          frame.header.version === 3,
        )
        const planePred = plane === 1 ? views.predictionPlanes.u : views.predictionPlanes.v
        const x0 = mb.mbCol * 8 + (n % 2) * 4
        const y0 = mb.mbRow * 8 + Math.floor(n / 2) * 4
        for (let k = 0; k < 16; k++) {
          expect(planePred[(y0 + Math.floor(k / 4)) * frame.preFilter.uvStride + x0 + (k % 4)]).toBe(pred[k])
        }
        const offset = (plane === 1 ? 256 : 320) + n * 16
        const coeffs = res ? Array.from(res.coeffs.subarray(offset, offset + 16)) : new Array(16).fill(0)
        const out = vp8IdctAdd(coeffs, pred)
        const actualPlane = plane === 1 ? frame.preFilter.u : frame.preFilter.v
        for (let k = 0; k < 16; k++) {
          expect(out[k]).toBe(
            actualPlane[(y0 + Math.floor(k / 4)) * frame.preFilter.uvStride + x0 + (k % 4)],
          )
        }
        blocks++
      }
    }
  }
  return { blocks, mbs }
}

describe('VP8 inter prediction', () => {
  it('chroma MVs use libvpx integer rounding (C truncation after the bias)', () => {
    // non-split: (mv + 1 + sign) / 2, truncating toward zero
    expect(interChromaMv({ row: 3, col: -3 })).toEqual({ row: 2, col: -2 })
    expect(interChromaMv({ row: 1, col: -1 })).toEqual({ row: 1, col: -1 })
    expect(interChromaMv({ row: 2, col: -2 })).toEqual({ row: 1, col: -1 })
    expect(interChromaMv({ row: 0, col: 0 })).toEqual({ row: 0, col: 0 })
    // SPLITMV: sum of the 2×2 group, then (sum + 4 + sign*8) / 8
    expect(splitChromaMv([
      { row: 1, col: 1 },
      { row: 1, col: 1 },
      { row: 1, col: 1 },
      { row: 1, col: 1 },
    ])).toEqual({ row: 1, col: 1 })
    expect(splitChromaMv([
      { row: -1, col: -1 },
      { row: -1, col: -1 },
      { row: -1, col: -1 },
      { row: -1, col: -1 },
    ])).toEqual({ row: -1, col: -1 })
    expect(splitChromaMv([
      { row: 1, col: -1 },
      { row: 1, col: -1 },
      { row: -1, col: 1 },
      { row: -1, col: 1 },
    ])).toEqual({ row: 0, col: 0 })
  })

  it('the ordinary inter frame: prediction planes + IDCT reproduce the pre-filter frame', () => {
    const frame = decodeThrough('webm-vp8-opus', 1)
    expect(frame.header.frameType).toBe('inter')
    const { blocks, mbs } = checkFramePrediction(frame)
    expect(mbs).toBeGreaterThan(0)
    expect(blocks).toBe(mbs * 24)
  })

  it('the bilinear and full-pel profiles use their own exact prediction rules', () => {
    const bilinear = decodeThrough('webm-vp8-bilinear', 1)
    expect(bilinear.header.version).toBe(1)
    expect(checkFramePrediction(bilinear).mbs).toBeGreaterThan(0)

    const fullPel = decodeThrough('webm-vp8-fullpel', 1)
    expect(fullPel.header.version).toBe(3)
    expect(checkFramePrediction(fullPel).mbs).toBeGreaterThan(0)
  })

  it('the 4-partition segmented frame and the alt-ref frame use the same exact prediction', () => {
    const parts = decodeThrough('webm-vp8-parts', 18)
    expect(parts.header.partitionCount).toBe(4)
    const a = checkFramePrediction(parts)
    expect(a.mbs).toBeGreaterThan(0)

    // The alt-ref fixture: frame 13 predicts from the hidden alt-ref
    // (and the other buffers) after the frame-12 refresh/copy.
    const alt = decodeThrough('webm-vp8-altref', 13)
    const b = checkFramePrediction(alt)
    expect(b.mbs).toBeGreaterThan(0)
    expect(alt.referenceSamples?.golden).toBe(12)
    expect(alt.referenceSamples?.altref).not.toBeNull()
  })
})