/** AV1 intra block copy: the encoder only sets allow_intrabc when it
 *  actually uses IBC, so the generated screen-content fixture carries
 *  real current-frame copies (including skip and residual blocks).
 *  Verified byte-exact against aomdec. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { decodeAv1TrackSample } from '@/lib/av1/av1-codec-entry'
import { av1SymbolFieldId } from '@/lib/av1/field-names'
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

describe('AV1 intra block copy', () => {
  it('decodes current-frame copies byte-exactly and keeps honest steps', () => {
    const bytes = new Uint8Array(readFileSync(join(dir, 'av1-intrabc.webm')))
    const oracle = JSON.parse(readFileSync(join(dir, 'av1-intrabc.oracle.json'), 'utf8'))
    const track = decodeMkv(bytes, 'av1-intrabc.webm').tracks.find((t) => t.codecId === 'V_AV1')!
    const refs = track.samples.map((sample) => ({
      byteStart: sample.byteStart,
      size: sample.size,
      frameType: sample.av1FrameType,
      showExisting: sample.av1ShowExisting,
      showExistingIndex: sample.av1ShowExistingIndex,
    }))
    expect(refs.length).toBe(oracle.frames.length)
    const model = decodeAv1TrackSample(bytes, refs, track.av1Sequence!, 0)
    expect(model.header.allowIntrabc).toBe(true)
    const ibc = model.blocks.filter((block) => block.useIntrabc)
    expect(ibc.length).toBeGreaterThan(100)
    expect(ibc.some((block) => block.skip)).toBe(true)
    expect(ibc.some((block) => !block.skip)).toBe(true)
    expect(new Set(ibc.map((block) => block.bsize)).size).toBeGreaterThan(2)
    expect(new Set(ibc.map((block) => block.txSize)).size).toBeGreaterThan(2)
    expect(frameHash(model)).toBe(oracle.frames[0]!.sha256)

    // Luma prediction is the current frame at the integer DV. The
    // source is already reconstructed, so it matches the final plane.
    for (const block of ibc.slice(0, 24)) {
      const sourceX = block.x + block.mv.col / 8
      const sourceY = block.y + block.mv.row / 8
      expect(Number.isInteger(sourceX)).toBe(true)
      expect(Number.isInteger(sourceY)).toBe(true)
      for (const [sx, sy] of [
        [0, 0],
        [block.width - 1, block.height - 1],
        [block.width >> 1, block.height >> 1],
      ]) {
        const at = (block.y + sy) * model.width + block.x + sx
        const source = (sourceY + sy) * model.width + sourceX + sx
        expect(model.ui!.prediction.y[at]).toBe(model.y[source])
      }
      if (block.skip) {
        for (let y = 0; y < block.height; y++) {
          for (let x = 0; x < block.width; x++) {
            const at = (block.y + y) * model.width + block.x + x
            expect(model.ui!.preFilter.y[at]).toBe(model.ui!.prediction.y[at])
          }
        }
      }
    }

    const ibcSteps = ibc.map((block) => model.steps[block.stepIndex]!)
    expect(ibcSteps.length).toBeGreaterThan(100)
    for (const step of ibcSteps.slice(0, 20)) {
      expect(step.type).toBe('av1:block')
      expect(stepDescription(step)).toContain('intra block copy')
      expect(stepFields(step).length).toBeGreaterThan(2)
    }
    expect(
      model.steps.some(
        (step) => step.type === 'av1:symbol' && step.field === av1SymbolFieldId('intrabc'),
      ),
    ).toBe(true)
  })
})
