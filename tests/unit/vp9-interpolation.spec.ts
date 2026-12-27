/** The Motion tab's interpolation trace must be the same math the
 *  reconstructor runs, not a plausible-looking approximation. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeMkv } from '@/lib/mkv/mkv-model'
import { decodeVp9SampleFrames } from '@/lib/vp9/video-frame'
import { predictInterBlock, traceVp9InterLumaSample } from '@/lib/vp9/inter-predict'
import { createVp9PaddedPlanes } from '@/lib/vp9/predict'
import { emptyVp9DecoderState } from '@/lib/vp9/state'

const dir = ensureCorpus('vp9-corpus', () => runScript('make-vp9-corpus.py'))

describe('VP9 interpolation trace', () => {
  for (const name of ['vp9-inter', 'vp9-superframe', 'vp9-resize']) {
    it(`matches the reconstructor in ${name}, including scaled and compound references`, () => {
      const bytes = new Uint8Array(readFileSync(join(dir, `${name}.webm`)))
      const model = decodeMkv(bytes, `${name}.webm`)
      const track = model.tracks.find((t) => t.codecId === 'V_VP9')!
      let state = emptyVp9DecoderState()
      let checked = 0
      let compound = 0
      for (let i = 0; i < track.samples.length; i++) {
        const sample = track.samples[i]!
        const decoded = decodeVp9SampleFrames(
          bytes,
          sample.frames.map((f) => ({ start: f.byteStart, end: f.byteStart + f.size })),
          state,
          i,
        )
        state = decoded.state
        const frame = decoded.sample
        const planes = createVp9PaddedPlanes(frame.width, frame.height)
        for (const block of frame.blocks) {
          if (!block.isInter) continue
          predictInterBlock(planes, block, frame.header, frame.decodeState)
          const subs = block.bsize < 3 ? 4 : 1
          for (let sub = 0; sub < subs; sub++) {
            const trace = traceVp9InterLumaSample(block, frame.header, frame.decodeState, sub)
            expect(trace).not.toBeNull()
            const bx = block.bsize < 3 ? sub & 1 : 0
            const by = block.bsize < 3 ? (sub >> 1) & 1 : 0
            const x = block.miCol * 8 + bx * 4
            const y = block.miRow * 8 + by * 4
            expect(trace!.result).toBe(planes.y[y * planes.width + x]!)
            if (trace!.references.length > 1) compound++
            checked++
          }
        }
      }
      expect(checked).toBeGreaterThan(0)
      if (name === 'vp9-superframe') expect(compound).toBeGreaterThan(0)
    })
  }
})
