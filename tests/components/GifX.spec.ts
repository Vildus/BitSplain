import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import GifSidebar from '@/components/GifSidebar.vue'
import GifImagePanel from '@/components/panels/GifImagePanel.vue'
import LzwPanel from '@/components/panels/LzwPanel.vue'
import BlocksPanel from '@/components/panels/BlocksPanel.vue'
import { getSampleBytes } from '@/samples'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

function setup(sampleId = 'gif-animated') {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(getSampleBytes(sampleId)!, 'sample.gif')
  const timeline = useTimelineStore()
  return { pinia, fileStore, timeline }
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

describe('file store wiring for GIF', () => {
  it('parses the container eagerly and decodes frame 0 automatically', () => {
    const { fileStore } = setup()
    expect(fileStore.status).toBe('ready')
    expect(fileStore.isGif).toBe(true)
    const model = fileStore.model
    if (model?.kind !== 'gif') throw new Error('expected gif')
    expect(model.container.version).toBe('89a')
    expect(model.container.frames).toHaveLength(6)
    expect(model.container.loopCount).toBe(0)
    // Frame 0 decoded on load.
    expect(fileStore.activeGifFrame).not.toBeNull()
    expect(fileStore.activeGifFrame!.index).toBe(0)
    // Timeline scope = container steps + frame steps.
    expect(fileStore.timelineSteps.length).toBeGreaterThan(model.steps.length)
    expect(fileStore.scopeOutput.length).toBe(
      fileStore.activeGifFrame!.width * fileStore.activeGifFrame!.height,
    )
  })

  it('openGifFrameAt decodes other frames and composites them', () => {
    const { fileStore } = setup()
    fileStore.openGifFrameAt(3)
    const frame = fileStore.activeGifFrame!
    expect(frame.index).toBe(3)
    expect(frame.codeCount).toBeGreaterThan(0)
    expect(frame.canvasShown.length).toBe(48 * 32 * 4)
    // The target frame and the eagerly-decoded frame 0 are cached; the
    // transient compositing ancestors (frames 1-2) are deliberately not.
    const m = fileStore.model
    if (m?.kind !== 'gif') throw new Error('expected gif')
    expect(m.frames.has(3)).toBe(true)
    expect(m.frames.has(0)).toBe(true)
    expect(m.frames.has(2)).toBe(false)
  })

  it('the static sample has one frame and no loop extension', () => {
    const { fileStore } = setup('gif-static')
    const model = fileStore.model
    if (model?.kind !== 'gif') throw new Error('expected gif')
    expect(model.container.frames).toHaveLength(1)
    expect(model.container.loopCount).toBeNull()
  })
})

describe('GifSidebar', () => {
  it('lists frames with delays and disposal badges', () => {
    const { pinia } = setup()
    const wrapper = mount(GifSidebar, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="gif-sidebar"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('GIF89a')
    expect(wrapper.text()).toContain('loop: forever')
    expect(wrapper.text()).toContain('frame #5')
    expect(wrapper.text()).toContain('keep')
  })

  it('frame buttons open the frame and jump the timeline', async () => {
    const { pinia, fileStore, timeline } = setup()
    const wrapper = mount(GifSidebar, { global: { plugins: [pinia] } })
    await wrapper.find('[data-testid="block-0-2"]').trigger('click')
    await nextTick()
    expect(fileStore.activeGifFrame!.index).toBe(2)
    expect(timeline.current).toBe(fileStore.activeGifFrame!.stepStart)
  })
})

describe('GifImagePanel', () => {
  it('renders the canvas, readout and frame scrubber', async () => {
    const { pinia, timeline } = setup()
    const wrapper = mount(GifImagePanel, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="gif-image-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="gif-canvas"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="gif-play-button"]').exists()).toBe(true)
    const cells = wrapper.findAll('[data-testid="gif-frame-scrubber"] > button')
    expect(cells.length).toBe(6)

    // The readout counts decoded codes; scrubbing forward grows it.
    const readout = () => wrapper.get('[data-testid="gif-frame-readout"]').text()
    const before = /(\d+)\/\d+ codes/.exec(readout())![1]!
    goToType(timeline, 'gif:code', 30)
    await nextTick()
    const after = Number(/(\d+)\/\d+ codes/.exec(readout())![1]!)
    expect(after).toBeGreaterThan(Number(before))
  })

  it('the interlaced sample fills in its passes (decode progress)', async () => {
    const { pinia, timeline } = setup('gif-interlaced')
    const wrapper = mount(GifImagePanel, { global: { plugins: [pinia] } })
    // Half-decoded: the readout shows partial codes.
    goToType(timeline, 'gif:code', 100)
    await nextTick()
    const match = /(\d+)\/(\d+) codes/.exec(wrapper.get('[data-testid="gif-frame-readout"]').text())
    expect(Number(match![1])).toBeLessThan(Number(match![2]))
  })
})

describe('GifFrameDetail (Blocks & Codes tab)', () => {
  it('renders for the active GIF frame instead of crashing the panel', async () => {
    const { pinia } = setup()
    const view = useViewStore()
    const wrapper = mount(BlocksPanel, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="gif-frame-detail"]').exists()).toBe(true)
    expect(wrapper.text()).toContain('Frame #0')
    expect(wrapper.text()).toContain('do not dispose')
    expect(wrapper.find('[data-testid="gif-frame-palette"]').exists()).toBe(true)
    void view
  })

  it('switching frames updates the detail', async () => {
    const { pinia, fileStore } = setup()
    const wrapper = mount(BlocksPanel, { global: { plugins: [pinia] } })
    fileStore.openGifFrameAt(4)
    await nextTick()
    expect(wrapper.text()).toContain('Frame #4')
  })
})

describe('LzwPanel', () => {
  it('shows the current code, the width plot and a filling dictionary', async () => {
    const { pinia, timeline } = setup()
    const wrapper = mount(LzwPanel, { global: { plugins: [pinia] } })
    expect(wrapper.find('[data-testid="lzw-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="lzw-width-plot"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="lzw-dictionary"]').exists()).toBe(true)

    // Before any code: no entries yet.
    expect(wrapper.text()).toContain('dictionary holds 0 entries')

    // Jump to the 10th code: the readout names it and entries appeared.
    goToType(timeline, 'gif:code', 10)
    await nextTick()
    const readout = wrapper.get('[data-testid="lzw-code-readout"]').text()
    expect(readout).toMatch(/code \d+ = [01]+ \(\d+ bits\)/)
    expect(wrapper.text()).toContain('dictionary holds')
    const entries = wrapper.findAll('[data-testid="lzw-dictionary"] > div')
    expect(entries.length).toBeGreaterThan(10) // literals + CLR/EOI + entries
  })
})
