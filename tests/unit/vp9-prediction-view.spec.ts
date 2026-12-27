/** VP9 prediction views must use reconstructed neighbours. The old
 *  prediction-only second pass fed its own predictions back into the
 *  intra edge builder, so I frames collapsed toward flat gray. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeMkv } from '@/lib/mkv/mkv-model'
import { decodeVp9SampleFrames } from '@/lib/vp9/video-frame'
import { computeVp9PipelineViews, computeVp9Prediction } from '@/lib/vp9/pipeline-views'
import { emptyVp9DecoderState } from '@/lib/vp9/state'

const dir = ensureCorpus('vp9-corpus', () => runScript('make-vp9-corpus.py'))

function openFirst(name: string) {
  const bytes = new Uint8Array(readFileSync(join(dir, `${name}.webm`)))
  const model = decodeMkv(bytes, `${name}.webm`)
  const track = model.tracks.find((t) => t.codecId === 'V_VP9')!
  const sample = track.samples[0]!
  const decoded = decodeVp9SampleFrames(
    bytes,
    sample.frames.map((f) => ({ start: f.byteStart, end: f.byteStart + f.size })),
    emptyVp9DecoderState(),
    0,
  )
  return decoded.sample
}

function lumaStats(planes: { width: number; height: number; y: Uint8Array }) {
  let min = 255
  let max = 0
  const seen = new Set<number>()
  for (let i = 0; i < planes.width * planes.height; i++) {
    const v = planes.y[i]!
    if (v < min) min = v
    if (v > max) max = v
    seen.add(v)
  }
  return { min, max, distinct: seen.size }
}

describe('VP9 prediction view', () => {
  it('an I frame predicts from reconstructed neighbours, not a gray feedback loop', () => {
    const sample = openFirst('vp9-keyframe')
    const prediction = computeVp9Prediction(sample)
    const stats = lumaStats(prediction)
    // The old bug drove every block toward the 128 DC fallback.
    expect(stats.distinct).toBeGreaterThan(20)
    expect(stats.max - stats.min).toBeGreaterThan(40)
  })

  it('the residual is exactly pre-filter minus prediction', () => {
    const sample = openFirst('vp9-keyframe')
    const views = computeVp9PipelineViews(sample)
    for (let i = 0; i < sample.width * sample.height; i++) {
      const expected = (sample.preFilterPlanes.y[i]! - views.predictionPlanes.y[i]!) & 0xff
      expect(views.residualRgba[i * 4]).toBe(expected)
    }
  })
})
