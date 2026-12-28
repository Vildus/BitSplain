import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

import VorbisSidebar from '@/components/VorbisSidebar.vue'
import VorbisBlocksPanel from '@/components/VorbisBlocksPanel.vue'
import VorbisSpectrumPanel from '@/components/panels/VorbisSpectrumPanel.vue'
import VorbisAudioPanel from '@/components/panels/VorbisAudioPanel.vue'
import BlocksPanel from '@/components/panels/BlocksPanel.vue'
import OverviewPanel from '@/components/panels/OverviewPanel.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { getSampleBytes } from '../helpers/sample-bytes'

function setup() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(getSampleBytes('vorbis-tone')!, 'sample-tone.ogg')
  const timeline = useTimelineStore()
  return { pinia, fileStore, timeline }
}

describe('Vorbis panels', () => {
  it('the sidebar shows the stream config, segment sizes and packet list', () => {
    const { pinia } = setup()
    const wrapper = mount(VorbisSidebar, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="vorbis-sidebar"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('Ogg Vorbis stream')
    expect(wrapper.find('[data-testid="segment-scrubber"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vorbis-segment-size-20"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vorbis-scope-packet-0"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vorbis-close-packet"]').exists()).toBe(true)
  })

  it('changing the segment size reopens the scope and repositions the timeline', async () => {
    const { pinia, fileStore, timeline } = setup()
    const wrapper = mount(VorbisSidebar, { global: { plugins: [pinia] } })
    timeline.goTo(timeline.steps.length - 1)
    await wrapper.find('[data-testid="vorbis-segment-size-5"]').trigger('click')
    const scope = fileStore.activeVorbisScope!
    expect(scope.packetCount).toBe(5)
    expect(timeline.current).toBe(scope.packetStepIndex[0])
  })

  it('Blocks & Codes copies the AAC stage layout without manual codebook controls', async () => {
    const { pinia, timeline } = setup()
    const floorIndex = timeline.steps.findIndex(
      (step) => step.type === 'vorbis:floor-read' && step.book >= 0,
    )
    expect(floorIndex).toBeGreaterThanOrEqual(0)
    const floorStep = timeline.steps[floorIndex]!
    if (floorStep.type !== 'vorbis:floor-read') throw new Error('expected a floor read')
    timeline.goTo(floorIndex)
    const wrapper = mount(VorbisBlocksPanel, { global: { plugins: [pinia] } })
    await flushPromises()

    expect(wrapper.find('[data-testid="vorbis-blocks"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vorbis-packet-detail"]').text()).toContain('packet #0')
    expect(wrapper.find('[data-testid="vorbis-stage-label"]').text()).toContain('floor decode')
    expect(wrapper.find('[data-testid="vorbis-codebook-table"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vorbis-codebook-tree"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="huffman-tree"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="huffman-table"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vorbis-setup-cards"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="vorbis-codebook-auto"]').exists()).toBe(false)
    expect(wrapper.find(`[data-testid="vorbis-codebook-${floorStep.book}"]`).exists()).toBe(false)
    expect(wrapper.find('[data-testid="vorbis-codebook-table"]').attributes('data-active')).toBe('true')
    const row = wrapper.find(`[data-testid="huffman-row-${floorStep.entry}"]`)
    expect(row.attributes('data-current-code')).toBe('true')
    expect(wrapper.find('[data-testid="vorbis-codebook-status"]').text()).toContain(
      `entry ${floorStep.entry}`,
    )
  })

  it('the code view follows floor/residue reads and stays mounted on no-code steps', async () => {
    const { pinia, timeline } = setup()
    const floorIndex = timeline.steps.findIndex(
      (step) => step.type === 'vorbis:floor-read' && step.book >= 0,
    )
    const residueIndex = timeline.steps.findIndex(
      (step, index) => index > floorIndex && step.type === 'vorbis:residue' && step.book !== undefined,
    )
    const rawIndex = timeline.steps.findIndex(
      (step) => step.type === 'vorbis:floor-read' && step.book < 0,
    )
    const synthesisIndex = timeline.steps.findIndex(
      (step, index) => index > rawIndex && step.type === 'vorbis:synthesis',
    )
    expect(floorIndex).toBeGreaterThanOrEqual(0)
    expect(residueIndex).toBeGreaterThan(floorIndex)
    expect(rawIndex).toBeGreaterThanOrEqual(0)
    expect(synthesisIndex).toBeGreaterThan(rawIndex)

    timeline.goTo(floorIndex)
    const wrapper = mount(VorbisBlocksPanel, { global: { plugins: [pinia] } })
    await flushPromises()

    timeline.goTo(residueIndex)
    await wrapper.vm.$nextTick()
    const residueStep = timeline.steps[residueIndex]!
    if (residueStep.type !== 'vorbis:residue' || residueStep.entry === undefined) {
      throw new Error('expected a residue read')
    }
    expect(wrapper.find('[data-testid="vorbis-stage-label"]').text()).toContain('residue decode')
    expect(wrapper.find('[data-testid="vorbis-codebook-table"]').attributes('data-active')).toBe('true')
    expect(
      wrapper.find(`[data-testid="huffman-row-${residueStep.entry}"]`).attributes('data-current-code'),
    ).toBe('true')

    timeline.goTo(rawIndex)
    await wrapper.vm.$nextTick()
    expect(wrapper.find('[data-testid="vorbis-stage-label"]').text()).toContain('floor decode')
    expect(wrapper.find('[data-testid="vorbis-codebook-status"]').text()).toContain(
      'raw floor post bits — no codebook',
    )
    expect(wrapper.find('[data-testid="vorbis-codebook-table"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vorbis-codebook-tree"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vorbis-codebook-table"]').attributes('data-active')).toBe('false')

    timeline.goTo(synthesisIndex)
    await wrapper.vm.$nextTick()
    expect(wrapper.find('[data-testid="vorbis-stage-label"]').text()).toContain(
      'IMDCT + window/overlap-add',
    )
    expect(wrapper.find('[data-testid="vorbis-codebook-status"]').text()).toContain(
      'IMDCT/window/overlap — no codebook',
    )
    expect(wrapper.find('[data-testid="vorbis-codebook-table"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vorbis-codebook-tree"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vorbis-codebook-table"]').attributes('data-active')).toBe('false')
  })

  it('setup cards and setup-step codebook selection live outside the packet scope', async () => {
    const { pinia, fileStore, timeline } = setup()
    fileStore.closeVorbisScope()
    const setupIndex = timeline.steps.findIndex((step) => step.type === 'vorbis:codebook')
    expect(setupIndex).toBeGreaterThanOrEqual(0)
    const setupStep = timeline.steps[setupIndex]!
    if (setupStep.type !== 'vorbis:codebook') throw new Error('expected a codebook setup step')
    timeline.goTo(setupIndex)
    const wrapper = mount(VorbisBlocksPanel, { global: { plugins: [pinia] } })
    await flushPromises()

    expect(wrapper.find('[data-testid="vorbis-setup-cards"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vorbis-packet-detail"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="vorbis-stage-label"]').text()).toContain('stream setup')
    expect(wrapper.text()).toContain('Floor 0')
    expect(wrapper.text()).toContain('Residue 0')
    expect(wrapper.text()).toContain('Mapping 0')
    expect(wrapper.text()).toContain('Mode 0')
    expect(wrapper.text()).not.toContain('Comments')
    expect(wrapper.find('[data-testid="vorbis-codebook-status"]').text()).toContain(
      `setup codebook ${setupStep.codebookIndex}`,
    )
    expect(wrapper.find('[data-testid="vorbis-codebook-table"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vorbis-codebook-tree"]').exists()).toBe(true)
  })

  it('comments live in Overview, not in Blocks & Codes', async () => {
    const { pinia } = setup()
    const overview = mount(OverviewPanel, { global: { plugins: [pinia] } })
    await flushPromises()
    expect(overview.find('[data-testid="vorbis-comments"]').exists()).toBe(true)
    expect(overview.find('[data-testid="vorbis-comments"]').text()).toContain('vendor')
  })

  it('the Spectrum tab has the view switcher, packet/channel chips and a canvas', async () => {
    const { pinia } = setup()
    const wrapper = mount(VorbisSpectrumPanel, { global: { plugins: [pinia] } })
    await flushPromises()
    expect(wrapper.find('[data-testid="spectrum-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vorbis-spectrum-canvas"]').exists()).toBe(true)
    await wrapper.find('[data-testid="vorbis-spectrum-residue"]').trigger('click')
    expect(wrapper.find('[data-testid="vorbis-spectrum-residue"]').classes()).toContain('border-sky-500')
    await wrapper.find('[data-testid="vorbis-spectrum-floor"]').trigger('click')
    expect(wrapper.find('[data-testid="vorbis-spectrum-floor"]').classes()).toContain('border-sky-500')
  })

  it('the Audio tab uses the MP3/AAC waveform controls and overview', () => {
    const { pinia } = setup()
    const wrapper = mount(VorbisAudioPanel, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="audio-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="waveform-canvas"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="audio-playhead-overlay"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="audio-overview"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="audio-play"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="wave-zoom-in"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="wave-zoom-out"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="wave-zoom-fit"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="follow-audio-checkbox"]').exists()).toBe(true)
  })

  it('the Audio tab opens the exact overlap inspector for the packet under the cursor', async () => {
    const { pinia, timeline } = setup()
    const synthesisIndex = timeline.steps.findIndex(
      (step) => step.type === 'vorbis:synthesis' && step.samplesPerChannel > 0,
    )
    expect(synthesisIndex).toBeGreaterThanOrEqual(0)
    timeline.goTo(synthesisIndex)
    const wrapper = mount(VorbisAudioPanel, { global: { plugins: [pinia] } })
    await flushPromises()

    expect(wrapper.find('[data-testid="vorbis-overlap-toggle"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vorbis-overlap-inspector"]').exists()).toBe(false)
    await wrapper.find('[data-testid="vorbis-overlap-toggle"]').trigger('click')
    await flushPromises()

    expect(wrapper.find('[data-testid="vorbis-overlap-inspector"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vorbis-overlap-inspector-canvas"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vorbis-overlap-inspector"]').text()).toContain('hop =')
    expect(wrapper.find('[data-testid="vorbis-overlap-inspector"]').text()).toContain(
      'exact float contributions',
    )
    const waveform = wrapper.find('[data-testid="waveform-canvas"]')
    expect(Number(waveform.attributes('data-overlap-current'))).toBeGreaterThan(0)
    expect(waveform.attributes('data-overlap-previous')).toBeDefined()
  })

  it('the overlap inspector explains the first packet’s priming role', async () => {
    const { pinia, timeline } = setup()
    const firstSynthesis = timeline.steps.findIndex((step) => step.type === 'vorbis:synthesis')
    expect(firstSynthesis).toBeGreaterThanOrEqual(0)
    timeline.goTo(firstSynthesis)
    const wrapper = mount(VorbisAudioPanel, { global: { plugins: [pinia] } })
    await wrapper.find('[data-testid="vorbis-overlap-toggle"]').trigger('click')
    await flushPromises()

    const inspector = wrapper.find('[data-testid="vorbis-overlap-inspector"]')
    expect(inspector.exists()).toBe(true)
    expect(inspector.text()).toContain('first audio packet primes the overlap')
    expect(inspector.text()).toContain('This priming packet produces no PCM')
    expect(wrapper.find('[data-testid="vorbis-overlap-inspector-canvas"]').exists()).toBe(false)
  })

  it('the Audio tab counts the final packet at the end of the timeline', async () => {
    const { pinia, fileStore, timeline } = setup()
    const wrapper = mount(VorbisAudioPanel, { global: { plugins: [pinia] } })
    timeline.goTo(timeline.steps.length - 1)
    await wrapper.vm.$nextTick()
    const segment = fileStore.activeVorbisSegment!
    const samples = segment.pcm.length / segment.channels
    expect(Number(wrapper.attributes('data-decoded-samples'))).toBe(samples)
  })

  it('the Audio tab does not mistake container steps for packet progress after close', async () => {
    const { pinia, fileStore, timeline } = setup()
    fileStore.closeVorbisScope()
    const wrapper = mount(VorbisAudioPanel, { global: { plugins: [pinia] } })
    timeline.goTo(0)
    await wrapper.vm.$nextTick()
    const segment = fileStore.activeVorbisSegment!
    const samples = segment.pcm.length / segment.channels
    expect(Number(wrapper.attributes('data-decoded-samples'))).toBe(samples)
  })

  it('Blocks & Codes shows the packet anatomy for the Vorbis scope', async () => {
    const { pinia, timeline } = setup()
    timeline.goTo(1)
    const wrapper = mount(BlocksPanel, { global: { plugins: [pinia] } })
    await flushPromises()
    expect(wrapper.find('[data-testid="vorbis-packet-detail"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('packet #0')
  })
})