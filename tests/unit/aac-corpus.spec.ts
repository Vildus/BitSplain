/**
 * AAC-LC end-to-end: ADTS fixtures encoded by ffmpeg and FAAC (forced
 * short blocks, M/S, intensity, PNS and TNS). The PCM oracle is ffmpeg's
 * s16le decode; syntax is exercised by the step log, and the final PCM
 * must match within the lossy-codec rounding policy.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeAac, openAacSegment } from '@/lib/aac/aac-model'

const dir = ensureCorpus('aac-corpus', () => runScript('make-aac-corpus.py'))

const files = [
  'tone-mono.aac',
  'tone-stereo.aac',
  'tone-stereo-48k.aac',
  'surround-5_1.aac',
  'surround-3_0.aac',
  'surround-4_0.aac',
  'surround-5_0.aac',
  'short-forced.aac',
  'ms-stereo.aac',
  'is-stereo.aac',
  'pns-stereo.aac',
  'tns-stereo.aac',
  'chirp-tns.aac',
] as const

function load(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(dir, name)))
}

function pcmSamples(name: string): Int16Array {
  const b = readFileSync(join(dir, name))
  return new Int16Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 2))
}

describe('AAC-LC PCM decode vs ffmpeg', () => {
  for (const name of files) {
    it(`decodes ${name} within the ±2 LSB / 98% bit-exact gate`, { timeout: 60000 }, () => {
      const bytes = load(name)
      const model = decodeAac(bytes, name)
      expect(model.error, name).toBeUndefined()
      expect(model.accessUnits.length, name).toBeGreaterThan(0)
      const segment = openAacSegment(bytes, model, 0, 100000)!
      const expected = pcmSamples(name.replace('.aac', '.pcm'))
      const actual = new Int16Array(
        segment.pcm.buffer,
        segment.pcm.byteOffset,
        Math.floor(segment.pcm.byteLength / 2),
      )
      expect(actual.length, `${name}: sample count`).toBe(expected.length)
      let exact = 0
      let maxDelta = 0
      let firstBad = -1
      for (let i = 0; i < expected.length; i++) {
        const d = Math.abs(actual[i]! - expected[i]!)
        if (d === 0) exact++
        else if (firstBad < 0) firstBad = i
        if (d > maxDelta) maxDelta = d
      }
      expect(maxDelta, `${name}: max PCM delta (first mismatch ${firstBad})`).toBeLessThanOrEqual(2)
      expect(exact / expected.length, `${name}: bit-exact fraction`).toBeGreaterThanOrEqual(0.98)
    })
  }

  it('HE-AAC is rejected by name, not silently decoded as LC', () => {
    const bytes = load('he-aac.aac')
    const model = decodeAac(bytes, 'he-aac.aac')
    expect(openAacSegment(bytes, model, 0, 10)).toBeNull()
    expect(model.error).toMatch(/HE-AAC|SBR/)
  })

  it('the forced-short fixture really contains eight-short windows', () => {
    const bytes = load('short-forced.aac')
    const model = decodeAac(bytes, 'short-forced.aac')
    expect(model.error).toBeUndefined()
    const segment = openAacSegment(bytes, model, 0, 100000)!
    expect(segment.frames.some((f) => f.windowSequences.includes(2))).toBe(true)
  })
})
