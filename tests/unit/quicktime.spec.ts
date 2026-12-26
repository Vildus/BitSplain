/**
 * QuickTime (.mov) uses the same ISO-BMFF boxes as MP4 but with two
 * layout differences the container parser must respect: the media
 * handler lives in mdia/hdlr (a data handler `alis`/`url ` in minf
 * must not clobber it), and a version-1 sound sample entry wraps its
 * codec config in a `wave` atom.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeMp4, mp4AacModel, openAvcSample } from '@/lib/mp4/mp4-model'
import { openAacSegment } from '@/lib/aac/aac-model'
import { useFileStore } from '@/stores/file-store'

const dir = ensureCorpus('quicktime-corpus', () => runScript('make-quicktime-corpus.py'))

function load(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(dir, name)))
}

function expectSamePcm(actual: Uint8Array, expected: Int16Array, label: string): void {
  const got = new Int16Array(actual.buffer, actual.byteOffset, Math.floor(actual.byteLength / 2))
  expect(got.length, `${label}: sample count`).toBe(expected.length)
  let max = 0
  let exact = 0
  for (let i = 0; i < expected.length; i++) {
    const d = Math.abs(got[i]! - expected[i]!)
    if (d === 0) exact++
    if (d > max) max = d
  }
  expect(max, `${label}: max delta`).toBeLessThanOrEqual(2)
  expect(exact / expected.length, `${label}: bit-exact fraction`).toBeGreaterThanOrEqual(0.98)
}

describe('QuickTime (.mov) container', () => {
  it('keeps the media handlers and finds the wave-wrapped AAC config', () => {
    const bytes = load('quicktime.mov')
    const model = decodeMp4(bytes, 'quicktime.mov')
    expect(model.error).toBeUndefined()
    expect(model.brand).toBe('qt  ')

    const video = model.tracks.find((t) => t.handler === 'vide')
    const audio = model.tracks.find((t) => t.handler === 'soun')
    expect(video, 'video track').toBeDefined()
    expect(audio, 'audio track').toBeDefined()
    // The minf data handler must not have clobbered the media handler.
    expect(model.tracks.some((t) => t.handler === 'alis' || t.handler === 'url ')).toBe(false)

    expect(video!.sampleType).toBe('avc1')
    expect(video!.avcC).toBeDefined()
    expect(model.videoTrack?.id).toBe(video!.id)

    expect(audio!.sampleType).toBe('mp4a')
    expect(audio!.audioObjectType).toBe(0x40)
    expect(audio!.aacConfig?.length).toBeGreaterThan(0)
  })

  it('decodes the AAC track to the ffmpeg PCM oracle', () => {
    const bytes = load('quicktime.mov')
    const model = decodeMp4(bytes, 'quicktime.mov')
    const audio = model.tracks.find((t) => t.handler === 'soun')!
    const aacModel = mp4AacModel(audio, bytes, 'quicktime.mov', bytes.length, model.timescale)
    expect(aacModel.error).toBeUndefined()
    const segment = openAacSegment(bytes, aacModel, 0, 1000)
    expect(segment).not.toBeNull()
    const expectedBytes = readFileSync(join(dir, 'quicktime.pcm'))
    const expected = new Int16Array(
      expectedBytes.buffer,
      expectedBytes.byteOffset,
      Math.floor(expectedBytes.byteLength / 2),
    )
    expectSamePcm(segment!.pcm, expected, 'QuickTime AAC')
  })

  it('opens an AVC sample and makes both tracks selectable in the store', () => {
    const bytes = load('quicktime.mov')
    const model = decodeMp4(bytes, 'quicktime.mov')
    const videoIndex = model.tracks.findIndex((t) => t.handler === 'vide')
    const audioIndex = model.tracks.findIndex((t) => t.handler === 'soun')

    const pinia = createPinia()
    setActivePinia(pinia)
    const store = useFileStore()
    store.loadBytes(bytes, 'quicktime.mov')

    store.selectAvcTrack(videoIndex)
    const activeTrack = store.activeAvcVideoTrack?.track
    expect(activeTrack && 'sampleType' in activeTrack ? activeTrack.sampleType : null).toBe('avc1')
    store.openAvcSampleAt(0)
    expect(store.avcOpenError).toBeNull()
    expect(store.activeAvcSampleIndex).toBe(0)

    store.openMp4AudioTrack(audioIndex)
    expect(store.scopeKind).toBe('aac')
    expect(store.activeAacSegment).not.toBeNull()

    const direct = openAvcSample(model, bytes, 0)
    expect(direct.steps.length).toBeGreaterThan(0)
    expect(direct.frame).toBeDefined()
  })
})