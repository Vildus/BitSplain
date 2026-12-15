import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import WebpSidebar from '@/components/WebpSidebar.vue'
import WebpBlockDetail from '@/components/WebpBlockDetail.vue'
import WebpImagePanel from '@/components/panels/WebpImagePanel.vue'
import OverviewPanel from '@/components/panels/OverviewPanel.vue'
import { getSampleBytes } from '../helpers/sample-bytes'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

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
    expect(wrapper.text()).toContain('predictors')
  })

  it('toggles between final and residual views', async () => {
    const { pinia } = setup('webp-palette')
    const wrapper = mount(WebpImagePanel, { global: { plugins: [pinia] } })
    expect(wrapper.text()).toContain('final image')
    const toggle = wrapper.findAll('button').find((b) => b.text().includes('view'))
    expect(toggle).toBeDefined()
    await toggle!.trigger('click')
    expect(wrapper.text()).toContain('residual')
  })
})

describe('WebpBlockDetail', () => {
  it('renders the five prefix code tables of the selected group', () => {
    const { pinia, fileStore, timeline } = setup()
    goToType(timeline, 'webp:code-table', 0)
    const block = fileStore.scopeBlocks[0]!
    const wrapper = mount(WebpBlockDetail, {
      props: { block: block as never },
      global: { plugins: [pinia] },
    })
    expect(wrapper.find('[data-testid="webp-block-detail"]').exists()).toBe(true)
    const tables = wrapper.findAllComponents({ name: 'HuffmanTableView' })
    expect(tables.length).toBe(5)
    expect(wrapper.text()).toContain('green + length + cache')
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
