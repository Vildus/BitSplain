/** AV1 keyframe UI: the lazy sample model drives the Image, Codes and
 *  EC panels; inter samples open through the reference chain. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'

import Av1ModesPanel from '@/components/panels/Av1ModesPanel.vue'
import Av1DctPanel from '@/components/panels/Av1DctPanel.vue'
import Av1MotionPanel from '@/components/panels/Av1MotionPanel.vue'
import Av1PlaybackPanel from '@/components/panels/Av1PlaybackPanel.vue'
import Av1MemberChips from '@/components/panels/Av1MemberChips.vue'
import Av1EcPanel from '@/components/panels/Av1EcPanel.vue'
import Av1ImagePanel from '@/components/panels/Av1ImagePanel.vue'
import { applyAlphaPlane, av1DisplayPixels, av1PlanesToRgba } from '@/lib/av1/display'
import { av1SymbolFieldName } from '@/lib/av1/field-names'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { AV1_REF_ACTIVE, AV1_REF_COLORS, AV1_REF_IDLE } from '@/lib/av1/ui-constants'
import { corpusPath, ensureCorpus, runScript } from '../helpers/corpus'

const dir = ensureCorpus('av1-corpus', () => runScript('make-av1-corpus.py'))
const modernDir = ensureCorpus('av1-modern-corpus', () => {
  runScript('make-av1-corpus.py', [corpusPath('av1-modern-corpus')])
})
const featureDir = ensureCorpus('av1-feature-corpus', () => {
  runScript('make-av1-corpus.py', [corpusPath('av1-feature-corpus')])
})

async function setup(name = 'av1-keyframe', index = 0, base = dir) {
  const store = useFileStore()
  await store.loadBytes(
    new Uint8Array(readFileSync(join(base, `${name}.webm`))),
    `${name}.webm`,
  )
  const ok = await store.openAv1SampleAt(index)
  const timeline = useTimelineStore()
  timeline.goTo(0)
  return { store, timeline, ok }
}

describe('AV1 panels', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('display: applies straight alpha and unpremultiplies RGB in RGB space', () => {
    const base = new Uint8Array([
      100, 50, 25, 255,
      10, 20, 30, 255,
    ])
    const straight = applyAlphaPlane(base, new Uint8Array([128, 0]), false)
    expect(Array.from(straight)).toEqual([
      100, 50, 25, 128,
      10, 20, 30, 0,
    ])
    const premul = applyAlphaPlane(base, new Uint8Array([128, 0]), true)
    expect(Array.from(premul)).toEqual([
      199, 100, 50, 128,
      0, 0, 0, 0,
    ])
  })

  it('display: full-resolution 4:4:4 chroma and identity GBR', () => {
    const y = new Uint8Array([10, 20, 30, 40])
    const u = new Uint8Array([50, 60, 70, 80])
    const v = new Uint8Array([90, 100, 110, 120])
    const rgba = av1PlanesToRgba(y, u, v, 2, 2, {
      matrixCoefficients: 0,
      colorRange: 1,
      subsamplingX: 0,
      subsamplingY: 0,
    })
    // MC_IDENTITY is full-range GBR: G=Y, B=Cb, R=Cr, one chroma
    // sample per pixel (no 2×2 averaging).
    expect(Array.from(rgba.slice(0, 4))).toEqual([90, 10, 50, 255])
    expect(Array.from(rgba.slice(4, 8))).toEqual([100, 20, 60, 255])
    expect(Array.from(rgba.slice(8, 12))).toEqual([110, 30, 70, 255])
    expect(Array.from(rgba.slice(12, 16))).toEqual([120, 40, 80, 255])
  })

  it('Image: 4:4:4 plane views name full-resolution chroma', async () => {
    const { store, ok } = await setup('av1-high444-edge')
    expect(ok).toBe(true)
    expect(store.activeAv1SampleModel!.color.subsamplingX).toBe(0)
    const wrapper = mount(Av1ImagePanel)
    await wrapper.find('[data-testid="av1-view-cb"]').trigger('click')
    expect(wrapper.find('[data-testid="av1-caption"]').text()).toContain(
      'full-resolution chroma',
    )
    await wrapper.find('[data-testid="av1-view-cr"]').trigger('click')
    expect(wrapper.find('[data-testid="av1-caption"]').text()).toContain(
      'full-resolution chroma',
    )
  })

  it('Image: final/Y/Cb/Cr views, row reveal, raw hover and pixel jump', async () => {
    const { store, timeline, ok } = await setup()
    expect(ok).toBe(true)
    const model = store.activeAv1SampleModel!
    const wrapper = mount(Av1ImagePanel)
    expect(wrapper.find('[data-testid="av1-image-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="av1-view-switcher"]').classes()).toContain('ml-auto')
    // Right-to-left reads in pipeline order: reconstruction -> deblocked
    // -> CDEF -> final, so the final output stays leftmost.
    const viewOrder = wrapper
      .findAll('[data-testid^="av1-view-"]')
      .map((button) => button.attributes('data-testid'))
      .filter((id) => id !== 'av1-view-switcher')
    expect(viewOrder).toEqual([
      'av1-view-final',
      'av1-view-cdef',
      'av1-view-deblocked',
      'av1-view-reconstruction',
      'av1-view-prediction',
      'av1-view-residual',
      'av1-view-y',
      'av1-view-cb',
      'av1-view-cr',
    ])
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })
    expect(canvas.props('pixels')).toBe(av1DisplayPixels(model))
    expect(canvas.props('completedCount')).toBe(0)

    timeline.goTo(model.stepEnd - 1)
    await flushPromises()
    expect(canvas.props('completedCount')).toBe(model.height)

    await wrapper.find('[data-testid="av1-view-y"]').trigger('click')
    const yPixels = canvas.props('pixels') as Uint8Array
    expect(yPixels.length).toBe(model.width * model.height * 4)
    expect(yPixels[0]).toBe(yPixels[1])
    expect(yPixels[1]).toBe(yPixels[2])

    const block = model.blocks[0]!
    canvas.vm.$emit('hover', { x: block.x + 1, y: block.y + 1 })
    await flushPromises()
    const hover = wrapper.find('[data-testid="av1-hover"]')
    expect(hover.text()).toContain('Y')
    expect(hover.text()).toContain('Cb')
    expect(hover.text()).toContain('Cr')

    canvas.vm.$emit('pixelClick', { x: block.x + 1, y: block.y + 1 })
    await flushPromises()
    expect(timeline.current).toBe(block.stepIndex)
  })

  it('Macroblocks: partition/mode map with follow/pin and a readout', async () => {
    const { store, timeline } = await setup()
    const model = store.activeAv1SampleModel!
    const wrapper = mount(Av1ModesPanel)
    expect(wrapper.find('[data-testid="av1-modes-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="av1-modes-readout"]').text()).toContain('block')
    expect(wrapper.find('[data-testid="av1-modes-legend"]').exists()).toBe(true)
    await wrapper.find('[data-testid="av1-modes-view-ymode"]').trigger('click')
    expect(wrapper.find('[data-testid="av1-modes-view-ymode"]').classes()).toContain('bg-sky-600')
    const block = model.blocks[0]!
    timeline.goTo(block.stepIndex)
    await flushPromises()
    expect(wrapper.find('[data-testid="av1-modes-readout"]').text()).toContain('block (')
  })

  it('Macroblocks: segment map and per-block segment readout', async () => {
    const { store, timeline, ok } = await setup('av1-segmentation', 1, featureDir)
    expect(ok).toBe(true)
    const model = store.activeAv1SampleModel!
    expect(model.header.segmentation.enabled).toBe(true)
    expect(model.blocks.some((b) => b.segmentId > 0)).toBe(true)
    const block = model.blocks.find((b) => b.segmentId > 0)!
    timeline.goTo(block.stepIndex)
    await flushPromises()
    const wrapper = mount(Av1ModesPanel)
    await wrapper.find('[data-testid="av1-modes-view-segment"]').trigger('click')
    expect(wrapper.find('[data-testid="av1-modes-view-segment"]').classes()).toContain('bg-sky-600')
    expect(wrapper.find('[data-testid="av1-modes-legend"]').text()).toContain('segment')
    expect(wrapper.find('[data-testid="av1-modes-readout"]').text()).toContain(`segment ${block.segmentId}`)
  })

  it('DCT: qmatrix levels and lossless/WHT are named', async () => {
    const qm = await setup('av1-qmatrix', 1, featureDir)
    expect(qm.ok).toBe(true)
    const qmModel = qm.store.activeAv1SampleModel!
    expect(qmModel.header.quant.usingQmatrix).toBe(true)
    const qmToken = qmModel.steps.findIndex((s) => s.type === 'av1:token')
    expect(qmToken).toBeGreaterThan(0)
    qm.timeline.goTo(qmToken)
    await flushPromises()
    const qmWrapper = mount(Av1DctPanel)
    expect(qmWrapper.text()).toContain('qmatrix')
    expect(qmWrapper.text()).toContain(`Y ${qmModel.header.quant.qmY}`)

    const lossless = await setup('av1-lossless', 0, featureDir)
    expect(lossless.ok).toBe(true)
    expect(lossless.store.activeAv1SampleModel!.header.codedLossless).toBe(true)
    const llToken = lossless.store.activeAv1SampleModel!.steps.findIndex((s) => s.type === 'av1:token')
    expect(llToken).toBeGreaterThan(0)
    lossless.timeline.goTo(llToken)
    await flushPromises()
    const llWrapper = mount(Av1DctPanel)
    expect(llWrapper.text()).toContain('lossless (WHT)')
  })

  it('Image: super-resolution and film-grain captions stay honest', async () => {
    const sr = await setup('av1-superres', 1, featureDir)
    expect(sr.ok).toBe(true)
    expect(sr.store.activeAv1SampleModel!.header.superresDenominator).not.toBe(8)
    expect(sr.store.activeAv1SampleModel!.width).toBe(160)
    const srWrapper = mount(Av1ImagePanel)
    expect(srWrapper.find('[data-testid="av1-caption"]').text()).toContain('super-resolution 107')

    const grain = await setup('av1-film-grain', 0, featureDir)
    expect(grain.ok).toBe(true)
    expect(grain.store.activeAv1SampleModel!.header.filmGrainApply).toBe(true)
    const grainWrapper = mount(Av1ImagePanel)
    expect(grainWrapper.find('[data-testid="av1-caption"]').text()).toContain('film grain applied')
  })

  it('DCT: quant cards, natural-order coefficients and the pipeline', async () => {
    const { store, timeline } = await setup()
    const model = store.activeAv1SampleModel!
    const tokenIndex = (() => {
      for (let i = model.steps.length - 1; i >= 0; i--) {
        if (model.steps[i]!.type === 'av1:token') return i
      }
      return -1
    })()
    expect(tokenIndex).toBeGreaterThan(0)
    timeline.goTo(tokenIndex)
    await flushPromises()
    const wrapper = mount(Av1DctPanel)
    expect(wrapper.find('[data-testid="av1-dct-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="av1-dct-quant"]').text()).toContain('DC')
    expect(wrapper.find('[data-testid="av1-dct-coeffs"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="av1-dct-pipeline"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="av1-dct-selector"]').exists()).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 20))
    await flushPromises()
    expect(wrapper.find('[data-testid="av1-dct-prediction"]').exists()).toBe(true)
  })

  it('Motion: anatomy, reference colors and the landing view', async () => {
    const { store, timeline, ok } = await setup('av1-inter', 1)
    expect(ok).toBe(true)
    const model = store.activeAv1SampleModel!
    const block = model.blocks.find((b) => b.isInter)
    expect(block).toBeTruthy()
    timeline.goTo(block!.stepIndex)
    await flushPromises()
    const wrapper = mount(Av1MotionPanel)
    expect(wrapper.find('[data-testid="av1-motion-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="av1-motion-anatomy"]').text()).toContain('block')
    expect(wrapper.find('[data-testid="av1-motion-interpolation"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="av1-motion-landing"]').exists()).toBe(true)
    const skipTint = wrapper.find('[data-testid="av1-motion-skip-tint"]')
    expect(skipTint.exists()).toBe(true)
    expect(skipTint.classes()).not.toContain('bg-sky-950/40')
    await skipTint.trigger('click')
    expect(skipTint.classes()).toContain('bg-sky-950/40')
  })

  it('Image and Macroblocks label palette blocks', async () => {
    const { store, timeline, ok } = await setup('av1-palette', 0, modernDir)
    expect(ok).toBe(true)
    const model = store.activeAv1SampleModel!
    const block = model.blocks.find((b) => b.paletteY > 0 || b.paletteUv > 0)
    expect(block).toBeTruthy()
    timeline.goTo(block!.stepIndex)
    await flushPromises()
    const image = mount(Av1ImagePanel)
    await image.find('[data-testid="av1-view-prediction"]').trigger('click')
    const canvas = image.findComponent({ name: 'PixelCanvas' })
    canvas.vm.$emit('hover', { x: block!.x, y: block!.y })
    await flushPromises()
    expect(image.find('[data-testid="av1-hover"]').text()).toContain('palette')
    const modes = mount(Av1ModesPanel)
    expect(modes.find('[data-testid="av1-modes-readout"]').text()).toContain('palette')
  })

  it('Image, Macroblocks and Motion label intra-block-copy blocks honestly', async () => {
    const { store, timeline, ok } = await setup('av1-intrabc', 0, modernDir)
    expect(ok).toBe(true)
    const model = store.activeAv1SampleModel!
    const block = model.blocks.find((b) => b.useIntrabc)
    expect(block).toBeTruthy()
    timeline.goTo(block!.stepIndex)
    await flushPromises()

    const image = mount(Av1ImagePanel)
    await image.find('[data-testid="av1-view-prediction"]').trigger('click')
    const canvas = image.findComponent({ name: 'PixelCanvas' })
    canvas.vm.$emit('hover', { x: block!.x + 1, y: block!.y + 1 })
    await flushPromises()
    expect(image.find('[data-testid="av1-hover"]').text()).toContain('intra block copy')
    expect(image.find('[data-testid="av1-hover"]').text()).toContain('current frame')

    const modes = mount(Av1ModesPanel)
    expect(modes.find('[data-testid="av1-modes-readout"]').text()).toContain('intra block copy')

    const motion = mount(Av1MotionPanel)
    expect(motion.find('[data-testid="av1-motion-anatomy"]').text()).toContain('intra block copy')
    expect(motion.find('[data-testid="av1-motion-anatomy"]').text()).toContain('current frame')
    // IBC has no reference slot: the landing is the current frame's own
    // pre-filter reconstruction, not "this reference slot is empty".
    expect(motion.find('[data-testid="av1-motion-landing"]').exists()).toBe(true)
    expect(motion.find('[data-testid="av1-motion-landing-caption"]').text()).toContain('current frame')
    expect(motion.find('[data-testid="av1-motion-landing-caption"]').text()).toContain('DV')
    expect(motion.text()).not.toContain('this reference slot is empty')
  })

  it('Playback: decode a small window and render thumbnails', async () => {
    const { store } = await setup('av1-inter', 0)
    const wrapper = mount(Av1PlaybackPanel)
    expect(wrapper.find('[data-testid="av1-playback-panel"]').exists()).toBe(true)
    await wrapper.find('[data-testid="av1-play-range-length"]').setValue('2')
    await wrapper.find('[data-testid="av1-play-decode"]').trigger('click')
    await flushPromises()
    await new Promise((resolve) => setTimeout(resolve, 50))
    await flushPromises()
    expect(store.activeAv1SampleIndex).toBe(0)
    expect(wrapper.find('[data-testid="av1-play-thumbs"]').exists()).toBe(true)
    expect(wrapper.findAll('[data-testid^="av1-play-thumb-"]').length).toBeGreaterThan(0)
  })

  it('EC: the symbol under the cursor has its global field name', async () => {
    const { store, timeline } = await setup()
    const model = store.activeAv1SampleModel!
    const index = model.steps.findIndex(
      (s, i) => s.type === 'av1:symbol' && s.blockIndex > 0 && i >= model.blocks[s.blockIndex]!.stepIndex,
    )
    expect(index).toBeGreaterThan(0)
    timeline.goTo(index)
    await flushPromises()
    const wrapper = mount(Av1EcPanel)
    const step = model.steps[index]!
    if (step.type !== 'av1:symbol') throw new Error('expected symbol')
    expect(wrapper.find('[data-testid="av1-ec-field"]').text()).toContain(
      av1SymbolFieldName(step.field),
    )
    expect(wrapper.find('[data-testid="av1-ec-field"]').text()).toContain(`= ${step.value}`)
  })

  it('reference chips use their reference tint, with distinct palette entries', async () => {
    expect(AV1_REF_COLORS[1]).not.toEqual(AV1_REF_COLORS[2])
    expect(AV1_REF_COLORS[5]).not.toEqual(AV1_REF_COLORS[6])
    const { ok } = await setup('av1-modern-inter', 2, modernDir)
    expect(ok).toBe(true)
    const wrapper = mount(Av1ImagePanel)
    const chip = wrapper.find('[data-testid="av1-ref-1"]')
    expect(chip.exists()).toBe(true)
    expect(chip.classes().join(' ')).toContain(AV1_REF_IDLE[1])
    await chip.trigger('click')
    await flushPromises()
    expect(chip.classes().join(' ')).toContain(AV1_REF_ACTIVE[1])
    await wrapper.find('[data-testid="av1-ref-frame"]').trigger('click')
  })

  it('an AV1 open reports dependent-frame progress and clears it', async () => {
    const store = useFileStore()
    await store.loadBytes(
      new Uint8Array(readFileSync(join(dir, 'av1-inter.webm'))),
      'av1-inter.webm',
    )
    const opening = store.openAv1SampleAt(9)
    expect(store.av1DecodeProgress).not.toBeNull()
    expect(await opening).toBe(true)
    expect(store.av1DecodeProgress).toBeNull()
    expect(store.av1OpenError).toBeNull()
  })

  it('EC: token steps keep the block symbol table stable', async () => {
    const { store, timeline } = await setup()
    const model = store.activeAv1SampleModel!
    const tokenIndex = model.steps.findIndex((s) => s.type === 'av1:token')
    expect(tokenIndex).toBeGreaterThan(0)
    timeline.goTo(tokenIndex)
    await flushPromises()
    const wrapper = mount(Av1EcPanel)
    let ready = false
    for (let i = 0; i < 30 && !ready; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      await flushPromises()
      ready = wrapper.find('[data-testid="av1-ec-interval"]').exists()
    }
    expect(wrapper.text()).toContain('block 0 · arithmetic symbols')
    const rows = wrapper.findAll('[data-testid^="av1-ec-value-"]').length
    expect(rows).toBeGreaterThan(1)
    expect(wrapper.find('[data-testid="av1-ec-cdf"]').text()).toContain('%')
    expect(ready).toBe(true)
    // Stepping off the token must not swap the table for a TU-sized one.
    timeline.goTo(tokenIndex + 1)
    await flushPromises()
    expect(wrapper.findAll('[data-testid^="av1-ec-value-"]').length).toBe(rows)
    expect(wrapper.text()).toContain('block 0 · arithmetic symbols')
  })

  it('Image: pipeline views, reference chips and literal overlays', async () => {
    const { store, timeline, ok } = await setup('av1-modern-inter', 2, modernDir)
    expect(ok).toBe(true)
    const model = store.activeAv1SampleModel!
    expect(model.ui).toBeTruthy()
    expect(model.references?.length ?? 0).toBeGreaterThan(0)
    const wrapper = mount(Av1ImagePanel)
    expect(wrapper.find('[data-testid="av1-ref-chips"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="av1-ref-frame"]').exists()).toBe(true)
    await wrapper.find('[data-testid="av1-view-reconstruction"]').trigger('click')
    expect(wrapper.find('[data-testid="av1-view-reconstruction"]').classes()).toContain('text-sky-200')
    await wrapper.find('[data-testid="av1-view-residual"]').trigger('click')
    expect(wrapper.find('[data-testid="av1-residual-gain"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="av1-residual-auto"]').exists()).toBe(true)
    await wrapper.find('[data-testid="av1-overlay-ymode"]').trigger('click')
    expect(wrapper.find('[data-testid="av1-overlay-legend"]').exists()).toBe(true)
    const ref = wrapper.find('[data-testid="av1-ref-1"]')
    if (ref.exists()) {
      await ref.trigger('click')
      await flushPromises()
      expect(wrapper.find('[data-testid="av1-overlay-panel"]').classes()).toContain('opacity-30')
      await wrapper.find('[data-testid="av1-ref-frame"]').trigger('click')
      await wrapper.find('[data-testid="av1-view-final"]').trigger('click')
      await flushPromises()
      expect(wrapper.find('[data-testid="av1-overlay-panel"]').classes()).not.toContain('opacity-30')
    }
    timeline.goTo(model.stepEnd - 1)
    await flushPromises()
  })

  it('Image: overlay opacity is literal for fills, outlines and arrows', async () => {
    const { store, timeline } = await setup('av1-modern-inter', 2, modernDir)
    timeline.goTo(store.activeAv1SampleModel!.stepEnd - 1)
    const wrapper = mount(Av1ImagePanel)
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

    await wrapper.find('[data-testid="av1-overlay-ymode"]').trigger('click')
    await flushPromises()
    let paint = paintOf()
    expect(paint).toBeTypeOf('function')
    paint!(recordCtx, { zoom: 1 })
    expect(draws.length).toBeGreaterThan(0)
    expect(draws.every((d) => Math.abs(d.alpha - 0.5) < 1e-6)).toBe(true)
    expect(draws.every((d) => !d.style.includes('rgba'))).toBe(true)

    await wrapper.find('[data-testid="av1-overlay-vectors"]').trigger('click')
    await flushPromises()
    draws.length = 0
    paint = paintOf()
    paint!(recordCtx, { zoom: 1 })
    expect(draws.some((d) => d.kind === 'fill')).toBe(true)
    expect(draws.some((d) => d.kind === 'stroke')).toBe(true)
    expect(draws.every((d) => Math.abs(d.alpha - 0.5) < 1e-6)).toBe(true)
    expect(draws.every((d) => !d.style.includes('rgba'))).toBe(true)

    await wrapper.find('[data-testid="av1-overlay-opacity"]').setValue(100)
    await flushPromises()
    draws.length = 0
    paint = paintOf()
    paint!(recordCtx, { zoom: 1 })
    expect(draws.length).toBeGreaterThan(0)
    expect(draws.every((d) => Math.abs(d.alpha - 1) < 1e-6)).toBe(true)
  })

  it('temporal member chips follow the shared auto/pin rule', async () => {
    const sample = {
      members: [
        { header: { showFrame: true }, steps: [], stepStart: 0, stepEnd: 0 },
        { header: { showFrame: false }, steps: [], stepStart: 0, stepEnd: 0 },
      ],
      steps: [],
      stepStart: 0,
      stepEnd: 0,
    } as any
    const wrapper = mount(Av1MemberChips, { props: { sample, pin: null } })
    expect(wrapper.find('[data-testid="av1-member-chips"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="av1-member-0"]').text()).toContain('frame')
    expect(wrapper.find('[data-testid="av1-member-1"]').text()).toContain('hidden')
    await wrapper.find('[data-testid="av1-member-1"]').trigger('click')
    expect(wrapper.emitted('update:pin')?.at(-1)).toEqual([1])
    await wrapper.find('[data-testid="auto-follow-chip"]').trigger('click')
    expect(wrapper.emitted('update:pin')?.at(-1)).toEqual([null])
  })

  it('EC: the selected symbol carries a full CDF row and interval', async () => {
    const { store, timeline } = await setup()
    const model = store.activeAv1SampleModel!
    const index = model.steps.findIndex((s) => s.type === 'av1:symbol')
    expect(index).toBeGreaterThan(0)
    timeline.goTo(index)
    await flushPromises()
    const wrapper = mount(Av1EcPanel)
    let ready = false
    for (let i = 0; i < 30 && !ready; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10))
      await flushPromises()
      ready = wrapper.find('[data-testid="av1-ec-interval"]').exists()
    }
    expect(wrapper.find('[data-testid="av1-ec-values"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="av1-ec-anatomy"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="av1-ec-bits"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="av1-ec-cdf"]').text()).toContain('%')
    expect(ready).toBe(true)
  })

  it('an inter sample opens the lazy decoder with inter blocks', async () => {
    const { store, ok } = await setup('av1-inter', 1)
    expect(ok).toBe(true)
    expect(store.av1OpenError).toBeNull()
    const model = store.activeAv1SampleModel!
    expect(model.header.frameType).toBe('inter')
    expect(model.blocks.some((block) => block.isInter)).toBe(true)
    expect(model.blocks.some((block) => block.isInter && (block.mv.row !== 0 || block.mv.col !== 0))).toBe(true)
  })
})
