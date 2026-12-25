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

  it('pins with visible feedback, explains the VP8 semantics, and shows the interpolation', async () => {
    const { pinia, fileStore } = setup()
    fileStore.openVp8SampleAt(1)
    await nextTick()
    const wrapper = mount(Vp8MotionPanel, { global: { plugins: [pinia] } })
    await nextTick()
    const model = fileStore.activeVp8SampleModel!
    // Find a SPLITMV sub-block with a fractional (non-copy) phase so
    // the interpolation trace takes the real filter path.
    const mb = model.mbs.find(
      (m) => m.interMode === 9 && m.mv4?.some((mv) => (mv.row & 7) !== 0 || (mv.col & 7) !== 0),
    )!
    expect(mb).toBeDefined()
    const sub = mb.mv4!.findIndex((mv) => (mv.row & 7) !== 0 || (mv.col & 7) !== 0)

    const map = wrapper.findComponent({ name: 'ZoomableCanvas' })
    map.vm.$emit('imageClick', { x: mb.mbCol * 16 + 1, y: mb.mbRow * 16 + 1 })
    await nextTick()
    expect(wrapper.find('[data-testid="vp8-motion-pin-state"]').text()).toContain('pinned')
    expect(wrapper.find('[data-testid="vp8-motion-explanation"]').text()).toContain('SPLITMV')
    expect(wrapper.find('[data-testid="vp8-motion-explanation"]').text()).toContain('chroma MV')

    await wrapper.find(`[data-testid="vp8-motion-subblock-chip-${sub}"]`).trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="vp8-motion-subblock-chip-' + sub + '"]').classes()).toContain('bg-sky-600')
    expect(wrapper.find('[data-testid="vp8-motion-interpolation"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp8-motion-interp-grid"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp8-motion-interp-result"]').text().length).toBeGreaterThan(0)

    // The landing view: the same reference picture, with the source
    // rectangles (the selected sub-block highlighted).
    await wrapper.find('[data-testid="vp8-motion-view-landing"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="vp8-motion-landing-note"]').text()).toContain('reference')
    expect(wrapper.find('[data-testid="vp8-motion-landing-note"]').text()).toContain('sub-block')

    // Click the same MB again: the pin releases (feedback + auto).
    const maps = wrapper.findAllComponents({ name: 'ZoomableCanvas' })
    maps[0]!.vm.$emit('imageClick', { x: mb.mbCol * 16 + 1, y: mb.mbRow * 16 + 1 })
    await nextTick()
    expect(wrapper.find('[data-testid="vp8-motion-pin-state"]').text()).toContain('auto')
  })

  it('hover moves the auto-followed MB and repaints the outline', async () => {
    const { pinia, fileStore } = setup()
    fileStore.openVp8SampleAt(1)
    await nextTick()
    const wrapper = mount(Vp8MotionPanel, { global: { plugins: [pinia] } })
    await nextTick()
    const model = fileStore.activeVp8SampleModel!
    const inter = model.mbs.filter((m) => (m.refFrame ?? 0) !== 0)
    const mb = inter[1] ?? inter[0]!
    const map = wrapper.findComponent({ name: 'ZoomableCanvas' })
    map.vm.$emit('imageHover', { x: mb.mbCol * 16 + 1, y: mb.mbRow * 16 + 1 })
    await nextTick()
    expect(wrapper.find('[data-testid="vp8-motion-pin-state"]').text()).toContain(
      `MB (${mb.mbRow},${mb.mbCol})`,
    )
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