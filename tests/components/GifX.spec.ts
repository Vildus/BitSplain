import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import GifSidebar from '@/components/GifSidebar.vue'
import GifImagePanel from '@/components/panels/GifImagePanel.vue'
import LzwPanel from '@/components/panels/LzwPanel.vue'
import BlocksPanel from '@/components/panels/BlocksPanel.vue'
import { getSampleBytes } from '../helpers/sample-bytes'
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

  it('every code step anchors to a finite, ordered bit range in the file', () => {
    const { fileStore } = setup('gif-animated')
    const frame = fileStore.activeGifFrame!
    let codes = 0
    for (const step of frame.steps) {
      if (step.type !== 'gif:code' && step.type !== 'gif:clear' && step.type !== 'gif:eod') continue
      codes++
      // Finite, inside the file, non-empty and ordered (the NaN bug: the
      // frame decoder read a bit position from a reader that never
      // advanced, producing NaN ranges and an empty bit view).
      expect(Number.isFinite(step.bitStart), `${step.type} bitStart`).toBe(true)
      expect(Number.isFinite(step.bitEnd), `${step.type} bitEnd`).toBe(true)
      expect(step.bitStart).toBeGreaterThanOrEqual(0)
      expect(step.bitEnd).toBeGreaterThan(step.bitStart)
      expect(step.bitEnd).toBeLessThanOrEqual(fileStore.bytes!.length * 8)
    }
    expect(codes).toBeGreaterThan(10)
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
  it('resets the dictionary when a Clear code decodes', async () => {
    // A hand-crafted GIF with forced mid-stream clears (the samples have
    // none — they only clear at the dictionary ceiling).
    const { writeGif } = await import('@/lib/gif/gif-writer')
    const palette = new Uint8Array(4 * 3)
    for (let i = 0; i < 4; i++) {
      palette[i * 3] = i * 60
      palette[i * 3 + 1] = (i * 90 + 30) % 256
      palette[i * 3 + 2] = (i * 45 + 15) % 256
    }
    const pixels = new Uint8Array(600)
    let state = 7
    for (let i = 0; i < pixels.length; i++) {
      state = (state * 48271) % 2147483647
      pixels[i] = state % 4
    }
    const gif = writeGif([{ pixels, width: 30, height: 20, clearEvery: 5 }], palette)

    const pinia = createPinia()
    setActivePinia(pinia)
    const fileStore = useFileStore()
    fileStore.loadBytes(gif, 'clears.gif')
    const timeline = useTimelineStore()
    expect(fileStore.isGif).toBe(true)

    const wrapper = mount(LzwPanel, { global: { plugins: [pinia] } })
    const entryCount = () => {
      const m = /dictionary holds (\d+) entries/.exec(wrapper.text())
      return m ? Number(m[1]) : -1
    }

    // Find the first MID-STREAM clear (the stream opens with an initial
    // clear before any codes — that one has nothing to reset).
    const firstCode = timeline.steps.findIndex((s) => s.type === 'gif:code')
    const clearIndex = timeline.steps.findIndex((s, i) => s.type === 'gif:clear' && i > firstCode)
    expect(clearIndex).toBeGreaterThan(firstCode)
    timeline.goTo(clearIndex - 1)
    await nextTick()
    const before = entryCount()
    expect(before).toBeGreaterThan(0)

    // Jump past the clear → the dictionary reset (the display used to
    // keep the stale entries and their codes collided after the reset).
    timeline.goTo(clearIndex + 1)
    await nextTick()
    const afterClear = entryCount()
    expect(afterClear).toBeLessThan(before)

    // Codes keep flowing after the reset; entries rebuild from scratch.
    const codeIndex = timeline.steps.findIndex((s, i) => i > clearIndex && s.type === 'gif:code')
    timeline.goTo(codeIndex)
    await nextTick()
    expect(entryCount()).toBeGreaterThanOrEqual(afterClear)
  })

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
