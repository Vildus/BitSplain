/** AV1 High profile (profile 1), 8-bit 4:4:4 corpus: keyframe and
 *  inter frames byte-exact against aomdec's native yuv444p output.
 *  The edge fixture also pins chroma edge availability for 4-pixel
 *  blocks at MI row/column 1 — 4:4:4 chroma is full resolution, so
 *  the neighbour above exists even when the block is only 4 px high. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { decodeAv1Sample, decodeAv1TrackSample } from '@/lib/av1/av1-codec-entry'
import { decodeMp4 } from '@/lib/mp4/mp4-model'
import { decodeMkv } from '@/lib/mkv/mkv-model'
import { ensureCorpus, runScript } from '../helpers/corpus'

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

function frameHash(model: { y: Uint8Array; u: Uint8Array; v: Uint8Array }): string {
  const all = new Uint8Array(model.y.length + model.u.length + model.v.length)
  all.set(model.y)
  all.set(model.u, model.y.length)
  all.set(model.v, model.y.length + model.u.length)
  return createHash('sha256').update(all).digest('hex')
}

describe('AV1 High profile 4:4:4', () => {
  for (const name of [
    'av1-high444-edge',
    'av1-high444-inter',
    'av1-high444-superres',
    'av1-high444-grain',
    'av1-high444-grain-odd',
    'av1-high444-superres-grain',
  ]) {
    for (const ext of ['webm', 'mp4']) {
      it(`decodes every ${name}.${ext} frame byte-exactly`, () => {
        const bytes = corpus(`${name}.${ext}`)
        const track = trackFor(bytes, `${name}.${ext}`)
        const expected = oracle(name)
        expect(track.av1Sequence!.seqProfile).toBe(1)
        expect(track.av1Sequence!.color.subsamplingX).toBe(0)
        expect(track.av1Sequence!.color.subsamplingY).toBe(0)
        const refs = track.samples.map((sample) => ({
          byteStart: sample.byteStart,
          size: sample.size,
          frameType: sample.av1FrameType,
          showExisting: sample.av1ShowExisting,
          showExistingIndex: sample.av1ShowExistingIndex,
        }))
        expect(refs.length).toBe(expected.frames.length)
        for (let i = 0; i < refs.length; i++) {
          const model = decodeAv1TrackSample(bytes, refs, track.av1Sequence!, i)
          expect(frameHash(model), `${name}.${ext} frame ${i}`).toBe(
            expected.frames[i]!.sha256,
          )
        }
      })
    }
  }

  it('keeps odd-sized 4:4:4 film-grain and superres+grain output at visible dimensions', () => {
    for (const name of ['av1-high444-grain-odd', 'av1-high444-superres-grain']) {
      const bytes = corpus(`${name}.ivf`)
      const model = decodeAv1Sample(bytes, 44, bytes.length, null, 0)
      expect([model.width, model.height]).toEqual([63, 63])
      expect(model.y).toHaveLength(63 * 63)
      expect(model.u).toHaveLength(63 * 63)
      expect(model.v).toHaveLength(63 * 63)
    }
  })

  it('has 4-pixel blocks at MI row/column 1 in the edge fixture', () => {
    const bytes = corpus('av1-high444-edge.webm')
    const track = trackFor(bytes, 'av1-high444-edge.webm')
    const refs = track.samples.map((sample) => ({
      byteStart: sample.byteStart,
      size: sample.size,
      frameType: sample.av1FrameType,
    }))
    const model = decodeAv1TrackSample(bytes, refs, track.av1Sequence!, 0)
    expect(
      model.blocks.some(
        (block) => block.miRow === 1 && block.width <= 4 && block.height <= 4,
      ),
    ).toBe(true)
    expect(
      model.blocks.some(
        (block) => block.miCol === 1 && block.width <= 4 && block.height <= 4,
      ),
    ).toBe(true)
  })
})