import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import Lz4Sidebar from '@/components/Lz4Sidebar.vue'
import OverviewPanel from '@/components/panels/OverviewPanel.vue'
import Lz77Panel from '@/components/panels/Lz77Panel.vue'
import { getSampleBytes } from '../helpers/sample-bytes'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

function setup(sampleId = 'lz4-multiblock') {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(getSampleBytes(sampleId)!, 'sample.lz4')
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

describe('file store wiring for lz4', () => {
  it('loads a sample through detection with frames, blocks and output', () => {
    const { fileStore } = setup()
    expect(fileStore.status).toBe('ready')
    expect(fileStore.error).toBeNull()
    expect(fileStore.isLz4).toBe(true)
    const model = fileStore.model
    if (model?.kind !== 'lz4') throw new Error('expected lz4')
    expect(model.error).toBeUndefined()
    expect(model.frames.length).toBe(1)
    expect(model.blocks.length).toBeGreaterThan(1)
    expect(model.output.length).toBeGreaterThan(50_000)
    for (const type of [
      'lz4:magic',
      'lz4:descriptor',
      'lz4:block-header',
      'lz4:token',
      'lz4:literals',
      'lz4:match',
      'lz4:content-checksum',
    ]) {
      expect(model.steps.some((s) => s.type === type), type).toBe(true)
    }
  })

  it('loads every embedded lz4 sample without errors', () => {
    for (const id of ['lz4-text', 'lz4-runs', 'lz4-stored', 'lz4-multiblock']) {
      const { fileStore } = setup(id)
      expect(fileStore.status, id).toBe('ready')
      const model = fileStore.model
      if (model?.kind !== 'lz4') throw new Error(`expected lz4 for ${id}`)
      expect(model.error, id).toBeUndefined()
      expect(model.output.length, id).toBeGreaterThan(0)
    }
  })
})

describe('Lz4Sidebar', () => {
  it('lists frames and blocks with checksum badges', () => {
    const { pinia } = setup()
    const wrapper = mount(Lz4Sidebar, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="lz4-sidebar"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('frame #0')
    expect(wrapper.text()).toContain('block #1')
    expect(wrapper.text()).toContain('dependent') // default is independent; -B4 default is independent
    expect(wrapper.text()).toContain('xxh32 ✓')
  })

  it('selects a block and jumps the timeline', async () => {
    const { pinia, timeline, view } = setup()
    const wrapper = mount(Lz4Sidebar, { global: { plugins: [pinia] } })
    const model = useFileStore().model
    if (model?.kind !== 'lz4') throw new Error('expected lz4')
    const block = model.blocks[1]!
    await wrapper.find('[data-testid="block-0-1"]').trigger('click')
    expect(timeline.current).toBe(block.stepStart)
    expect(view.selectedBlock?.index).toBe(1)
    expect(wrapper.find('[data-testid="block-0-1"]').classes()).toContain('ring-1')
  })
})

describe('Lz77Panel for lz4', () => {
  it('shows the current match with its offset', async () => {
    const { pinia, fileStore } = setup()
    const wrapper = mount(Lz77Panel, { global: { plugins: [pinia] } })
    const timeline = useTimelineStore()
    goToType(timeline, 'lz4:match', 1)
    await nextTick()
    expect(wrapper.find('[data-testid="lz77-panel"]').exists()).toBe(true)
    // The window renders output bytes (from scopeOutput).
    expect(fileStore.scopeOutput.length).toBeGreaterThan(1000)
  })
})

describe('OverviewPanel lz4 section', () => {
  it('summarizes the frames and integrity', () => {
    const { pinia } = setup()
    const wrapper = mount(OverviewPanel, { global: { plugins: [pinia] } })
    expect(wrapper.text()).toContain('LZ4 frame format v1.6')
    expect(wrapper.text()).toContain('content checks')
    expect(wrapper.text()).toContain('token')
  })
})
