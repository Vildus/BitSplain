/**
 * AVC in Matroska (the container revolution's closeout): the same
 * sample scope must serve the Image, Motion and reference views it
 * serves for MP4 — not just the codes tab and the player.
 */
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import AvcImagePanel from '@/components/panels/AvcImagePanel.vue'
import AvcMotionPanel from '@/components/panels/AvcMotionPanel.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { getSampleBytes } from '../helpers/sample-bytes'

function setup() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(getSampleBytes('mkv-avc-opus')!, 'sample-mkv-avc.mkv')
  const timeline = useTimelineStore()
  return { pinia, fileStore, timeline }
}

describe('AVC in MKV', () => {
  it('opens an inter sample with the Image tab reference views and vectors', async () => {
    const { pinia, fileStore, timeline } = setup()
    const index = fileStore.avcVideoTracks[0]!.track.samples.findIndex((s) => !s.sync)
    expect(index, 'the fixture has an inter sample').toBeGreaterThan(0)
    fileStore.openAvcSampleAt(index)
    await nextTick()
    expect(fileStore.activeAvcSampleIndex).toBe(index)
    expect(fileStore.scopeKind).toBe('mkv')
    expect(timeline.steps.some((s) => s.type === 'avc:mb')).toBe(true)

    const wrapper = mount(AvcImagePanel, { global: { plugins: [pinia] } })
    await nextTick()
    expect(wrapper.find('[data-testid="avc-image-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="avc-ref-chips"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="avc-ref-chip-l0-0"]').exists()).toBe(true)
    // The vector overlay is available on the inter frame.
    expect(wrapper.find('[data-testid="avc-overlay-vectors"]').exists()).toBe(true)
    // Pinning a reference picture stays inside the sample scope.
    await wrapper.find('[data-testid="avc-ref-chip-l0-0"]').trigger('click')
    await nextTick()
    expect(fileStore.avcRefView).toMatchObject({ list: 0, refIdx: 0 })
    expect(wrapper.find('[data-testid="avc-image-panel"]').text()).toContain('reference picture')
    await wrapper.find('[data-testid="avc-ref-chip-frame"]').trigger('click')
    await nextTick()
    expect(fileStore.avcRefView).toBeNull()
  })

  it('the Motion tab serves the MKV-hosted inter sample', async () => {
    const { pinia, fileStore, timeline } = setup()
    const index = fileStore.avcVideoTracks[0]!.track.samples.findIndex((s) => !s.sync)
    fileStore.openAvcSampleAt(index)
    await nextTick()
    const mbStep = timeline.steps.findIndex((s) => s.type === 'avc:mb' && s.mbIndex > 0)
    expect(mbStep).toBeGreaterThan(0)
    timeline.goTo(mbStep)
    await nextTick()
    const wrapper = mount(AvcMotionPanel, { global: { plugins: [pinia] } })
    await nextTick()
    expect(wrapper.find('[data-testid="avc-motion-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="avc-motion-anatomy"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="avc-motion-interpolation"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="avc-motion-dpb"]').exists()).toBe(true)
  })
})