import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { decodeVorbis } from '@/lib/vorbis/vorbis-model'
import { decodeMkv, mkvVorbisModel } from '@/lib/mkv/mkv-model'
import { decodeVorbisSegment } from '@/lib/vorbis/decode-pcm'
import { ensureCorpus, runScript } from '../helpers/corpus'

const corpus = ensureCorpus('vorbis-corpus', () => {
  runScript('make-vorbis-corpus.py')
})

const FIXTURES = [
  'tiny-8k-mono.ogg',
  'clicks-8k.ogg',
  'tone-44k-mono.ogg',
  'stereo-44k.ogg',
  'music-44k-stereo.ogg',
  'noise-48k-stereo.ogg',
  'surround-51-48k.ogg',
]

function readPcm(path: string): Int16Array {
  const bytes = readFileSync(path)
  return new Int16Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 2)
}

describe('Vorbis PCM decode', () => {
  for (const name of FIXTURES) {
    it(`${name} matches libvorbisfile within the float-conversion tolerance`, () => {
      const model = decodeVorbis(new Uint8Array(readFileSync(join(corpus, name))), name)
      expect(model.error).toBeUndefined()
      const meta = JSON.parse(readFileSync(join(corpus, name.replace('.ogg', '.json')), 'utf8'))
      const segment = decodeVorbisSegment(model, 0, 100_000)!
      const reference = readPcm(join(corpus, name.replace('.ogg', '.pcm')))
      expect(segment.sampleRateHz).toBe(meta.sampleRate)
      expect(segment.channels).toBe(meta.channels)
      expect(segment.pcm.length).toBe(meta.samples * meta.channels)
      expect(segment.pcm.length).toBe(reference.length)
      let max = 0
      let exact = 0
      for (let i = 0; i < reference.length; i++) {
        const delta = Math.abs(segment.pcm[i]! - reference[i]!)
        if (delta > max) max = delta
        if (delta === 0) exact++
      }
      expect(max).toBeLessThanOrEqual(1)
      expect(exact / reference.length).toBeGreaterThan(0.7)
    })
  }

  it('a middle segment is sample-exact against the sequential decode', () => {
    const model = decodeVorbis(
      new Uint8Array(readFileSync(join(corpus, 'music-44k-stereo.ogg'))),
      'music.ogg',
    )
    const whole = decodeVorbisSegment(model, 0, 100_000)!
    for (const [index, size] of [[3, 7], [5, 7], [10, 7], [2, 20]] as const) {
      const segment = decodeVorbisSegment(model, index, size)!
      const start = segment.sampleOffset * segment.channels
      const expected = whole.pcm.slice(start, start + segment.pcm.length)
      expect(segment.pcm.length).toBe(expected.length)
      for (let i = 0; i < expected.length; i++) {
        expect(segment.pcm[i]).toBe(expected[i])
      }
    }
  })

  it('a video-bearing Matroska trims DiscardPadding to the exact PCM length', () => {
    const direct = decodeVorbis(
      new Uint8Array(readFileSync(join(corpus, 'video-source.ogg'))),
      'video-source.ogg',
    )
    const directPcm = decodeVorbisSegment(direct, 0, 100_000)!.pcm
    const bytes = new Uint8Array(readFileSync(join(corpus, 'video-vorbis.mkv')))
    const mkv = decodeMkv(bytes, 'video-vorbis.mkv')
    const track = mkv.tracks.find((t) => t.codecId === 'A_VORBIS')!
    const model = mkvVorbisModel(mkv, track, bytes)
    const segment = decodeVorbisSegment(model, 0, 100_000)!
    expect(model.totalSamples).toBe(192000)
    expect(segment.pcm.length).toBe(directPcm.length)
    for (let i = 0; i < directPcm.length; i++) expect(segment.pcm[i]).toBe(directPcm[i])
  })

  it('a Matroska A_VORBIS track decodes the same packets as the Ogg source', () => {
    const direct = decodeVorbis(
      new Uint8Array(readFileSync(join(corpus, 'mkv-source.ogg'))),
      'mkv-source.ogg',
    )
    const directPcm = decodeVorbisSegment(direct, 0, 100_000)!.pcm
    const mkv = decodeMkv(new Uint8Array(readFileSync(join(corpus, 'mkv-vorbis.mkv'))), 'mkv-vorbis.mkv')
    const track = mkv.tracks.find((t) => t.codecId === 'A_VORBIS')!
    expect(track).toBeDefined()
    const model = mkvVorbisModel(mkv, track, new Uint8Array(readFileSync(join(corpus, 'mkv-vorbis.mkv'))))
    const segment = decodeVorbisSegment(model, 0, 100_000)!
    expect(segment.sampleRateHz).toBe(direct.sampleRateHz)
    expect(segment.channels).toBe(direct.identification.channels)
    // The container's DiscardPadding trims the encoder delay/padding;
    // the presented PCM is the same length and sample-for-sample equal
    // to the native Ogg decode (not merely a matching prefix).
    expect(model.totalSamples).toBe(48000)
    expect(segment.pcm.length).toBe(directPcm.length)
    for (let i = 0; i < directPcm.length; i++) expect(segment.pcm[i]).toBe(directPcm[i])
  })

  it('a seek reads only its own packets plus the one-packet overlap anchor', () => {
    const model = decodeVorbis(
      new Uint8Array(readFileSync(join(corpus, 'music-44k-stereo.ogg'))),
      'music.ogg',
    )
    // Warm the timing table (container load does this in the app).
    decodeVorbisSegment(model, 0, 1)
    const start = 35
    for (let i = 0; i < start - 1; i++) {
      Object.defineProperty(model.audioPackets[i]!.source, 'data', {
        get() {
          throw new Error(`packet ${i} must not be read by a middle seek`)
        },
      })
    }
    const segment = decodeVorbisSegment(model, 5, 7)!
    expect(segment.pcm.length).toBeGreaterThan(0)
  })
})