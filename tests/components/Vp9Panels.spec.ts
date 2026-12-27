/** The VP9 panels: Image (final/pipeline/reference chips), the
 *  partition/mode map, DCT coefficients, EC value/bool subtimelines,
 *  the Motion anatomy/landing, and the Playback window. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import Vp9VideoPanel from '@/components/panels/Vp9VideoPanel.vue'
import Vp9ModesPanel from '@/components/panels/Vp9ModesPanel.vue'
import Vp9DctPanel from '@/components/panels/Vp9DctPanel.vue'
import Vp9EcPanel from '@/components/panels/Vp9EcPanel.vue'
import Vp9MotionPanel from '@/components/panels/Vp9MotionPanel.vue'
import Vp9PlaybackPanel from '@/components/panels/Vp9PlaybackPanel.vue'

const dir = ensureCorpus('vp9-corpus', () => {
  runScript('make-vp9-corpus.py')
})

async function setup(name = 'vp9-inter', index = 1) {
  const store = useFileStore()
  store.loadBytes(new Uint8Array(readFileSync(join(dir, `${name}.webm`))), `${name}.webm`)
  const ok = await store.openVp9SampleAtAsync(index)
  const timeline = useTimelineStore()
  timeline.goTo(store.activeVp9SampleModel?.stepStart ?? 0)
  return { store, timeline, ok }
}

const firstCodedBlock = (store: ReturnType<typeof useFileStore>) => {
  const model = store.activeVp9SampleModel!
  const block = model.blocks.find((b) => b.residuals.length > 0)
  if (!block) throw new Error('no coded block')
  return block
}

describe('VP9 panels', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('Image: final default, pipeline views, reference chips and pixel jump', async () => {
    const { store, timeline, ok } = await setup()
    expect(ok).toBe(true)
    const wrapper = mount(Vp9VideoPanel)
    expect(wrapper.find('[data-testid="vp9-image-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp9-view-final"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp9-ref-chips"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp9-view-switcher"]').classes()).toContain('ml-auto')
    await wrapper.find('[data-testid="vp9-view-prefilter"]').trigger('click')
    expect(wrapper.find('[data-testid="vp9-view-prefilter"]').classes()).toContain('bg-sky-600')
    // A pixel click jumps to its block's mode step.
    const block = firstCodedBlock(store)
    const pixel = { x: block.miCol * 8 + 1, y: block.miRow * 8 + 1 }
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })
    canvas.vm.$emit('image-click', pixel)
    await flushPromises()
    expect(timeline.current).toBe(block.modeStepIndex)
  })

  it('Macroblocks: partition/mode map with follow/pin and a readout', async () => {
    const { store, timeline } = await setup()
    const wrapper = mount(Vp9ModesPanel)
    expect(wrapper.find('[data-testid="vp9-modes-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp9-modes-readout"]').text()).toContain('block')
    await wrapper.find('[data-testid="vp9-modes-view-ymode"]').trigger('click')
    expect(wrapper.find('[data-testid="vp9-modes-view-ymode"]').classes()).toContain('bg-sky-600')
    const block = firstCodedBlock(store)
    timeline.goTo(block.modeStepIndex)
    await flushPromises()
    expect(wrapper.find('[data-testid="vp9-modes-readout"]').text()).toContain('block (')
  })

  it('DCT: quant factors, transform units and scan-ordered coefficients', async () => {
    const { store, timeline } = await setup()
    const block = firstCodedBlock(store)
    timeline.goTo(block.modeStepIndex)
    await flushPromises()
    const wrapper = mount(Vp9DctPanel)
    expect(wrapper.find('[data-testid="vp9-dct-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp9-dct-quant"]').text()).toContain('Y')
    expect(wrapper.find('[data-testid="vp9-dct-coeffs"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp9-dct-tu-info"]').text()).toContain('scan')
    const tuButtons = wrapper.findAll('[data-testid^="vp9-dct-tu-"]')
    if (tuButtons.length > 1) {
      await tuButtons[1]!.trigger('click')
      expect(wrapper.find('[data-testid="vp9-dct-tu-1"]').classes()).toContain('bg-sky-600')
    }
  })

  it('EC: value rows and bool decisions, with token bools re-derived on demand', async () => {
    const { store, timeline } = await setup('vp9-superframe', 1)
    const block = firstCodedBlock(store)
    timeline.goTo(block.modeStepIndex)
    await flushPromises()
    const wrapper = mount(Vp9EcPanel)
    expect(wrapper.find('[data-testid="vp9-ec-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp9-ec-strip"]').exists()).toBe(true)
    const tokenIndex = store.activeVp9SampleModel!.steps.findIndex(
      (s, i) => s.type === 'vp9:token' && i >= block.tokenStepIndex,
    )
    expect(tokenIndex).toBeGreaterThan(0)
    timeline.goTo(tokenIndex)
    await flushPromises()
    const tokenWrapper = mount(Vp9EcPanel)
    let strip = false
    for (let i = 0; i < 20 && !strip; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      await flushPromises()
      strip = tokenWrapper.find('[data-testid="vp9-ec-strip"]').exists()
    }
    expect(tokenWrapper.find('[data-testid="vp9-ec-panel"]').exists()).toBe(true)
    expect(tokenWrapper.text()).toContain('token bools re-derived')
    expect(strip).toBe(true)
  })

  it('Motion: anatomy, reference colors and the landing view', async () => {
    const { store, timeline } = await setup()
    const block = firstCodedBlock(store)
    timeline.goTo(block.modeStepIndex)
    await flushPromises()
    const wrapper = mount(Vp9MotionPanel)
    expect(wrapper.find('[data-testid="vp9-motion-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp9-motion-anatomy"]').text()).toContain('block')
    expect(wrapper.find('[data-testid="vp9-motion-landing-caption"]').text()).toContain('slot')
  })

  it('Playback: decode a small window and render its thumbnails', async () => {
    const { store } = await setup('vp9-superframe', 0)
    const wrapper = mount(Vp9PlaybackPanel)
    expect(wrapper.find('[data-testid="vp9-playback-panel"]').exists()).toBe(true)
    await wrapper.find('[data-testid="vp9-play-range-length"]').setValue('3')
    await wrapper.find('[data-testid="vp9-play-decode"]').trigger('click')
    await flushPromises()
    await new Promise((resolve) => setTimeout(resolve, 30))
    await flushPromises()
    expect(store.activeVp9SampleIndex).toBe(0)
    expect(wrapper.find('[data-testid="vp9-play-thumbs"]').exists()).toBe(true)
    expect(wrapper.findAll('[data-testid^="vp9-play-thumb-"]').length).toBeGreaterThan(0)
  })
})
