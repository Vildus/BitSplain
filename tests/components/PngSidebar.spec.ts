import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import PngSidebar from '@/components/PngSidebar.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'
import { getSampleBytes } from '../helpers/sample-bytes'

function setupPng(sampleId = 'png-photo') {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(getSampleBytes(sampleId)!, 'sample.png')
  const timeline = useTimelineStore()
  const view = useViewStore()
  return { pinia, fileStore, timeline, view }
}

describe('PNG store wiring (the regression that broke everything)', () => {
  it('scopeBlocks and scopeOutput are populated for PNG', () => {
    const { fileStore } = setupPng()
    expect(fileStore.status).toBe('ready')
    expect(fileStore.scopeBlocks.length).toBeGreaterThan(0)
    expect(fileStore.scopeOutput.length).toBeGreaterThan(0)
    expect(fileStore.outputMeta).not.toBeNull()
  })

  it('the selected block follows the timeline into the IDAT stream', () => {
    const { fileStore, timeline, view } = setupPng()
    // The block is selected from step 0 (it spans most of the stream).
    expect(view.selectedBlock).not.toBeNull()
    timeline.goTo(fileStore.scopeBlocks[0]!.stepStart)
    expect(view.selectedBlock!.index).toBe(0)
    expect(view.selectedBlockKey).toBe('0:0')
  })
})

describe('PngSidebar', () => {
  it('lists chunks with step indices and highlights the current one', async () => {
    const { pinia, timeline } = setupPng()
    const wrapper = mount(PngSidebar, { global: { plugins: [pinia] } })
    // No chunk current at step 0? The signature step is 0, IHDR chunk follows.
    const firstChunk = wrapper.find('[data-testid="png-chunk-0"]')
    expect(firstChunk.exists()).toBe(true)

    // Jump onto the IHDR chunk's step: it lights up.
    const model = useFileStore().model
    if (model?.kind !== 'png') throw new Error('expected png')
    timeline.goTo(model.chunks[0]!.stepIndex!)
    await nextTick()
    expect(wrapper.find('[data-testid="png-chunk-0"]').classes()).toContain('ring-1')

    // Jump past all chunks: the last chunk (IEND) is current.
    timeline.goTo(model.steps.length - 1)
    await nextTick()
    const last = wrapper.find(`[data-testid="png-chunk-${model.chunks.length - 1}"]`)
    expect(last.classes()).toContain('ring-1')
    expect(wrapper.find('[data-testid="png-chunk-0"]').classes()).not.toContain('ring-1')
  })

  it('clicking a chunk jumps the timeline to its step', async () => {
    const { pinia, timeline } = setupPng()
    const wrapper = mount(PngSidebar, { global: { plugins: [pinia] } })
    const model = useFileStore().model
    if (model?.kind !== 'png') throw new Error('expected png')
    expect(timeline.current).toBe(0)
    await wrapper.find('[data-testid="png-chunk-1"]').trigger('click')
    expect(timeline.current).toBe(model.chunks[1]!.stepIndex)
  })

  it('lists deflate blocks and clicking one jumps + switches to the blocks tab', async () => {
    const { pinia, timeline, view } = setupPng()
    const wrapper = mount(PngSidebar, { global: { plugins: [pinia] } })
    const model = useFileStore().model
    if (model?.kind !== 'png') throw new Error('expected png')
    const block = model.blocks[0]!
    const button = wrapper.find(`[data-testid="block-${block.memberIndex}-${block.index}"]`)
    expect(button.exists()).toBe(true)
    await button.trigger('click')
    expect(timeline.current).toBe(block.stepStart)
    expect(view.activeTab).toBe('blocks')
    // The "here" indicator shows when the timeline is inside the block.
    expect(button.text()).toContain('◀ here')
  })

  it('png steps use the pngContainer category', () => {
    const { fileStore } = setupPng()
    for (const step of fileStore.timelineSteps) {
      if (step.type === 'png:chunk' || step.type === 'png:signature' || step.type === 'png:ihdr-field') {
        expect(step.category).toBe('pngContainer')
      }
    }
    expect(fileStore.timelineSteps.some((s) => s.category === 'pngContainer')).toBe(true)
  })
})
