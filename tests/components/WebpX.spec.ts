import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import WebpSidebar from '@/components/WebpSidebar.vue'
import WebpBlockDetail from '@/components/WebpBlockDetail.vue'
import WebpImagePanel from '@/components/panels/WebpImagePanel.vue'
import Vp8ModesPanel from '@/components/panels/Vp8ModesPanel.vue'
import Vp8DctPanel from '@/components/panels/Vp8DctPanel.vue'
import Vp8EcPanel from '@/components/panels/Vp8EcPanel.vue'
import { tokenBlockRect } from '@/lib/webp/vp8/colors'
import OverviewPanel from '@/components/panels/OverviewPanel.vue'
import { PREDICTOR_COLORS } from '@/lib/webp/constants'
import { getSampleBytes } from '../helpers/sample-bytes'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'
import { alphaFilterPrediction } from '@/lib/webp/vp8/alpha'
import { predictedImage } from '@/lib/webp/transforms'

function setup(sampleId = 'webp-photo') {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(getSampleBytes(sampleId)!, 'sample.webp')
  const timeline = useTimelineStore()
  const view = useViewStore()
  return { pinia, fileStore, timeline, view }
}

/** Jump the timeline to the n-th step of a given type. */
function goToType(timeline: ReturnType<typeof useTimelineStore>, type: string, nth = 0): number {
  let seen = 0
  for (let i = 0; i < timeline.steps.length; i++) {
    if (timeline.steps[i]!.type === type) {
      if (seen === nth) {
        timeline.goTo(i)
        return i
      }
      seen++
    }
  }
  throw new Error(`no ${type} step #${nth}`)
}

describe('file store wiring for webp', () => {
  it('loads samples through detection with groups, rows and output', () => {
    const { fileStore } = setup()
    expect(fileStore.status).toBe('ready')
    expect(fileStore.error).toBeNull()
    expect(fileStore.isWebp).toBe(true)
    const model = fileStore.model
    if (model?.kind !== 'webp') throw new Error('expected webp')
    expect(model.error).toBeUndefined()
    expect(model.width).toBe(96)
    expect(model.height).toBe(72)
    expect(model.groups.length).toBeGreaterThanOrEqual(1)
    expect(model.rows).toHaveLength(72)
    expect(model.output.length).toBe(96 * 72 * 4)
    expect(fileStore.scopeOutput.length).toBe(model.output.length)
    expect(fileStore.scopeBlocks.length).toBe(model.groups.length)
  })

  it('loads every embedded webp sample without errors', () => {
    for (const id of ['webp-photo', 'webp-palette', 'webp-tiny']) {
      const { fileStore } = setup(id)
      expect(fileStore.status, id).toBe('ready')
      const model = fileStore.model
      if (model?.kind !== 'webp') throw new Error(`expected webp for ${id}`)
      expect(model.error, id).toBeUndefined()
    }
  })

  it('block step ranges partition the code-reading log', () => {
    const { fileStore, view } = setup()
    const model = fileStore.model
    if (model?.kind !== 'webp') throw new Error('expected webp')
    let prevEnd = 0
    for (const group of model.groups) {
      expect(group.stepStart).toBeGreaterThanOrEqual(prevEnd)
      expect(group.stepEnd).toBeGreaterThan(group.stepStart)
      prevEnd = group.stepEnd
    }
    // Selecting a group jumps the timeline into its steps.
    view.selectBlock(0, 0)
    const selected = view.selectedBlock
    expect(selected && 'kind' in selected ? selected.kind : undefined).toBe('webpGroup')
  })

  it('pixel steps select the prefix code group decoding them', () => {
    const { fileStore, timeline } = setup('webp-groups')
    const model = fileStore.model
    if (model?.kind !== 'webp') throw new Error('expected webp')
    expect(model.groups.filter((g) => g.image === 'main').length).toBeGreaterThan(1)
    // Find a pixel step and check the selection follows its group.
    let checked = 0
    for (let i = 0; i < timeline.steps.length && checked < 3; i++) {
      const step = timeline.steps[i]!
      if (step.type !== 'webp:pixel:literal' || step.image !== 'main') continue
      timeline.goTo(i)
      const selected = fileStore.scopeBlocks.find(
        (b) => 'kind' in b && b.kind === 'webpGroup' && b.image === 'main' && b.index === step.groupIndex,
      )
      expect(selected).toBeDefined()
      checked++
    }
    expect(checked).toBe(3)
    // The last group's range extends over the pixel data, so the Blocks
    // tab never goes blank mid-decode.
    const last = model.groups[model.groups.length - 1]!
    timeline.goTo(timeline.steps.length - 1)
    expect(last.stepEnd).toBe(model.steps.length)
  })

  it('exposes the sub-image code groups as blocks with their own keys', () => {
    const { fileStore } = setup()
    const model = fileStore.model
    if (model?.kind !== 'webp') throw new Error('expected webp')
    const subGroups = model.groups.filter((g) => g.image !== 'main')
    expect(subGroups.length).toBeGreaterThanOrEqual(2) // predictor + color maps
    for (const g of subGroups) {
      expect(g.index).toBe(0) // one group per sub-image
      expect(g.memberIndex).toBeGreaterThan(0)
      expect(g.tableSteps.green).toBeDefined()
    }
    // Keys stay unique across images: main group 0 vs sub-image groups.
    const keys = new Set(model.groups.map((g) => `${g.memberIndex}:${g.index}`))
    expect(keys.size).toBe(model.groups.length)
    // The groups partition the whole log: sorted, non-overlapping, and
    // the last one covers the pixel data.
    let prevEnd = 0
    for (const g of model.groups) {
      expect(g.stepStart).toBeLessThan(g.stepEnd)
      expect(g.stepStart).toBeGreaterThanOrEqual(prevEnd)
      prevEnd = g.stepEnd
    }
    expect(model.groups[model.groups.length - 1]!.stepEnd).toBe(model.steps.length)
  })

  it('selects a sub-image code group while its map decodes', () => {
    const { fileStore, timeline } = setup()
    const step = timeline.steps.findIndex(
      (s) => s.type === 'webp:pixel:literal' && s.image === 'predictor',
    )
    expect(step).toBeGreaterThanOrEqual(0)
    timeline.goTo(step!)
    const selected = fileStore.scopeBlocks.find(
      (b) => 'kind' in b && b.kind === 'webpGroup' && b.image === 'predictor',
    )
    expect(selected).toBeDefined()
    expect(selected!.stepStart).toBeLessThanOrEqual(step!)
    expect(selected!.stepEnd).toBeGreaterThan(step!)
  })

  it('exposes the sub-image views with per-role row completion', () => {
    const { fileStore } = setup()
    const model = fileStore.model
    if (model?.kind !== 'webp') throw new Error('expected webp')
    const roles = model.subImages.map((v) => v.role)
    expect(roles).toContain('predictor')
    expect(roles).toContain('color')
    for (const view of model.subImages) {
      expect(view.rows.length).toBe(view.height)
      // Rows complete in step order.
      for (let i = 1; i < view.rows.length; i++) {
        expect(view.rows[i]!.stepIndex).toBeGreaterThan(view.rows[i - 1]!.stepIndex)
      }
      // A row completes only at the step whose write reaches its END —
      // a step that merely lands in the row must not complete it (the
      // amber border then trails the decode cursor, like every other
      // format's image view).
      for (const row of view.rows) {
        const s = model.steps[row.stepIndex]
        expect(
          s &&
            (s.type === 'webp:pixel:literal' ||
              s.type === 'webp:pixel:cache' ||
              s.type === 'webp:pixel:copy') &&
            s.image === view.role,
        ).toBe(true)
        if (s && s.type !== 'webp:scanline' && 'x' in s) {
          const posEnd = s.y * view.width + s.x + (s.type === 'webp:pixel:copy' ? s.length : 1)
          expect(posEnd, `${view.role} row ${row.rowIndex}`).toBeGreaterThanOrEqual(
            (row.rowIndex + 1) * view.width,
          )
        }
      }
    }
  })
})

describe('WebpSidebar', () => {
  it('lists chunks, transforms and code groups', () => {
    const { pinia } = setup()
    const wrapper = mount(WebpSidebar, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="webp-sidebar"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('VP8L')
    expect(wrapper.text()).toContain('predictor')
    expect(wrapper.text()).toContain('prefix code group')
  })

  it('shows palette swatches for the palette sample', () => {
    const { pinia } = setup('webp-palette')
    const wrapper = mount(WebpSidebar, { global: { plugins: [pinia] } })
    expect(wrapper.text()).toContain('palette')
  })
})

describe('WebpImagePanel', () => {
  it('renders the canvas and row counter, progressing with the timeline', () => {
    const { pinia, fileStore, timeline } = setup()
    const wrapper = mount(WebpImagePanel, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="webp-image-panel"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('96×72')
    expect(wrapper.text()).toContain('final image')

    // Walking scanline steps completes rows (the panel reads the same
    // model + timeline).
    const model = fileStore.model
    if (model?.kind !== 'webp') throw new Error('expected webp')
    const completedAt = (position: number): number => {
      let count = 0
      for (const row of model.rows) {
        if (row.stepIndex <= position) count++
        else break
      }
      return count
    }
    const before = completedAt(timeline.current)
    goToType(timeline, 'webp:scanline', 10)
    const after = completedAt(timeline.current)
    expect(after).toBeGreaterThan(before)
    // The predictor strip is gone (predictors are per-block, not per-row);
    // the overlay column replaced it.
    expect(wrapper.find('[data-testid="predictor-strip"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="overlay-panel"]').exists()).toBe(true)
  })

  it('toggles between final and residual views', async () => {
    const { pinia } = setup('webp-palette')
    const wrapper = mount(WebpImagePanel, { global: { plugins: [pinia] } })
    expect(wrapper.text()).toContain('final image')
    await wrapper.find('[data-testid="residual-toggle"]').trigger('click')
    expect(wrapper.text()).toContain('residual')
  })

  it('renders the raw residual fully opaque (the alpha residual is not display alpha)', async () => {
    // On the photo sample the predictor nails alpha everywhere, so
    // the raw residual's alpha bytes are 0 — rendered as display alpha
    // they made the whole view transparent except the border rows.
    const { pinia, fileStore } = setup()
    const wrapper = mount(WebpImagePanel, { global: { plugins: [pinia] } })
    await wrapper.find('[data-testid="residual-toggle"]').trigger('click')
    await wrapper.find('[data-testid="residual-mode-raw"]').trigger('click')
    await nextTick()
    // The raw residual really does carry near-zero alpha (the premise).
    const model = fileStore.model as { residual: Uint8Array }
    const rawZeroAlpha = Array.from(
      { length: 64 },
      (_, i) => model.residual[model.residual.length - (i + 1) * 4 + 3]!,
    )
    expect(rawZeroAlpha.some((a) => a < 16)).toBe(true)
    // …but the DISPLAYED bytes are fully opaque.
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })
    const shown = (canvas.props('pixels') as Uint8Array)
    expect(shown.length).toBeGreaterThan(1000)
    for (let i = 3; i < shown.length; i += 4) {
      expect(shown[i]).toBe(255)
    }
  })

  it('renders the error view: deltas as a diverging amber/sky tint with a gain', async () => {
    const { pinia, fileStore } = setup()
    const model = fileStore.model
    if (model?.kind !== 'webp') throw new Error('expected webp')
    const wrapper = mount(WebpImagePanel, { global: { plugins: [pinia] } })
    await wrapper.find('[data-testid="residual-toggle"]').trigger('click')
    await nextTick()
    // Default = error mode, with the gain control visible.
    expect(wrapper.find('[data-testid="residual-gain"]').exists()).toBe(true)
    const shown = wrapper.findComponent({ name: 'PixelCanvas' }).props('pixels') as Uint8Array
    let amber = 0
    let sky = 0
    for (let i = 0; i < shown.length; i += 4) {
      expect(shown[i + 3]).toBe(255)
      if (shown[i]! > shown[i + 2]! + 16) amber++
      if (shown[i + 2]! > shown[i]! + 16) sky++
    }
    // The tint is present (this sample's residuals are almost all
    // zero-positive — a near-perfect gradient predictor — so amber
    // dominates; the PNG test covers the two-sided case).
    expect(amber).toBeGreaterThan(10)
    // The gain slider dims the tint.
    await wrapper.find('[data-testid="residual-gain"]').setValue(0)
    await nextTick()
    const dim = wrapper.findComponent({ name: 'PixelCanvas' }).props('pixels') as Uint8Array
    const lit = (arr: Uint8Array): number => {
      let n = 0
      for (let i = 0; i < arr.length; i += 4) {
        if (arr[i]! + arr[i + 1]! + arr[i + 2]! > 60) n++
      }
      return n
    }
    expect(lit(dim)).toBeLessThan(lit(shown))
    // Clicking auto restores the auto gain AND parks the slider
    // thumb at the position it corresponds to (it was dragged to 0).
    await wrapper.find('[data-testid="residual-gain-auto"]').trigger('click')
    await nextTick()
    const sliderEl = wrapper.find('[data-testid="residual-gain"]').element as HTMLInputElement
    expect(Number(sliderEl.value)).toBeGreaterThan(0)
    // Zero-delta pixels are black: the residual has exact matches
    // somewhere (the color cache / exact predictions).
    expect(shown.some((_, i) => i % 4 === 0 && shown[i] === 0 && shown[i + 1] === 0 && shown[i + 2] === 0)).toBe(true)
  })

  it('auto-follows the sub-image being decoded and locks on click', async () => {
    const { pinia, timeline } = setup()
    const wrapper = mount(WebpImagePanel, { global: { plugins: [pinia] } })
    // Chips list the sub-images of this file; the auto button says
    // just "auto" (no appended label — its width never changes).
    expect(wrapper.find('[data-testid="webp-view-chips"]').text()).toContain('predictor map')
    expect(wrapper.find('[data-testid="webp-view-chips"]').text()).toContain('color map')
    expect(wrapper.find('[data-testid="auto-follow-chip"]').text()).toBe('auto')
    // The auto chip looks EXACTLY like its siblings in the row — a
    // real regression shipped it with color classes only (no border,
    // no rounding, no padding: a naked text label).
    const auto = wrapper.find('[data-testid="auto-follow-chip"]')
    expect(auto.classes()).toContain('rounded-full')
    expect(auto.classes()).toContain('border')
    expect(auto.classes()).toContain('px-2')
    expect(auto.classes()).toContain('py-0.5')
    expect(auto.classes()).toContain('bg-sky-600')

    // Jump onto a pixel step of the predictor map: auto-follow shows it,
    // and the decode cursor (the byteRange the canvas highlights) is
    // derived from the step's pixel position.
    const predStep = timeline.steps.findIndex(
      (s) => s.type === 'webp:pixel:literal' && s.image === 'predictor',
    )
    expect(predStep).toBeGreaterThanOrEqual(0)
    timeline.goTo(predStep!)
    await nextTick()
    expect(wrapper.text()).toContain('predictor map')
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })
    expect(canvas.exists()).toBe(true)
    const range = canvas.props('byteRange') as readonly [number, number] | null
    expect(range).not.toBeNull()
    const step = timeline.steps[predStep!]!
    if (step.type === 'webp:pixel:literal') {
      expect(range![0]).toBe((step.y * 50 + step.x) * 4)
      expect(range![1]).toBe(range![0] + 4)
    }

    // A copy step in a sub-image lights its whole run.
    const predCopy = timeline.steps.findIndex(
      (s) => s.type === 'webp:pixel:copy' && s.image === 'predictor',
    )
    if (predCopy >= 0) {
      timeline.goTo(predCopy)
      await nextTick()
      const copyRange = canvas.props('byteRange') as readonly [number, number] | null
      const copyStep = timeline.steps[predCopy]!
      if (copyStep.type === 'webp:pixel:copy') {
        expect(copyRange).not.toBeNull()
        expect(copyRange![1] - copyRange![0]).toBe(4 * copyStep.length)
      }
    }

    // A code step carries no cursor (same as the main image).
    const codeStep = timeline.steps.findIndex(
      (s) => s.type === 'webp:simple-code' && s.image === 'predictor',
    )
    expect(codeStep).toBeGreaterThanOrEqual(0)
    timeline.goTo(codeStep!)
    await nextTick()
    expect(canvas.props('byteRange')).toBeNull()

    // Lock onto the main image: stays there even on predictor steps.
    const chips = wrapper.findAll('[data-testid="webp-view-chips"] button')
    const mainChip = chips.find((b) => b.text().includes('main image'))!
    // While AUTO follows the predictor map, THAT chip carries the
    // outline (border + text, no fill); locking main gives the full
    // fill and the outline moves off.
    const predictorChip = chips.find((b) => b.text().includes('predictor map'))!
    expect(predictorChip.classes()).toContain('border-violet-400')
    expect(predictorChip.classes()).not.toContain('bg-violet-600')
    await mainChip.trigger('click')
    expect(mainChip.classes()).toContain('bg-sky-600')
    expect(predictorChip.classes()).not.toContain('border-violet-400')
    timeline.goTo(predStep!)
    await nextTick()
    expect(wrapper.text()).toContain('final image')
  })

  it('renders the alpha channel view from the alpha toggle', async () => {
    const { pinia } = setup()
    const wrapper = mount(WebpImagePanel, { global: { plugins: [pinia] } })
    await wrapper.find('[data-testid="alpha-toggle"]').trigger('click')
    expect(wrapper.text()).toContain('alpha channel')
  })

  it('superimposes the predictor map over the final image at the chosen opacity', async () => {
    const { pinia, fileStore } = setup()
    const model = fileStore.model
    if (model?.kind !== 'webp') throw new Error('expected webp')
    const wrapper = mount(WebpImagePanel, { global: { plugins: [pinia] } })
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })

    // No overlay: the raw final pixels pass through.
    expect(canvas.props('pixels')).toBe(model.pixels)

    // Predictor overlay at the default 50%: each pixel is the blend of
    // its final color and its map cell's mode color.
    await wrapper.find('[data-testid="overlay-predictor"]').trigger('click')
    await nextTick()
    const view = model.subImages.find((v) => v.role === 'predictor')!
    const blended = canvas.props('pixels') as Uint8Array
    const probe = (x: number, y: number) => {
      const mapX = Math.min((x / view.blockW) | 0, view.width - 1)
      const mapY = Math.min((y / view.blockH) | 0, view.height - 1)
      const mode = (view.argb[mapY * view.width + mapX]! >>> 8) & 0xff
      const color = PREDICTOR_COLORS[mode]!
      const o = (y * model.width + x) * 4
      for (let c = 0; c < 3; c++) {
        const expected = model.pixels[o + c]! * 0.5 + color[c]! * 0.5
        // The blend lands in a Uint8Array — truncation vs rounding ±1.
        expect(Math.abs(blended[o + c]! - expected), `pixel (${x},${y}) channel ${c}`).toBeLessThanOrEqual(1)
      }
      expect(blended[o + 3]!).toBe(model.pixels[o + 3]!) // alpha untouched
    }
    probe(10, 10)
    probe(90, 70)
    probe(0, 0)

    // The opacity slider re-blends; the legend lists the modes in use.
    await wrapper.find('[data-testid="overlay-opacity"]').setValue(100)
    await nextTick()
    const solid = canvas.props('pixels') as Uint8Array
    const o2 = (10 * model.width + 10) * 4
    const mapX = Math.min((10 / view.blockW) | 0, view.width - 1)
    const mode = (view.argb[mapX]! >>> 8) & 0xff
    expect(solid[o2]).toBe(PREDICTOR_COLORS[mode]![0])
    // The legend lists the modes actually present in the map (this
    // sample uses a single mode for its one block).
    expect(wrapper.find('[data-testid="overlay-legend"]').text()).toContain('ClampAddSubtractFull')

    // The residual view leaves the overlay behind (different geometry)
    // — and renders OPAQUE: the alpha residual (255−255 = 0 wherever
    // the predictor nails alpha) is data, not display transparency.
    await wrapper.find('[data-testid="residual-toggle"]').trigger('click')
    await wrapper.find('[data-testid="residual-mode-raw"]').trigger('click')
    await nextTick()
    const residualView = canvas.props('pixels') as Uint8Array
    expect(residualView).not.toBe(model.residual)
    for (let i = 0; i < model.residual.length; i += 4) {
      expect(residualView[i]).toBe(model.residual[i]!)
      expect(residualView[i + 1]).toBe(model.residual[i + 1]!)
      expect(residualView[i + 2]).toBe(model.residual[i + 2]!)
      expect(residualView[i + 3]).toBe(255)
    }
  })

  it('explains hovered sub-image cells in the bottom toolbox', async () => {
    const { pinia, fileStore } = setup()
    const model = fileStore.model
    if (model?.kind !== 'webp') throw new Error('expected webp')
    const wrapper = mount(WebpImagePanel, { global: { plugins: [pinia] } })
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })
    const timeline = useTimelineStore()

    // Lock onto the predictor map and finish its decode, then hover a cell.
    const chips = wrapper.findAll('[data-testid="webp-view-chips"] button')
    await chips.find((b) => b.text().includes('predictor map'))!.trigger('click')
    const lastPredRow = model.subImages.find((v) => v.role === 'predictor')!.rows.at(-1)!
    timeline.goTo(lastPredRow.stepIndex)
    await nextTick()
    canvas.vm.$emit('hover', { x: 0, y: 0 })
    await nextTick()
    let box = wrapper.find('[data-testid="predictor-math"]')
    expect(box.text()).toContain('predictor map cell')
    expect(box.text()).toContain('prediction mode')
    expect(box.text()).toContain('main-image pixels')

    // The color map explains its multipliers (advance past its decode —
    // it is read after the predictor map).
    await chips.find((b) => b.text().includes('color map'))!.trigger('click')
    const lastColorRow = model.subImages.find((v) => v.role === 'color')!.rows.at(-1)!
    timeline.goTo(lastColorRow.stepIndex)
    await nextTick()
    canvas.vm.$emit('hover', { x: 0, y: 0 })
    await nextTick()
    box = wrapper.find('[data-testid="predictor-math"]')
    expect(box.text()).toContain('color map cell')
    expect(box.text()).toContain('green_to_red')
  })
})

describe('WebpBlockDetail', () => {
  it('renders the five prefix code tables of the selected group', () => {
    const { pinia, fileStore, timeline } = setup()
    goToType(timeline, 'webp:code-table', 0)
    // The first code-table step in the log belongs to a sub-image group
    // (the predictor map decodes before the main image's codes).
    const block = fileStore.scopeBlocks[0]!
    const wrapper = mount(WebpBlockDetail, {
      props: { block: block as never },
      global: { plugins: [pinia] },
    })
    expect(wrapper.find('[data-testid="webp-block-detail"]').exists()).toBe(true)
    const tables = wrapper.findAllComponents({ name: 'HuffmanTableView' })
    expect(tables.length).toBe(5)
    expect(wrapper.text()).toContain('green + length + cache')
    expect(wrapper.text()).toContain('the predictor map')
  })

  it('highlights the symbol the current step decodes, in tables and trees', async () => {
    const { pinia, fileStore, timeline } = setup()
    // A literal pixel step in group 0.
    const litStep = timeline.steps.findIndex(
      (s) => s.type === 'webp:pixel:literal' && s.image === 'main' && s.groupIndex === 0,
    )
    expect(litStep).toBeGreaterThanOrEqual(0)
    timeline.goTo(litStep!)
    const block = fileStore.scopeBlocks.find(
      (b) => 'kind' in b && b.kind === 'webpGroup' && b.image === 'main' && b.index === 0,
    )!
    const wrapper = mount(WebpBlockDetail, {
      props: { block: block as never },
      global: { plugins: [pinia] },
    })
    await nextTick()
    // The highlighted rows exist (bg-sky class on the symbol's row).
    const step = timeline.steps[litStep]!
    if (step.type === 'webp:pixel:literal') {
      const row = wrapper.find(`[data-testid="huffman-row-${step.green}"]`)
      expect(row.exists()).toBe(true)
      expect(row.classes()).toContain('bg-sky-900/60')
    }
    // The trees render with the highlighted code.
    expect(wrapper.findAllComponents({ name: 'HuffmanTree' }).length).toBe(5)
  })

  it('shows the code-length construction grid while the table is being read', async () => {
    const { pinia, fileStore, timeline } = setup()
    const clStep = timeline.steps.findIndex(
      (s) => s.type === 'webp:code-length' && s.image === 'main',
    )
    expect(clStep).toBeGreaterThanOrEqual(0)
    timeline.goTo(clStep!)
    const step = timeline.steps[clStep]!
    if (step.type !== 'webp:code-length') throw new Error('expected code-length')
    const block = fileStore.scopeBlocks.find(
      (b) => 'kind' in b && b.kind === 'webpGroup' && b.image === 'main' && b.index === step.groupIndex,
    )!
    const wrapper = mount(WebpBlockDetail, {
      props: { block: block as never },
      global: { plugins: [pinia] },
    })
    await nextTick()
    const grid = wrapper.find('[data-testid="webp-code-construction"]')
    expect(grid.exists()).toBe(true)
    expect(grid.text()).toContain('building the')
  })

  it('shows the code-length code stage with its meta-table and tree', async () => {
    const { pinia, fileStore, timeline } = setup()
    // A cl-length read of the main image: stage 1's grid shows, filling in.
    const firstCl = timeline.steps.findIndex(
      (s) => s.type === 'webp:cl-length' && s.image === 'main',
    )
    expect(firstCl).toBeGreaterThanOrEqual(0)
    const step = timeline.steps[firstCl]!
    if (step.type !== 'webp:cl-length') throw new Error('expected cl-length')
    const block = fileStore.scopeBlocks.find(
      (b) => 'kind' in b && b.kind === 'webpGroup' && b.image === 'main' && b.index === step.groupIndex,
    )!
    const wrapper = mount(WebpBlockDetail, {
      props: { block: block as never },
      global: { plugins: [pinia] },
    })

    // At the first read: the stage exists, one cell read, none complete.
    timeline.goTo(firstCl!)
    await nextTick()
    const stage = wrapper.find('[data-testid="webp-cl-stage"]')
    expect(stage.exists()).toBe(true)
    expect(stage.text()).toContain('reads of 3 bits')
    const readAt = () =>
      stage.findAll('[data-testid="webp-cl-grid"] span').filter((c) => c.classes().some((k) => k.startsWith('bg-violet') || k === 'bg-sky-500')).length
    const firstCount = readAt()
    expect(firstCount).toBeGreaterThanOrEqual(1)

    // Stepping through the reads fills the grid; the current read is sky.
    const step2 = timeline.steps.findIndex(
      (s, i) => i > firstCl! && s.type === 'webp:cl-length' && s.image === 'main' && s.groupIndex === step.groupIndex && s.which === step.which,
    )
    if (step2 >= 0) {
      timeline.goTo(step2)
      await nextTick()
      expect(readAt()).toBeGreaterThan(firstCount)
    }

    // Past the last cl read of this code: the 19-symbol meta-table and
    // its tree render, sharing DEFLATE's cl meanings.
    let lastCl = firstCl!
    for (let i = firstCl!; i < timeline.steps.length; i++) {
      const s = timeline.steps[i]!
      if (
        s.type === 'webp:cl-length' &&
        s.image === 'main' &&
        s.groupIndex === step.groupIndex &&
        s.which === step.which
      ) {
        lastCl = i
      }
    }
    timeline.goTo(lastCl + 1)
    await nextTick()
    const table = wrapper.find('[data-testid="webp-cl-stage"]').findComponent({ name: 'HuffmanTableView' })
    expect(table.exists()).toBe(true)
    expect(table.text()).toContain('code-length code (19)')
    expect(table.text()).toContain('write code length')
    expect(wrapper.find('[data-testid="webp-cl-stage"]').findComponent({ name: 'HuffmanTree' }).exists()).toBe(true)

    // On a length read, the symbol read through the meta-table highlights.
    const lengthRead = timeline.steps.findIndex(
      (s, i) =>
        i > lastCl &&
        s.type === 'webp:code-length' &&
        s.image === 'main' &&
        s.groupIndex === step.groupIndex &&
        s.which === step.which,
    )
    expect(lengthRead).toBeGreaterThan(lastCl)
    timeline.goTo(lengthRead!)
    await nextTick()
    const readStep = timeline.steps[lengthRead]!
    if (readStep.type === 'webp:code-length') {
      const row = wrapper.find(`[data-testid="huffman-row-${readStep.symbol}"]`)
      expect(row.exists()).toBe(true)
      expect(row.classes()).toContain('bg-sky-900/60')
    }
  })

  it('sorts tables by code or by symbol', async () => {
    const { pinia, fileStore, timeline } = setup()
    goToType(timeline, 'webp:code-table', 0)
    const block = fileStore.scopeBlocks[0]!
    const wrapper = mount(WebpBlockDetail, {
      props: { block: block as never },
      global: { plugins: [pinia] },
    })
    const first = wrapper.findAllComponents({ name: 'HuffmanTableView' })[0]!
    const sortButton = first.find('[data-testid="huffman-sort-symbol"]')
    expect(sortButton.exists()).toBe(true)
    await sortButton.trigger('click')
    // The first table's rows are now in symbol order.
    await nextTick()
    const symbols = first
      .findAll('tbody tr')
      .map((r) => Number(r.find('td').text()))
    const sorted = [...symbols].sort((a, b) => a - b)
    expect(symbols).toEqual(sorted)
  })
})

describe('OverviewPanel webp section', () => {
  it('renders the webp summary', () => {
    const { pinia } = setup()
    const wrapper = mount(OverviewPanel, { global: { plugins: [pinia] } })
    expect(wrapper.text()).toContain('WebP lossless (VP8L)')
    expect(wrapper.text()).toContain('96×72')
  })
})

/** Jump the panel's timeline store to the end (everything decoded). */
function timeline0(wrapper: ReturnType<typeof mount>): void {
  const vm = wrapper.vm as unknown as { $pinia: { _s: Map<string, { goTo(i: number): void; steps: unknown[] }> } }
  const timeline = vm.$pinia._s.get('timeline')!
  timeline.goTo(timeline.steps.length - 1)
}

describe('lossy webp (VP8) UI', () => {
  it('the vp8 steps are VISIBLE in the timeline (the category-filter regression)', () => {
    // The filter's enable-map is built from STEP_CATEGORIES — a
    // category missing from that list hides every step of the
    // category (the first cut showed ~4 steps for any lossy file).
    const { timeline } = setup('webp-lossy')
    expect(timeline.steps.length).toBeGreaterThan(50)
    const visible = new Set(timeline.visibleStepIndices)
    for (let i = 0; i < timeline.steps.length; i++) {
      const s = timeline.steps[i]!
      if (s.type === 'vp8:mb' || s.type === 'vp8:token' || s.type === 'vp8:row') {
        expect(visible.has(i), `step ${i} (${s.type}) must be visible`).toBe(true)
      }
    }
  })

  it('the sidebar lists macroblock rows, expandable to clickable macroblocks', async () => {
    const { pinia, timeline } = setup('webp-lossy')
    const wrapper = mount(WebpSidebar, { global: { plugins: [pinia] } })
    await nextTick()
    // 96×72 → 6 MB columns × 5 rows → 6 MBs per row.
    expect(wrapper.text()).toContain('30 macroblocks (6×5)')
    expect(wrapper.text()).toContain('row 4')
    expect(wrapper.text()).toContain('non-zero coefficients')
    // Expanding row 0 shows its 6 macroblock cells.
    expect(wrapper.find('[data-testid="vp8-mb-0-3"]').exists()).toBe(false)
    await wrapper.find('[data-testid="vp8-row-toggle-0"]').trigger('click')
    expect(wrapper.findAll('[data-testid^="vp8-mb-0-"]')).toHaveLength(6)
    // Clicking a macroblock jumps to its mode step.
    await wrapper.find('[data-testid="vp8-mb-0-3"]').trigger('click')
    await nextTick()
    expect(timeline.currentStep?.type).toBe('vp8:mb')
    expect((timeline.currentStep as { mbCol: number }).mbCol).toBe(3)
  })

  it('the Macroblocks panel shows the map, views and the current macroblock', async () => {
    const { pinia, timeline } = setup('webp-lossy')
    const wrapper = mount(Vp8ModesPanel, { global: { plugins: [pinia] } })
    await nextTick()
    expect(wrapper.find('[data-testid="vp8-modes-panel"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('6×5 macroblocks')
    expect(wrapper.text()).toContain('no macroblocks decoded yet')
    // The legend covers the five luma modes.
    expect(wrapper.text()).toContain('TM_PRED')
    // Jump to a macroblock's mode step: the readout names it.
    goToType(timeline, 'vp8:mb', 7)
    await nextTick()
    expect(wrapper.text()).toContain('decoding MB')
    // The view switcher swaps the legend (chroma has no B_PRED).
    await wrapper.find('[data-testid="vp8-view-uvmode"]').trigger('click')
    await nextTick()
    expect(wrapper.text()).not.toContain('B_PRED (4×4)')
    // The segment view names its segments.
    await wrapper.find('[data-testid="vp8-view-segment"]').trigger('click')
    await nextTick()
    expect(wrapper.text()).toContain('segment 3')
  })

  it('the DCT panel follows the decode: quant cards, coefficients, output', async () => {
    const { pinia, fileStore, timeline } = setup('webp-lossy')
    const wrapper = mount(Vp8DctPanel, { global: { plugins: [pinia] } })
    await nextTick()
    expect(wrapper.text()).toContain('no macroblock decoded yet')
    // The quant cards are there from the start, one per segment.
    expect(wrapper.findAll('[data-testid^="vp8-segment-"]').length).toBeGreaterThan(0)
    // Before the token step: the coefficients are pending.
    goToType(timeline, 'vp8:mb', 0)
    await nextTick()
    expect(wrapper.text()).toContain('token step')
    // At a macroblock's token step (a non-skipped one): the blocks render.
    const tokensIdx = timeline.steps.findIndex((s) => s.type === 'vp8:token')
    expect(tokensIdx).toBeGreaterThanOrEqual(0)
    timeline.goTo(tokensIdx)
    await nextTick()
    expect(wrapper.find('[data-testid="vp8-y-blocks"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp8-uv-blocks"]').exists()).toBe(true)
    // 16 luma blocks with values; the header shows the mode + segment.
    expect(wrapper.findAll('[data-testid="vp8-y-blocks"] > div')).toHaveLength(16)
    expect(wrapper.text()).toContain('segment')

    // The coefficients fill in ONE AT A TIME (the JPEG behavior): at
    // the macroblock's first token most cells are still pending (the
    // dashed placeholders); after its last token none are.
    const model = fileStore.model
    const vp8Model = model?.kind === 'webp' ? model.vp8 : null
    const mbIndex = (timeline.currentStep as { mbRow: number; mbCol: number } | null)
    expect(vp8Model).not.toBeNull()
    expect(mbIndex).not.toBeNull()
    const i = mbIndex!.mbRow * vp8Model!.mbW + mbIndex!.mbCol
    const firstToken = vp8Model!.mbs[i]!.tokenStepIndex
    const lastToken = vp8Model!.mbs[i + 1]?.tokenStepIndex ?? vp8Model!.mbs[i]!.rowStepIndex
    timeline.goTo(firstToken)
    await nextTick()
    const pendingAtStart = wrapper.findAll('[data-testid="vp8-y-blocks"] .text-transparent').length
    expect(pendingAtStart).toBeGreaterThan(0)
    timeline.goTo(lastToken - 1 >= firstToken ? lastToken - 1 : lastToken)
    await nextTick()
    const pendingAtEnd = wrapper.findAll('[data-testid="vp8-y-blocks"] .text-transparent').length
    expect(pendingAtEnd).toBe(0)
  })
})

describe('lossy webp with alpha (ALPH, S5)', () => {
  it('the alpha sub-image decodes BEFORE the VP8 keyframe (file order), header first', () => {
    const { timeline } = setup('webp-lossy-alpha')
    // The ALPH header step exists and carries the method/filter.
    const headerIdx = timeline.steps.findIndex((s) => s.type === 'webp:alpha-header')
    expect(headerIdx).toBeGreaterThan(0)
    const header = timeline.steps[headerIdx] as { method: number; filter: number }
    expect(header.method).toBe(1) // lossless (VP8L) compressed
    // The alpha's pixel steps all precede the first vp8 step.
    const firstVp8 = timeline.steps.findIndex((s) => s.type.startsWith('vp8:'))
    expect(firstVp8).toBeGreaterThan(0)
    const alphaPixels = timeline.steps.filter(
      (s) => (s.type === 'webp:pixel:literal' || s.type === 'webp:pixel:copy' || s.type === 'webp:pixel:cache') && (s as { image: string }).image === 'alpha',
    )
    expect(alphaPixels.length).toBeGreaterThan(0)
    // ...and the alpha rows complete within that block (per-row reveal).
    const m = useFileStore().model
    if (m?.kind !== 'webp') throw new Error('expected webp model')
    expect(m.alphaPlane).toBeDefined()
    expect(m.alphaRows.length).toBe(m.height)
    for (const row of m.alphaRows) expect(row.stepIndex).toBeLessThan(firstVp8)
  })

  it('the final image composites the alpha plane', () => {
    const { timeline } = setup('webp-lossy-alpha')
    timeline.goTo(timeline.steps.length - 1)
    const m = useFileStore().model
    if (m?.kind !== 'webp') throw new Error('expected webp model')
    const plane = m.alphaPlane!
    expect(plane.length).toBe(m.width * m.height)
    let transparent = 0
    for (let i = 0; i < plane.length; i++) {
      expect(m.pixels[i * 4 + 3]).toBe(plane[i])
      if (plane[i]! < 255) transparent++
    }
    expect(transparent).toBeGreaterThan(0) // a real cut-out, not all-opaque
  })

  it('the alpha view: a chip, auto-following the file order, grayscale', async () => {
    const { pinia, timeline } = setup('webp-lossy-alpha')
    const wrapper = mount(WebpImagePanel, { global: { plugins: [pinia] } })
    await nextTick()
    const fileStore = useFileStore()
    const m = fileStore.model
    if (m?.kind !== 'webp') throw new Error('expected webp model')
    const plane = m.alphaPlane!
    // The view chips: auto / VP8 image / alpha (VP8L).
    const chips = wrapper.find('[data-testid="webp-view-chips"]')
    expect(chips.text()).toContain('VP8 image')
    expect(chips.text()).toContain('alpha (VP8L)')
    // A file without ALPH: no chip at all.
    const plain = setup('webp-lossy')
    const wrapper2 = mount(WebpImagePanel, { global: { plugins: [plain.pinia] } })
    await nextTick()
    expect(wrapper2.find('[data-testid="lossy-alpha-toggle"]').exists()).toBe(false)

    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })

    // AUTO-FOLLOW: land where the alpha decode is half done — the
    // alpha image shows, revealed per its OWN rows.
    const mid = m.alphaRows[Math.floor(m.alphaRows.length / 2)]!
    timeline.goTo(mid.stepIndex)
    await nextTick()
    let pixels: Uint8Array = canvas.props('pixels')
    // Grayscale (the full buffer — the reveal is the canvas's job).
    for (let i = 0; i < plane.length; i += 31) {
      expect(pixels[i * 4]).toBe(plane[i])
      expect(pixels[i * 4 + 1]).toBe(plane[i])
      expect(pixels[i * 4 + 2]).toBe(plane[i])
    }
    // ...and the canvas is gated by the alpha rows, half revealed.
    const scanlines = canvas.props('scanlines') as { stepIndex: number }[]
    expect(scanlines.length).toBe(m.height)
    expect(canvas.props('completedCount')).toBe(Math.floor(m.alphaRows.length / 2) + 1)

    // Land on a VP8 row — auto switches to the VP8 image (composite).
    const rowStep = timeline.steps.findIndex((s) => s.type === 'vp8:row')
    timeline.goTo(rowStep)
    await nextTick()
    pixels = canvas.props('pixels')
    expect(pixels.length).toBe(m.width * m.height * 4)
    expect((canvas.props('scanlines') as unknown[]).length).toBe(m.height)
    expect(canvas.props('completedCount')).toBe(16) // one MB row of 72

    // MANUAL: the chip selects the alpha view and it sticks.
    timeline.goTo(timeline.steps.length - 1)
    await nextTick()
    await wrapper.find('[data-testid="lossy-alpha-toggle"]').trigger('click')
    await nextTick()
    pixels = canvas.props('pixels')
    for (let i = 0; i < plane.length; i += 17) {
      expect(pixels[i * 4]).toBe(plane[i])
      expect(pixels[i * 4 + 1]).toBe(plane[i])
      expect(pixels[i * 4 + 2]).toBe(plane[i])
      expect(pixels[i * 4 + 3]).toBe(255)
    }
    // The info line names the alpha image; the ALPHA toolbar shows
    // (the pipeline switcher steps aside — one right-side group).
    expect(wrapper.text()).toContain('alpha (ALPH)')
    expect(wrapper.find('[data-testid="alpha-toolbar"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp8-pipeline-final"]').exists()).toBe(false)
    // The alpha view survives a zoom (the canvas dims never change).
    await wrapper.find('[data-testid="zoom-in"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="lossy-alpha-toggle"]').exists()).toBe(true)
  })

  it('the codes: the alpha group lists, selects, and renders in the Blocks & Codes view', async () => {
    const { pinia, view, fileStore } = setup('webp-lossy-alpha')
    // The tab gate: a lossy file WITH alpha carries VP8L codes.
    expect(fileStore.isLossyWebp).toBe(true)
    expect(fileStore.isLossyWebpWithAlpha).toBe(true)
    const plain = setup('webp-lossy')
    expect(plain.fileStore.isLossyWebpWithAlpha).toBe(false)
    setActivePinia(pinia)

    const sidebar = mount(WebpSidebar, { global: { plugins: [pinia] } })
    await nextTick()
    const group = sidebar.find('[data-testid="sub-block-alpha"]')
    expect(group.exists()).toBe(true)
    expect(group.text()).toContain('alpha (ALPH) codes')
    await group.trigger('click')
    expect(view.activeTab).toBe('blocks')
    // The selected block IS the alpha group; the detail renders it
    // with the alpha image's label.
    const block = view.selectedBlock as { kind?: string; image?: string } | null
    expect(block?.kind).toBe('webpGroup')
    expect(block?.image).toBe('alpha')
    const detail = mount(WebpBlockDetail, {
      props: { block: block as never },
      global: { plugins: [pinia] },
    })
    expect(detail.text()).toContain('the alpha image (ALPH)')
  })

  it('the alpha stream\'s own maps: chips, auto-following, overlays, residual and prediction views', async () => {
    const { pinia, timeline } = setup('webp-lossy-alpha')
    const wrapper = mount(WebpImagePanel, { global: { plugins: [pinia] } })
    await nextTick()
    const m = useFileStore().model
    if (m?.kind !== 'webp') throw new Error('expected webp model')
    // The sample's alpha stream carries a predictor transform → its
    // map is a sub-image view, chip included.
    const predView = m.subImages.find((v) => v.role === 'predictor')
    expect(predView).toBeDefined()
    expect(m.alphaResidualArgb.length).toBe(m.alphaResidualWidth * m.height)

    // AUTO-FOLLOW: the alpha's predictor-map steps switch to the map
    // view (like a lossless file's sub-images).
    const mapStep = timeline.steps.findIndex(
      (s) => s.type === 'webp:pixel:literal' && (s as { image: string }).image === 'predictor',
    )
    expect(mapStep).toBeGreaterThan(0)
    timeline.goTo(mapStep)
    await nextTick()
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })
    // The map view's canvas is the MAP (3×3 for this sample), colored
    // by mode — not the alpha image.
    expect(canvas.props('info')).toMatchObject({ width: predView!.width, height: predView!.height })

    // Back to the alpha image: the toolbar's residual + prediction.
    timeline.goTo(timeline.steps.length - 1)
    await nextTick()
    await wrapper.find('[data-testid="lossy-alpha-toggle"]').trigger('click')
    await nextTick()
    await wrapper.find('[data-testid="alpha-residual-toggle"]').trigger('click')
    await nextTick()
    let pixels: Uint8Array = canvas.props('pixels')
    // The residual view: the error tint over the GREEN residuals —
    // opaque, and the geometry is the residual stream's.
    expect(pixels.length).toBe(m.alphaResidualArgb.length * 4)
    for (let i = 3; i < pixels.length; i += 164) expect(pixels[i]).toBe(255)
    // The raw mode: the coded ARGB bytes themselves.
    await wrapper.find('[data-testid="residual-mode-raw"]').trigger('click')
    await nextTick()
    pixels = canvas.props('pixels')
    // (Only green matters; a sampled byte matches the stream's blue
    // channel — argbToRgba order.)
    for (let i = 0; i < 64; i++) {
      expect(pixels[i * 4]).toBe((m.alphaResidualArgb[i]! >>> 16) & 0xff)
    }

    // The prediction view: the VP8L prediction of the alpha,
    // grayscale — prediction + residual === the stored green.
    await wrapper.find('[data-testid="alpha-prediction-toggle"]').trigger('click')
    await new Promise((resolve) => setTimeout(resolve, 10))
    await nextTick()
    pixels = canvas.props('pixels')
    expect(pixels.length).toBe(m.width * m.height * 4)
    for (let i = 0; i < m.width * m.height; i += 37) {
      expect(pixels[i * 4]).toBe(pixels[i * 4 + 1])
      expect(pixels[i * 4 + 1]).toBe(pixels[i * 4 + 2])
    }
    // The prediction is the real-neighbor one (the hover's stage-1
    // math, full-frame): the rendered pixels equal predictedImage's
    // green over the alpha's reconstructed ARGB, and prediction +
    // residual === the stored green (per pixel, sampled).
    const pt = m.alphaTransforms.find((t) => t.type === 'predictor')!
    const predicted = predictedImage(
      m.alphaArgb,
      m.width,
      m.height,
      pt.map!,
      pt.mapWidth ?? 1,
      pt.sizeBits ?? 2,
    )
    for (let i = 0; i < m.width * m.height; i += 29) {
      const predGreen = (predicted[i]! >>> 8) & 0xff
      const storedGreen = (m.alphaArgb[i]! >>> 8) & 0xff
      expect((predGreen + ((storedGreen - predGreen + 256) % 256)) & 0xff).toBe(storedGreen)
      // And the rendered prediction matches the predicted green.
      expect(pixels[i * 4 + 1]).toBe(predGreen)
    }

    // The overlay: the alpha's predictor map over the grayscale
    // alpha image (back to the alpha image view first).
    await wrapper.find('[data-testid="alpha-prediction-toggle"]').trigger('click')
    await nextTick()
    await wrapper.find('[data-testid="overlay-predictor"]').trigger('click')
    await nextTick()
    pixels = canvas.props('pixels')
    // The overlay tints cells toward the mode palette — at 50%
    // opacity, cells differ from the pure grayscale.
    let tinted = 0
    for (let i = 0; i < m.width * m.height; i += 13) {
      if (pixels[i * 4] !== pixels[i * 4 + 1] || pixels[i * 4 + 1] !== pixels[i * 4 + 2]) tinted++
    }
    expect(tinted).toBeGreaterThan(0)
  })

  it('clicking a pixel in the alpha view jumps to the ALPHA\'s decode, not the VP8 row', async () => {
    const { pinia, timeline } = setup('webp-lossy-alpha')
    const wrapper = mount(WebpImagePanel, { global: { plugins: [pinia] } })
    await nextTick()
    const m = useFileStore().model
    if (m?.kind !== 'webp') throw new Error('expected webp model')
    const firstVp8 = timeline.steps.findIndex((s) => s.type.startsWith('vp8:'))
    // Select the alpha view, then click a pixel mid-image.
    timeline.goTo(timeline.steps.length - 1)
    await nextTick()
    await wrapper.find('[data-testid="lossy-alpha-toggle"]').trigger('click')
    await nextTick()
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })
    canvas.vm.$emit('pixel-click', { x: 30, y: 20 })
    await nextTick()
    // The jump lands on the alpha's own row completion — inside the
    // alpha section (before the first VP8 step) — not the VP8 row
    // that reconstructs display row 20.
    expect(timeline.current).toBeLessThan(firstVp8)
    expect(timeline.current).toBe(m.alphaRows[20]!.stepIndex)
  })

  it('the macroblock map column: absent in the alpha view, disabled in the alpha\'s map views', async () => {
    const { pinia, timeline } = setup('webp-lossy-alpha')
    const wrapper = mount(WebpImagePanel, { global: { plugins: [pinia] } })
    await nextTick()
    timeline.goTo(timeline.steps.length - 1)
    await nextTick()
    // The VP8 image view: the macroblock column is active.
    let cols = wrapper.findAll('[data-testid="overlay-panel"]')
    expect(cols.length).toBe(1)
    expect(cols[0]!.text()).toContain('macroblock map')
    expect(cols[0]!.classes()).not.toContain('opacity-30')
    // The alpha image view: the macroblock column is GONE — only the
    // alpha's own maps column shows (same width, no layout shift).
    await wrapper.find('[data-testid="lossy-alpha-toggle"]').trigger('click')
    await nextTick()
    cols = wrapper.findAll('[data-testid="overlay-panel"]')
    expect(cols.length).toBe(1)
    expect(cols[0]!.text()).not.toContain('macroblock map')
    expect(cols[0]!.text()).toContain('overlay')
    // The alpha's predictor-map view: the macroblock column is back,
    // but DISABLED — that view is not the VP8 image either.
    const chips = wrapper.findAll('[data-testid="webp-view-chips"] button')
    await chips.find((b) => b.text().includes('predictor map'))!.trigger('click')
    await nextTick()
    cols = wrapper.findAll('[data-testid="overlay-panel"]')
    expect(cols.length).toBe(1)
    expect(cols[0]!.text()).toContain('macroblock map')
    expect(cols[0]!.classes()).toContain('opacity-30')
    expect(cols[0]!.classes()).toContain('pointer-events-none')
  })

  it('the residual toggles keep their labels (residual view / prediction view)', async () => {
    // The buttons are toggles with constant labels — highlighted when
    // active — never saying "final view" (you are IN the final view
    // when neither is lit).
    const { pinia, timeline } = setup('webp-photo')
    const wrapper = mount(WebpImagePanel, { global: { plugins: [pinia] } })
    await nextTick()
    timeline.goTo(timeline.steps.length - 1)
    await nextTick()
    expect(wrapper.find('[data-testid="residual-toggle"]').text()).toBe('residual view')
    await wrapper.find('[data-testid="residual-toggle"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="residual-toggle"]').text()).toBe('residual view')
    expect(wrapper.find('[data-testid="prediction-toggle"]').text()).toBe('prediction view')
    // The alpha toolbar's pair, same convention.
    const { pinia: pinia2, timeline: timeline2 } = setup('webp-lossy-alpha')
    const wrapper2 = mount(WebpImagePanel, { global: { plugins: [pinia2] } })
    await nextTick()
    timeline2.goTo(timeline2.steps.length - 1)
    await nextTick()
    await wrapper2.find('[data-testid="lossy-alpha-toggle"]').trigger('click')
    await nextTick()
    expect(wrapper2.find('[data-testid="alpha-residual-toggle"]').text()).toBe('residual view')
    expect(wrapper2.find('[data-testid="alpha-prediction-toggle"]').text()).toBe('prediction view')
  })

  it('the alpha hover: the two-stage prediction math chains to the byte', async () => {
    const { pinia, timeline } = setup('webp-lossy-alpha')
    const wrapper = mount(WebpImagePanel, { global: { plugins: [pinia] } })
    await nextTick()
    timeline.goTo(timeline.steps.length - 1)
    await nextTick()
    await wrapper.find('[data-testid="lossy-alpha-toggle"]').trigger('click')
    await nextTick()
    const m = useFileStore().model
    if (m?.kind !== 'webp') throw new Error('expected webp model')
    // Hover a decoded pixel with real content (inside the cut-out).
    await wrapper.findComponent({ name: 'PixelCanvas' }).vm.$emit('hover', { x: 30, y: 20 })
    await nextTick()
    const box = wrapper.find('[data-testid="predictor-math"]')
    expect(box.exists()).toBe(true)
    expect(box.text()).toContain('the alpha image (ALPH)')
    // The hover's numbers, checked against the model: the final byte...
    const i = 20 * m.width + 30
    expect(box.text()).toContain(`alpha ${m.alphaPlane![i]!}`)
    // ...the two-stage chain the text claims, recomputed here from
    // the model's own buffers (the identities alphaFilterPrediction
    // implements; the corpus spec pins them per pixel).
    const filterPred = alphaFilterPrediction(m.alphaFilter, m.alphaPlane!, m.width, 30, 20)
    expect((filterPred + m.alphaStored[i]!) & 0xff).toBe(m.alphaPlane![i]!)
    if (m.alphaArgb.length === m.width * m.height) {
      const storedGreen = (m.alphaArgb[i]! >>> 8) & 0xff
      expect(m.alphaStored[i]!).toBe(storedGreen)
    }
  })
})

describe('animated webp (S6)', () => {
  it('the player: frame info, chips, scrubber, and frame switching', async () => {
    const { pinia, timeline } = setup('webp-anim')
    const wrapper = mount(WebpImagePanel, { global: { plugins: [pinia] } })
    await nextTick()
    // Frame 0 auto-opened; the player bar shows it.
    const player = wrapper.find('[data-testid="anim-player"]')
    expect(player.exists()).toBe(true)
    expect(player.text()).toContain('Frame 1 of 3')
    expect(player.text()).toContain('32×24 at (0,0)')
    expect(player.text()).toContain('100 ms')
    expect(player.text()).toContain('key frame')
    expect(wrapper.findAll('[data-testid^="anim-frame-"]')).toHaveLength(3)
    // The canvas view chip: the compositor's buffer, decode-progress
    // dimming included.
    await wrapper.find('[data-testid="canvas-view-toggle"]').trigger('click')
    await nextTick()
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })
    const pixels: Uint8Array = canvas.props('pixels')
    const m = useFileStore().model
    if (m?.kind !== 'webp') throw new Error('expected webp model')
    expect(pixels.length).toBe(32 * 24 * 4)
    expect(canvas.props('info')).toMatchObject({ width: 32, height: 24 })
    // At the last step, the canvas equals the model's canvasShown.
    timeline.goTo(timeline.steps.length - 1)
    await nextTick()
    expect(canvas.props('pixels')).toEqual(m.frameContext!.canvasShown)
    // The after-dispose chip: frame 0 keeps — deactivated; frame 1
    // disposes — enabled and different from the shown canvas.
    expect((wrapper.find('[data-testid="canvas-after-toggle"]').element as HTMLButtonElement).disabled).toBe(true)
    await wrapper.findAll('[data-testid^="anim-frame-"]')[1]!.trigger('click')
    await nextTick()
    const m1 = useFileStore().model
    expect(m1?.kind === 'webp' && m1.frameContext!.frameIndex).toBe(1)
    const after = wrapper.find('[data-testid="canvas-after-toggle"]')
    expect((after.element as HTMLButtonElement).disabled).toBe(false)
    await after.trigger('click')
    await nextTick()
    expect(wrapper.text()).toContain("disposal")
    // The frame image view still works per frame (the still model).
    await wrapper.find('[data-testid="main-view-chip"]').trigger('click')
    await nextTick()
    const framePixels: Uint8Array = wrapper.findComponent({ name: 'PixelCanvas' }).props('pixels')
    expect(framePixels.length).toBe(32 * 24 * 4)
  })

  it('the frame image\'s over-canvas toggle: on by default, left of the prediction button, constant label', async () => {
    const { pinia, timeline } = setup('webp-anim')
    const wrapper = mount(WebpImagePanel, { global: { plugins: [pinia] } })
    await nextTick()
    // Frame 1 (the blending one): composited (the default) it shows
    // the backdrop through its semi-transparent areas. Then frame 2
    // (lossless) for the toolbar's button placement.
    await wrapper.findAll('[data-testid^="anim-frame-"]')[1]!.trigger('click')
    await nextTick()
    timeline.goTo(timeline.steps.length - 1) // the frame fully decoded
    await nextTick()
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })
    const m = useFileStore().model
    if (m?.kind !== 'webp') throw new Error('expected webp model')
    // Default ON: the shown buffer is the frame's rect of canvasShown.
    const composited: Uint8Array = canvas.props('pixels')
    const frame = m.animFrames![1]!
    const ctx = m.frameContext!
    expect(composited.length).toBe(frame.width * frame.height * 4)
    for (let i = 0; i < frame.width * frame.height; i += 31) {
      const src = ((frame.y + Math.floor(i / frame.width)) * ctx.canvasWidth + frame.x + (i % frame.width)) * 4
      expect(composited[i * 4]).toBe(ctx.canvasShown[src])
      expect(composited[i * 4 + 3]).toBe(ctx.canvasShown[src + 3])
    }
    // Switch to the lossless frame 2 (its toolbar carries the
    // prediction button the toggle must sit left of).
    await wrapper.findAll('[data-testid^="anim-frame-"]')[2]!.trigger('click')
    await nextTick()
    // The button: in the toolbar, LEFT of the prediction button, with
    // a constant "over canvas" label (highlighted when active).
    const toggle = wrapper.find('[data-testid="frame-composited-toggle"]')
    expect(toggle.text()).toBe('over canvas')
    const toolbar = toggle.element.closest('div')!
    const pred = wrapper.find('[data-testid="prediction-toggle"]').element
    expect(toolbar.contains(pred)).toBe(true)
    expect(
      Array.from(toolbar.children).indexOf(toggle.element),
    ).toBeLessThan(Array.from(toolbar.children).indexOf(pred))
    expect(toggle.classes()).toContain('bg-sky-600')
    // Off: the raw decoded pixels as stored (frame 2's own image).
    await toggle.trigger('click')
    await nextTick()
    const m2 = useFileStore().model
    if (m2?.kind !== 'webp') throw new Error('expected webp model')
    expect(canvas.props('pixels')).toEqual(m2.pixels)
    expect(canvas.props('pixels').length).toBe(m2.pixels.length)
    expect(wrapper.find('[data-testid="frame-composited-toggle"]').text()).toBe('over canvas')
  })

  it('the residual view deactivates on palette-encoded files (indices, not residuals)', async () => {
    const { pinia, timeline } = setup('webp-palette')
    const wrapper = mount(WebpImagePanel, { global: { plugins: [pinia] } })
    await nextTick()
    timeline.goTo(timeline.steps.length - 1)
    await nextTick()
    const toggle = wrapper.find('[data-testid="residual-toggle"]')
    expect((toggle.element as HTMLButtonElement).disabled).toBe(true)
    expect(toggle.attributes('title')).toContain('palette indices')
    void timeline
  })

  it('the sidebar lists the frames and opens them', async () => {
    const { pinia, timeline } = setup('webp-anim')
    const wrapper = mount(WebpSidebar, { global: { plugins: [pinia] } })
    await nextTick()
    expect(wrapper.text()).toContain('animation')
    expect(wrapper.text()).toContain('3 frames')
    expect(wrapper.findAll('[data-testid^="webp-anim-frame-"]')).toHaveLength(3)
    await wrapper.find('[data-testid="webp-anim-frame-2"]').trigger('click')
    await nextTick()
    const m2 = useFileStore().model
    expect(m2?.kind === 'webp' && m2.frameContext?.frameIndex).toBe(2)
    expect(timeline.currentStep?.type).not.toBe('webp:anmf') // inside the frame's steps
    const m3 = useFileStore().model
    if (m3?.kind !== 'webp' || !m3.frameContext) throw new Error('expected frame model')
    expect(timeline.current).toBeGreaterThanOrEqual(m3.frameContext.stepStart)
  })
})

describe('Vp8EcPanel (the bool-decoder walk)', () => {
  it('walks a header field step: the decisions, the interval, the strip', async () => {
    const { pinia, timeline } = setup('webp-lossy')
    const wrapper = mount(Vp8EcPanel, { global: { plugins: [pinia] } })
    await nextTick()
    // Before any VP8 step: the hint.
    expect(wrapper.text()).toContain('Step onto a VP8 field')
    // A header field step: its recorded bools.
    goToType(timeline, 'vp8:field', 2)
    await nextTick()
    expect(wrapper.find('[data-testid="vp8-ec-strip"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp8-ec-interval"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('binary decision')
    // The next button advances the local cursor.
    const before = wrapper.text()
    await wrapper.find('[data-testid="vp8-ec-next"]').trigger('click')
    await nextTick()
    expect(wrapper.text()).not.toBe(before)
  })

  it('lists the macroblock values and walks a selected 4×4 sub-block', async () => {
    const { pinia, timeline } = setup('webp-lossy')
    const wrapper = mount(Vp8EcPanel, { global: { plugins: [pinia] } })
    await nextTick()
    // Find a B_PRED macroblock step (its 16 sub-block values are the point).
    const bpIdx = timeline.steps.findIndex(
      (s) => s.type === 'vp8:mb' && (s as { ymode: number }).ymode === 4,
    )
    expect(bpIdx).toBeGreaterThanOrEqual(0)
    timeline.goTo(bpIdx)
    await nextTick()
    expect(wrapper.find('[data-testid="vp8-ec-values"]').exists()).toBe(true)
    const rows = wrapper.findAll('[data-testid="vp8-ec-value-row"]')
    // segment, skip, luma mode, sixteen 4×4 modes, chroma mode.
    expect(rows).toHaveLength(20)
    expect(rows.filter((r) => r.text().includes('4×4 #'))).toHaveLength(16)
    expect(wrapper.text()).toContain('4×4 B_PRED')
    // Select one sub-block: the anatomy grid and the bit decoder follow it.
    const sub = rows.find((r) => r.text().includes('4×4 #15'))!
    await sub.trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="vp8-ec-subblock-anatomy"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp8-ec-strip"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp8-ec-interval"]').exists()).toBe(true)
    // Its bits are a real tree walk (B_PRED has 10 leaves → at least one decision).
    expect(wrapper.find('[data-testid="vp8-ec-bits"]').text()).toContain('decision 1 /')
  })

  it('deactivates the bit decoder for an inferred value, keeping the slots', async () => {
    const { pinia, timeline } = setup('webp-lossy')
    const wrapper = mount(Vp8EcPanel, { global: { plugins: [pinia] } })
    await nextTick()
    goToType(timeline, 'vp8:mb', 0)
    await nextTick()
    const rows = wrapper.findAll('[data-testid="vp8-ec-value-row"]')
    const inferred = rows.findIndex((r) => r.findAll('td')[3]?.text() === '—')
    expect(inferred, 'the MB has an inferred (zero-bit) value row').toBeGreaterThanOrEqual(0)
    await rows[inferred]!.trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="vp8-ec-no-bits"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp8-ec-strip"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp8-ec-values"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp8-ec-anatomy"]').exists()).toBe(true)
    // A coded row brings the interval back in the same slot.
    const coded = rows.findIndex((r) => r.findAll('td')[3]?.text() !== '—')
    await rows[coded]!.trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="vp8-ec-interval"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="vp8-ec-no-bits"]').exists()).toBe(false)
  })

  it('walks a token step via the re-derivation, with the block grid', async () => {
    const { pinia, timeline } = setup('webp-lossy')
    const wrapper = mount(Vp8EcPanel, { global: { plugins: [pinia] } })
    await nextTick()
    const tokensIdx = timeline.steps.findIndex((s) => s.type === 'vp8:token')
    expect(tokensIdx).toBeGreaterThanOrEqual(0)
    timeline.goTo(tokensIdx)
    await nextTick()
    // The re-derived bools render (the walk header + interval).
    expect(wrapper.text()).toContain('binary decision')
    expect(wrapper.find('[data-testid="vp8-ec-interval"]').exists()).toBe(true)
    // The block grid shows the decoded block's positions.
    expect(wrapper.find('[data-testid="vp8-ec-blockgrid"]').exists()).toBe(true)
    // The top table lists every token of the macroblock; selecting one
    // drives the anatomy and the bit decoder without re-deriving.
    const tokenRows = wrapper.findAll('[data-testid="vp8-ec-value-row"]')
    expect(tokenRows.length).toBeGreaterThan(1)
    const firstAnatomy = wrapper.find('[data-testid="vp8-ec-anatomy"]').text()
    await tokenRows[tokenRows.length - 1]!.trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="vp8-ec-anatomy"]').text()).not.toBe(firstAnatomy)
    expect(wrapper.find('[data-testid="vp8-ec-blockgrid"]').exists()).toBe(true)
    // A later token of the same macroblock: the ordinal moves without
    // re-deriving (the cache) — the walk still renders.
    const step = timeline.steps[tokensIdx] as { mbRow: number; mbCol: number }
    const nextIdx = timeline.steps.findIndex(
      (s, i) =>
        i > tokensIdx &&
        s.type === 'vp8:token' &&
        (s as { mbRow: number; mbCol: number }).mbRow === step.mbRow &&
        (s as { mbRow: number; mbCol: number }).mbCol === step.mbCol,
    )
    if (nextIdx > tokensIdx) {
      timeline.goTo(nextIdx)
      await nextTick()
      expect(wrapper.text()).toContain('binary decision')
    }
  })

  it('the token block cursor maps planes/blocks to map coordinates', () => {
    // A luma token lights its one sub-block.
    expect(
      tokenBlockRect({ type: 'vp8:token', mbRow: 2, mbCol: 3, plane: 1, block: 5 }),
    ).toEqual({ x: 3 * 4 + 1, y: 2 * 4 + 1, w: 1, h: 1 })
    // A chroma token lights its 2×2 quadrant (block 3 = the
    // bottom-right quarter of the macroblock).
    expect(
      tokenBlockRect({ type: 'vp8:token', mbRow: 0, mbCol: 1, plane: 2, block: 3 }),
    ).toEqual({ x: 1 * 4 + 2, y: 0 * 4 + 2, w: 2, h: 2 })
    expect(
      tokenBlockRect({ type: 'vp8:token', mbRow: 1, mbCol: 0, plane: 3, block: 1 }),
    ).toEqual({ x: 0 * 4 + 2, y: 1 * 4 + 0, w: 2, h: 2 })
    // Y2 lights the whole macroblock (it feeds all sixteen DCs).
    expect(
      tokenBlockRect({ type: 'vp8:token', mbRow: 1, mbCol: 2, plane: 0, block: 0 }),
    ).toEqual({ x: 2 * 4, y: 1 * 4, w: 4, h: 4 })
    // Non-token steps: no cursor.
    expect(tokenBlockRect({ type: 'vp8:mb', mbRow: 0, mbCol: 0, plane: 1, block: 0 })).toBeNull()
    expect(tokenBlockRect(null)).toBeNull()
  })

  it('the luma-modes overlay resolves B_PRED macroblocks to their sub-blocks', async () => {
    const { pinia, view } = setup('webp-lossy')
    const wrapper = mount(WebpImagePanel, { global: { plugins: [pinia] } })
    await nextTick()
    timeline0(wrapper)
    await view.setTab('image')
    // Overlay the luma modes at full opacity.
    await wrapper.find('[data-testid="vp8-overlay-ymode"]').trigger('click')
    await wrapper.find('[data-testid="overlay-opacity"]').setValue(100)
    await nextTick()
    // The canvas renders through PixelCanvas — check its pixels prop
    // (the panel's mainPixels) for sub-block resolution: a B_PRED
    // macroblock's area must contain more than ONE distinct color
    // (its sub-block modes), unlike the 16×16 overlay.
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })
    const pixels: Uint8Array = canvas.props('pixels')
    const m = useFileStore().model
    const vp8Model = m?.kind === 'webp' ? m.vp8 : null
    expect(vp8Model).not.toBeNull()
    // Find a B_PRED macroblock.
    const bpIdx = vp8Model!.mbs.findIndex((mb) => mb.ymode === 4)
    expect(bpIdx).toBeGreaterThanOrEqual(0)
    const mb = vp8Model!.mbs[bpIdx]!
    const colors = new Set<string>()
    for (let n = 0; n < 16; n++) {
      const px = mb.mbCol * 16 + (n % 4) * 4
      const py = mb.mbRow * 16 + Math.floor(n / 4) * 4
      const o = (py * ((m as { width: number }).width) + px) * 4
      colors.add(`${pixels[o]!},${pixels[o + 1]!},${pixels[o + 2]!}`)
    }
    // The sub-block modes differ → at least 2 distinct colors.
    expect(colors.size).toBeGreaterThan(1)
  })

  it('the pixel hover explains the block, its mode, and the prediction math', async () => {
    const { pinia, view } = setup('webp-lossy')
    const wrapper = mount(WebpImagePanel, { global: { plugins: [pinia] } })
    await nextTick()
    timeline0(wrapper)
    await view.setTab('image')
    // Hover a pixel inside a macroblock with coefficients.
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })
    canvas.vm.$emit('hover', { x: 5, y: 5 })
    await nextTick()
    const box = wrapper.find('[data-testid="predictor-math"]')
    expect(box.exists()).toBe(true)
    expect(box.text()).toContain('macroblock (0,0)')
    expect(box.text()).toContain('luma predictor')
    expect(wrapper.find('[data-testid="vp8-hover-explanation"]').exists()).toBe(true)
    const math = wrapper.find('[data-testid="vp8-hover-math"]').text()
    expect(math).toContain('predicted luma')
    expect(math).toContain('residual')
    // The math holds: predicted + residual === the pre-filter luma
    // (the panel computes it from the same oracle-backed functions).
    const pred = Number(/predicted luma\s+(\d+)/.exec(math)?.[1])
    const res = Number(/residual\s+([+-]?\d+)/.exec(math)?.[1])
    const actual = Number(/pre-filter luma\s+(\d+)/.exec(math)?.[1])
    expect(pred + res).toBe(actual)
  })

  it('the VP8L prediction view: the real predictions from the reconstructed image', async () => {
    // A lossless sample WITH a predictor transform.
    const { pinia, timeline } = setup('webp-photo')
    const wrapper = mount(WebpImagePanel, { global: { plugins: [pinia] } })
    await nextTick()
    timeline.goTo(timeline.steps.length - 1)
    await nextTick()
    const toggle = wrapper.find('[data-testid="prediction-toggle"]')
    expect((toggle.element as HTMLButtonElement).disabled).toBe(false)
    await toggle.trigger('click')
    await nextTick()
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })
    const pixels: Uint8Array = canvas.props('pixels')
    const m = useFileStore().model
    if (m?.kind !== 'webp') throw new Error('expected webp model')
    expect(pixels.length).toBe(m.width * m.height * 4)
    // The prediction is the real-neighbor one — the hover's per-pixel
    // math, full-frame: sampled pixels equal predictedImage over the
    // final image, and the view is NOT the black zero-residual
    // propagation it used to render.
    const pt = m.transforms.find((t) => t.type === 'predictor')!
    const packed = new Uint32Array(m.width * m.height)
    for (let i = 0; i < packed.length; i++) {
      packed[i] =
        (m.pixels[i * 4 + 3]! << 24) |
        (m.pixels[i * 4]! << 16) |
        (m.pixels[i * 4 + 1]! << 8) |
        m.pixels[i * 4 + 2]!
    }
    const pred = predictedImage(
      packed,
      m.width,
      m.height,
      pt.map!,
      pt.mapWidth ?? 1,
      pt.sizeBits ?? 2,
    )
    let bright = 0
    for (let i = 0; i < packed.length; i += 29) {
      expect(pixels[i * 4]).toBe((pred[i]! >>> 16) & 0xff)
      expect(pixels[i * 4 + 1]).toBe((pred[i]! >>> 8) & 0xff)
      expect(pixels[i * 4 + 2]).toBe(pred[i]! & 0xff)
      if (((pred[i]! >>> 8) & 0xff) > 8) bright++
    }
    expect(bright).toBeGreaterThan(10) // real structure, not black
    // ...and it differs from the final image (the residuals correct it).
    let differs = 0
    for (let i = 0; i < pixels.length; i += 4) {
      if (
        pixels[i] !== m.pixels[i] ||
        pixels[i + 1] !== m.pixels[i + 1] ||
        pixels[i + 2] !== m.pixels[i + 2]
      )
        differs++
    }
    expect(differs).toBeGreaterThan(0)
    // A file without the predictor transform: the chip deactivates.
    const noPred = setup('webp-tiny')
    const wrapper2 = mount(WebpImagePanel, { global: { plugins: [noPred.pinia] } })
    await nextTick()
    const toggle2 = wrapper2.find('[data-testid="prediction-toggle"]')
    expect((toggle2.element as HTMLButtonElement).disabled).toBe(true)
  })

  it('the VP8 residual raw mode shows the delta bytes (no tint)', async () => {
    const { pinia, timeline } = setup('webp-lossy')
    const wrapper = mount(WebpImagePanel, { global: { plugins: [pinia] } })
    await nextTick()
    timeline.goTo(timeline.steps.length - 1)
    await nextTick()
    await wrapper.find('[data-testid="vp8-pipeline-residual"]').trigger('click')
    await nextTick()
    // The pipeline views compute in a setTimeout — flush it.
    await new Promise((resolve) => setTimeout(resolve, 10))
    await nextTick()
    // Switch to raw: the tint controls hide, the mode chips render.
    await wrapper.find('[data-testid="residual-mode-raw"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="residual-gain"]').exists()).toBe(false)
    await wrapper.find('[data-testid="residual-mode-error"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="residual-gain"]').exists()).toBe(true)
  })

  it('a row step explains it has no bool decisions', async () => {
    const { pinia, timeline } = setup('webp-lossy')
    const wrapper = mount(Vp8EcPanel, { global: { plugins: [pinia] } })
    await nextTick()
    goToType(timeline, 'vp8:row', 0)
    await nextTick()
    expect(wrapper.text()).toContain('no bool-decoder decisions')
  })
})

describe('lossy WebP view controls', () => {
  it('follows the AVC order and serves the raw Y/Cb/Cr planes', async () => {
    const { pinia, timeline } = setup('webp-lossy')
    const wrapper = mount(WebpImagePanel, { global: { plugins: [pinia] } })
    await nextTick()
    timeline.goTo(timeline.steps.length - 1)
    await nextTick()
    const ids = wrapper
      .findAll('button[data-testid^="vp8-pipeline-"]')
      .map((b) => b.attributes('data-testid'))
    expect(ids).toEqual([
      'vp8-pipeline-final',
      'vp8-pipeline-prefilter',
      'vp8-pipeline-prediction',
      'vp8-pipeline-residual',
      'vp8-pipeline-y',
      'vp8-pipeline-cb',
      'vp8-pipeline-cr',
    ])
    expect(wrapper.text()).not.toContain('iDCT output')

    await wrapper.find('[data-testid="vp8-pipeline-y"]').trigger('click')
    await nextTick()
    const m = useFileStore().model
    if (m?.kind !== 'webp' || !m.vp8) throw new Error('expected a lossy WebP')
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })
    const pixels = canvas.props('pixels') as Uint8Array
    expect(pixels.length).toBe(m.width * m.height * 4)
    const x = 3
    const y = 4
    const v = m.vp8.preFilter.y[y * m.vp8.preFilter.yStride + x]!
    const o = (y * m.width + x) * 4
    expect([pixels[o], pixels[o + 1], pixels[o + 2], pixels[o + 3]]).toEqual([v, v, v, 255])

    await wrapper.find('[data-testid="vp8-pipeline-cr"]').trigger('click')
    await nextTick()
    const crPixels = canvas.props('pixels') as Uint8Array
    const cv = m.vp8.preFilter.v[(y >> 1) * m.vp8.preFilter.uvStride + (x >> 1)]!
    expect([crPixels[o], crPixels[o + 1], crPixels[o + 2], crPixels[o + 3]]).toEqual([
      cv,
      cv,
      cv,
      255,
    ])
  })

  it('caches the pipeline per frame: switching back does not recompute', async () => {
    const { pinia, timeline } = setup('webp-lossy')
    const wrapper = mount(WebpImagePanel, { global: { plugins: [pinia] } })
    await nextTick()
    timeline.goTo(timeline.steps.length - 1)
    await nextTick()
    await wrapper.find('[data-testid="vp8-pipeline-prediction"]').trigger('click')
    await new Promise((r) => setTimeout(r, 0))
    await nextTick()
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })
    const prediction = (canvas.props('pixels') as Uint8Array).slice()
    expect(wrapper.find('[data-testid="vp8-views-computing"]').exists()).toBe(false)

    await wrapper.find('[data-testid="vp8-pipeline-final"]').trigger('click')
    await nextTick()
    await wrapper.find('[data-testid="vp8-pipeline-prefilter"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="vp8-views-computing"]').exists()).toBe(false)
    await wrapper.find('[data-testid="vp8-pipeline-prediction"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="vp8-views-computing"]').exists()).toBe(false)
    expect(canvas.props('pixels')).toEqual(prediction)
  })
})
