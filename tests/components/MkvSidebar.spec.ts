/**
 * The MKV sidebar: the element tree renders and jumps, the track rows
 * carry codec capability chips (an unsupported VP9 video track is a
 * badge with a note, the Opus audio track opens its scope), and the
 * active video track's samples list with keyframes marked.
 */
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import MkvSidebar from '@/components/MkvSidebar.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'
import { getSampleBytes } from '../helpers/sample-bytes'

function setup() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(getSampleBytes('webm-vp9-opus')!, 'sample-webm.webm')
  const timeline = useTimelineStore()
  const viewStore = useViewStore()
  return { pinia, fileStore, timeline, viewStore }
}

describe('MkvSidebar', () => {
  it('shows the file summary, both tracks with their codec chips, and honest capability', async () => {
    const { pinia, fileStore } = setup()
    const wrapper = mount(MkvSidebar, { global: { plugins: [pinia] } })
    await nextTick()
    const m = fileStore.model
    if (m?.kind !== 'mkv') throw new Error('expected mkv model')
    expect(m.error).toBeUndefined()
    expect(wrapper.text()).toContain('WebM')
    expect(wrapper.find('[data-testid="mkv-track-0"]').text()).toContain('VP9')
    expect(wrapper.find('[data-testid="mkv-track-1"]').text()).toContain('Opus')
    // The VP9 track is decodable (profile 0) → enabled and claimed.
    const vp9 = wrapper.find('[data-testid="mkv-track-0"]')
    expect(vp9.attributes('disabled')).toBeUndefined()
    expect(vp9.text()).toContain('decodable')
    // The Opus track: supported → clickable.
    const opus = wrapper.find('[data-testid="mkv-track-1"]')
    expect(opus.attributes('disabled')).toBeUndefined()
    expect(opus.text()).toContain('decodable')
  })

  it('the element tree renders the framing and a click jumps to a step', async () => {
    const { pinia, fileStore } = setup()
    const wrapper = mount(MkvSidebar, { global: { plugins: [pinia] } })
    await nextTick()
    const m = fileStore.model
    if (m?.kind !== 'mkv') throw new Error('expected mkv model')
    // The EBML header and Segment elements are in the tree.
    expect(wrapper.text()).toContain('EBML header')
    expect(wrapper.text()).toContain('Segment')
    // Expanding the Segment reveals Info/Tracks/Cluster rows.
    const segmentRow = wrapper.findAll('button').find((b) => b.text().startsWith('Segment'))
    expect(segmentRow).toBeDefined()
    const segTestid = segmentRow!.attributes('data-testid')!
    await wrapper.find(`[data-testid="mkv-el-toggle-${segTestid.replace('mkv-el-', '')}"]`).trigger('click')
    await nextTick()
    expect(wrapper.text()).toContain('Info')
    expect(wrapper.text()).toContain('Tracks')
    expect(wrapper.text()).toContain('Cluster')
    // Clicking a cluster jumps the timeline to its step.
    const timeline = useTimelineStore()
    const cluster = m.elementTree
      .flatMap((e) => e.children)
      .find((e) => e.id === 0x1f43b675)
    expect(cluster).toBeDefined()
    expect(cluster!.stepIndex).toBeGreaterThanOrEqual(0)
    const before = timeline.current
    await wrapper.find(`[data-testid="mkv-el-${cluster!.id}-${cluster!.headerStart}"]`).trigger('click')
    expect(timeline.current).toBe(cluster!.stepIndex)
    void before
  })

  it('opening the Opus audio track presents the opus scope (tabs and steps)', async () => {
    const { pinia, fileStore, viewStore } = setup()
    mount(MkvSidebar, { global: { plugins: [pinia] } })
    await nextTick()
    // The click path the sidebar drives: selectTrack → openMkvAudioTrack.
    await fileStore.openMkvAudioTrack(1)
    viewStore.setTab('audio')
    await nextTick()
    expect(fileStore.scopeKind).toBe('opus')
    expect(fileStore.isOpus).toBe(true)
    const scope = fileStore.scopeModel
    expect(scope?.kind).toBe('opus')
    if (scope?.kind !== 'opus') throw new Error('expected opus scope')
    expect(scope.container.head.channels).toBe(1)
    expect(scope.container.audioPackets.length).toBe(201)
    // The scope's steps are the opus segment walk (an opened segment
    // replaces the container steps — the mp4 lesson, restated).
    expect(fileStore.timelineSteps.length).toBeGreaterThan(0)
    // Closing returns to the container.
    fileStore.closeMkvAudioTrack()
    await nextTick()
    expect(fileStore.scopeKind).toBe('mkv')
    expect(fileStore.activeMkvAudioTrackIndex).toBe(-1)
  })

  it('opening a FLAC audio track presents the native FLAC scope', async () => {
    const pinia = createPinia()
    setActivePinia(pinia)
    const fileStore = useFileStore()
    fileStore.loadBytes(getSampleBytes('mkv-vp8-flac')!, 'sample-mkv-flac.mkv')
    mount(MkvSidebar, { global: { plugins: [pinia] } })
    await nextTick()
    // The FLAC chip is decodable (the registry already claimed it —
    // the decode path now exists).
    expect(fileStore.model?.kind).toBe('mkv')
    const m = fileStore.model
    if (m?.kind !== 'mkv') throw new Error('expected mkv model')
    const flacTrack = m.tracks.find((t) => t.codecId === 'A_FLAC')!
    expect(flacTrack.codec.supported).toBe(true)
    // Open the track: a native FLAC scope (bytes + model).
    fileStore.openMkvAudioTrack(m.tracks.indexOf(flacTrack))
    await nextTick()
    expect(fileStore.scopeKind).toBe('flac')
    expect(fileStore.isFlac).toBe(true)
    const scope = fileStore.scopeModel
    expect(scope?.kind).toBe('flac')
    if (scope?.kind !== 'flac') throw new Error('expected flac scope')
    expect(scope.container.frames.length).toBe(flacTrack.samples.length)
    // The first segment decoded eagerly (the direct-FLAC behavior).
    expect(fileStore.activeFlacSegment?.pcm.length).toBeGreaterThan(0)
    // Closing returns to the container.
    fileStore.closeMkvAudioTrack()
    expect(fileStore.scopeKind).toBe('mkv')
    expect(fileStore.activeMediaTrackBytes).toBeNull()
  })

  it('the breadcrumb trail carries the audio-track scope and pops it', async () => {
    const { pinia, fileStore } = setup()
    mount(MkvSidebar, { global: { plugins: [pinia] } })
    await nextTick()
    await fileStore.openMkvAudioTrack(1)
    await nextTick()
    const trail = fileStore.scopeTrail
    expect(trail.length).toBe(2)
    expect(trail[0]!.level).toBe('file')
    expect(trail[1]!.level).toBe('track')
    expect(trail[1]!.label).toContain('Opus')
    // Closing the audio scope returns to the container, with the
    // default VP9 video track as the track-level crumb (profile 0 is
    // decodable now, so the trail names it).
    fileStore.closeMkvAudioTrack()
    expect(fileStore.scopeTrail.length).toBe(2)
    expect(fileStore.scopeTrail[1]!.level).toBe('track')
    expect(fileStore.scopeTrail[1]!.label).toContain('VP9')
  })

  it('opening an MP3 track presents the MP3 scope (the reservoir survives)', async () => {
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { ensureCorpus, runScript } = await import('../helpers/corpus')
    const dir = ensureCorpus('audio-container-corpus', () => {
      runScript('make-audio-container-corpus.py')
    })
    const bytes = new Uint8Array(readFileSync(join(dir, 'mp3-in.mkv')))
    const pinia = createPinia()
    setActivePinia(pinia)
    const fileStore = useFileStore()
    fileStore.loadBytes(bytes, 'mp3-in.mkv')
    const viewStore = useViewStore()
    mount(MkvSidebar, { global: { plugins: [pinia] } })
    await nextTick()
    const m = fileStore.model
    if (m?.kind !== 'mkv') throw new Error('expected mkv model')
    const track = m.tracks.find((t) => t.codecId === 'A_MPEG/L3')!
    expect(track.codec).toMatchObject({ family: 'mp3', supported: true })
    const index = m.tracks.indexOf(track)
    fileStore.openMkvAudioTrack(index)
    viewStore.setTab('audio')
    await nextTick()
    expect(fileStore.scopeKind).toBe('mp3')
    expect(fileStore.isMp3).toBe(true)
    expect(fileStore.activeMp3Segment?.frames.length).toBeGreaterThan(0)
    expect(fileStore.activeMp3Segment?.pcm.length).toBeGreaterThan(0)
    // Closing returns to the container.
    fileStore.closeMkvAudioTrack()
    expect(fileStore.scopeKind).toBe('mkv')
    expect(fileStore.activeMkvAudioTrackIndex).toBe(-1)
    expect(fileStore.activeMp3Segment).toBeNull()
  })
})
