/** AV1 container metadata: the av1C record (MP4 av01 box / MKV
 *  CodecPrivate), its config-OBU sequence header, and the cheap
 *  per-sample frame-header peek. Pixel decode lives in
 *  av1-frame-decoder.spec.ts; this suite pins the metadata that makes
 *  the AV1 tracks/samples clickable. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { parseAv1C } from '@/lib/av1/config'
import { AV1_OBU, walkAv1Obus } from '@/lib/av1/obu'
import { findAv1SequenceHeader } from '@/lib/av1/sequence-header'
import { decodeMkv } from '@/lib/mkv/mkv-model'
import { decodeMp4 } from '@/lib/mp4/mp4-model'
import { stepDescription } from '@/lib/step-description'
import { stepFields } from '@/lib/step-fields'

const dir = ensureCorpus('av1-corpus', () => {
  runScript('make-av1-corpus.py')
})

function corpus(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(dir, name)))
}

function oracle(name: string): { frameCount: number } {
  return JSON.parse(readFileSync(join(dir, `${name}.oracle.json`), 'utf8'))
}

describe('AV1 container metadata', () => {
  it('parses av1C and the config-OBU sequence header in Matroska', () => {
    const model = decodeMkv(corpus('av1-inter.webm'), 'av1-inter.webm')
    const track = model.tracks.find((t) => t.codecId === 'V_AV1')!
    expect(track).toBeDefined()
    expect(track.av1C).toBeDefined()
    expect(track.av1C).toMatchObject({
      marker: 1,
      version: 1,
      profile: 0,
      highBitDepth: false,
      twelveBit: false,
      monochrome: false,
      chromaSubsamplingX: 1,
      chromaSubsamplingY: 1,
    })
    expect(track.av1Sequence).toMatchObject({
      seqProfile: 0,
      maxFrameWidth: 160,
      maxFrameHeight: 120,
      frameIdNumbersPresent: false,
      enableCdef: false,
      enableRestoration: false,
      filmGrainParamsPresent: false,
    })
    expect(track.samples.length).toBe(oracle('av1-inter').frameCount)
    expect(track.samples[0]).toMatchObject({
      av1FrameType: 'key',
      av1ShowFrame: true,
      av1Profile: 0,
    })
    expect(track.samples.some((s) => s.av1FrameType === 'inter')).toBe(true)
    expect(track.presentationOrder).toEqual(
      track.samples.filter((s) => s.av1ShowFrame !== false).map((s) => s.index),
    )
  })

  it('parses the av01 sample entry and av1C box in MP4', () => {
    const model = decodeMp4(corpus('av1-inter.mp4'), 'av1-inter.mp4')
    const track = model.tracks.find((t) => t.sampleType === 'av01')!
    expect(track).toBeDefined()
    expect(track.av1C).toMatchObject({ marker: 1, version: 1, profile: 0 })
    expect(track.av1Sequence).toMatchObject({ maxFrameWidth: 160, maxFrameHeight: 120 })
    expect(track.samples[0]).toMatchObject({ av1FrameType: 'key', av1ShowFrame: true })
    const configSteps = model.steps.filter((s) => s.type === 'av1:config')
    expect(configSteps.length).toBeGreaterThan(5)
    for (const step of configSteps) {
      expect(stepDescription(step).length).toBeGreaterThan(0)
      expect(stepFields(step).length).toBeGreaterThan(0)
    }
  })

  it('walks the config OBUs and the sequence header fields', () => {
    const bytes = corpus('av1-keyframe.webm')
    const model = decodeMkv(bytes, 'av1-keyframe.webm')
    const track = model.tracks.find((t) => t.codecId === 'V_AV1')!
    const config = track.av1C!
    const obus = walkAv1Obus(bytes, config.configObusStart, config.configObusEnd)
    expect(obus.map((o) => o.type)).toContain(AV1_OBU.SEQUENCE_HEADER)
    const seq = findAv1SequenceHeader(bytes, config.configObusStart, config.configObusEnd)!
    expect(seq.header.maxFrameWidth).toBe(160)
    expect(seq.steps.length).toBeGreaterThan(10)
    for (const step of seq.steps) {
      expect(stepDescription(step).length).toBeGreaterThan(0)
      expect(stepFields(step).length).toBeGreaterThan(0)
    }
  })

  it('names a truncated or invalid av1C instead of guessing', () => {
    expect(() => parseAv1C(new Uint8Array([0x81, 0x00, 0x0c]), 0, 3)).toThrow(/truncated/)
    expect(() => parseAv1C(new Uint8Array([0x00, 0x00, 0x0c, 0x00]), 0, 4)).toThrow(/marker/)
    expect(() => parseAv1C(new Uint8Array([0x82, 0x00, 0x0c, 0x00]), 0, 4)).toThrow(/version/)
  })
})