import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

import VorbisSidebar from '@/components/VorbisSidebar.vue'
import VorbisSetupPanel from '@/components/panels/VorbisSetupPanel.vue'
import VorbisSpectrumPanel from '@/components/panels/VorbisSpectrumPanel.vue'
import VorbisAudioPanel from '@/components/panels/VorbisAudioPanel.vue'
import BlocksPanel from '@/components/panels/BlocksPanel.vue'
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

  it('the Setup tab shows codebooks, the tree/table and floor/residue/mode cards', async () => {
    const { pinia } = setup()
    const wrapper = mount(VorbisSetupPanel, { global: { plugins: [pinia] } })
    await flushPromises()
    expect(wrapper.find('[data-testid="vorbis-setup"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vorbis-codebook-0"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="huffman-tree"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="huffman-table"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('Floor 0')
    expect(wrapper.text()).toContain('Residue 0')
    expect(wrapper.text()).toContain('Mapping 0')
    expect(wrapper.text()).toContain('Mode 0')
    await wrapper.find('[data-testid="vorbis-codebook-34"]').trigger('click')
    expect(wrapper.text()).toContain('81')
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

  it('the Audio tab has a waveform, overview and play control', () => {
    const { pinia } = setup()
    const wrapper = mount(VorbisAudioPanel, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="audio-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="waveform-canvas"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="audio-overview"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="audio-play"]').exists()).toBe(true)
  })

  it('the Audio tab counts the final packet at the end of the timeline', async () => {
    const { pinia, fileStore, timeline } = setup()
    const wrapper = mount(VorbisAudioPanel, { global: { plugins: [pinia] } })
    timeline.goTo(timeline.steps.length - 1)
    await wrapper.vm.$nextTick()
    const segment = fileStore.activeVorbisSegment!
    const samples = segment.pcm.length / segment.channels
    expect(wrapper.text()).toContain(`${samples.toLocaleString()} of ${samples.toLocaleString()} samples decoded`)
  })

  it('the Audio tab does not mistake container steps for packet progress after close', async () => {
    const { pinia, fileStore, timeline } = setup()
    fileStore.closeVorbisScope()
    const wrapper = mount(VorbisAudioPanel, { global: { plugins: [pinia] } })
    timeline.goTo(0)
    await wrapper.vm.$nextTick()
    const segment = fileStore.activeVorbisSegment!
    const samples = segment.pcm.length / segment.channels
    expect(wrapper.text()).toContain(`${samples.toLocaleString()} of ${samples.toLocaleString()} samples decoded`)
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