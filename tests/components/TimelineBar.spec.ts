import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it } from 'vitest'

import TimelineBar from '@/components/TimelineBar.vue'
import { setupStores } from '../helpers/store-helpers'
import { useTimelineStore } from '@/stores/timeline-store'

describe('TimelineBar', () => {
  let stores: ReturnType<typeof setupStores>

  beforeEach(() => {
    stores = setupStores()
  })

  function mountBar() {
    const wrapper = mount(TimelineBar, { global: { plugins: [stores.pinia] } })
    return wrapper
  }

  it('renders the step counter with visible and total counts', () => {
    const wrapper = mountBar()
    const counter = wrapper.find('[data-testid="step-counter"]').text()
    expect(counter).toContain('total')
    expect(counter).toMatch(/\d[\d,]*/)
  })

  it('next/prev buttons advance the timeline', async () => {
    const wrapper = mountBar()
    const timeline = useTimelineStore()
    timeline.goTo(0)
    await wrapper.find('[data-testid="next-step"]').trigger('click')
    expect(timeline.current).toBeGreaterThan(0)
    const before = timeline.current
    await wrapper.find('[data-testid="prev-step"]').trigger('click')
    expect(timeline.current).toBeLessThan(before)
  })

  it('scrubbing jumps to a visible rank', async () => {
    const wrapper = mountBar()
    const timeline = useTimelineStore()
    const indices = timeline.visibleStepIndices
    const scrubber = wrapper.find('[data-testid="timeline-scrubber"]')
    await scrubber.setValue(5)
    expect(timeline.current).toBe(indices[5])
    expect(Number((scrubber.element as HTMLInputElement).value)).toBe(5)
  })

  it('category filters hide steps', async () => {
    const wrapper = mountBar()
    const timeline = useTimelineStore()
    const before = timeline.visibleStepIndices.length
    await wrapper.find('[data-testid="filter-token"]').setValue(false)
    expect(timeline.visibleStepIndices.length).toBeLessThan(before)
    expect(timeline.steps[timeline.visibleStepIndices[0]!]!.category).not.toBe('token')
  })

  it('speed select updates the playback speed', async () => {
    const wrapper = mountBar()
    const timeline = useTimelineStore()
    await wrapper.find('[data-testid="speed-select"]').setValue(100)
    expect(timeline.speedMs).toBe(100)
  })

  it('play button starts and stops playback', async () => {
    const wrapper = mountBar()
    const timeline = useTimelineStore()
    const button = wrapper.find('[data-testid="play-pause"]')
    await button.trigger('click')
    expect(timeline.playing).toBe(true)
    await button.trigger('click')
    expect(timeline.playing).toBe(false)
  })
})
