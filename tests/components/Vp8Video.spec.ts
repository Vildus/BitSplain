/**
 * The VP8 video scope (the container revolution, stage A): the
 * sidebar's VP8 track selects, the keyframes open through the same
 * scope shape the AVC samples use, the inter frames name the stage,
 * and the Image tab's VP8 panel renders the strip + pipeline views.
 */
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import MkvSidebar from '@/components/MkvSidebar.vue'
import Vp8VideoPanel from '@/components/panels/Vp8VideoPanel.vue'
import EcPanel from '@/components/panels/EcPanel.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'
import { getSampleBytes } from '../helpers/sample-bytes'

function setup() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(getSampleBytes('webm-vp8-opus')!, 'sample-vp8.webm')
  const timeline = useTimelineStore()
  const viewStore = useViewStore()
  return { pinia, fileStore, timeline, viewStore }
}

describe('the VP8 video scope', () => {
  it('the sidebar selects the VP8 track and lists its samples with I/P letters', async () => {
    const { pinia, fileStore } = setup()
    const wrapper = mount(MkvSidebar, { global: { plugins: [pinia] } })
    await nextTick()
    expect(fileStore.model?.kind).toBe('mkv')
    // The VP8 track is the only video track: the kind defaults to it
    // and its samples list with the frame-tag letters.
    expect(fileStore.activeVideoKind).toBe('vp8')
    expect(wrapper.find('[data-testid="mkv-track-0"]').text()).toContain('VP8')
    const samples = fileStore.activeVp8VideoTrack?.track.samples ?? []
    expect(samples.length).toBe(20)
    expect(wrapper.find('[data-testid="mkv-sample-0"]').text()).toContain('· I')
    expect(wrapper.find('[data-testid="mkv-sample-1"]').text()).toContain('· P')
  })

  it('a keyframe opens: the steps replace the container, the trail gains the crumbs', async () => {
    const { pinia, fileStore } = setup()
    const wrapper = mount(MkvSidebar, { global: { plugins: [pinia] } })
    await nextTick()
    wrapper.find('[data-testid="mkv-sample-0"]').trigger('click')
    await nextTick()
    expect(fileStore.activeVp8SampleIndex).toBe(0)
    expect(fileStore.vp8SampleOk).toBe(true)
    // The timeline walks the FRAME's steps (the vp8:* types), not the
    // container's.
    expect(fileStore.timelineSteps.some((s) => s.type === 'vp8:mb')).toBe(true)
    expect(fileStore.timelineSteps.some((s) => s.type === 'mkv:element')).toBe(false)
    // The trail: file › track › sample.
    const trail = fileStore.scopeTrail
    expect(trail.length).toBe(3)
    expect(trail[1]!.label).toContain('VP8')
    expect(trail[2]!.level).toBe('sample')
    // The decoded model carries the real geometry.
    expect(fileStore.activeVp8SampleModel?.width).toBe(96)
    expect(fileStore.activeVp8SampleModel?.mbs.length).toBe(24)
  })

  it('an inter frame opens against the silent forward-walked state', async () => {
    const { pinia, fileStore } = setup()
    const wrapper = mount(MkvSidebar, { global: { plugins: [pinia] } })
    await nextTick()
    wrapper.find('[data-testid="mkv-sample-1"]').trigger('click')
    await nextTick()
    expect(fileStore.activeVp8SampleIndex).toBe(1)
    expect(fileStore.vp8SampleOk).toBe(true)
    // The frame really is inter-coded: the header names it and the
    // macroblocks carry references and motion vectors.
    const model = fileStore.activeVp8SampleModel!
    expect(model.header.frameType).toBe('inter')
    expect(model.mbs.some((mb) => (mb.refFrame ?? 0) !== 0)).toBe(true)
    expect(model.mbs.some((mb) => mb.interMode === 9)).toBe(true)
    // The pre-frame references ride along for the Motion/pipeline UI.
    expect(model.referencePlanes).toBeDefined()
    // The timeline walks the frame's own steps, not the container's.
    expect(fileStore.timelineSteps.some((s) => s.type === 'vp8:row')).toBe(true)
    expect(fileStore.timelineSteps.some((s) => s.type === 'mkv:element')).toBe(false)
    // No stale error box on success.
    expect(wrapper.find('[data-testid="mkv-open-error"]').exists()).toBe(false)
  })

  it('the pipeline buttons follow the AVC order and include the raw planes', async () => {
    const { pinia, fileStore } = setup()
    fileStore.openVp8SampleAt(1)
    await nextTick()
    const wrapper = mount(Vp8VideoPanel, { global: { plugins: [pinia] } })
    await nextTick()
    const ids = wrapper
      .findAll('button[data-testid^="vp8-view-"]')
      .map((b) => b.attributes('data-testid'))
    expect(ids).toEqual([
      'vp8-view-final',
      'vp8-view-prefilter',
      'vp8-view-prediction',
      'vp8-view-residual',
      'vp8-view-y',
      'vp8-view-cb',
      'vp8-view-cr',
    ])
    expect(wrapper.text()).not.toContain('iDCT')

    // Y and Cb/Cr are the raw PRE-FILTER samples, grayscale. The
    // canvas buffer is full-size (never a short pending buffer).
    const frame = fileStore.activeVp8SampleModel!
    await wrapper.find('[data-testid="vp8-view-y"]').trigger('click')
    await nextTick()
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })
    const yPixels = canvas.props('pixels') as Uint8Array
    expect(yPixels.length).toBe(frame.width * frame.height * 4)
    const x = 5
    const y = 7
    const yv = frame.preFilter.y[y * frame.preFilter.yStride + x]!
    const o = (y * frame.width + x) * 4
    expect([yPixels[o], yPixels[o + 1], yPixels[o + 2], yPixels[o + 3]]).toEqual([yv, yv, yv, 255])

    await wrapper.find('[data-testid="vp8-view-cb"]').trigger('click')
    await nextTick()
    const cbPixels = canvas.props('pixels') as Uint8Array
    const cbv = frame.preFilter.u[(y >> 1) * frame.preFilter.uvStride + (x >> 1)]!
    expect([cbPixels[o], cbPixels[o + 1], cbPixels[o + 2], cbPixels[o + 3]]).toEqual([
      cbv,
      cbv,
      cbv,
      255,
    ])
  })

  it('caches the pipeline views per frame: switching back is instant and never shows final', async () => {
    const { pinia, fileStore } = setup()
    fileStore.openVp8SampleAt(1)
    await nextTick()
    const wrapper = mount(Vp8VideoPanel, { global: { plugins: [pinia] } })
    await nextTick()
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })
    const frame = fileStore.activeVp8SampleModel!

    // First prediction computes (all pipeline views share one pass).
    await wrapper.find('[data-testid="vp8-view-prediction"]').trigger('click')
    await new Promise((r) => setTimeout(r, 0))
    await nextTick()
    const prediction = (canvas.props('pixels') as Uint8Array).slice()
    expect(wrapper.find('[data-testid="vp8-views-computing"]').exists()).toBe(false)

    // Final, then pre-filter: the pre-filter is already cached, so it
    // appears immediately — no computing hint, no final flash.
    await wrapper.find('[data-testid="vp8-view-final"]').trigger('click')
    await nextTick()
    await wrapper.find('[data-testid="vp8-view-prefilter"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="vp8-views-computing"]').exists()).toBe(false)
    const prefilter = canvas.props('pixels') as Uint8Array
    expect(prefilter.length).toBe(frame.width * frame.height * 4)

    // Back to prediction: same cached buffer, no recompute.
    await wrapper.find('[data-testid="vp8-view-prediction"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="vp8-views-computing"]').exists()).toBe(false)
    expect(canvas.props('pixels')).toEqual(prediction)
  })

  it('a computing pipeline view keeps a full pixel buffer (no black pending frame)', async () => {
    const { pinia, fileStore } = setup()
    fileStore.openVp8SampleAt(1)
    await nextTick()
    const wrapper = mount(Vp8VideoPanel, { global: { plugins: [pinia] } })
    await nextTick()
    const frame = fileStore.activeVp8SampleModel!
    await wrapper.find('[data-testid="vp8-view-prediction"]').trigger('click')
    await nextTick()
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })
    // The pipeline computes in a setTimeout — before it lands, the
    // canvas must still hold a FULL image, not the empty buffer that
    // PixelCanvas used to paint opaque black.
    expect((canvas.props('pixels') as Uint8Array).length).toBe(frame.width * frame.height * 4)
    await new Promise((r) => setTimeout(r, 0))
    await nextTick()
    const computed = canvas.props('pixels') as Uint8Array
    expect(computed.length).toBe(frame.width * frame.height * 4)
    let nonzero = 0
    for (let i = 0; i < computed.length; i += 4) if (computed[i] !== 0) nonzero++
    expect(nonzero).toBeGreaterThan(0)
  })

  it('the Image panel renders the views and switches the pipeline', async () => {
    const { pinia, fileStore } = setup()
    fileStore.openVp8SampleAt(0)
    await nextTick()
    const wrapper = mount(Vp8VideoPanel, { global: { plugins: [pinia] } })
    await nextTick()
    expect(wrapper.find('[data-testid="vp8-video-panel"]').exists()).toBe(true)
    // No frame strip — the sidebar is the one sample selector.
    expect(wrapper.find('[data-testid="vp8-frame-strip"]').exists()).toBe(false)
    // The view chips exist and the prediction one switches (the lazy
    // pipeline compute is async in the panel — the chip toggles the
    // label immediately).
    expect(wrapper.find('[data-testid="vp8-view-final"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp8-view-prediction"]').exists()).toBe(true)
    await wrapper.find('[data-testid="vp8-view-prediction"]').trigger('click')
    await nextTick()
    expect(wrapper.text()).toContain('prediction')
    // The caption names the frame.
    expect(wrapper.text()).toContain('96×64')
  })

  it('the Image panel has the macroblock-map overlay column (on par with WebP)', async () => {
    const { pinia, fileStore } = setup()
    fileStore.openVp8SampleAt(0)
    await nextTick()
    const wrapper = mount(Vp8VideoPanel, { global: { plugins: [pinia] } })
    await nextTick()
    // The column: the five views + the opacity slider.
    expect(wrapper.find('[data-testid="vp8-overlay-panel"]').exists()).toBe(true)
    for (const role of ['off', 'ymode', 'uvmode', 'segment', 'skip']) {
      expect(wrapper.find(`[data-testid="vp8-overlay-${role}"]`).exists(), role).toBe(true)
    }
    const slider = wrapper.find('[data-testid="vp8-overlay-opacity"]')
    expect((slider.element as HTMLInputElement).disabled).toBe(true) // off by default
    await wrapper.find('[data-testid="vp8-overlay-ymode"]').trigger('click')
    await nextTick()
    expect(((wrapper.find('[data-testid="vp8-overlay-opacity"]').element) as HTMLInputElement).disabled).toBe(false)
    // The residual view deactivates the column (dimmed, never gone).
    await wrapper.find('[data-testid="vp8-view-residual"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="vp8-overlay-panel"]').classes()).toContain('opacity-30')
  })

  it('the vectors overlay tints blocks by reference and strokes vectors on top', async () => {
    const { pinia, fileStore, timeline } = setup()
    fileStore.openVp8SampleAt(1)
    await nextTick()
    const wrapper = mount(Vp8VideoPanel, { global: { plugins: [pinia] } })
    await nextTick()
    await wrapper.find('[data-testid="vp8-overlay-vectors"]').trigger('click')
    await nextTick()
    timeline.goTo(timeline.steps.length - 1)
    await nextTick()
    // The legend slot is populated with the reference language.
    expect(wrapper.find('[data-testid="vp8-vector-legend"]').text()).toContain('last')
    expect(wrapper.find('[data-testid="vp8-vector-legend"]').text()).toContain('golden')
    expect(wrapper.find('[data-testid="vp8-vector-legend"]').text()).toContain('alt-ref')
    // Drive the actual paint closure with a recording context.
    const vm = wrapper.vm as unknown as {
      vectorPainter: (ctx: CanvasRenderingContext2D, vp: { zoom: number }) => void
      vectorRects: { ref: number }[]
    }
    expect(typeof vm.vectorPainter).toBe('function')
    const seen: { style: string; alpha: number; w: number; h: number }[] = []
    const strokeAlphas: number[] = []
    let currentAlpha = 1
    let currentFill = ''
    const recordCtx = {
      save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {},
      stroke() { strokeAlphas.push(currentAlpha) },
      set globalAlpha(v: number) { currentAlpha = v },
      get globalAlpha(): number { return currentAlpha },
      set fillStyle(v: string) { currentFill = v },
      get fillStyle(): string { return currentFill },
      strokeStyle: '',
      lineWidth: 1,
      fillRect(_x: number, _y: number, w: number, h: number) {
        seen.push({ style: currentFill, alpha: currentAlpha, w, h })
      },
    } as unknown as CanvasRenderingContext2D
    vm.vectorPainter(recordCtx, { zoom: 1 })
    // Every vector is BOLD — skip included — and every fill and
    // stroke uses the slider's LITERAL opacity: at the default 50%
    // each tint and arrow is alpha 0.5, never a hidden 0.35/0.5 cap.
    expect(strokeAlphas.length).toBeGreaterThan(0)
    expect(strokeAlphas.every((a) => Math.abs(a - 0.5) < 1e-6)).toBe(true)
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((s) => Math.abs(s.alpha - 0.5) < 1e-6)).toBe(true)
    const refs = new Set(vm.vectorRects.map((r) => r.ref))
    // Only the references this frame actually uses get a tint, but
    // the color language is the chips': last amber, golden sky,
    // alt-ref violet, intra slate.
    if (refs.has(1)) expect(seen.some((s) => s.style === 'rgb(217, 119, 6)')).toBe(true)
    if (refs.has(2)) expect(seen.some((s) => s.style === 'rgb(2, 132, 199)')).toBe(true)
    if (refs.has(3)) expect(seen.some((s) => s.style === 'rgb(124, 58, 237)')).toBe(true)
    if (refs.has(0)) expect(seen.some((s) => s.style === 'rgb(71, 85, 105)')).toBe(true)
    // The opacity slider is real: changing it produces a NEW paint
    // closure (PixelCanvas's repaint trigger), not a dead control,
    // and 100% really paints at full opacity.
    const painterBefore = vm.vectorPainter
    const slider = wrapper.find('[data-testid="vp8-overlay-opacity"]')
    await slider.setValue(100)
    await nextTick()
    expect(vm.vectorPainter).not.toBe(painterBefore)
    seen.length = 0
    strokeAlphas.length = 0
    vm.vectorPainter(recordCtx, { zoom: 1 })
    expect(seen.length + strokeAlphas.length).toBeGreaterThan(0)
    expect(seen.every((s) => Math.abs(s.alpha - 1) < 1e-6)).toBe(true)
    expect(strokeAlphas.every((a) => Math.abs(a - 1) < 1e-6)).toBe(true)
  })

  it('the residual controls are the canonical set (the PNG/WebP copy)', async () => {
    const { pinia, fileStore } = setup()
    fileStore.openVp8SampleAt(0)
    await nextTick()
    const wrapper = mount(Vp8VideoPanel, { global: { plugins: [pinia] } })
    await nextTick()
    // Switch to the residual view; the lazy pipeline compute lands
    // in a microtask.
    await wrapper.find('[data-testid="vp8-view-residual"]').trigger('click')
    await new Promise((r) => setTimeout(r, 0))
    await nextTick()
    // The segmented error/raw switcher — constant labels, never a
    // single toggle whose text changes.
    expect(wrapper.find('[data-testid="residual-mode-error"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="residual-mode-raw"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="residual-mode-error"]').text()).toBe('error')
    // The gain slider exists and its thumb is PARKED AT THE AUTO
    // GAIN's position (the truth — a default center position lied).
    const slider = wrapper.find('[data-testid="residual-gain"]')
    expect(slider.exists()).toBe(true)
    const autoBtn = wrapper.find('[data-testid="residual-gain-auto"]')
    expect(autoBtn.text()).toContain('auto ×')
    // The thumb shows the truth: it sits at the AUTO gain's slider
    // position (parsed from the auto button's own label), not at a
    // default center.
    const autoGain = Number(autoBtn.text().replace('auto ×', ''))
    const expectedPos = (100 * Math.log2(autoGain / 0.25)) / 8
    expect(Math.abs(Number((slider.element as HTMLInputElement).value) - expectedPos)).toBeLessThan(1.5)
    // The auto button carries the active fill while auto is on.
    expect(autoBtn.classes()).toContain('bg-sky-600')
    // The switcher sits in the RIGHT-ALIGNED group: it grows to the
    // left of the stable view chips, which never move (§4.2).
    const toolbar = wrapper.find('.ml-auto')
    expect(toolbar.exists()).toBe(true)
    const modeIdx = toolbar.html().indexOf('residual-mode')
    const chipIdx = toolbar.html().indexOf('vp8-view-final')
    expect(modeIdx).toBeGreaterThan(-1)
    expect(chipIdx).toBeGreaterThan(modeIdx)
    // Switching to raw keeps both segments rendered (the switcher
    // never becomes one button).
    await wrapper.find('[data-testid="residual-mode-raw"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="residual-mode-error"]').exists()).toBe(true)
  })

  it('the reference row pins a reference picture and returns to the frame', async () => {
    const { pinia, fileStore } = setup()
    fileStore.openVp8SampleAt(1)
    await nextTick()
    const wrapper = mount(Vp8VideoPanel, { global: { plugins: [pinia] } })
    await nextTick()
    // The row is track-level (the file has inter frames), with sample
    // provenance from the threaded state.
    expect(wrapper.find('[data-testid="vp8-ref-views"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp8-ref-last"]').text()).toMatch(/last · sample \d+/)
    // The ▸ that opens the reference sample lives INSIDE the chip
    // (the AVC pattern), not as a separate dot to its right.
    expect(wrapper.find('[data-testid="vp8-ref-last"] [data-testid="vp8-ref-open-last"]').exists()).toBe(true)
    await wrapper.find('[data-testid="vp8-ref-last"]').trigger('click')
    await nextTick()
    expect(fileStore.vp8RefView).toBe('last')
    expect(wrapper.text()).toContain('reference picture')
    // Back to the frame itself.
    await wrapper.find('[data-testid="vp8-ref-frame"]').trigger('click')
    await nextTick()
    expect(fileStore.vp8RefView).toBeNull()
    // The motion-vector overlay is available on the inter frame.
    expect(wrapper.find('[data-testid="vp8-overlay-vectors"]').exists()).toBe(true)
  })

  it('the EC tab serves the video scope (the bool coder, not the Opus fallback)', async () => {
    const { pinia, fileStore, timeline } = setup()
    fileStore.openVp8SampleAt(0)
    // Walk to a token step (the EC view rides the timeline).
    const idx = fileStore.timelineSteps.findIndex((s) => s.type === 'vp8:token')
    expect(idx).toBeGreaterThan(0)
    timeline.goTo(idx)
    const wrapper = mount(EcPanel, { global: { plugins: [pinia] } })
    await nextTick()
    // The bool-decoder view renders — never the Opus "no packet"
    // fallback.
    expect(wrapper.find('[data-testid="vp8-ec-panel"]').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('No packet open')
  })

  it('the EC value table lists inter values and sixteen SPLITMV sub-block rows', async () => {
    const { pinia, fileStore, timeline } = setup()
    fileStore.openVp8SampleAt(1)
    const idx = fileStore.timelineSteps.findIndex(
      (s) => s.type === 'vp8:mb' && (s as { interMode?: number }).interMode === 9,
    )
    expect(idx, 'the inter fixture has a SPLITMV macroblock').toBeGreaterThan(0)
    timeline.goTo(idx)
    const wrapper = mount(EcPanel, { global: { plugins: [pinia] } })
    await nextTick()
    const rows = wrapper.findAll('[data-testid="vp8-ec-value-row"]')
    expect(rows.some((r) => r.text().includes('reference'))).toBe(true)
    expect(rows.some((r) => r.text().includes('inter mode'))).toBe(true)
    expect(rows.some((r) => r.text().includes('split shape'))).toBe(true)
    const mvRows = rows.filter((r) => r.text().includes('4×4 #') && r.text().includes('MV'))
    expect(mvRows).toHaveLength(16)
    // Selecting a sub-block drives the bit decoder to its partition's bools.
    await mvRows[0]!.trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="vp8-ec-subblock-anatomy"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp8-ec-bits"]').text()).toContain('decision 1 /')
  })
})
