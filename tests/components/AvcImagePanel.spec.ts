/**
 * The AVC Image panel: the reconstructed frame painted per macroblock
 * row with the timeline cursor, the plane views, and the honest
 * hover readout (raw Y/Cb/Cr samples).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

import AvcImagePanel from '@/components/panels/AvcImagePanel.vue'
import PixelCanvas from '@/components/PixelCanvas.vue'
import { ensureCorpus, runScript } from '../helpers/corpus'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const dir = ensureCorpus('mp4-corpus', () => {
  runScript('make-mp4-corpus.py')
})

function openSample(): ReturnType<typeof useTimelineStore> {
  const bytes = new Uint8Array(readFileSync(join(dir, 'baseline-cavlc.mp4')))
  const fileStore = useFileStore()
  fileStore.loadBytes(bytes, 'b.mp4')
  fileStore.openAvcSampleAt(0)
  return useTimelineStore()
}

function completedOf(wrapper: ReturnType<typeof mount>): number {
  return wrapper.getComponent(PixelCanvas).props('completedCount') as number
}

describe('AvcImagePanel', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('renders the reconstructed frame with the row reveal', () => {
    const timeline = openSample()
    const wrapper = mount(AvcImagePanel)
    expect(wrapper.find('[data-testid="avc-image-panel"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('96×64')
    expect(wrapper.text()).toContain('6×4 macroblocks')
    // The FINAL (deblocked) picture is the default view — the WebP
    //  convention: the image you actually get.
    expect(wrapper.text()).toContain('final picture')
    expect(
      (wrapper.find('[data-testid="avc-view-filtered"]').element as HTMLElement).className,
    ).toContain('bg-sky-950')
    // The switcher is a RIGHT-aligned group in the caption line (the
    //  standard single-image layout — no left chip row).
    expect(
      (wrapper.find('[data-testid="avc-view-chips"]').element as HTMLElement).className,
    ).toContain('ml-auto')
    // The caption line under the canvas states what the view shows.
    expect(wrapper.find('[data-testid="avc-view-caption"]').exists()).toBe(true)

    const rowSteps = timeline.steps
      .map((s, i) => ({ s, i }))
      .filter(({ s }) => s.type === 'avc:row')
    expect(rowSteps.length).toBe(4)
    // Before the first row step: nothing revealed.
    timeline.goTo(rowSteps[0]!.i - 1)
    expect(completedOf(mount(AvcImagePanel))).toBe(0)
    // At the first row step: its 16 pixel rows.
    timeline.goTo(rowSteps[0]!.i)
    expect(completedOf(mount(AvcImagePanel))).toBe(16)
    // At the last row step: all 64 pixel rows.
    timeline.goTo(rowSteps[rowSteps.length - 1]!.i)
    expect(completedOf(mount(AvcImagePanel))).toBe(64)
  })

  it('switches between the image and the plane views', async () => {
    openSample()
    const wrapper = mount(AvcImagePanel)
    const activeClass = (testid: string): string =>
      (wrapper.find(`[data-testid="${testid}"]`).element as HTMLElement).className
    await wrapper.find('[data-testid="avc-view-y"]').trigger('click')
    expect(activeClass('avc-view-y')).toContain('bg-sky-950')
    expect(activeClass('avc-view-filtered')).not.toContain('bg-sky-950')
    await wrapper.find('[data-testid="avc-view-cr"]').trigger('click')
    expect(activeClass('avc-view-cr')).toContain('bg-sky-950')
    await wrapper.find('[data-testid="avc-view-image"]').trigger('click')
    expect(activeClass('avc-view-image')).toContain('bg-sky-950')
    expect(activeClass('avc-view-cr')).not.toContain('bg-sky-950')
    // The deblocked (final) view — the default, the post-loop-filter picture.
    await wrapper.find('[data-testid="avc-view-filtered"]').trigger('click')
    expect(activeClass('avc-view-filtered')).toContain('bg-sky-950')
  })

  it('the pipeline views: prediction, and the residual with its controls', async () => {
    openSample()
    const wrapper = mount(AvcImagePanel)
    const find = (testid: string) => wrapper.find(`[data-testid="${testid}"]`)
    // No residual controls outside the residual view.
    expect(find('residual-mode').exists()).toBe(false)
    expect(find('residual-gain').exists()).toBe(false)

    // The prediction view: the modes' zero-residual picture.
    await find('avc-view-prediction').trigger('click')
    expect((find('avc-view-prediction').element as HTMLElement).className).toContain('bg-sky-950')
    expect(wrapper.find('[data-testid="avc-view-caption"]').text()).toContain('the prediction')

    // The residual view: the error/raw switcher and the gain slider
    // (error mode) appear to the LEFT of the stable chips.
    await find('avc-view-residual').trigger('click')
    expect(find('residual-mode').exists()).toBe(true)
    expect(find('residual-gain').exists()).toBe(true)
    expect(find('residual-gain-auto').exists()).toBe(true)
    expect(find('residual-mode-error').exists()).toBe(true)
    expect(find('residual-mode-raw').exists()).toBe(true)
    // The auto-gain parks the slider thumb at the truth (not the
    // default middle).
    const slider = (find('residual-gain').element as HTMLInputElement).value
    const auto = Number.parseFloat(
      (find('residual-gain-auto').element as HTMLElement).textContent!.replace('auto ×', ''),
    )
    expect(Number(slider)).toBeGreaterThan(0)
    expect(Number(slider)).toBeLessThan(100)
    expect(auto).toBeGreaterThan(0)

    // The raw mode hides the gain slider (no tint to amplify) without
    // moving the chips.
    await find('residual-mode-raw').trigger('click')
    expect(find('residual-gain').exists()).toBe(false)
    expect(find('residual-mode').exists()).toBe(true)
    // The caption names the luma delta.
    expect(wrapper.find('[data-testid="avc-view-caption"]').text()).toContain('luma delta')

    // The residual view dims the macroblock-map column (it never
    // disappears — no layout shift).
    expect((find('avc-overlay-panel').element as HTMLElement).className).toContain('opacity-30')
    await find('avc-view-filtered').trigger('click')
    expect((find('avc-overlay-panel').element as HTMLElement).className).not.toContain('opacity-30')
  })

  it('the macroblock map overlay blends the modes over the image', async () => {
    openSample()
    const wrapper = mount(AvcImagePanel)
    const find = (testid: string) => wrapper.find(`[data-testid="${testid}"]`)
    // The column is there, off by default; the opacity slider is
    // disabled while off, the legend absent.
    expect(find('avc-overlay-panel').exists()).toBe(true)
    expect((find('avc-overlay-off').element as HTMLElement).className).toContain('bg-sky-950')
    expect((find('avc-overlay-opacity').element as HTMLInputElement).disabled).toBe(true)
    expect(find('avc-overlay-legend').exists()).toBe(false)

    // Luma modes: the legend names the mode families, the slider
    // enables.
    await find('avc-overlay-luma').trigger('click')
    expect((find('avc-overlay-luma').element as HTMLElement).className).toContain('bg-sky-950')
    expect((find('avc-overlay-opacity').element as HTMLInputElement).disabled).toBe(false)
    expect(find('avc-overlay-legend').text()).toContain('I_16x16')

    // The quantizer overlay swaps the legend for the range.
    await find('avc-overlay-qp').trigger('click')
    expect(find('avc-overlay-legend').text()).toContain('qp')

    // The overlay actually changes the pixels (the blend is live).
    const canvas = wrapper.getComponent(PixelCanvas)
    const withOverlay = canvas.props('pixels') as Uint8Array
    await find('avc-overlay-off').trigger('click')
    const without = canvas.props('pixels') as Uint8Array
    expect(withOverlay).not.toEqual(without)
  })
})
