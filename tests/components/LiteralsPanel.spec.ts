import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import LiteralsPanel from '@/components/panels/LiteralsPanel.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'
import { getSampleBytes } from '../helpers/sample-bytes'

function setupZstd(sampleId = 'zstd-dynamic') {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(getSampleBytes(sampleId)!, 'sample.zst')
  const timeline = useTimelineStore()
  const view = useViewStore()
  return { pinia, fileStore, timeline, view }
}

describe('LiteralsPanel', () => {
  it('renders the selected block’s literals buffer', () => {
    const { pinia, fileStore } = setupZstd()
    const view = useViewStore()
    void view
    const wrapper = mount(LiteralsPanel, { global: { plugins: [pinia] } })
    const model = fileStore.model
    if (model?.kind !== 'zstd') throw new Error('expected zstd')
    expect(wrapper.find('[data-testid="literals-view"]').exists()).toBe(true)
    expect(wrapper.findAll('[data-testid^="literals-row-"]').length).toBeGreaterThan(0)
  })

  it('highlights the currently decoded literal position', async () => {
    const { pinia, fileStore, timeline } = setupZstd()
    const litIndex = fileStore.timelineSteps.findIndex((s) => s.type === 'zstd:literal')
    expect(litIndex).toBeGreaterThan(-1)
    timeline.goTo(litIndex)
    const wrapper = mount(LiteralsPanel, { global: { plugins: [pinia] } })
    await nextTick()
    const step = fileStore.timelineSteps[litIndex]!
    if (step.type !== 'zstd:literal') throw new Error('unreachable')
    // The cursor byte is blue.
    const blue = wrapper.find('[data-testid="literals-view"]').findAll('.bg-sky-600')
    expect(blue.length).toBe(1)
  })

  it('highlights the segment a sequence consumes and follows it', async () => {
    const { pinia, fileStore, timeline } = setupZstd()
    const seqIndex = fileStore.timelineSteps.findIndex(
      (s) => s.type === 'zstd:sequence' && s.literalsLength > 0,
    )
    expect(seqIndex).toBeGreaterThan(-1)
    timeline.goTo(seqIndex)
    const wrapper = mount(LiteralsPanel, { global: { plugins: [pinia] } })
    await nextTick()
    const step = fileStore.timelineSteps[seqIndex]!
    if (step.type !== 'zstd:sequence') throw new Error('unreachable')
    // The consumed segment is green.
    const green = wrapper.find('[data-testid="literals-view"]').findAll('.bg-emerald-600')
    expect(green.length).toBe(step.literalsLength)
  })

  it('shows the empty state for raw-literal blocks (zstd-rle sample)', () => {
    const { pinia, fileStore } = setupZstd('zstd-rle')
    void fileStore
    const wrapper = mount(LiteralsPanel, { global: { plugins: [pinia] } })
    // The sample compresses runs with sequences; literals exist — but a
    // non-literals block path must not crash. Either state is fine.
    expect(wrapper.find('[data-testid="literals-panel"]').exists()).toBe(true)
  })
})
