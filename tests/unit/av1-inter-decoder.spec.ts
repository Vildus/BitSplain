/** AV1 inter decode, verified byte-exact against aomdec.
 *
 *  The track-level entry decodes from the nearest keyframe through the
 *  requested sample, threading reference slots and frame contexts.
 *  Both containers carry the same OBUs, so both must produce the
 *  oracle's I420 bytes for every frame of the restricted inter corpus. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeAv1TrackSample } from '@/lib/av1/av1-codec-entry'
import { makeAv1FrameCdf, resetAv1FrameCdfCounters } from '@/lib/av1/decoder-cdf'
import { readDrlIndex } from '@/lib/av1/mv-refs'
import { decodeMp4 } from '@/lib/mp4/mp4-model'
import { decodeMkv } from '@/lib/mkv/mkv-model'
import { stepDescription } from '@/lib/step-description'
import { stepFields } from '@/lib/step-fields'

const dir = ensureCorpus('av1-corpus', () => {
  runScript('make-av1-corpus.py')
})

function corpus(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(dir, name)))
}

function oracle(name: string): { frames: { sha256: string }[] } {
  return JSON.parse(readFileSync(join(dir, `${name}.oracle.json`), 'utf8'))
}

function trackFor(bytes: Uint8Array, name: string) {
  if (name.endsWith('.mp4')) {
    return decodeMp4(bytes, name).tracks.find((track) => track.sampleType === 'av01')!
  }
  return decodeMkv(bytes, name).tracks.find((track) => track.codecId === 'V_AV1')!
}

function sampleRefs(track: ReturnType<typeof trackFor>) {
  return track.samples.map((sample) => ({
    byteStart: sample.byteStart,
    size: sample.size,
    frameType: sample.av1FrameType,
    showExisting: sample.av1ShowExisting,
    showExistingIndex: sample.av1ShowExistingIndex,
  }))
}

function frameHash(model: { y: Uint8Array; u: Uint8Array; v: Uint8Array }): string {
  const all = new Uint8Array(model.y.length + model.u.length + model.v.length)
  all.set(model.y)
  all.set(model.u, model.y.length)
  all.set(model.v, model.y.length + model.u.length)
  return createHash('sha256').update(all).digest('hex')
}

describe('AV1 inter decoder', () => {
  for (const name of ['av1-inter', 'av1-inter-motion', 'av1-inter-bars']) {
    for (const ext of ['webm', 'mp4']) {
      it(`decodes every ${name}.${ext} frame byte-exactly through the reference chain`, () => {
        const bytes = corpus(`${name}.${ext}`)
        const track = trackFor(bytes, `${name}.${ext}`)
        const expected = oracle(name)
        const refs = sampleRefs(track)
        expect(refs.length).toBe(expected.frames.length)
        let sawInter = false
        let sawMotion = false
        for (let i = 0; i < refs.length; i++) {
          const model = decodeAv1TrackSample(bytes, refs, track.av1Sequence!, i)
          expect(frameHash(model), `${name}.${ext} frame ${i}`).toBe(expected.frames[i]!.sha256)
          if (model.header.frameType === 'key') {
            expect(model.blocks.every((block) => !block.isInter)).toBe(true)
          } else {
            expect(model.blocks.some((block) => block.isInter)).toBe(true)
            sawInter = true
            if (model.blocks.some((block) => block.isInter && (block.mv.row !== 0 || block.mv.col !== 0))) {
              sawMotion = true
            }
          }
        }
        expect(sawInter).toBe(true)
        // The bars fixture is deliberately static (zero MVs); the
        // other two exercise fractional and non-zero motion.
        expect(sawMotion).toBe(name !== 'av1-inter-bars')
      })
    }
  }

  it('keeps inter symbol steps describable and inspectable', () => {
    const bytes = corpus('av1-inter.webm')
    const track = trackFor(bytes, 'av1-inter.webm')
    const model = decodeAv1TrackSample(bytes, sampleRefs(track), track.av1Sequence!, 1)
    expect(model.steps.length).toBeGreaterThan(1000)
    for (const step of model.steps) {
      expect(stepDescription(step).length).toBeGreaterThan(0)
      expect(stepFields(step).length).toBeGreaterThan(0)
    }
  })

  it('keeps the last non-zero DRL index when the stack is too short', () => {
    const readOne = () => 1
    // NEARMV reads idx=1 first; with three candidates no idx=2 bit
    // follows, so libaom leaves ref_mv_idx at 1 (not the initial 0).
    expect(readDrlIndex(14, 3, [100, 2, 2], readOne, [])).toBe(1)
    // NEWMV reads idx=0 first; the same short-stack rule applies.
    expect(readDrlIndex(16, 2, [100, 2], readOne, [])).toBe(1)
  })

  it('stores reference contexts with reset adaptation counters', () => {
    const cdf = makeAv1FrameCdf(128)
    const row = cdf.partition[4]!
    const first = row[0]!
    row[row.length - 1] = 9
    resetAv1FrameCdfCounters(cdf)
    expect(row[0]).toBe(first)
    expect(row[row.length - 1]).toBe(0)
  })
})