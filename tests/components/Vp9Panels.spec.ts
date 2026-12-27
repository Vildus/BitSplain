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
    expect(wrapper.find('[data-testid="vp9-ref-frame"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp9-view-switcher"]').classes()).toContain('ml-auto')
    expect(wrapper.find('[data-testid="vp9-overlay-panel"]').exists()).toBe(true)
    // Row reveal: nothing is complete at the member's first step,
    // and the whole picture is complete at its last step.
    const pixelCanvas = wrapper.findComponent({ name: 'PixelCanvas' })
    expect(pixelCanvas.props('completedCount')).toBe(0)
    const last = store.activeVp9SampleModel!.stepEnd - 1
    timeline.goTo(last)
    await flushPromises()
    expect(pixelCanvas.props('completedCount')).toBe(store.activeVp9SampleModel!.height)
    await wrapper.find('[data-testid="vp9-view-prefilter"]').trigger('click')
    expect(wrapper.find('[data-testid="vp9-view-prefilter"]').classes()).toContain('text-sky-200')
    // The vector overlay deactivates with the reference view (the
    // painter is removed, not just the buttons dimmed).
    await wrapper.find('[data-testid="vp9-overlay-vectors"]').trigger('click')
    store.pinVp9Ref('last')
    await flushPromises()
    expect(wrapper.find('[data-testid="vp9-overlay-panel"]').classes()).toContain('opacity-30')
    expect(pixelCanvas.props('overlayPaint')).toBeNull()
    store.clearVp9RefView()
    await flushPromises()
    // A pixel click jumps to its block's mode step.
    const block = firstCodedBlock(store)
    const pixel = { x: block.miCol * 8 + 1, y: block.miRow * 8 + 1 }
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })
    canvas.vm.$emit('image-click', pixel)
    await flushPromises()
    expect(timeline.current).toBe(block.modeStepIndex)
  })

  it('Image: overlay opacity is literal for map fills, outlines and arrows', async () => {
    const { store, timeline } = await setup()
    timeline.goTo(store.activeVp9SampleModel!.stepEnd - 1)
    const wrapper = mount(Vp9VideoPanel)
    await flushPromises()
    const paintOf = () =>
      wrapper.findComponent({ name: 'PixelCanvas' }).props('overlayPaint') as
        | ((ctx: CanvasRenderingContext2D, vp: { zoom: number }) => void)
        | null
    const draws: { kind: 'fill' | 'stroke'; style: string; alpha: number }[] = []
    let currentAlpha = 1
    let currentFill = ''
    let currentStroke = ''
    const recordCtx = {
      save() {}, restore() {}, beginPath() {}, rect() {}, moveTo() {}, lineTo() {},
      fillRect() { draws.push({ kind: 'fill', style: currentFill, alpha: currentAlpha }) },
      stroke() { draws.push({ kind: 'stroke', style: currentStroke, alpha: currentAlpha }) },
      set globalAlpha(v: number) { currentAlpha = v },
      get globalAlpha(): number { return currentAlpha },
      set fillStyle(v: string) { currentFill = v },
      get fillStyle(): string { return currentFill },
      set strokeStyle(v: string) { currentStroke = v },
      get strokeStyle(): string { return currentStroke },
      lineWidth: 1,
    } as unknown as CanvasRenderingContext2D

    // A map overlay: every leaf-block fill and the partition outline
    // draw at the slider's literal 50%, with solid colors only.
    await wrapper.find('[data-testid="vp9-overlay-modes"]').trigger('click')
    await flushPromises()
    let paint = paintOf()
    expect(paint).toBeTypeOf('function')
    paint!(recordCtx, { zoom: 1 })
    expect(draws.length).toBeGreaterThan(0)
    expect(draws.every((d) => Math.abs(d.alpha - 0.5) < 1e-6)).toBe(true)
    expect(draws.every((d) => !d.style.includes('rgba'))).toBe(true)

    // The vectors overlay: reference fills, the solid partition
    // outline and the arrows all share the SAME literal alpha.
    await wrapper.find('[data-testid="vp9-overlay-vectors"]').trigger('click')
    await flushPromises()
    draws.length = 0
    paint = paintOf()
    paint!(recordCtx, { zoom: 1 })
    expect(draws.some((d) => d.kind === 'fill')).toBe(true)
    expect(draws.some((d) => d.kind === 'stroke' && d.style === 'rgb(15, 23, 42)')).toBe(true)
    expect(draws.some((d) => d.kind === 'stroke' && d.style !== 'rgb(15, 23, 42)')).toBe(true)
    expect(draws.every((d) => Math.abs(d.alpha - 0.5) < 1e-6)).toBe(true)
    expect(draws.every((d) => !d.style.includes('rgba'))).toBe(true)

    await wrapper.find('[data-testid="vp9-overlay-opacity"]').setValue(100)
    await flushPromises()
    draws.length = 0
    paint = paintOf()
    paint!(recordCtx, { zoom: 1 })
    expect(draws.length).toBeGreaterThan(0)
    expect(draws.every((d) => Math.abs(d.alpha - 1) < 1e-6)).toBe(true)
  })

  it('Image: row reveal is tile-correct and completes at the end', async () => {
    const { store, timeline } = await setup('vp9-tiles', 0)
    const wrapper = mount(Vp9VideoPanel)
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })
    timeline.goTo(store.activeVp9SampleModel!.stepEnd - 1)
    await flushPromises()
    expect(canvas.props('completedCount')).toBe(store.activeVp9SampleModel!.height)
  })

  it('Image: a show-existing frame is a complete picture from step 0', async () => {
    const { store } = await setup('vp9-intra-only', 1)
    const wrapper = mount(Vp9VideoPanel)
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })
    expect(canvas.props('completedCount')).toBe(store.activeVp9SampleModel!.height)
  })

  it('Macroblocks: partition/mode map with follow/pin and a readout', async () => {
    const { store, timeline } = await setup()
    const wrapper = mount(Vp9ModesPanel)
    expect(wrapper.find('[data-testid="vp9-modes-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp9-modes-readout"]').text()).toContain('block')
    expect(wrapper.find('[data-testid="vp9-modes-legend"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp9-member-chips"]').exists()).toBe(true)
    await wrapper.find('[data-testid="vp9-modes-view-ymode"]').trigger('click')
    expect(wrapper.find('[data-testid="vp9-modes-view-ymode"]').classes()).toContain('bg-sky-600')
    const block = firstCodedBlock(store)
    timeline.goTo(block.modeStepIndex)
    await flushPromises()
    expect(wrapper.find('[data-testid="vp9-modes-readout"]').text()).toContain('block (')
  })

  it('DCT: quant cards, natural-order coefficients and the calculation pipeline', async () => {
    const { store, timeline } = await setup()
    const block = firstCodedBlock(store)
    const steps = store.activeVp9SampleModel!.steps
    let lastToken = block.tokenStepIndex
    for (let i = block.tokenStepIndex; i < steps.length; i++) {
      const s = steps[i]!
      if (s.type === 'vp9:token' && s.blockIndex === block.blockIndex) lastToken = i
      else if (i > block.tokenStepIndex && s.type === 'vp9:block') break
    }
    timeline.goTo(lastToken)
    await flushPromises()
    const wrapper = mount(Vp9DctPanel)
    expect(wrapper.find('[data-testid="vp9-dct-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp9-dct-quant"]').text()).toContain('Y')
    expect(wrapper.find('[data-testid="vp9-dct-coeffs"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp9-dct-pipeline"]').exists()).toBe(true)
    const tuButtons = wrapper.findAll('[data-testid="vp9-dct-selector"] [data-testid^="vp9-dct-tu-"]')
    if (tuButtons.length > 1) {
      await tuButtons[1]!.trigger('click')
      expect(wrapper.find('[data-testid="vp9-dct-tu-1"]').classes()).toContain('bg-sky-600')
    }
    await new Promise((resolve) => setTimeout(resolve, 20))
    await flushPromises()
    expect(wrapper.find('[data-testid="vp9-dct-prediction"]').exists()).toBe(true)
    // The top grid keeps the reconstructed block beside the quant cards.
    const top = wrapper.find('[data-testid="vp9-dct-top"]')
    expect(top.find('[data-testid="vp9-dct-quant"]').exists()).toBe(true)
    expect(top.find('[data-testid="vp9-dct-reconstructed"]').exists()).toBe(true)
    // Default view: only the followed TU's grid; the toggle shows all.
    const grids = () => wrapper.findAll('[data-testid^="vp9-dct-grid-"]')
    expect(grids().length).toBe(1)
    const allPlanes = wrapper.find('[data-testid="vp9-dct-all-planes"]')
    await allPlanes.trigger('click')
    expect(grids().length).toBe(tuButtons.length)
    expect(allPlanes.classes()).toContain('bg-sky-600')
    await allPlanes.trigger('click')
    expect(grids().length).toBe(1)
    if (tuButtons.length > 1) {
      const before = grids()[0]!.attributes('data-testid')
      await wrapper.find('[data-testid="vp9-dct-tu-0"]').trigger('click')
      expect(grids()[0]!.attributes('data-testid')).not.toBe(before)
      expect(grids().length).toBe(1)
    }
  })

  it('Image: a superframe exposes its coded members with auto-follow and pin', async () => {
    const { store, timeline } = await setup('vp9-superframe', 1)
    const sample = store.activeVp9SampleModel!
    expect(sample.members?.length ?? 0).toBeGreaterThan(1)
    const wrapper = mount(Vp9VideoPanel)
    expect(wrapper.find('[data-testid="vp9-member-chips"]').exists()).toBe(true)
    const members = sample.members!
    await wrapper.find(`[data-testid="vp9-member-0"]`).trigger('click')
    expect(store.vp9MemberPin).toBe(0)
    expect(wrapper.find('[data-testid="vp9-image-caption"]').text()).toContain('coded member 1')
    // The pin is shared by the Macroblocks and Motion tabs.
    const modes = mount(Vp9ModesPanel)
    expect(modes.find('[data-testid="vp9-member-chips"]').exists()).toBe(true)
    expect(modes.find('[data-testid="vp9-member-0"]').classes()).toContain('bg-sky-600')
    const motion = mount(Vp9MotionPanel)
    expect(motion.find('[data-testid="vp9-member-chips"]').exists()).toBe(true)
    expect(motion.find('[data-testid="vp9-member-0"]').classes()).toContain('bg-sky-600')
    await wrapper.find('[data-testid="auto-follow-chip"]').trigger('click')
    expect(store.vp9MemberPin).toBeNull()
    expect(wrapper.find('[data-testid="vp9-image-caption"]').text()).toContain(`of ${members.length}`)
    expect(timeline.current).toBeGreaterThanOrEqual(0)
    // A new sample clears the pin.
    await wrapper.find(`[data-testid="vp9-member-1"]`).trigger('click')
    await setup('vp9-superframe', 0)
    expect(store.vp9MemberPin).toBeNull()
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
    expect(tokenWrapper.find('[data-testid="vp9-ec-values"]').exists()).toBe(true)
    expect(tokenWrapper.find('[data-testid="vp9-ec-anatomy"]').exists()).toBe(true)
    expect(tokenWrapper.find('[data-testid="vp9-ec-bits"]').exists()).toBe(true)
    // The bits column is the actual per-token bool string, never a
    // constant count of 1. Some token event must carry several bools.
    const rows = tokenWrapper.findAll('[data-testid^="vp9-ec-value-"]')
    const bitTexts = rows.map((row) => row.findAll('td')[3]!.text())
    expect(bitTexts.length).toBeGreaterThan(0)
    expect(bitTexts.every((text) => text !== '…' && text !== '—')).toBe(true)
    expect(bitTexts.some((text) => text.length > 1)).toBe(true)
    expect(bitTexts.some((text) => /^[01]+$/.test(text))).toBe(true)
    expect(tokenWrapper.find('[data-testid="vp9-ec-prev-value"]').exists()).toBe(true)
    expect(tokenWrapper.find('[data-testid="vp9-ec-anatomy"]').exists()).toBe(true)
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
    expect(wrapper.find('[data-testid="vp9-motion-interpolation"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp9-motion-subblocks"]').classes()).toContain('grid-cols-2')
    const grid = wrapper.find('[data-testid="vp9-motion-grid"]')
    expect(grid.find('[data-testid="vp9-motion-anatomy"]').exists()).toBe(true)
    expect(grid.find('[data-testid="vp9-motion-landing"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp9-member-chips"]').exists()).toBe(true)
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
