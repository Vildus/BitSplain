/** VP9 token steps carry the RAW coefficient token plus its dequant
 *  factor (the VP8 convention); the DCT tab and inspector derive the
 *  dequantized value. The 32×32 transform's extra ÷2 is part of the
 *  decoder's dequantization and must not be lost. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeMkv } from '@/lib/mkv/mkv-model'
import { decodeVp9SampleFrames } from '@/lib/vp9/video-frame'
import { emptyVp9DecoderState } from '@/lib/vp9/state'
import { VP9_SCAN_ORDERS } from '@/lib/vp9/tables'

const dir = ensureCorpus('vp9-corpus', () => runScript('make-vp9-corpus.py'))

describe('VP9 token values', () => {
  it('token × dequant (with the 32×32 shift) is the residual coefficient', () => {
    const bytes = new Uint8Array(readFileSync(join(dir, 'vp9-inter.webm')))
    const model = decodeMkv(bytes, 'vp9-inter.webm')
    const track = model.tracks.find((t) => t.codecId === 'V_VP9')!
    let state = emptyVp9DecoderState()
    let checked = 0
    for (let i = 0; i < track.samples.length; i++) {
      const sample = track.samples[i]!
      const decoded = decodeVp9SampleFrames(
        bytes,
        sample.frames.map((f) => ({ start: f.byteStart, end: f.byteStart + f.size })),
        state,
        i,
      )
      state = decoded.state
      for (const member of decoded.sample.members ?? [decoded.sample]) {
        for (let si = member.stepStart; si < member.stepEnd; si++) {
          const step = member.steps[si]!
          if (step.type !== 'vp9:token' || step.kind !== 'coeff') continue
          const block = member.blocks[step.blockIndex]
          const residual = block?.residuals.find(
            (r) => r.plane === step.plane && r.tuIndex === step.tuIndex,
          )
          if (!residual) continue
          const scan = VP9_SCAN_ORDERS[step.txSize]?.[step.txType]?.scan
          const raster = scan?.[step.position]
          if (raster === undefined) continue
          const shift = step.txSize === 3 ? 1 : 0
          expect((step.value * (step.dequant ?? 1)) >> shift).toBe(residual.coeffs[raster])
          checked++
        }
      }
    }
    expect(checked).toBeGreaterThan(0)
  })
})
