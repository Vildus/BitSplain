/**
 * The AVC Image panel: the reconstructed frame painted per macroblock
 * row with the timeline cursor, the plane views, and the honest
 * hover readout (raw Y/Cb/Cr samples).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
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

  it('the hover toolbox explains the pixel — the predictor, the neighbors, the math', async () => {
    const timeline = openSample()
    // The hover is gated on the row being revealed — jump to the end.
    timeline.goTo(timeline.steps.length - 1)
    const wrapper = mount(AvcImagePanel)
    const canvas = wrapper.getComponent(PixelCanvas)
    // Before any hover: no toolbox.
    expect(wrapper.find('[data-testid="avc-hover-toolbox"]').exists()).toBe(false)
    canvas.vm.$emit('hover', { x: 20, y: 10 })
    await nextTick()
    const toolbox = wrapper.find('[data-testid="avc-hover-toolbox"]')
    expect(toolbox.exists()).toBe(true)
    // The title: the macroblock and the luma predictor's name.
    const title = toolbox.find('p').text()
    expect(title).toContain('pixel (20, 10)')
    expect(title).toContain('macroblock (0,1)')
    expect(title).toContain('luma predictor')
    // The explanation names the recipe and the chroma mode.
    const explanation = wrapper.find('[data-testid="avc-hover-explanation"]').text()
    expect(explanation).toContain('Chroma:')
    // The neighbor swatches row.
    expect(toolbox.text()).toContain('L:')
    expect(toolbox.text()).toContain('T:')
    expect(toolbox.text()).toContain('TL:')

    // The math holds: predicted + residual === the pre-filter luma
    // (the panel computes it from the exposed, oracle-verified
    // planes).
    const math = wrapper.find('[data-testid="avc-hover-math"]').text()
    const pred = Number(/predicted luma\s+(\d+)/.exec(math)?.[1])
    const res = Number(/residual\s+([+-]?\d+)/.exec(math)?.[1])
    const actual = Number(/pre-filter luma\s+(\d+)/.exec(math)?.[1])
    expect(pred + res).toBe(actual)

    // The residual view reports the signed deltas instead.
    await wrapper.find('[data-testid="avc-view-residual"]').trigger('click')
    await nextTick()
    expect(toolbox.text()).toContain('the residual the transform coding carried')
    canvas.vm.$emit('hover', { x: 20, y: 10 })
    await nextTick()
    expect(wrapper.find('[data-testid="avc-hover-toolbox"]').text()).toContain('YΔ:')

    // Unrevealed rows explain nothing (the decode hasn't reached
    // them — the hover is gated like WebP's).
    const firstRow = timeline.steps.findIndex((s) => s.type === 'avc:row')
    timeline.goTo(firstRow - 1)
    await nextTick()
    canvas.vm.$emit('hover', { x: 20, y: 40 })
    await nextTick()
    expect(wrapper.find('[data-testid="avc-hover-toolbox"]').exists()).toBe(false)
  })

  it('clicking a pixel jumps to its macroblock row', async () => {
    const timeline = openSample()
    timeline.goTo(timeline.steps.length - 1)
    const wrapper = mount(AvcImagePanel)
    const canvas = wrapper.getComponent(PixelCanvas)
    // Pixel (20, 40) is in macroblock row 2 — its avc:row step.
    const rowSteps = timeline.steps.map((s, i) => ({ s, i })).filter(({ s }) => s.type === 'avc:row')
    canvas.vm.$emit('pixelClick', { x: 20, y: 40 })
    await nextTick()
    const step = timeline.currentStep
    expect(step?.type).toBe('avc:row')
    expect(step?.type === 'avc:row' ? step.mbRow : -1).toBe(2)
    expect(timeline.current).toBe(rowSteps.find(({ s }) => s.type === 'avc:row' && s.mbRow === 2)!.i)
  })

  it('leaves sample selection to the sidebar (no frame strip)', () => {
    const bytes = new Uint8Array(readFileSync(join(dir, 'high-cabac-bt.mp4')))
    const fileStore = useFileStore()
    fileStore.loadBytes(bytes, 'bt.mp4')
    fileStore.openAvcSampleAt(0)
    const wrapper = mount(AvcImagePanel)
    // The Image tab must not render a second 136k-row sample list;
    // the sidebar is the one selector.
    expect(wrapper.find('[data-testid="avc-image-frame-strip"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="avc-image-frame-chip-0"]').exists()).toBe(false)
  })

  it('the reference-role chips pin a reference picture as the view', async () => {
    // A B frame: both lists' references appear as chips (the Motion
    // tab's list colors), and the picture they show is the DEBLOCKED
    // final motion compensation reads.
    const bytes = new Uint8Array(readFileSync(join(dir, 'high-cabac-bt.mp4')))
    const fileStore = useFileStore()
    fileStore.loadBytes(bytes, 'bt.mp4')
    fileStore.openAvcSampleAt(2) // the first B frame
    const wrapper = mount(AvcImagePanel)
    await nextTick()
    expect(wrapper.find('[data-testid="avc-ref-chips"]').exists()).toBe(true)
    // The frame chip is the active one by default (the open frame's
    // own picture — the full sky fill).
    expect(wrapper.find('[data-testid="avc-ref-chip-frame"]').classes().join(' ')).toContain('bg-sky-600')
    expect(wrapper.find('[data-testid="avc-ref-chip-l0-0"]').exists()).toBe(true)
    const l1 = wrapper.find('[data-testid="avc-ref-chip-l1-0"]')
    expect(l1.exists()).toBe(true)

    // Clicking the L1 chip pins that reference: the caption names
    // the picture (list, slot, POC, sample), the view switcher
    // DEACTIVATES (a silently-decoded reference has no pipeline
    // stages — §4.2 dim, never disappear), and the frame chip goes
    // idle.
    await l1.trigger('click')
    await nextTick()
    expect(fileStore.avcRefView).toEqual({ list: 1, refIdx: 0 })
    const caption = wrapper.find('[data-testid="avc-view-caption"]').text()
    expect(caption).toContain('the reference picture — list 1 slot 0')
    expect(caption).toMatch(/POC -?\d+, video sample \d+/)
    expect(wrapper.find('[data-testid="avc-view-chips"]').classes().join(' ')).toContain('pointer-events-none')
    expect(wrapper.find('[data-testid="avc-ref-chip-frame"]').classes().join(' ')).not.toContain('bg-sky-600')
    // A pinned reference is a FINISHED picture (decoded silently
    // before this frame opened) — every row present from step 0; the
    // row-reveal walk belongs to the open frame's own decode.
    expect(completedOf(wrapper)).toBe(fileStore.activeAvcFrame!.height)

    // The frame chip comes back (explicit selection only).
    await wrapper.find('[data-testid="avc-ref-chip-frame"]').trigger('click')
    await nextTick()
    expect(fileStore.avcRefView).toBeNull()
    expect(wrapper.find('[data-testid="avc-view-caption"]').text()).toContain('final picture')

    // The ▸ segment opens the reference SAMPLE's own decode instead
    // (the sidebar sample list's behavior — the new frame's references
    // are its own, so the pin clears with the open).
    const l0 = wrapper.find('[data-testid="avc-ref-chip-l0-0"]')
    const refSample = fileStore.activeAvcFrame!.refs!.list0[0]!.sampleIndex
    await l0.find('span').trigger('click')
    expect(fileStore.activeAvcSampleIndex).toBe(refSample)
    expect(fileStore.avcRefView).toBeNull()
  })

  it('the vectors overlay draws the motion as VECTOR strokes; an I frame deactivates it', async () => {
    const bytes = new Uint8Array(readFileSync(join(dir, 'high-cabac-bt.mp4')))
    const fileStore = useFileStore()
    fileStore.loadBytes(bytes, 'bt.mp4')
    // The P frame carries inter macroblocks with real vectors.
    fileStore.openAvcSampleAt(1)
    const wrapper = mount(AvcImagePanel)
    await nextTick()
    const pixelsOf = (w: ReturnType<typeof mount>): Uint8Array => w.getComponent(PixelCanvas).props('pixels') as Uint8Array
    const paintOf = (w: ReturnType<typeof mount>): unknown => w.getComponent(PixelCanvas).props('overlayPaint')
    // No overlay: no paint hook.
    expect(paintOf(wrapper)).toBeNull()
    const before = pixelsOf(wrapper)
    await wrapper.find('[data-testid="avc-overlay-vectors"]').trigger('click')
    await nextTick()
    // The legend names the lists (the Motion tab's colors).
    const legend = wrapper.find('[data-testid="avc-overlay-legend"]')
    expect(legend.text()).toContain('list 0 — copied from the past')
    expect(legend.text()).toContain('list 1 — copied from the future')
    expect(legend.text()).toContain('intra — predicts from its own frame')
    // The overlay is a VECTOR paint on the canvas — the pixel buffer
    // is NOT touched (a baked hairline antialiases into seams at
    // other zooms, §6; the first version shipped exactly that).
    expect(paintOf(wrapper)).toBeTypeOf('function')
    expect([...pixelsOf(wrapper)]).toEqual([...before])

    // The opacity slider is literal for every element: fills,
    // outlines and arrows all draw at t (no t*0.35/0.5 caps, no
    // second alpha hidden in an rgba() skip color). Walk to the end
    // so the row-revealed overlay has real rects and arrows.
    const timeline = useTimelineStore()
    timeline.goTo(timeline.steps.length - 1)
    await nextTick()
    const draws: { kind: 'fill' | 'stroke'; style: string; alpha: number }[] = []
    let currentAlpha = 1
    let currentFill = ''
    let currentStroke = ''
    const recordCtx = {
      save() {}, restore() {}, beginPath() {}, rect() {}, moveTo() {}, lineTo() {},
      fill() { draws.push({ kind: 'fill', style: currentFill, alpha: currentAlpha }) },
      stroke() { draws.push({ kind: 'stroke', style: currentStroke, alpha: currentAlpha }) },
      set globalAlpha(v: number) { currentAlpha = v },
      get globalAlpha(): number { return currentAlpha },
      set fillStyle(v: string) { currentFill = v },
      get fillStyle(): string { return currentFill },
      set strokeStyle(v: string) { currentStroke = v },
      get strokeStyle(): string { return currentStroke },
      lineWidth: 1,
    } as unknown as CanvasRenderingContext2D
    const paint = () => (paintOf(wrapper) as (ctx: CanvasRenderingContext2D, vp: { zoom: number }) => void)
    paint()(recordCtx, { zoom: 1 })
    expect(draws.length).toBeGreaterThan(0)
    expect(draws.every((d) => Math.abs(d.alpha - 0.5) < 1e-6)).toBe(true)
    expect(draws.every((d) => !d.style.includes('rgba'))).toBe(true)
    await wrapper.find('[data-testid="avc-overlay-opacity"]').setValue(100)
    await nextTick()
    draws.length = 0
    paint()(recordCtx, { zoom: 1 })
    expect(draws.length).toBeGreaterThan(0)
    expect(draws.every((d) => Math.abs(d.alpha - 1) < 1e-6)).toBe(true)

    // Switching it off removes the hook again.
    await wrapper.find('[data-testid="avc-overlay-off"]').trigger('click')
    await nextTick()
    expect(paintOf(wrapper)).toBeNull()
    // An I frame has no motion to draw — the option deactivates
    // (never disappears). The ref-chip ROW stays (its gate is the
    // TRACK, not the open frame — nothing below may move, §4.2);
    // it shows the honest "references nothing" note.
    fileStore.openAvcSampleAt(0)
    const wrapperI = mount(AvcImagePanel)
    await nextTick()
    expect(wrapperI.find('[data-testid="avc-overlay-vectors"]').classes().join(' ')).toContain('pointer-events-none')
    expect(wrapperI.find('[data-testid="avc-ref-chips"]').exists()).toBe(true)
    expect(wrapperI.find('[data-testid="avc-ref-chips"]').text()).toContain('intra-coded — it references nothing')
  })
})
