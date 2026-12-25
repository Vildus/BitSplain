/**
 * ZoomableCanvas hover tracking: the image moves under the cursor on
 * wheel zoom and drag pan, so the canvas must re-emit the image
 * coordinate under the (stationary) pointer. Without this the
 * consumer's hover outline keeps the pre-zoom macroblock — the VP8
 * Motion tab's stuck white highlight.
 */
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'

import ZoomableCanvas from '@/components/ZoomableCanvas.vue'

function setup() {
  return mount(ZoomableCanvas, {
    props: {
      imageWidth: 100,
      imageHeight: 100,
      paint: () => {},
      paintMinimap: () => {},
    },
  })
}

describe('ZoomableCanvas hover re-hit-testing', () => {
  it('re-emits the image coordinate after a wheel zoom under a stationary cursor', async () => {
    const wrapper = setup()
    const canvas = wrapper.find('canvas')
    canvas.element.dispatchEvent(new MouseEvent('pointerenter', { clientX: 50, clientY: 50 }))
    const before = wrapper.emitted('imageHover')!.length
    canvas.element.dispatchEvent(new WheelEvent('wheel', { clientX: 50, clientY: 50, deltaY: -1 }))
    const events = wrapper.emitted('imageHover')!
    // A wheel under a stationary cursor must re-emit — the consumer
    // re-hit-tests the MB now under the pointer (in a browser the
    // image coordinate changes; jsdom's zero-size rect makes the
    // exact value meaningless, so assert the re-emission itself).
    expect(events.length).toBeGreaterThan(before)
  })

  it('keeps emitting hover through a drag pan', async () => {
    const wrapper = setup()
    const canvas = wrapper.find('canvas')
    canvas.element.dispatchEvent(new MouseEvent('pointerdown', { button: 0, clientX: 40, clientY: 40 }))
    const before = wrapper.emitted('imageHover')?.length ?? 0
    canvas.element.dispatchEvent(new MouseEvent('pointermove', { clientX: 55, clientY: 48 }))
    const events = wrapper.emitted('imageHover')!
    expect(events.length).toBeGreaterThan(before)
    canvas.element.dispatchEvent(new MouseEvent('pointerup', { clientX: 55, clientY: 48 }))
  })
})