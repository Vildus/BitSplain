import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it, vi } from 'vitest'

import ApngImagePanel from '@/components/panels/ApngImagePanel.vue'
import PixelCanvas from '@/components/PixelCanvas.vue'
import ImagePanel from '@/components/panels/ImagePanel.vue'
import PngSidebar from '@/components/PngSidebar.vue'
import { getSampleBytes } from '../helpers/sample-bytes'
import { ensureCorpus, runScript } from '../helpers/corpus'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

function setup() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(getSampleBytes('png-apng')!, 'sample-animated.png')
  const timeline = useTimelineStore()
  return { pinia, fileStore, timeline }
}

describe('APNG panels', () => {
  it('loads the sample with a lazy frame scope and the animation panel', async () => {
    const { pinia, fileStore, timeline } = setup()
    expect(fileStore.model?.kind).toBe('png')
    if (fileStore.model?.kind !== 'png') throw new Error('expected png')
    expect(fileStore.model.animation).toBeDefined()
    expect(fileStore.model.animation!.defaultImageIsFrame0).toBe(false)
    expect(fileStore.activeApngFrame?.index).toBe(0)
    expect(fileStore.activeApngFrame?.appended).toBe(true)
    expect(fileStore.apngOpenError).toBeNull()
    expect(fileStore.timelineSteps.some((s) => s.type === 'png:frame-start')).toBe(true)

    const wrapper = mount(ApngImagePanel, { global: { plugins: [pinia] } })
    await flushPromises()
    expect(wrapper.find('[data-testid="apng-image-panel"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="apng-frame-scrubber"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="apng-role-animation"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="apng-role-default"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="apng-play"]').exists()).toBe(true)

    await wrapper.find('[data-testid="apng-frame-2"]').trigger('click')
    expect(fileStore.activeApngFrame?.index).toBe(2)
    expect(timeline.current).toBe(fileStore.activeApngFrame!.stepStart)
    expect(fileStore.scopeBlocks).toBe(fileStore.activeApngFrame!.blocks)
    expect(fileStore.scopeOutput).toBe(fileStore.activeApngFrame!.filtered)

    await wrapper.find('[data-testid="apng-view-frame"]').trigger('click')
    expect(wrapper.find('[data-testid="apng-view-frame"]').classes()).toContain('bg-sky-600')

    await wrapper.find('[data-testid="apng-role-default"]').trigger('click')
    expect(fileStore.activeApngView).toBe('default')
    expect(fileStore.activeApngFrame?.index).toBe(-1)
    expect(wrapper.find('[data-testid="apng-canvas"]').exists()).toBe(true)
  })

  it('IDAT-as-frame-0 reuses the container steps and has no default-image role', async () => {
    const dir = ensureCorpus('apng-corpus', () => runScript('make-apng-corpus.py'))
    const bytes = new Uint8Array(readFileSync(join(dir, 'rgba-source-none.png')))
    const pinia = createPinia()
    setActivePinia(pinia)
    const fileStore = useFileStore()
    fileStore.loadBytes(bytes, 'rgba-source-none.png')
    const timeline = useTimelineStore()
    if (fileStore.model?.kind !== 'png') throw new Error('expected png')
    expect(fileStore.model.animation!.defaultImageIsFrame0).toBe(true)
    expect(fileStore.activeApngFrame?.index).toBe(0)
    expect(fileStore.activeApngFrame?.appended).toBe(false)
    expect(fileStore.timelineSteps).toBe(fileStore.model.steps)

    const wrapper = mount(ApngImagePanel, { global: { plugins: [pinia] } })
    await flushPromises()
    expect(wrapper.find('[data-testid="apng-role-default"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="apng-role-animation"]').exists()).toBe(false)
    expect(wrapper.find('[data-testid="apng-frame-readout"]').text()).toContain('frame 0')

    await wrapper.find('[data-testid="apng-frame-1"]').trigger('click')
    expect(fileStore.activeApngFrame?.appended).toBe(true)
    expect(fileStore.timelineSteps.length).toBe(
      fileStore.model.steps.length + fileStore.activeApngFrame!.steps.length,
    )
    expect(timeline.current).toBe(fileStore.activeApngFrame!.stepStart)
  })

  it('interlaced APNG frames reveal through full-row synthetic canvas scanlines', async () => {
    const dir = ensureCorpus('apng-corpus', () => runScript('make-apng-corpus.py'))
    const bytes = new Uint8Array(readFileSync(join(dir, 'interlaced.png')))
    const pinia = createPinia()
    setActivePinia(pinia)
    const fileStore = useFileStore()
    fileStore.loadBytes(bytes, 'interlaced.png')
    const timeline = useTimelineStore()
    const wrapper = mount(ApngImagePanel, { global: { plugins: [pinia] } })
    await flushPromises()
    await wrapper.find('[data-testid="apng-frame-1"]').trigger('click')
    const frame = fileStore.activeApngFrame!
    timeline.goTo(frame.stepEnd - 1)
    await flushPromises()
    const canvas = wrapper.findComponent(PixelCanvas)
    expect(canvas.props('info').interlaced).toBe(false)
    const pixels = canvas.props('pixels') as Uint8Array
    const width = fileStore.model!.kind === 'png' ? fileStore.model!.info.width : 0
    const at = (5 * width + 6) * 4
    expect([...pixels.subarray(at, at + 4)]).toEqual([
      ...frame.canvasShown.subarray(at, at + 4),
    ])
  })

  it('plays frames with their real delays', async () => {
    vi.useFakeTimers()
    try {
      const { pinia, fileStore } = setup()
      const wrapper = mount(ApngImagePanel, { global: { plugins: [pinia] } })
      await flushPromises()
      await wrapper.find('[data-testid="apng-play"]').trigger('click')
      // The player advances immediately to frame 1, then waits its delay.
      expect(fileStore.activeApngFrame?.index).toBe(1)
      expect(wrapper.find('[data-testid="apng-play"]').text()).toContain('pause')
      await vi.advanceTimersByTimeAsync(100)
      await flushPromises()
      expect(fileStore.activeApngFrame?.index).toBe(2)
      await wrapper.find('[data-testid="apng-play"]').trigger('click')
      expect(wrapper.find('[data-testid="apng-play"]').text()).toContain('play')
    } finally {
      vi.useRealTimers()
    }
  })

  it('hover reports raw frame samples and a pixel click jumps to its scanline', async () => {
    const { pinia, fileStore, timeline } = setup()
    const wrapper = mount(ApngImagePanel, { global: { plugins: [pinia] } })
    await flushPromises()
    await wrapper.find('[data-testid="apng-frame-1"]').trigger('click')
    const frame = fileStore.activeApngFrame!
    timeline.goTo(frame.stepEnd - 1)
    await flushPromises()

    const canvas = wrapper.findComponent(PixelCanvas)
    canvas.vm.$emit('hover', { x: 10, y: 15 })
    await flushPromises()
    expect(wrapper.find('[data-testid="apng-hover"]').text()).toContain('255, 220, 0, 255')

    canvas.vm.$emit('pixelClick', { x: 10, y: 15 })
    await flushPromises()
    const scanline = frame.scanlines.find((s) => s.rowIndex === 15 - frame.y)
    expect(scanline).toBeDefined()
    expect(timeline.current).toBe(scanline!.stepIndex)
  })

  it('the PNG sidebar lists frames and opens them', async () => {
    const { pinia, fileStore, timeline } = setup()
    const wrapper = mount(PngSidebar, { global: { plugins: [pinia] } })
    await flushPromises()
    expect(wrapper.find('[data-testid="apng-default-frame"]').exists()).toBe(true)
    await wrapper.find('[data-testid="apng-sidebar-frame-1"]').trigger('click')
    expect(fileStore.activeApngFrame?.index).toBe(1)
    expect(timeline.current).toBe(fileStore.activeApngFrame!.stepStart)
    expect(wrapper.text()).toContain('deflate blocks (frame 1)')
  })

  it('ImagePanel dispatches APNG to the animation panel', async () => {
    const { pinia } = setup()
    const wrapper = mount(ImagePanel, { global: { plugins: [pinia] } })
    await flushPromises()
    expect(wrapper.find('[data-testid="apng-image-panel"]').exists()).toBe(true)
  })
})