/** AAC UI: the scope sidebar, the Audio waveform, the Spectrum
 *  coefficient view, Blocks & Codes, and the MP4/MKV container paths
 *  into the same AAC scope. */
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import AacSidebar from '@/components/AacSidebar.vue'
import AacAudioPanel from '@/components/panels/AacAudioPanel.vue'
import AacSpectrumPanel from '@/components/panels/AacSpectrumPanel.vue'
import BlocksPanel from '@/components/panels/BlocksPanel.vue'
import OverviewPanel from '@/components/panels/OverviewPanel.vue'
import Mp4Sidebar from '@/components/Mp4Sidebar.vue'
import MkvSidebar from '@/components/MkvSidebar.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'
import { getSampleBytes } from '../helpers/sample-bytes'
import { ensureCorpus, runScript } from '../helpers/corpus'

function setup(id = 'aac-tone') {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(getSampleBytes(id)!, id)
  const timeline = useTimelineStore()
  const viewStore = useViewStore()
  return { pinia, fileStore, timeline, viewStore }
}

function goToStep(timeline: ReturnType<typeof useTimelineStore>, type: string): void {
  const at = timeline.steps.findIndex((s) => s.type === type)
  expect(at, `find ${type}`).toBeGreaterThanOrEqual(0)
  timeline.goTo(at)
}

describe('AAC panels', () => {
  it('the sidebar shows the stream config, segments and frame list', async () => {
    const { pinia, fileStore, timeline } = setup()
    const wrapper = mount(AacSidebar, { global: { plugins: [pinia] } })
    await nextTick()
    expect(fileStore.scopeKind).toBe('aac')
    expect(wrapper.text()).toContain('AAC-LC stream')
    expect(wrapper.text()).toContain('ADTS transport')
    expect(wrapper.text()).toContain('44,100 Hz')
    expect(wrapper.text()).toContain('frames in this segment')
    expect(wrapper.find('[data-testid="segment-scrubber"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="block-0-0"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('segment 1 of')

    await wrapper.find('[data-testid="block-0-1"]').trigger('click')
    expect(timeline.current).toBeGreaterThanOrEqual(fileStore.activeAacSegment!.frames[1]!.stepStart)
    expect(timeline.current).toBeLessThan(fileStore.activeAacSegment!.frames[1]!.stepEnd)
  })

  it('the Audio tab renders the synthesized waveform and segment position', async () => {
    const { pinia, timeline } = setup()
    goToStep(timeline, 'aac:synthesis')
    const wrapper = mount(AacAudioPanel, { global: { plugins: [pinia] } })
    await nextTick()
    expect(wrapper.find('[data-testid="audio-panel"]').exists()).toBe(true)
    const canvas = wrapper.find('[data-testid="waveform-canvas"]')
    expect(canvas.exists()).toBe(true)
    expect(canvas.attributes('data-view-visible')).toBeDefined()
    expect(wrapper.find('[data-testid="audio-play"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="audio-playhead-overlay"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="audio-playhead-time"]').text()).toContain('playhead')
    expect(wrapper.text()).toContain('44,100 Hz')
    expect(wrapper.text()).toContain('2 ch')
  })

  it('the Spectrum tab shows the coefficient buffer and follows frame/channel selection', async () => {
    const { pinia, timeline } = setup()
    goToStep(timeline, 'aac:spectral')
    const wrapper = mount(AacSpectrumPanel, { global: { plugins: [pinia] } })
    await nextTick()
    expect(wrapper.find('[data-testid="spectrum-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="spectrum-canvas"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="aac-scalefactor-lane"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('dequantized AAC MDCT coefficients')
    expect(wrapper.text()).toContain('scalefactor gain per band')
    expect(wrapper.text()).toContain('lines decoded')
    // The overlay deactivates in place — the lane never disappears.
    await wrapper.find('[data-testid="aac-scalefactors-toggle"]').trigger('click')
    expect(wrapper.find('[data-testid="aac-scalefactor-lane"]').exists()).toBe(true)

    await wrapper.find('[data-testid="spectrum-channel-1"]').trigger('click')
    expect(wrapper.text()).toContain('channel 1')
    const target = wrapper.find('[data-testid="spectrum-frame-1"]')
    await target.trigger('click')
    expect(timeline.current).toBeGreaterThan(0)
  })

  it('Blocks & Codes and Overview render the AAC frame and configuration', async () => {
    const { pinia, timeline } = setup()
    goToStep(timeline, 'aac:spectral')
    const blocks = mount(BlocksPanel, { global: { plugins: [pinia] } })
    await nextTick()
    expect(blocks.find('[data-testid="aac-frame-detail"]').exists()).toBe(true)
    expect(blocks.find('[data-testid="aac-spectral-huffman"]').exists()).toBe(true)
    expect(blocks.find('[data-testid="aac-mini-spectrum"]').exists()).toBe(true)
    expect(blocks.text()).toContain('spectral Huffman decode')

    // Section data: the band map with the current section highlighted.
    goToStep(timeline, 'aac:section')
    await nextTick()
    expect(blocks.find('[data-testid="aac-section-band-map"]').exists()).toBe(true)
    expect(blocks.text()).toContain('section data (band codebooks)')
    expect(blocks.text()).toContain('long window')

    // Scalefactors: the Huffman tree/table and the gain lane.
    goToStep(timeline, 'aac:scalefactor')
    await nextTick()
    expect(blocks.find('[data-testid="aac-scalefactor-huffman"]').exists()).toBe(true)
    expect(blocks.find('[data-testid="aac-scalefactor-band-map"]').exists()).toBe(true)
    expect(blocks.text()).toContain('scalefactor Huffman decode')

    // ICS and synthesis stages render their own anatomy.
    goToStep(timeline, 'aac:ics')
    await nextTick()
    expect(blocks.text()).toContain('window groups')
    expect(blocks.text()).toContain('long window')
    goToStep(timeline, 'aac:synthesis')
    await nextTick()
    expect(blocks.text()).toContain('IMDCT + window/overlap-add')
    expect(blocks.text()).toContain('spectrum snapshots')

    const overview = mount(OverviewPanel, { global: { plugins: [pinia] } })
    await nextTick()
    expect(overview.text()).toContain('AAC-LC')
    expect(overview.text()).toContain('how AAC decodes')
    expect(overview.text()).toContain('channel configuration 2')
  })
})


  it('AAC code tables use the shared table: code order by default, symbol order on demand', async () => {
    const { pinia, timeline } = setup()
    goToStep(timeline, 'aac:spectral')
    const blocks = mount(BlocksPanel, { global: { plugins: [pinia] } })
    await nextTick()

    const spectral = blocks.find('[data-testid="aac-spectral-huffman-table"]')
    expect(spectral.find('[data-testid="huffman-table"]').exists()).toBe(true)
    const spectralRows = () => spectral.findAll('tbody tr')
    const spectralLengths = () => spectralRows().map((r) => Number(r.findAll('td')[2]!.text()))
    const spectralSymbols = () => spectralRows().map((r) => Number(r.findAll('td')[0]!.text()))
    expect(spectralRows().length).toBeGreaterThan(1)
    // Default: by code (length, then code value).
    expect(spectralLengths()).toEqual([...spectralLengths()].sort((a, b) => a - b))
    // The row for the code the timeline is on is marked and highlighted.
    expect(spectral.find('[data-current-code="true"]').exists()).toBe(true)
    expect(spectral.find('[data-current-code="true"]').classes()).toContain('bg-sky-900/60')
    // Switch: by symbol.
    await spectral.find('[data-testid="huffman-sort-symbol"]').trigger('click')
    expect(spectralSymbols()).toEqual([...spectralSymbols()].sort((a, b) => a - b))

    goToStep(timeline, 'aac:scalefactor')
    await nextTick()
    const scalefactor = blocks.find('[data-testid="aac-scalefactor-huffman-table"]')
    expect(scalefactor.find('[data-testid="huffman-table"]').exists()).toBe(true)
    const scalefactorRows = () => scalefactor.findAll('tbody tr')
    const scalefactorLengths = () => scalefactorRows().map((r) => Number(r.findAll('td')[2]!.text()))
    const scalefactorSymbols = () => scalefactorRows().map((r) => Number(r.findAll('td')[0]!.text()))
    expect(scalefactorRows().length).toBeGreaterThan(1)
    expect(scalefactorLengths()).toEqual([...scalefactorLengths()].sort((a, b) => a - b))
    expect(scalefactor.find('[data-current-code="true"]').exists()).toBe(true)
    await scalefactor.find('[data-testid="huffman-sort-symbol"]').trigger('click')
    expect(scalefactorSymbols()).toEqual([...scalefactorSymbols()].sort((a, b) => a - b))
  })

  it('a PNS-bearing middle seek is visibly marked approximate', async () => {
    const dir = ensureCorpus('aac-corpus', () => runScript('make-aac-corpus.py'))
    const bytes = new Uint8Array(readFileSync(join(dir, 'pns-stereo.aac')))
    const pinia = createPinia()
    setActivePinia(pinia)
    const fileStore = useFileStore()
    fileStore.loadBytes(bytes, 'pns-stereo.aac')
    fileStore.setAacSegmentSize(4)
    fileStore.openAacSegmentAt(12)
    expect(fileStore.activeAacSegment?.index).toBe(3)
    expect(fileStore.activeAacSegment?.seekPnsApproximate).toBe(true)
    const sidebar = mount(AacSidebar, { global: { plugins: [pinia] } })
    const audio = mount(AacAudioPanel, { global: { plugins: [pinia] } })
    await nextTick()
    expect(sidebar.find('[data-testid="aac-seek-pns-note"]').text()).toMatch(/PNS noise generator fresh/)
    expect(audio.find('[data-testid="aac-seek-pns-note"]').text()).toMatch(/Approximate seek/)
  })

  it('a HE-AAC file fails visibly in the sidebar and Audio tab', async () => {
    const dir = ensureCorpus('aac-corpus', () => runScript('make-aac-corpus.py'))
    const bytes = new Uint8Array(readFileSync(join(dir, 'he-aac.aac')))
    const pinia = createPinia()
    setActivePinia(pinia)
    const fileStore = useFileStore()
    fileStore.loadBytes(bytes, 'he-aac.aac')
    expect(fileStore.model?.kind).toBe('aac')
    const sidebar = mount(AacSidebar, { global: { plugins: [pinia] } })
    await nextTick()
    expect(sidebar.find('[data-testid="aac-error"]').text()).toMatch(/HE-AAC|SBR/)
    const audio = mount(AacAudioPanel, { global: { plugins: [pinia] } })
    await nextTick()
    expect(audio.find('[data-testid="audio-error"]').text()).toMatch(/HE-AAC|SBR/)
  })


  it('TNS and stereo stages render their live views', async () => {
    const dir = ensureCorpus('aac-corpus', () => runScript('make-aac-corpus.py'))
    for (const [file, type, expected] of [
      ['chirp-tns.aac', 'aac:tns', 'temporal noise shaping'],
      ['ms-stereo.aac', 'aac:stereo', 'stereo reconstruction'],
    ] as const) {
      const pinia = createPinia()
      setActivePinia(pinia)
      const fileStore = useFileStore()
      fileStore.loadBytes(new Uint8Array(readFileSync(join(dir, file))), file)
      fileStore.setAacSegmentSize(1000)
      fileStore.openAacSegmentAt(0)
      const timeline = useTimelineStore()
      goToStep(timeline, type)
      const wrapper = mount(BlocksPanel, { global: { plugins: [pinia] } })
      await nextTick()
      expect(wrapper.text()).toContain(expected)
      if (type === 'aac:tns') expect(wrapper.text()).toContain('coefficients')
      else expect(wrapper.text()).toContain('ms_mask_present')
    }
  })

describe('AAC container scopes', () => {
  it('MP4: the AAC track row opens the AAC scope and the Audio tab', async () => {
    const { pinia, fileStore, viewStore } = setup('mp4-aac')
    const wrapper = mount(Mp4Sidebar, { global: { plugins: [pinia] } })
    await nextTick()
    const m = fileStore.model
    if (m?.kind !== 'mp4') throw new Error('expected mp4')
    const index = m.tracks.findIndex((t) => t.handler === 'soun')
    expect(index).toBeGreaterThanOrEqual(0)
    const row = wrapper.find(`[data-testid="mp4-track-${index}"]`)
    expect(row.text()).toContain('AAC')
    expect(row.text()).toContain('decodable')
    await row.trigger('click')
    await nextTick()
    expect(fileStore.scopeKind).toBe('aac')
    expect(fileStore.activeFlacAudioTrackIndex).toBe(index)
    expect(fileStore.activeAacSegment).not.toBeNull()
    expect(viewStore.activeTab).toBe('audio')

    fileStore.closeMkvAudioTrack()
    expect(fileStore.scopeKind).toBe('mp4')
    expect(fileStore.activeAacSegment).toBeNull()
  })

  it('MKV: the AAC track row opens the AAC scope and the Audio tab', async () => {
    const { pinia, fileStore, viewStore } = setup('mkv-aac')
    const wrapper = mount(MkvSidebar, { global: { plugins: [pinia] } })
    await nextTick()
    const m = fileStore.model
    if (m?.kind !== 'mkv') throw new Error('expected mkv')
    const index = m.tracks.findIndex((t) => t.trackType === 'audio')
    const track = m.tracks[index]!
    expect(track.codecId).toBe('A_AAC')
    expect(track.codec).toMatchObject({ family: 'aac', supported: true })
    const row = wrapper.find(`[data-testid="mkv-track-${index}"]`)
    expect(row.text()).toContain('AAC')
    await row.trigger('click')
    await nextTick()
    expect(fileStore.scopeKind).toBe('aac')
    expect(fileStore.activeMkvAudioTrackIndex).toBe(index)
    expect(fileStore.activeAacSegment).not.toBeNull()
    expect(viewStore.activeTab).toBe('audio')

    fileStore.closeMkvAudioTrack()
    expect(fileStore.scopeKind).toBe('mkv')
    expect(fileStore.activeAacSegment).toBeNull()
  })
})
