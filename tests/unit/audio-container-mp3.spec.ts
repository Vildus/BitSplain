/**
 * MP3 in MP4/MKV (the container revolution's audio scope). The
 * container's frame samples are concatenated in decode order, so the
 * native MP3 decoder sees the same byte stream — including the bit
 * reservoir's backward references. The fixture muxes one native MP3
 * into both containers; the direct source decode is the oracle.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeMp4 } from '@/lib/mp4/mp4-model'
import { decodeMkv } from '@/lib/mkv/mkv-model'
import { decodeMp3, openMp3Segment } from '@/lib/mp3/mp3-model'
import { decodeOpus } from '@/lib/opus/opus-model'
import { decodeOpusPcm, decodeOpusSegment, startOpusStreamDecode } from '@/lib/opus/decode-pcm'
import { mp4SampleEntryCodec } from '@/formats/media-codecs'
import { useFileStore } from '@/stores/file-store'

const dir = ensureCorpus('audio-container-corpus', () => {
  runScript('make-audio-container-corpus.py')
})

function load(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(dir, name)))
}

describe('MP3 in MP4/MKV', () => {
  it('labels the mp4a object type as MP3, not AAC', () => {
    const bytes = load('mp3-in.mp4')
    const model = decodeMp4(bytes, 'mp3-in.mp4')
    const audio = model.tracks.find((t) => t.handler === 'soun')!
    expect(audio.sampleType).toBe('mp4a')
    expect(audio.audioObjectType).toBe(0x6b)
    expect(mp4SampleEntryCodec(audio.sampleType, audio.audioObjectType)).toMatchObject({
      family: 'mp3',
      label: 'MP3',
      supported: true,
    })
  })

  it('opens both containers as an MP3 scope with the native PCM', () => {
    const source = load('source.mp3')
    const direct = decodeMp3(source, 'source.mp3')
    // The source's frame 0 is a Xing/Info metadata frame; the muxers
    // drop it, so container frame i is native frame i+1.
    for (const frame of [0, 10, 20]) {
      const expected = openMp3Segment(source, direct, frame + 1, 1)!
      for (const name of ['mp3-in.mp4', 'mp3-in.mkv']) {
        const bytes = load(name)
        const pinia = createPinia()
        setActivePinia(pinia)
        const store = useFileStore()
        store.loadBytes(bytes, name)
        const model = store.model!
        if (model.kind === 'mp4') {
          const index = model.tracks.findIndex((t) => t.handler === 'soun')
          store.openMp4AudioTrack(index)
        } else if (model.kind === 'mkv') {
          const index = model.tracks.findIndex((t) => t.trackType === 'audio')
          store.openMkvAudioTrack(index)
        } else {
          throw new Error(`unexpected container ${model.kind}`)
        }
        expect(store.scopeKind).toBe('mp3')
        store.setMp3SegmentSize(1)
        store.openMp3SegmentAt(frame)
        const actual = store.activeMp3Segment!
        expect(actual.frames.map((f) => f.index)).toEqual([frame])
        expect(actual.pcm).toEqual(expected.pcm)
      }
    }
  })

  it('MKV names the track A_MPEG/L3', () => {
    const model = decodeMkv(load('mp3-in.mkv'), 'mp3-in.mkv')
    const track = model.tracks.find((t) => t.trackType === 'audio')!
    expect(track.codecId).toBe('A_MPEG/L3')
    expect(track.codec).toMatchObject({ family: 'mp3', supported: true })
  })

  it('Opus in MP4: the dOps box reconstructs the OpusHead and the packets decode', async () => {
    const bytes = load('opus-in.mp4')
    const model = decodeMp4(bytes, 'opus-in.mp4')
    const track = model.tracks.find((t) => t.handler === 'soun')!
    expect(track.sampleType).toBe('Opus')
    expect(track.dOps).toBeDefined()

    // Native source decode (the oracle).
    const source = load('source.opus')
    const native = decodeOpus(source, 'source.opus')
    const nativePcm = decodeOpusPcm(source, native.container)

    const pinia = createPinia()
    setActivePinia(pinia)
    const store = useFileStore()
    await store.loadBytes(bytes, 'opus-in.mp4')
    await store.openMp4AudioTrack(model.tracks.indexOf(track))
    expect(store.scopeKind).toBe('opus')
    const scope = store.scopeModel
    if (scope?.kind !== 'opus') throw new Error('expected opus scope')
    expect(scope.container.head).toMatchObject({
      channels: native.container.head.channels,
      preSkip: native.container.head.preSkip,
      inputSampleRate: native.container.head.inputSampleRate,
      outputGain: native.container.head.outputGain,
      mappingFamily: native.container.head.mappingFamily,
    })
    // Decode through the scope's packet ranges (the original MP4
    // bytes) and compare with the native decode.
    const decode = startOpusStreamDecode(scope.container)
    const segment = decodeOpusSegment(decode, bytes, scope.container, 0, 1000)!
    // The scope's segment is the RAW decode (pre-skip included); the
    // native whole-file decode trims the OpusHead pre-skip and the
    // container's totalSamples. Apply the same trim here.
    const skip = scope.container.head.preSkip * scope.container.head.channels
    const trimmed = segment.pcm.slice(skip, skip + nativePcm.pcm.length)
    expect(trimmed).toEqual(nativePcm.pcm)
  })
})