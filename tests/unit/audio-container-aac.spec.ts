/**
 * AAC in MP4 and Matroska (the container-revolution audio scopes).
 * MP4 carries the AudioSpecificConfig in esds DecoderSpecificInfo and
 * an edit list for encoder priming; Matroska carries the same config
 * in CodecPrivate. Both must decode to the ffmpeg container oracle.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeMp4 } from '@/lib/mp4/mp4-model'
import { decodeMkv } from '@/lib/mkv/mkv-model'
import { useFileStore } from '@/stores/file-store'

const dir = ensureCorpus('aac-corpus', () => runScript('make-aac-corpus.py'))

function load(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(dir, name)))
}
function pcm(name: string): Int16Array {
  const b = readFileSync(join(dir, name))
  return new Int16Array(b.buffer, b.byteOffset, Math.floor(b.byteLength / 2))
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

describe('AAC container scopes', () => {
  it('reads the MP4 AudioSpecificConfig and edit list, then decodes', () => {
    const bytes = load('tone-stereo.mp4')
    const model = decodeMp4(bytes, 'tone-stereo.mp4')
    const track = model.tracks.find((t) => t.handler === 'soun')!
    expect(track.sampleType).toBe('mp4a')
    expect(track.audioObjectType).toBe(0x40)
    expect(track.aacConfig).toBeDefined()
    expect(track.aacConfig!.length).toBeGreaterThan(0)
    expect(track.editList?.length).toBeGreaterThan(0)
    expect(model.timescale).toBeGreaterThan(0)

    const pinia = createPinia()
    setActivePinia(pinia)
    const store = useFileStore()
    store.loadBytes(bytes, 'tone-stereo.mp4')
    const index = model.tracks.indexOf(track)
    store.openMp4AudioTrack(index)
    store.setAacSegmentSize(1000)
    store.openAacSegmentAt(0)
    expect(store.scopeKind).toBe('aac')
    expect(store.activeAacSegment).not.toBeNull()
    expectSamePcm(store.activeAacSegment!.pcm, pcm('tone-stereo-mp4.pcm'), 'MP4 AAC')
  })

  it('decodes a 7.1 MP4 AAC track in the native output channel order', () => {
    const bytes = load('surround-7_1.mp4')
    const model = decodeMp4(bytes, 'surround-7_1.mp4')
    const track = model.tracks.find((t) => t.handler === 'soun')!
    expect(track.aacConfig).toBeDefined()
    const pinia = createPinia()
    setActivePinia(pinia)
    const store = useFileStore()
    store.loadBytes(bytes, 'surround-7_1.mp4')
    store.openMp4AudioTrack(model.tracks.indexOf(track))
    store.setAacSegmentSize(1000)
    store.openAacSegmentAt(0)
    expect(store.scopeKind).toBe('aac')
    const scope = store.scopeModel
    if (scope?.kind !== 'aac') throw new Error('expected aac scope')
    expect(scope.config.channels).toBe(8)
    expectSamePcm(store.activeAacSegment!.pcm, pcm('surround-7_1-mp4.pcm'), '7.1 MP4 AAC')
  })

  it('reads the Matroska CodecPrivate and decodes the track', () => {
    const bytes = load('tone-stereo.mkv')
    const model = decodeMkv(bytes, 'tone-stereo.mkv')
    const track = model.tracks.find((t) => t.trackType === 'audio')!
    expect(track.codecId).toBe('A_AAC')
    expect(track.codecPrivate).toBeDefined()
    expect(track.codecPrivateOffset).toBeGreaterThan(0)

    const pinia = createPinia()
    setActivePinia(pinia)
    const store = useFileStore()
    store.loadBytes(bytes, 'tone-stereo.mkv')
    const index = model.tracks.indexOf(track)
    store.openMkvAudioTrack(index)
    store.setAacSegmentSize(1000)
    store.openAacSegmentAt(0)
    expect(store.scopeKind).toBe('aac')
    expect(store.activeAacSegment).not.toBeNull()
    expectSamePcm(store.activeAacSegment!.pcm, pcm('tone-stereo-mkv.pcm'), 'MKV AAC')
  })
})
