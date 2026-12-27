/** The hot VP9 token path stores no bool decisions. The EC tab
 *  re-derives a selected block's token bools by replaying the frame
 *  with recording enabled for that block; the replay must reproduce
 *  exactly the token events the normal decode produced. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeMkv } from '@/lib/mkv/mkv-model'
import { decodeVp9SampleFrames } from '@/lib/vp9/video-frame'
import { deriveVp9TokenBools } from '@/lib/vp9/ec-replay'
import { emptyVp9DecoderState } from '@/lib/vp9/state'

const dir = ensureCorpus('vp9-corpus', () => {
  runScript('make-vp9-corpus.py')
})

describe('VP9 token bool replay', () => {
  for (const [name, sampleIndex] of [
    ['vp9-keyframe', 0],
    ['vp9-inter', 1],
    ['vp9-superframe', 1],
  ] as const) {
    it(`${name}: every token event of a block gets its decisions back`, () => {
      const bytes = new Uint8Array(readFileSync(join(dir, `${name}.webm`)))
      const model = decodeMkv(bytes, `${name}.webm`)
      const track = model.tracks.find((t) => t.codecId === 'V_VP9')!
      let state = emptyVp9DecoderState()
      let decoded
      for (let i = 0; i <= sampleIndex; i++) {
        const s = track.samples[i]!
        decoded = decodeVp9SampleFrames(
          bytes,
          s.frames.map((f) => ({ start: f.byteStart, end: f.byteStart + f.size })),
          state,
          i,
        )
        state = decoded.state
      }
      const frame = decoded!.sample
      const block = frame.blocks.find(
        (b) => b.residuals.length > 0 && b.residuals.some((r) => r.eob > 0),
      )
      expect(block).toBeDefined()
      const next = frame.blocks[block!.blockIndex + 1]
      const end = Math.min(next ? next.tokenStepIndex : frame.stepEnd, frame.stepEnd)
      const tokenSteps = []
      for (let i = block!.tokenStepIndex; i < end; i++) {
        const s = frame.steps[i]
        if (s?.type === 'vp9:token' && s.blockIndex === block!.blockIndex) tokenSteps.push(s)
      }
      expect(tokenSteps.length).toBeGreaterThan(0)
      const bools = deriveVp9TokenBools(frame, block!.blockIndex)
      expect(bools.length).toBe(tokenSteps.length)
      for (let i = 0; i < bools.length; i++) {
        const records = bools[i]!
        expect(records.length).toBeGreaterThan(0)
        for (const r of records) {
          expect(r.bit === 0 || r.bit === 1).toBe(true)
          expect(r.prob).toBeGreaterThanOrEqual(0)
          expect(r.prob).toBeLessThanOrEqual(32767)
          expect(r.bitEnd).toBeGreaterThanOrEqual(r.bitStart)
          expect(r.context).toContain('coef')
        }
      }
    })
  }
})
