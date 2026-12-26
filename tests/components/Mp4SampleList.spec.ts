import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { describe, expect, it } from 'vitest'

import Mp4SampleList from '@/components/Mp4SampleList.vue'
import type { Mp4Sample } from '@/lib/mp4/decode-mp4'

function makeSamples(count: number): Mp4Sample[] {
  return Array.from({ length: count }, (_, i) => ({
    index: i,
    byteStart: i * 100,
    size: 100,
    duration: 1,
    timeStart: i,
    compositionOffset: 0,
    sync: i % 30 === 0,
    idr: i % 30 === 0,
    sliceKind: i % 30 === 0 ? 'I' : 'P',
    fragmented: false,
  }))
}

describe('Mp4SampleList', () => {
  it('renders only the visible window of a huge sample list', () => {
    const samples = makeSamples(100_000)
    const wrapper = mount(Mp4SampleList, {
      props: { samples, activeIndex: -1, timescale: 1000 },
    })
    const rows = wrapper.findAll('[data-sample-row]')
    // The viewport is ~11 rows plus 8 overscan on each side.
    expect(rows.length).toBeLessThan(60)
    expect(wrapper.find('[data-testid="mp4-sample-0"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="mp4-sample-99999"]').exists()).toBe(false)
  })

  it('scrolls the window, keeps row identity, and emits the clicked sample', async () => {
    const samples = makeSamples(100_000)
    const wrapper = mount(Mp4SampleList, {
      props: { samples, activeIndex: -1, timescale: 1000 },
    })
    const scroller = wrapper.find('[data-testid="mp4-sample-list"]')
    ;(scroller.element as HTMLElement).scrollTop = 28 * 1000
    await scroller.trigger('scroll')
    await nextTick()

    const row = wrapper.find('[data-testid="mp4-sample-1000"]')
    expect(row.exists()).toBe(true)
    expect(row.text()).toContain('1001')
    await row.trigger('click')
    expect(wrapper.emitted('open')).toEqual([[1000]])
  })

  it('moves the amber highlight with the active sample', async () => {
    const samples = makeSamples(100)
    const wrapper = mount(Mp4SampleList, {
      props: { samples, activeIndex: 0, timescale: 1000 },
    })
    expect(wrapper.find('[data-testid="mp4-sample-0"]').classes().join(' ')).toContain('border-amber-600')
    await wrapper.setProps({ activeIndex: 1 })
    expect(wrapper.find('[data-testid="mp4-sample-0"]').classes().join(' ')).not.toContain('border-amber-600')
    expect(wrapper.find('[data-testid="mp4-sample-1"]').classes().join(' ')).toContain('border-amber-600')
  })
})