/** AV1 palette prediction: screen-content luma/chroma palettes are
 *  verified byte-exact against aomdec. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { decodeAv1TrackSample } from '@/lib/av1/av1-codec-entry'
import { decodeMkv } from '@/lib/mkv/mkv-model'
import { stepDescription } from '@/lib/step-description'
import { stepFields } from '@/lib/step-fields'
import { corpusPath, ensureCorpus, runScript } from '../helpers/corpus'

const dir = ensureCorpus('av1-modern-corpus', () => {
  runScript('make-av1-corpus.py', [corpusPath('av1-modern-corpus')])
})

function frameHash(model: { y: Uint8Array; u: Uint8Array; v: Uint8Array }): string {
  const all = new Uint8Array(model.y.length + model.u.length + model.v.length)
  all.set(model.y)
  all.set(model.u, model.y.length)
  all.set(model.v, model.y.length + model.u.length)
  return createHash('sha256').update(all).digest('hex')
}

describe('AV1 palette prediction', () => {
  it('decodes luma and chroma palettes byte-exactly with honest steps', () => {
    const bytes = new Uint8Array(readFileSync(join(dir, 'av1-palette.webm')))
    const oracle = JSON.parse(readFileSync(join(dir, 'av1-palette.oracle.json'), 'utf8'))
    const track = decodeMkv(bytes, 'av1-palette.webm').tracks.find((t) => t.codecId === 'V_AV1')!
    const refs = track.samples.map((sample) => ({
      byteStart: sample.byteStart,
      size: sample.size,
      frameType: sample.av1FrameType,
      showExisting: sample.av1ShowExisting,
      showExistingIndex: sample.av1ShowExistingIndex,
    }))
    let sawY = false
    let sawUv = false
    const sizes = new Set<number>()
    for (let i = 0; i < refs.length; i++) {
      const model = decodeAv1TrackSample(bytes, refs, track.av1Sequence!, i)
      expect(frameHash(model), `frame ${i}`).toBe(oracle.frames[i]!.sha256)
      for (const block of model.blocks) {
        if (block.paletteY > 0) {
          sawY = true
          sizes.add(block.paletteY)
          expect(block.paletteColorsY!.length).toBeGreaterThanOrEqual(block.paletteY)
          expect(block.paletteMapY).toBeTruthy()
          const stride = block.paletteMapStrideY!
          const right = Math.min(block.x + block.width, model.width)
          const bottom = Math.min(block.y + block.height, model.height)
          for (const [x, y] of [
            [0, 0],
            [right - block.x - 1, bottom - block.y - 1],
          ]) {
            const index = block.paletteMapY![y * stride + x]!
            expect(model.ui!.prediction.y[(block.y + y) * model.width + block.x + x]).toBe(
              block.paletteColorsY![index],
            )
          }
        }
        if (block.paletteUv > 0) {
          sawUv = true
          sizes.add(block.paletteUv)
          expect(block.paletteColorsU!.length).toBeGreaterThanOrEqual(block.paletteUv)
          expect(block.paletteColorsV!.length).toBeGreaterThanOrEqual(block.paletteUv)
          expect(block.paletteMapUv).toBeTruthy()
        }
        if (block.paletteY > 0 || block.paletteUv > 0) {
          const step = model.steps[block.stepIndex]!
          expect(step.type).toBe('av1:block')
          expect(stepDescription(step)).toContain('palette')
          expect(stepFields(step).length).toBeGreaterThan(2)
        }
      }
    }
    expect(sawY).toBe(true)
    expect(sawUv).toBe(true)
    expect(sizes.size).toBeGreaterThan(1)
  })
})
