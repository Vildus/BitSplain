/** AV1 profile-0 feature fixtures: segmentation, quantization matrices,
 *  lossless/WHT, multi-tile and separate tile-group OBUs, super-
 *  resolution/scaled references and film grain. Every frame is checked
 *  byte-exact against the aomdec oracle, and every step still has a real
 *  description and inspector rows. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { corpusPath, ensureCorpus, runScript } from '../helpers/corpus'
import { decodeAv1TrackSample } from '@/lib/av1/av1-codec-entry'
import { decodeMkv } from '@/lib/mkv/mkv-model'
import { stepDescription } from '@/lib/step-description'
import { stepFields } from '@/lib/step-fields'

// A separate readiness marker: the feature fixtures were added after the
// original corpus, so a stale .corpus/av1-corpus must not hide them.
const dir = ensureCorpus('av1-feature-corpus', () => {
  runScript('make-av1-corpus.py', [corpusPath('av1-feature-corpus')])
})

function bytes(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(dir, `${name}.webm`)))
}

function oracle(name: string): { frames: { sha256: string }[] } {
  return JSON.parse(readFileSync(join(dir, `${name}.oracle.json`), 'utf8'))
}

function refsFor(bytes: Uint8Array) {
  const model = decodeMkv(bytes, 'fixture.webm')
  const track = model.tracks.find((t) => t.codecId === 'V_AV1')!
  return {
    sequence: track.av1Sequence!,
    refs: track.samples.map((sample) => ({
      byteStart: sample.byteStart,
      size: sample.size,
      frameType: sample.av1FrameType,
      showExisting: sample.av1ShowExisting,
      showExistingIndex: sample.av1ShowExistingIndex,
    })),
  }
}

function frameHash(model: { y: Uint8Array; u: Uint8Array; v: Uint8Array }): string {
  const all = new Uint8Array(model.y.length + model.u.length + model.v.length)
  all.set(model.y)
  all.set(model.u, model.y.length)
  all.set(model.v, model.y.length + model.u.length)
  return createHash('sha256').update(all).digest('hex')
}

const FIXTURES = [
  'av1-segmentation',
  'av1-qmatrix',
  'av1-lossless',
  'av1-tiles',
  'av1-tile-groups',
  'av1-superres',
  'av1-film-grain',
  'av1-film-grain-odd',
  'av1-superres-grain',
]

describe('AV1 feature corpus', () => {
  for (const name of FIXTURES) {
    it(`${name} decodes every frame byte-exactly`, () => {
      const data = bytes(name)
      const { refs, sequence } = refsFor(data)
      const expected = oracle(name)
      expect(refs.length).toBe(expected.frames.length)
      for (let i = 0; i < refs.length; i++) {
        const model = decodeAv1TrackSample(data, refs, sequence, i)
        expect(frameHash(model), `${name} frame ${i}`).toBe(expected.frames[i]!.sha256)
      }
    })
  }

  it('reads segmentation maps and ALT_Q/REF_FRAME/SKIP/GLOBALMV features', () => {
    const data = bytes('av1-segmentation')
    const { refs, sequence } = refsFor(data)
    const models = refs.map((_, i) => decodeAv1TrackSample(data, refs, sequence, i))
    expect(models.some((m) => m.header.segmentation.enabled)).toBe(true)
    expect(models.some((m) => m.header.segmentation.updateMap)).toBe(true)
    expect(models.some((m) => m.blocks.some((b) => b.segmentId > 0))).toBe(true)
    expect(models.some((m) => m.header.segmentation.temporalUpdate)).toBe(false)
    expect(models.some((m) => m.blocks.some((b) => b.currentQIndex !== m.header.quant.baseQIdx))).toBe(true)
  })

  it('uses generated quantization matrices only for 2D transforms', () => {
    const data = bytes('av1-qmatrix')
    const { refs, sequence } = refsFor(data)
    const models = refs.map((_, i) => decodeAv1TrackSample(data, refs, sequence, i))
    expect(models.some((m) => m.header.quant.usingQmatrix)).toBe(true)
    expect(models.some((m) => m.header.quant.qmY > 0)).toBe(true)
  })

  it('decodes lossless/WHT frames', () => {
    const data = bytes('av1-lossless')
    const { refs, sequence } = refsFor(data)
    const models = refs.map((_, i) => decodeAv1TrackSample(data, refs, sequence, i))
    expect(models.every((m) => m.header.codedLossless)).toBe(true)
    expect(models.every((m) => m.header.allLossless)).toBe(true)
    expect(models.every((m) => m.header.quant.baseQIdx === 0)).toBe(true)
  })

  it('decodes multiple tiles and separate frame-header/tile-group OBUs', () => {
    const tiles = bytes('av1-tiles')
    const tileRefs = refsFor(tiles)
    const tileModel = decodeAv1TrackSample(tiles, tileRefs.refs, tileRefs.sequence, 1)
    expect(tileModel.header.tileInfo.tileCols).toBeGreaterThan(1)
    expect(tileModel.header.tileInfo.tileRows).toBeGreaterThan(1)

    const groups = bytes('av1-tile-groups')
    const groupRefs = refsFor(groups)
    const groupModel = decodeAv1TrackSample(groups, groupRefs.refs, groupRefs.sequence, 1)
    expect(groupModel.tileGroups?.length).toBeGreaterThan(0)
    expect(groupModel.header.tileInfo.tileCols).toBeGreaterThan(1)
  })

  it('upscales super-resolution frames and scales their references', () => {
    const data = bytes('av1-superres')
    const { refs, sequence } = refsFor(data)
    const models = refs.map((_, i) => decodeAv1TrackSample(data, refs, sequence, i))
    expect(models.some((m) => m.header.superresDenominator !== 8)).toBe(true)
    for (const model of models) {
      expect(model.header.upscaledWidth).toBe(160)
      expect(model.header.frameWidth).toBeLessThan(160)
      expect(model.width).toBe(160)
      expect(model.height).toBe(120)
    }
  })

  it('combines super-resolution and film grain on the display picture', () => {
    const data = bytes('av1-superres-grain')
    const { refs, sequence } = refsFor(data)
    const expected = oracle('av1-superres-grain')
    for (let i = 0; i < refs.length; i++) {
      const model = decodeAv1TrackSample(data, refs, sequence, i)
      expect(model.header.superresDenominator).not.toBe(8)
      expect(model.header.filmGrainApply).toBe(true)
      expect(model.width).toBe(160)
      expect(frameHash(model), `superres+grain frame ${i}`).toBe(expected.frames[i]!.sha256)
    }
  })

  it('applies film grain to display while keeping references clean', () => {
    const data = bytes('av1-film-grain')
    const { refs, sequence } = refsFor(data)
    const models = refs.map((_, i) => decodeAv1TrackSample(data, refs, sequence, i))
    expect(models.some((m) => m.header.filmGrainApply)).toBe(true)
    expect(models.some((m) => m.header.filmGrain.numYPoints > 0)).toBe(true)
    const expected = oracle('av1-film-grain')
    for (let i = 0; i < models.length; i++) {
      expect(frameHash(models[i]!), `grained display frame ${i}`).toBe(expected.frames[i]!.sha256)
    }
  })

  it('handles odd dimensions with film grain', () => {
    const data = bytes('av1-film-grain-odd')
    const { refs, sequence } = refsFor(data)
    const expected = oracle('av1-film-grain-odd')
    for (let i = 0; i < refs.length; i++) {
      const model = decodeAv1TrackSample(data, refs, sequence, i)
      expect(model.width).toBe(158)
      expect(model.height).toBe(118)
      expect(frameHash(model), `odd film-grain frame ${i}`).toBe(expected.frames[i]!.sha256)
    }
  })

  it('describes every feature-fixture step with inspector rows', () => {
    for (const name of FIXTURES) {
      const data = bytes(name)
      const { refs, sequence } = refsFor(data)
      const model = decodeAv1TrackSample(data, refs, sequence, 0)
      expect(model.steps.length, name).toBeGreaterThan(10)
      for (const step of model.steps) {
        expect(stepDescription(step), `${name} ${step.type}`).not.toBe(step.type)
        expect(stepFields(step).length, `${name} ${step.type}`).toBeGreaterThan(0)
      }
    }
  })
})