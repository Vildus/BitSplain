/**
 * Container-hosted audio scopes decode from a REBUILT native stream
 * (FLAC: 'fLaC' + metadata + frames; MP3: concatenated frames), whose
 * byte offsets are not the outer container's. The timeline must show
 * the scope's own container steps + segment steps (never the MKV/MP4
 * container steps), the frame/block step ranges must line up with that
 * timeline, and timelineBytes must expose the buffer the anchors index.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

import { useFileStore } from '@/stores/file-store'
import { getSampleBytes } from '../helpers/sample-bytes'
import { ensureCorpus, runScript } from '../helpers/corpus'

const corpus = ensureCorpus('audio-container-corpus', () => {
  runScript('make-audio-container-corpus.py')
})

function freshStore() {
  setActivePinia(createPinia())
  return useFileStore()
}

function openMkvFlac(store: ReturnType<typeof useFileStore>): void {
  store.loadBytes(getSampleBytes('mkv-vp8-flac')!, 'sample-mkv-flac.mkv')
  const m = store.model
  if (m?.kind !== 'mkv') throw new Error('expected mkv model')
  const index = m.tracks.findIndex((t) => t.codecId === 'A_FLAC')
  expect(index).toBeGreaterThanOrEqual(0)
  store.openMkvAudioTrack(index)
}

function openMp4Flac(store: ReturnType<typeof useFileStore>): void {
  store.loadBytes(getSampleBytes('mp4-flac')!, 'sample-mp4-flac.mp4')
  const m = store.model
  if (m?.kind !== 'mp4') throw new Error('expected mp4 model')
  const index = m.tracks.findIndex((t) => t.sampleType === 'fLaC')
  expect(index).toBeGreaterThanOrEqual(0)
  store.openMp4AudioTrack(index)
}

describe('container-hosted FLAC scope timeline + source bytes', () => {
  for (const [label, open, containerStepPrefix] of [
    ['MKV', openMkvFlac, 'mkv:'],
    ['MP4', openMp4Flac, 'mp4:'],
  ] as const) {
    it(`${label} FLAC presents only the FLAC scope steps, aligned with frame blocks`, () => {
      const store = freshStore()
      open(store)
      expect(store.scopeKind).toBe('flac')
      const scope = store.scopeModel
      if (scope?.kind !== 'flac') throw new Error('expected flac scope')
      const segment = store.activeFlacSegment!
      expect(segment).not.toBeNull()

      // The outer container's framing steps are gone (opening the track
      // REPLACES them, the zip-inner/Opus lesson).
      expect(store.timelineSteps.some((s) => s.type.startsWith(containerStepPrefix))).toBe(false)
      expect(store.timelineSteps.length).toBe(scope.steps.length + segment.steps.length)

      // Frame ranges are in FLAC-scope coordinates and now point at the
      // frame's own first step.
      expect(store.scopeBlocks.length).toBe(segment.frames.length)
      for (const frame of segment.frames) {
        expect(store.timelineSteps[frame.stepStart]).toBeDefined()
        const first = store.timelineSteps[frame.stepStart] as { frameIndex?: number }
        expect(first.frameIndex).toBe(frame.index)
      }

      // The source buffer is the reconstructed FLAC stream, not the
      // container file.
      const source = store.timelineBytes!
      expect(source).toBe(store.activeMediaTrackBytes)
      expect(source).not.toBe(store.bytes)
      expect([...source.slice(0, 4)]).toEqual([0x66, 0x4c, 0x61, 0x43]) // 'fLaC'
      expect([...store.bytes!.slice(0, 4)]).not.toEqual([0x66, 0x4c, 0x61, 0x43])
    })
  }
})

describe('container-hosted MP3 scope timeline + source bytes', () => {
  for (const name of ['mp3-in.mkv', 'mp3-in.mp4']) {
    it(`${name} uses the reconstructed MP3 stream and its own steps`, () => {
      const store = freshStore()
      const bytes = new Uint8Array(readFileSync(join(corpus, name)))
      store.loadBytes(bytes, name)
      const model = store.model
      if (model?.kind === 'mp4') {
        const index = model.tracks.findIndex((t) => t.handler === 'soun')
        store.openMp4AudioTrack(index)
      } else if (model?.kind === 'mkv') {
        const index = model.tracks.findIndex((t) => t.trackType === 'audio')
        store.openMkvAudioTrack(index)
      } else {
        throw new Error('expected a container model')
      }
      expect(store.scopeKind).toBe('mp3')
      const scope = store.scopeModel
      if (scope?.kind !== 'mp3') throw new Error('expected mp3 scope')
      const segment = store.activeMp3Segment!
      expect(segment).not.toBeNull()
      expect(store.timelineSteps.some((s) => s.type.startsWith('mkv:'))).toBe(false)
      expect(store.timelineSteps.some((s) => s.type.startsWith('mp4:'))).toBe(false)
      expect(store.timelineSteps.length).toBe(scope.steps.length + segment.steps.length)
      expect(store.scopeBlocks).toBe(segment.frames)
      const source = store.timelineBytes!
      expect(source).toBe(store.activeMediaTrackBytes)
      expect(source).not.toBe(store.bytes)
      // The rebuilt stream is the native MP3 source (no container bytes).
      expect(source.length).toBeLessThan(store.bytes!.length)
    })
  }
})
