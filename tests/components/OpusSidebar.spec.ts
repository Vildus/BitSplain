import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import OpusSidebar from '@/components/OpusSidebar.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { getSampleBytes } from '../helpers/sample-bytes'

async function setup() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  await fileStore.loadBytes(getSampleBytes('opus-tone')!, 'sample-tone.opus')
  const timeline = useTimelineStore()
  return { pinia, fileStore, timeline }
}

describe('Opus sidebar packet scrubber', () => {
  it('renders the packet scrubber and segment-size controls', async () => {
    const { pinia } = await setup()
    const wrapper = mount(OpusSidebar, { global: { plugins: [pinia] } })
    const scrubber = wrapper.find('[data-testid="segment-scrubber"]')
    expect(scrubber.exists()).toBe(true)
    expect(Number(scrubber.attributes('data-view-visible'))).toBeGreaterThan(1)
    expect(wrapper.find('[data-testid="opus-segment-size-5"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="opus-segment-size-100"]').exists()).toBe(true)
  })

  it('zooms with the wheel, fits on double-click, and reports hover timing', async () => {
    const { pinia } = await setup()
    const wrapper = mount(OpusSidebar, { global: { plugins: [pinia] } })
    const scrubber = wrapper.find('[data-testid="segment-scrubber"]')
    const before = Number(scrubber.attributes('data-view-visible'))

    await scrubber.trigger('wheel', { deltaY: -500 })
    const zoomed = Number(scrubber.attributes('data-view-visible'))
    expect(zoomed).toBeLessThan(before)

    await scrubber.trigger('pointermove')
    await wrapper.vm.$nextTick()
    const hover = wrapper.find('[data-testid="scrubber-hover-info"]')
    expect(hover.exists()).toBe(true)
    expect(hover.text()).toContain('packet #0')
    expect(hover.text()).toContain('t=0.00 s')
    expect(hover.text()).toContain('B')

    await scrubber.trigger('dblclick')
    expect(Number(scrubber.attributes('data-view-visible'))).toBe(before)
  })

  it('clicking a packet opens its segment and the size buttons re-open it', async () => {
    const { pinia, fileStore, timeline } = await setup()
    fileStore.openOpusPacketAt(0)
    const scope = fileStore.activeOpusScope!
    timeline.goTo(scope.packetStepIndex[0]!)
    const wrapper = mount(OpusSidebar, { global: { plugins: [pinia] } })
    await flushPromises()
    expect(wrapper.find('[data-testid^="opus-scope-packet-"]').exists()).toBe(true)

    await wrapper.find('[data-testid="opus-segment-size-5"]').trigger('click')
    expect(fileStore.opusSegmentSize).toBe(5)
    const reopened = fileStore.activeOpusScope!
    expect(reopened.segment.packetEnd - reopened.segment.packetStart).toBe(5)
    expect(timeline.current).toBe(reopened.packetStepIndex[0])
  })
})