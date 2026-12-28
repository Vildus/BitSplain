/**
 * The per-file scope reset (the container revolution's memory-effect
 * lesson): a NEW file begins at the subfile selection. A stale track
 * scope once presented the next file "as decoded" — the scope model
 * read the new MKV and returned the OLD file's opus model, and the
 * stale track index lit the wrong row.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

import { useFileStore } from '@/stores/file-store'
import { useViewStore } from '@/stores/view-store'
import { getSampleBytes } from '../helpers/sample-bytes'
import { ensureCorpus, runScript } from '../helpers/corpus'

const corpus = ensureCorpus('mkv-corpus', () => {
  runScript('make-mkv-corpus.py')
})

async function loadWebm(store: ReturnType<typeof useFileStore>): Promise<void> {
  await store.loadBytes(getSampleBytes('webm-vp9-opus')!, 'sample-webm.webm')
}

async function loadAvcMkv(store: ReturnType<typeof useFileStore>): Promise<void> {
  await store.loadBytes(new Uint8Array(readFileSync(join(corpus, 'mkv-avc-opus.mkv'))), 'mkv-avc-opus.mkv')
}

describe('the per-file scope reset', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('a new MKV after an opened audio track scope presents as the container, not the stale scope', async () => {
    const store = useFileStore()
    await loadWebm(store)
    expect(store.model?.kind).toBe('mkv')
    // Open the Opus audio track (the sidebar's click path).
    await store.openMkvAudioTrack(1)
    expect(store.scopeKind).toBe('opus')
    expect(store.isOpus).toBe(true)
    expect(store.activeMkvAudioTrackIndex).toBe(1)

    // A DIFFERENT mkv file loads: everything scope-shaped resets.
    await loadAvcMkv(store)
    expect(store.model?.kind).toBe('mkv')
    expect(store.activeMediaTrackScope).toBeNull()
    expect(store.activeMkvAudioTrackIndex).toBe(-1)
    expect(store.scopeKind).toBe('mkv')
    expect(store.isOpus).toBe(false)
    // The trail's track crumb (the new file's own default AVC track)
    // must name THIS file's codec — never the stale Opus.
    expect(store.scopeTrail.length).toBe(2)
    expect(store.scopeTrail[1]!.label).toContain('AVC')
    // The opus machinery is gone with the old container.
    expect(store.opusDecode).toBeNull()
    // The timeline walks the new file's container steps, not the
    // stale opus segment walk.
    expect(store.timelineSteps.some((s) => s.type === 'mkv:element')).toBe(true)
    expect(store.timelineSteps.some((s) => s.type === 'opus:toc')).toBe(false)
  })

  it('"Load another file" (reset) leaves nothing of the old file behind', async () => {
    const store = useFileStore()
    await loadWebm(store)
    await store.openMkvAudioTrack(1)
    expect(store.scopeKind).toBe('opus')
    store.reset()
    expect(store.activeMediaTrackScope).toBeNull()
    expect(store.activeMkvAudioTrackIndex).toBe(-1)
    // The AVC state reset() once missed: a stale error box or open
    // sample must not greet the next file.
    await loadAvcMkv(store)
    store.openAvcSampleAt(9999) // a sample that does not exist — the named error path
    expect(store.avcOpenError).toBeTruthy()
    store.reset()
    expect(store.avcOpenError).toBeNull()
    expect(store.activeAvcSampleIndex).toBe(-1)
    // Reload: clean.
    await loadWebm(store)
    expect(store.scopeKind).toBe('mkv')
    expect(store.avcOpenError).toBeNull()
  })

  it('the audio-track scope survives a same-file re-open but not a file change', async () => {
    const store = useFileStore()
    await loadWebm(store)
    await store.openMkvAudioTrack(1)
    // Closing and re-opening the SAME file's track works.
    store.closeMkvAudioTrack()
    expect(store.scopeKind).toBe('mkv')
    await store.openMkvAudioTrack(1)
    expect(store.scopeKind).toBe('opus')
    // And the video sample open drops the audio scope (the scopes
    // are exclusive) — loadBytes is not needed for that, but a NEW
    // LOAD clears everything (covered by the first test).
    store.closeMkvAudioTrack()
    await loadAvcMkv(store)
    expect(store.activeMkvAudioTrackIndex).toBe(-1)
  })

  it('a direct opus reload rebuilds the stream decode (no stale container binding)', async () => {
    const store = useFileStore()
    const opusBytes = getSampleBytes('opus-tone')!
    await store.loadBytes(opusBytes, 'opus-tone.opus')
    expect(store.model?.kind).toBe('opus')
    store.ensureOpusAudio()
    expect(store.opusDecode).not.toBeNull()
    // A new opus file loads: the old decode (bound to the OLD
    // container) must not be reused by ensureOpusAudio's ??=.
    await store.loadBytes(new Uint8Array(opusBytes), 'opus-again.opus')
    expect(store.opusDecode).toBeNull()
    expect(store.activeOpusSegment).toBeNull()
    store.ensureOpusAudio()
    expect(store.opusDecode).not.toBeNull()
  })

  it('the view store resets with the loader (the tab never resurrects)', async () => {
    const viewStore = useViewStore()
    viewStore.setTab('audio')
    const store = useFileStore()
    await loadWebm(store)
    await store.openMkvAudioTrack(1)
    expect(viewStore.activeTab).toBe('audio')
    // The loader flow: reset both the way LoaderView does.
    store.reset()
    viewStore.reset()
    await loadAvcMkv(store)
    // The audio tab is hidden for the container scope; the effective
    // tab falls back — and the UNDERLYING choice is overview too, so
    // opening a future audio track cannot jump the user sideways.
    expect(viewStore.activeTab).toBe('overview')
  })
})
