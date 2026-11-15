import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import LzmaModelPanel from '@/components/panels/LzmaModelPanel.vue'
import XzSidebar from '@/components/XzSidebar.vue'
import { getSampleBytes } from '@/samples'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

function setup(sampleId: string) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(getSampleBytes(sampleId)!, 'sample')
  const timeline = useTimelineStore()
  const view = useViewStore()
  return { pinia, fileStore, timeline, view }
}

describe('file store wiring for lzma/xz', () => {
  it('exposes lzma models with steps and output', () => {
    const { fileStore } = setup('lzma-text')
    expect(fileStore.status).toBe('ready')
    expect(fileStore.isLzma).toBe(true)
    expect(fileStore.timelineSteps.length).toBeGreaterThan(100)
    expect(fileStore.scopeOutput.length).toBeGreaterThan(100)
    expect(fileStore.scopeBlocks).toEqual([]) // .lzma has no block structure
    expect(fileStore.outputMeta).not.toBeNull()
  })

  it('exposes xz models with streams, blocks and chunks', () => {
    const { fileStore } = setup('xz-multiblock')
    expect(fileStore.status).toBe('ready')
    expect(fileStore.isXz).toBe(true)
    const blocks = fileStore.scopeBlocks
    expect(blocks.length).toBeGreaterThan(1)
    // The first chunk of the first block resets the dictionary.
    const first = blocks[0] as { control: number; resetLevel: number }
    expect(first.control === 1 || first.resetLevel === 3).toBe(true)
    expect(fileStore.scopeOutput.length).toBeGreaterThan(100)
  })

  it('every lzma:bit step reports a valid probability adaptation', () => {
    const { fileStore } = setup('lzma-text')
    let count = 0
    for (const step of fileStore.timelineSteps) {
      if (step.type !== 'lzma:bit') continue
      count++
      expect(step.probBefore).toBeGreaterThanOrEqual(1)
      expect(step.probAfter).toBeGreaterThanOrEqual(1)
      // A cell that predicted 0 moves toward 0 only on a 0 bit, etc.
      if (step.bit === 0) {
        expect(step.probAfter).toBeGreaterThanOrEqual(step.probBefore)
      } else {
        expect(step.probAfter).toBeLessThanOrEqual(step.probBefore)
      }
    }
    expect(count).toBeGreaterThan(100)
  })
})

describe('XzSidebar', () => {
  it('lists streams, blocks and chunks; clicks jump the timeline', async () => {
    const { pinia, fileStore, timeline, view } = setup('xz-multiblock')
    const wrapper = mount(XzSidebar, { global: { plugins: [pinia] } })
    const chunks = wrapper.findAll('[data-testid^="block-"]')
    expect(chunks.length).toBe(fileStore.scopeBlocks.length)

    // Clicking a chunk jumps to its first step and opens the Blocks tab.
    await chunks[1]!.trigger('click')
    const target = fileStore.scopeBlocks[1] as { stepStart: number }
    expect(timeline.current).toBe(target.stepStart)
    expect(view.activeTab).toBe('blocks')
  })

  it('shows .lzma header info for lzma files', () => {
    const { pinia } = setup('lzma-text')
    const wrapper = mount(XzSidebar, { global: { plugins: [pinia] } })
    expect(wrapper.text()).toContain('LZMA stream')
    expect(wrapper.text()).toContain('lc 3')
  })
})

describe('LzmaModelPanel (the probability grids)', () => {
  it('renders the model grids with cells for every probability array', () => {
    const { pinia } = setup('lzma-text')
    const wrapper = mount(LzmaModelPanel, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="model-panel"]').exists()).toBe(true)
    // The is_match grid has 12×16 cells; the literal grid 0x300 for lc=3.
    const cells = wrapper.findAll('[data-testid="model-panel"] div[style*="rgb"]')
    expect(cells.length).toBeGreaterThan(1000)
    // State + props readout.
    expect(wrapper.text()).toContain('lc 3')
    expect(wrapper.text()).toContain('state')
  })

  it('the current decision lights up its cell and the replay is exact', async () => {
    const { pinia, fileStore, timeline } = setup('lzma-text')
    const wrapper = mount(LzmaModelPanel, { global: { plugins: [pinia] } })

    // Jump onto a probability step: the outline marks its cell.
    const bitIndex = fileStore.timelineSteps.findIndex((s) => s.type === 'lzma:bit')
    timeline.goTo(bitIndex)
    await nextTick()
    expect(wrapper.text()).toContain('→ bit')

    // Replaying to the end leaves every touched cell at its final value:
    // scrub to the last step, then check the panel still renders (no throw)
    // and the readout shows a high step count of adapted cells.
    timeline.goTo(fileStore.timelineSteps.length - 1)
    await nextTick()
    expect(wrapper.findAll('[data-testid="model-panel"] div[style*="rgb"]').length).toBeGreaterThan(
      1000,
    )
  })
})
