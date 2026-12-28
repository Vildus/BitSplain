import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

import { useFileStore } from '@/stores/file-store'
import { getSampleBytes } from '../helpers/sample-bytes'

function freshStore() {
  setActivePinia(createPinia())
  return useFileStore()
}

describe('Vorbis scopes', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('direct Ogg: segment 0 is the timeline scope, close restores the container', () => {
    const store = freshStore()
    store.loadBytes(getSampleBytes('vorbis-tone')!, 'sample-tone.ogg')
    expect(store.model?.kind).toBe('vorbis')
    expect(store.scopeKind).toBe('vorbis')
    expect(store.isVorbis).toBe(true)
    expect(store.activeVorbisScope).not.toBeNull()
    expect(store.timelineSteps).toBe(store.activeVorbisScope!.steps)
    expect(store.timelineSteps[0]?.type).toBe('vorbis:segment')
    expect(store.scopeBlocks.length).toBe(store.activeVorbisScope!.packets.length)
    expect(store.timelineBytes).toBe(store.bytes)
    const pcm = store.activeVorbisScope!.pcm
    const out = store.scopeOutput
    expect(out.length).toBe(pcm.byteLength)
    expect(out[0]).toBe(pcm[0]! & 0xff)

    store.closeVorbisScope()
    expect(store.timelineSteps).toBe(store.model!.steps)
    expect(store.scopeBlocks).toEqual([])
    expect(store.scopeOutput.length).toBe(0)
  })

  it('direct Ogg: openVorbisSegmentAt switches segments and keeps packet steps aligned', () => {
    const store = freshStore()
    store.loadBytes(getSampleBytes('vorbis-tone')!, 'sample-tone.ogg')
    const size = store.vorbisSegmentSize
    store.openVorbisSegmentAt(size + 2)
    const scope = store.activeVorbisScope!
    expect(scope.index).toBe(1)
    expect(store.timelineSteps).toBe(scope.steps)
    const packet = scope.packets[0]!
    expect(store.timelineSteps[packet.stepStart]?.type).toBe('vorbis:packet')
    expect(packet.stepEnd).toBeGreaterThan(packet.stepStart)
    expect(store.scopeBlocks[0]).toBe(packet)
  })

  it('Matroska A_VORBIS: the track scope prefixes its setup steps and resets cleanly', () => {
    const store = freshStore()
    store.loadBytes(getSampleBytes('mkv-vp8-vorbis')!, 'sample-mkv-vorbis.mkv')
    const m = store.model
    if (m?.kind !== 'mkv') throw new Error('expected mkv')
    const index = m.tracks.findIndex((t) => t.codecId === 'A_VORBIS')
    expect(index).toBeGreaterThanOrEqual(0)
    store.openMkvAudioTrack(index)
    expect(store.scopeKind).toBe('vorbis')
    expect(store.isVorbis).toBe(true)
    const scope = store.scopeModel
    if (scope?.kind !== 'vorbis') throw new Error('expected vorbis scope')
    expect(store.activeVorbisScope).not.toBeNull()
    expect(store.timelineSteps.length).toBe(scope.steps.length + store.activeVorbisScope!.steps.length)
    const packet = store.scopeBlocks[0]!
    expect(packet.stepStart).toBeGreaterThanOrEqual(scope.steps.length)
    expect(store.timelineSteps[packet.stepStart]?.type).toBe('vorbis:packet')
    expect(store.timelineBytes).toBe(store.bytes)

    store.closeMkvAudioTrack()
    expect(store.scopeKind).toBe('mkv')
    expect(store.activeVorbisScope).toBeNull()
    expect(store.activeMediaTrackScope).toBeNull()
  })

  it('loading another file clears Vorbis state', async () => {
    const store = freshStore()
    store.loadBytes(getSampleBytes('vorbis-tone')!, 'sample-tone.ogg')
    expect(store.activeVorbisScope).not.toBeNull()
    await store.loadBytes(getSampleBytes('opus-tone')!, 'sample-tone.opus')
    expect(store.scopeKind).toBe('opus')
    expect(store.activeVorbisScope).toBeNull()
    expect(store.activeVorbisSegment).toBeNull()
    expect(store.vorbisOpenError).toBeNull()
  })
})