/**
 * The VP8 Motion tab (stage B): the vector map, the reference strip
 * with sample provenance, and the selected MB's anatomy (including
 * the SPLITMV sub-vector grid). Inter frames only — a keyframe has
 * nothing to show.
 */
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import Vp8MotionPanel from '@/components/panels/Vp8MotionPanel.vue'
import { useFileStore } from '@/stores/file-store'
import { getSampleBytes } from '../helpers/sample-bytes'

function setup() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(getSampleBytes('webm-vp8-opus')!, 'sample-vp8.webm')
  return { pinia, fileStore }
}

describe('the VP8 Motion tab', () => {
  it('shows the inter frame\'s reference-colored map, provenance, and MB anatomy', async () => {
    const { pinia, fileStore } = setup()
    fileStore.openVp8SampleAt(1)
    await nextTick()
    const wrapper = mount(Vp8MotionPanel, { global: { plugins: [pinia] } })
    await nextTick()

    expect(wrapper.find('[data-testid="vp8-motion-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp8-motion-map"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp8-motion-anatomy"]').exists()).toBe(true)
    // The reference strip names all three buffers and their samples
    // (the state cache threads the sample indices).
    const text = wrapper.text()
    expect(text).toContain('last reference')
    expect(text).toContain('golden reference')
    expect(text).toContain('alt-ref reference')
    expect(text).toMatch(/sample \d+/)
    // The frame's SPLITMV macroblocks carry sixteen sub-vectors.
    expect(text).toContain('SPLITMV')
    expect(wrapper.find('[data-testid="vp8-motion-anatomy"]').text()).toContain('4×4 sub-block vectors')
  })

  it('a keyframe has nothing to show (it references nothing)', async () => {
    const { pinia, fileStore } = setup()
    fileStore.openVp8SampleAt(0)
    await nextTick()
    const wrapper = mount(Vp8MotionPanel, { global: { plugins: [pinia] } })
    await nextTick()
    expect(wrapper.find('[data-testid="vp8-motion-panel"]').text()).toContain('references nothing')
  })
})