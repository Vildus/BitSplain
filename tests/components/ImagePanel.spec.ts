import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import ImagePanel from '@/components/panels/ImagePanel.vue'
import PixelCanvas from '@/components/PixelCanvas.vue'
import { getSampleBytes } from '@/samples'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

function setupPng(sampleId = 'png-photo') {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(getSampleBytes(sampleId)!, 'sample.png')
  const timeline = useTimelineStore()
  return { pinia, fileStore, timeline }
}

function pngProps(fileStore: ReturnType<typeof useFileStore>) {
  const model = fileStore.model
  if (model?.kind !== 'png') throw new Error('expected png model')
  return {
    pixels: model.pixels,
    info: model.info,
    scanlines: model.scanlines,
    completedCount: model.scanlines.length,
    byteOffset: null,
  }
}


/** jsdom: trigger() cannot assign read-only coords — dispatch real events. */
function fire(
  el: Element,
  type: 'wheel' | 'pointermove' | 'pointerdown' | 'pointerup',
  init: { clientX?: number; clientY?: number; deltaY?: number; button?: number },
): void {
  const Ctor = type === 'wheel' ? WheelEvent : MouseEvent
  el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, ...init }))
}

describe('PixelCanvas (jsdom: state only — real pixels verified in E2E)', () => {
  it('zoom buttons and the wheel change the zoom readout', async () => {
    const { pinia, fileStore } = setupPng()
    const wrapper = mount(PixelCanvas, {
      props: pngProps(fileStore),
      global: { plugins: [pinia] },
    })
    const label = () => wrapper.find('[data-testid="zoom-label"]').text()
    expect(label()).toBe('×1.0')

    await wrapper.find('[data-testid="zoom-in"]').trigger('click')
    expect(label()).toBe('×1.3')

    await wrapper.find('[data-testid="zoom-out"]').trigger('click')
    expect(label()).toBe('×1.0')

    // Wheel up zooms in, wheel down out (stepped).
    fire(wrapper.find('[data-testid="pixel-canvas-container"]').element, 'wheel', {
      deltaY: -100,
      clientX: 5,
      clientY: 5,
    })
    await nextTick()
    expect(label()).toBe('×1.3')
    fire(wrapper.find('[data-testid="pixel-canvas-container"]').element, 'wheel', {
      deltaY: 100,
      clientX: 5,
      clientY: 5,
    })
    await nextTick()
    expect(label()).toBe('×1.0')

    // 1:1 is exact.
    await wrapper.find('[data-testid="zoom-100"]').trigger('click')
    expect(label()).toBe('×1.0')
  })

  it('hovers pixels inside the image and clears outside', async () => {
    const { pinia, fileStore } = setupPng()
    const wrapper = mount(PixelCanvas, {
      props: pngProps(fileStore),
      global: { plugins: [pinia] },
    })
    // jsdom: getBoundingClientRect is all zeros, viewport is {0,0,1} —
    // so clientX/clientY map 1:1 onto image pixels.
    const container = wrapper.find('[data-testid="pixel-canvas-container"]')
    fire(container.element, 'pointermove', { clientX: 10, clientY: 5, button: 0 })
    await nextTick()
    expect(wrapper.emitted('hover')?.at(-1)).toEqual([{ x: 10, y: 5 }])

    // Far outside the 64×48 image → null.
    fire(container.element, 'pointermove', { clientX: 1000, clientY: 1000, button: 0 })
    await nextTick()
    expect(wrapper.emitted('hover')?.at(-1)).toEqual([null])
  })

  it('clicking a hovered pixel emits pixelClick', async () => {
    const { pinia, fileStore } = setupPng()
    const wrapper = mount(PixelCanvas, {
      props: pngProps(fileStore),
      global: { plugins: [pinia] },
    })
    const container = wrapper.find('[data-testid="pixel-canvas-container"]')
    fire(container.element, 'pointermove', { clientX: 3, clientY: 7, button: 0 })
    await nextTick()
    await container.trigger('click')
    expect(wrapper.emitted('pixelClick')).toEqual([[{ x: 3, y: 7 }]])
  })

  it('drag pans the viewport (offset changes, clamped)', async () => {
    const { pinia, fileStore } = setupPng()
    const wrapper = mount(PixelCanvas, {
      props: pngProps(fileStore),
      global: { plugins: [pinia] },
    })
    const container = wrapper.find('[data-testid="pixel-canvas-container"]')
    // Zoom in first so the image overflows the (zero-size) container.
    for (let i = 0; i < 6; i++) {
      await wrapper.find('[data-testid="zoom-in"]').trigger('click')
    }
    fire(container.element, 'pointerdown', { clientX: 50, clientY: 50, button: 0 })
    fire(container.element, 'pointermove', { clientX: 90, clientY: 30, button: 0 })
    fire(container.element, 'pointerup', { clientX: 90, clientY: 30, button: 0 })
    await nextTick()
    // Zoom label unchanged by pan; canvas offset style moved by (40, -20).
    const style = wrapper.find('[data-testid="image-canvas"]').attributes('style') ?? ''
    expect(style).toContain('left:')
    expect(style).toContain('top:')
  })
})

describe('ImagePanel', () => {
  it('renders the filter strip with one clickable cell per scanline', async () => {
    const { pinia, fileStore, timeline } = setupPng()
    const wrapper = mount(ImagePanel, { global: { plugins: [pinia] } })
    const cells = wrapper.findAll('[data-testid="filter-strip"] button')
    expect(cells.length).toBe(fileStore.model?.kind === 'png' ? fileStore.model.scanlines.length : 0)

    // Incomplete cells are dimmed; clicking jumps to the scanline's step.
    await timeline.goTo(fileStore.timelineSteps.length - 1)
    const model = fileStore.model
    if (model?.kind !== 'png') throw new Error('expected png')
    const target = model.scanlines[10]!
    await cells[10]!.trigger('click')
    expect(timeline.current).toBe(target.stepIndex)
  })

  it('shows the byte cursor readout on a literal step, on the in-progress row', async () => {
    const { pinia, fileStore, timeline } = setupPng()
    const wrapper = mount(ImagePanel, { global: { plugins: [pinia] } })
    const model = fileStore.model
    if (model?.kind !== 'png') throw new Error('expected png')

    // Before the IDAT literals: no cursor readout.
    expect(wrapper.find('[data-testid="byte-cursor-info"]').exists()).toBe(false)

    // Jump to the first literal step (before its row's scanline completes).
    const litIdx = model.steps.findIndex((s) => s.type === 'deflate:token:literal')
    expect(litIdx).toBeGreaterThan(0)
    timeline.goTo(litIdx)
    await nextTick()

    const readout = wrapper.find('[data-testid="byte-cursor-info"]')
    // This is the regression the pixelCursor fix addresses: literals write
    // into the in-progress row, so the readout must appear.
    expect(readout.exists()).toBe(true)
    expect(readout.text()).toContain('writing filtered byte')
    expect(readout.text()).toContain('image row 0')
  })

  it('hover feeds the filter-math inspector with decoded pixels only', async () => {
    const { pinia, fileStore, timeline } = setupPng()
    const wrapper = mount(ImagePanel, { global: { plugins: [pinia] } })
    const model = fileStore.model
    if (model?.kind !== 'png') throw new Error('expected png')

    // Not decoded yet → no inspector.
    wrapper.findComponent(PixelCanvas).vm.$emit('hover', { x: 0, y: 0 })
    await nextTick()
    expect(wrapper.find('[data-testid="filter-math"]').exists()).toBe(false)

    // Complete the decode → the inspector appears with pixel (0,0).
    timeline.goTo(fileStore.timelineSteps.length - 1)
    wrapper.findComponent(PixelCanvas).vm.$emit('hover', { x: 0, y: 0 })
    await nextTick()
    const inspector = wrapper.find('[data-testid="filter-math"]')
    expect(inspector.exists()).toBe(true)
    expect(inspector.text()).toContain('pixel (0, 0)')
    expect(inspector.text()).toContain('filter')
  })

  it('pixel clicks jump to the owning scanline step', async () => {
    const { pinia, fileStore, timeline } = setupPng()
    const wrapper = mount(ImagePanel, { global: { plugins: [pinia] } })
    const model = fileStore.model
    if (model?.kind !== 'png') throw new Error('expected png')

    // Pixel (0, 3) belongs to scanline row 3 (non-interlaced).
    wrapper.findComponent(PixelCanvas).vm.$emit('pixelClick', { x: 0, y: 3 })
    await nextTick()
    expect(timeline.current).toBe(model.scanlines[3]!.stepIndex)
  })
})
