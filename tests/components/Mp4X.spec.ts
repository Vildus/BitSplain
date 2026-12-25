/**
 * The MP4 sidebar (S1): the box tree renders, expands, and jumps to
 * box steps; the tracks and the video sample list (with I-frames
 * marked) show.
 */
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import Mp4Sidebar from '@/components/Mp4Sidebar.vue'
import FlacSidebar from '@/components/FlacSidebar.vue'
import ScopeTrail from '@/components/ScopeTrail.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'
import { getSampleBytes } from '../helpers/sample-bytes'

function setup() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(getSampleBytes('mp4-baseline')!, 'sample-mp4.mp4')
  const timeline = useTimelineStore()
  return { pinia, fileStore, timeline }
}

describe('Mp4Sidebar', () => {
  it('shows the file summary, tracks, and the video sample list', async () => {
    const { pinia } = setup()
    const wrapper = mount(Mp4Sidebar, { global: { plugins: [pinia] } })
    await nextTick()
    const m = useFileStore().model
    if (m?.kind !== 'mp4') throw new Error('expected mp4 model')
    expect(m.error).toBeUndefined()
    expect(wrapper.text()).toContain('MP4')
    expect(wrapper.text()).toContain('1 track')
    // The video samples with each picture kind labelled (from the
    // slice headers — the header line counts them).
    expect(wrapper.text()).toContain('4 samples · 1 I · 3 P')
    const first = wrapper.find('[title*="an I picture — intra-coded"]')
    expect(first.exists()).toBe(true)
    // The rows carry the letters: the sync sample 'I', the rest 'P'
    // (from each slice header's slice_type, not the sync flag), in
    // the order the user asked for: id · kind · time · size.
    expect(wrapper.find('[data-testid="mp4-sample-0"]').text()).toContain('· I')
    expect(wrapper.find('[data-testid="mp4-sample-1"]').text()).toContain('· P')
    expect(wrapper.find('[data-testid="mp4-sample-3"]').text()).toContain('· P')
    const row = wrapper.find('[data-testid="mp4-sample-0"]').text()
    expect(row, 'the row order: id · kind · time · size').toMatch(/1\s*·\s*I\s*·\s*[\d.]+s\s*·\s*[\d,]+ B/)
  })

  it('marks the OPEN sample amber — never the keyframe blue (the two must stay distinguishable)', async () => {
    const { pinia, fileStore } = setup()
    const wrapper = mount(Mp4Sidebar, { global: { plugins: [pinia] } })
    await nextTick()
    // Open a P sample (decode index 1).
    fileStore.openAvcSampleAt(1)
    await nextTick()
    const active = wrapper.find('[data-testid="mp4-sample-1"]')
    const keyframe = wrapper.find('[data-testid="mp4-sample-0"]')
    expect(active.exists()).toBe(true)
    expect(keyframe.exists()).toBe(true)
    // The open row is amber ("this picture"); the I row stays sky —
    // the class STRINGS must differ (they were once indistinguishable).
    expect(active.classes().join(' ')).toContain('border-amber-600')
    expect(keyframe.classes().join(' ')).toContain('border-sky-800')
    expect(active.classes().join(' ')).not.toContain('border-sky')
    // The active marker is a permanent slot — always in the DOM, only
    // its OPACITY changes (no layout shift on open, §4.2).
    expect(active.find('span').classes()).not.toContain('opacity-0')
    expect(keyframe.find('span').classes()).toContain('opacity-0')
  })

  it('the box tree expands and jumps to a box step', async () => {
    const { pinia, timeline } = setup()
    const wrapper = mount(Mp4Sidebar, { global: { plugins: [pinia] } })
    await nextTick()
    // Expand the path down to stsd: moov → trak → mdia → minf → stbl.
    const m = useFileStore().model
    if (m?.kind !== 'mp4') throw new Error('expected mp4 model')
    for (const type of ['moov', 'trak', 'mdia', 'minf', 'stbl']) {
      let box: { type: string; byteStart: number } | null = null
      const find = (nodes: readonly { type: string; byteStart: number; children: unknown }[]): void => {
        for (const b of nodes) {
          if (b.type === type && !box) box = b
          else if (Array.isArray(b.children)) find(b.children as never)
        }
      }
      find(m.boxes)
      expect(box, `find ${type}`).not.toBeNull()
      await wrapper.find(`[data-testid="mp4-box-toggle-${type}-${box!.byteStart}"]`).trigger('click')
      await nextTick()
    }
    // The children render.
    expect(wrapper.text()).toContain('mvhd')
    expect(wrapper.text()).toContain('stsd')
    // Clicking the stsd box (inside stbl) jumps the timeline to its step.
    let stsd: { type: string; byteStart: number; stepIndex: number } | null = null
    const findStsd = (nodes: typeof m.boxes): void => {
      for (const b of nodes) {
        if (b.type === 'stsd') stsd = b
        if (b.children) findStsd(b.children)
      }
    }
    findStsd(m.boxes)
    expect(stsd).not.toBeNull()
    const row = wrapper.find(`[data-testid="mp4-box-stsd-${stsd!.byteStart}"]`)
    expect(row.exists()).toBe(true)
    await row.trigger('click')
    expect(timeline.currentStep?.type).toBe('mp4:box')
    expect((timeline.currentStep as { boxType: string }).boxType).toBe('stsd')
  })
})

describe('Mp4Sidebar — the IDR truth vs the container\'s sync table', () => {
  it('an IDR the sync table does not list still carries the keyframe highlight, with the disagreement named', async () => {
    // The stss-subset corpus fixture: the bitstream's IDRs are all
    // there, but the stss box lists only every other one — a real
    // file shipped this and half its I rows lost the blue highlight
    // (the row keyed on the container hint, not the bitstream).
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { ensureCorpus, runScript } = await import('../helpers/corpus')
    const dir = ensureCorpus('mp4-corpus', () => {
      runScript('make-mp4-corpus.py')
    })
    const bytes = new Uint8Array(readFileSync(join(dir, 'stss-subset.mp4')))

    const pinia = createPinia()
    setActivePinia(pinia)
    const fileStore = useFileStore()
    fileStore.loadBytes(bytes, 'stss-subset.mp4')
    const wrapper = mount(Mp4Sidebar, { global: { plugins: [pinia] } })
    await nextTick()
    const m = useFileStore().model
    if (m?.kind !== 'mp4') throw new Error('expected mp4 model')
    const track = m.videoTrack!

    const unlisted = track.samples.filter((s) => s.idr && !s.sync)
    expect(unlisted.length, 'the fixture really has unlisted IDRs').toBeGreaterThan(4)
    // Every unlisted IDR row keeps the keyframe (sky) tint — the
    // bitstream is the truth the highlight keys on.
    for (const s of unlisted.slice(0, 5)) {
      const row = wrapper.find(`[data-testid="mp4-sample-${s.index}"]`)
      expect(row.exists(), `row ${s.index}`).toBe(true)
      expect(row.classes().join(' '), `row ${s.index} keeps the keyframe tint`).toContain('border-sky-800')
      // The tooltip names the disagreement honestly.
      expect(row.attributes('title'), `row ${s.index} tooltip`).toContain(
        "an IDR — a random-access point the container's sync table does not list",
      )
    }
    // A LISTED IDR row says so, and a non-IDR row never gets the tint.
    const listed = track.samples.find((s) => s.idr && s.sync)!
    const listedRow = wrapper.find(`[data-testid="mp4-sample-${listed.index}"]`)
    expect(listedRow.attributes('title')).toContain('a sync sample — an IDR, a clean random-access point')
    const inter = track.samples.find((s) => !s.idr)!
    const interRow = wrapper.find(`[data-testid="mp4-sample-${inter.index}"]`)
    expect(interRow.classes().join(' ')).not.toContain('border-sky-800')
  })
})

describe('Mp4Sidebar — the tracks section (the container revolution)', () => {
  it('lists tracks with codec chips, and selecting the video track scopes the samples', async () => {
    const { pinia } = setup()
    const wrapper = mount(Mp4Sidebar, { global: { plugins: [pinia] } })
    await nextTick()
    // The track rows: one per track, the codec chip labeled with the
    // registry's name, the supported one carrying the decodable note.
    const track0 = wrapper.find('[data-testid="mp4-track-0"]')
    expect(track0.exists()).toBe(true)
    expect(track0.text()).toContain('video')
    expect(track0.text()).toContain('H.264 / AVC')
    expect(track0.text()).toContain('decodable')
    expect(track0.text()).toContain('samples')
    // Clicking it selects the track: the sample list below is the
    // selected track's (the store's active track).
    await track0.trigger('click')
    const fileStore = useFileStore()
    expect(fileStore.activeAvcTrackIndex).toBe(0)
    expect(fileStore.activeAvcVideoTrack).not.toBeNull()
    // The samples still list (the selected track's).
    expect(wrapper.find('[data-testid="mp4-sample-0"]').exists()).toBe(true)
  })

  it('the global breadcrumb trail gains the sample level on open', async () => {
    const { fileStore } = setup()
    fileStore.openAvcSampleAt(1)
    const wrapper = mount(ScopeTrail)
    await nextTick()
    const crumbs = wrapper.findAll('[data-testid^="scope-trail-"]')
    expect(crumbs.length).toBe(3)
    expect(crumbs[0]!.text()).toContain('.mp4')
    expect(crumbs[1]!.text()).toContain('Video track')
    expect(crumbs[2]!.text()).toContain('sample 2')
    // Clicking the file crumb closes the sample scope (back to the
    // container).
    await crumbs[0]!.trigger('click')
    expect(fileStore.activeAvcSampleIndex).toBe(-1)
  })
})

describe('Mp4Sidebar — the FLAC audio track (the fLaC sample entry)', () => {
  function setupFlac() {
    const pinia = createPinia()
    setActivePinia(pinia)
    const fileStore = useFileStore()
    fileStore.loadBytes(getSampleBytes('mp4-flac')!, 'sample-mp4-flac.mp4')
    const viewStore = useViewStore()
    return { pinia, fileStore, viewStore }
  }

  it('the FLAC chip decodes: clicking the row opens the native FLAC scope', async () => {
    const { pinia, fileStore, viewStore } = setupFlac()
    const wrapper = mount(Mp4Sidebar, { global: { plugins: [pinia] } })
    await nextTick()
    const m = fileStore.model
    if (m?.kind !== 'mp4') throw new Error('expected mp4')
    const flacIndex = m.tracks.findIndex((t) => t.sampleType === 'fLaC')
    expect(flacIndex).toBeGreaterThanOrEqual(0)
    // The chip claims decodable (the registry's fLaC mapping).
    const row = wrapper.find(`[data-testid="mp4-track-${flacIndex}"]`)
    expect(row.text()).toContain('FLAC')
    expect(row.text()).toContain('decodable')
    await row.trigger('click')
    await nextTick()
    // The scope presents as FLAC (the Audio tab) and the row is active.
    expect(fileStore.scopeKind).toBe('flac')
    expect(fileStore.activeFlacAudioTrackIndex).toBe(flacIndex)
    expect(viewStore.activeTab).toBe('audio')
    const scope = fileStore.scopeModel
    expect(scope?.kind).toBe('flac')
    if (scope?.kind !== 'flac') throw new Error('expected flac scope')
    expect(scope.container.frames.length).toBeGreaterThan(0)
    expect(fileStore.activeFlacSegment?.pcm.length).toBeGreaterThan(0)
    // The FLAC sidebar reads the same scope.
    const flacSidebar = mount(FlacSidebar, { global: { plugins: [pinia] } })
    await nextTick()
    expect(flacSidebar.text()).toContain('FLAC')
    // Closing the scope returns to the MP4 container.
    fileStore.closeMkvAudioTrack()
    expect(fileStore.scopeKind).toBe('mp4')
    expect(fileStore.activeFlacAudioTrackIndex).toBe(-1)
  })
})

describe('Mp4Sidebar — the MP3 audio track', () => {
  it('the MP3 chip decodes: clicking the row opens the reconstructed MP3 scope', async () => {
    const { readFileSync } = await import('node:fs')
    const { join } = await import('node:path')
    const { ensureCorpus, runScript } = await import('../helpers/corpus')
    const dir = ensureCorpus('audio-container-corpus', () => {
      runScript('make-audio-container-corpus.py')
    })
    const bytes = new Uint8Array(readFileSync(join(dir, 'mp3-in.mp4')))
    const pinia = createPinia()
    setActivePinia(pinia)
    const fileStore = useFileStore()
    fileStore.loadBytes(bytes, 'mp3-in.mp4')
    const viewStore = useViewStore()
    const wrapper = mount(Mp4Sidebar, { global: { plugins: [pinia] } })
    await nextTick()
    const m = fileStore.model
    if (m?.kind !== 'mp4') throw new Error('expected mp4')
    const mp3Index = m.tracks.findIndex(
      (t) => t.handler === 'soun' && t.audioObjectType === 0x6b,
    )
    expect(mp3Index).toBeGreaterThanOrEqual(0)
    const row = wrapper.find(`[data-testid="mp4-track-${mp3Index}"]`)
    expect(row.text()).toContain('MP3')
    expect(row.text()).toContain('decodable')
    await row.trigger('click')
    await nextTick()
    expect(fileStore.scopeKind).toBe('mp3')
    expect(fileStore.activeFlacAudioTrackIndex).toBe(mp3Index)
    expect(viewStore.activeTab).toBe('audio')
    expect(fileStore.activeMp3Segment?.frames.length).toBeGreaterThan(0)
    expect(fileStore.activeMp3Segment?.pcm.length).toBeGreaterThan(0)
    fileStore.closeMkvAudioTrack()
    expect(fileStore.scopeKind).toBe('mp4')
    expect(fileStore.activeFlacAudioTrackIndex).toBe(-1)
  })
})
