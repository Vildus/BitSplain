import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import ImagePanel from '@/components/panels/ImagePanel.vue'
import PixelCanvas from '@/components/PixelCanvas.vue'
import { getSampleBytes } from '../helpers/sample-bytes'
import { useFileStore } from '@/stores/file-store'
import { channelsPerPixel } from '@/lib/png/pixels'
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
    byteRange: null,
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
    // The image moved with the drag: the viewport offset changed from the
    // pre-pan value (the canvas itself is viewport-sized and static).
    const offsetX = parseFloat(container.attributes('data-offset-x')!)
    expect(offsetX).not.toBe(0)
    expect(wrapper.find('[data-testid="image-canvas"]').attributes('style')).toContain('cursor:')
  })
})

describe('PixelCanvas paint performance (op-count regression)', () => {
  /**
   * The canvas used to paint per-pixel: one fillRect per image pixel per
   * repaint (65k+ per frame at 256×256, 2M at fullHD — the "2 fps" bug).
   * The layered architecture must keep a repaint at O(1) canvas operations:
   * one drawImage blit (+ one for the minimap), one putImageData per compose.
   * This test fails if anyone reintroduces per-pixel painting.
   */
  it('a repaint performs O(1) canvas ops regardless of image size', async () => {
    const size = 256
    const total = size * size
    const pixels = new Uint8Array(total * 4)
    for (let i = 0; i < total; i++) {
      pixels[i * 4] = (i % 256)!
      pixels[i * 4 + 1] = 90
      pixels[i * 4 + 2] = 200
      pixels[i * 4 + 3] = 255
    }
    const rowBytes = size * 4 + 1
    const scanlines = Array.from({ length: size }, (_, row) => ({
      pass: 0,
      rowIndex: row,
      filteredStart: row * rowBytes,
      filteredEnd: (row + 1) * rowBytes,
      stepIndex: 100 + row,
      filterType: 1,
    }))

    // Mock 2D context (jsdom has none) that counts the expensive ops.
    const calls = { fillRect: 0, drawImage: 0, putImageData: 0, clearRect: 0, stroke: 0 }
    let composeData: Uint8ClampedArray | null = null
    const mockCtx = {
      setTransform: () => {},
      clearRect: () => {
        calls.clearRect++
      },
      drawImage: () => {
        calls.drawImage++
      },
      putImageData: () => {
        calls.putImageData++
      },
      fillRect: () => {
        calls.fillRect++
      },
      strokeRect: () => {},
      beginPath: () => {},
      moveTo: () => {},
      lineTo: () => {},
      stroke: () => {
        calls.stroke++
      },
      createImageData: (w: number, h: number) => {
        composeData = new Uint8ClampedArray(w * h * 4)
        return { width: w, height: h, data: composeData }
      },
      imageSmoothingEnabled: true,
    }
    const origGetContext = HTMLCanvasElement.prototype.getContext
    const mockContext = mockCtx as unknown as CanvasRenderingContext2D
    HTMLCanvasElement.prototype.getContext = (() =>
      mockContext) as unknown as typeof HTMLCanvasElement.prototype.getContext

    // Deterministic rAF: collect callbacks, flush manually.
    const rafQueue: FrameRequestCallback[] = []
    const origRaf = window.requestAnimationFrame.bind(window)
    window.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      rafQueue.push(cb)
      return rafQueue.length
    }) as typeof window.requestAnimationFrame
    const flushFrames = () => {
      const queue = [...rafQueue]
      rafQueue.length = 0
      for (const cb of queue) cb(performance.now())
    }

    try {
      const { pinia } = setupPng()
      const wrapper = mount(PixelCanvas, {
        props: { pixels, info: { width: size, height: size, bitDepth: 8, colorType: 6, interlaced: false }, scanlines, completedCount: 0, byteRange: null },
        global: { plugins: [pinia] },
      })
      flushFrames() // initial paint: full compose
      const afterFirst = { ...calls }
      expect(afterFirst.fillRect).toBe(0) // the old code: 65,536 fillRects
      expect(afterFirst.putImageData).toBe(1)

      // Scrub forward 128 scanlines — incremental compose, O(1) per repaint.
      await wrapper.setProps({ completedCount: 128 })
      flushFrames()
      expect(calls.fillRect).toBe(0)
      expect(calls.putImageData).toBe(2) // +1 dirty-rect upload
      expect(calls.drawImage).toBeLessThanOrEqual(4) // main canvas + minimap per paint

      // Another forward step: still one dirty-rect putImageData.
      await wrapper.setProps({ completedCount: 129 })
      flushFrames()
      expect(calls.fillRect).toBe(0)
      expect(calls.putImageData).toBe(3)

      // Scrub backwards — one full recompose, still no per-pixel ops.
      await wrapper.setProps({ completedCount: 3 })
      flushFrames()
      expect(calls.fillRect).toBe(0)
      expect(calls.putImageData).toBe(4)

      // Compose correctness: row 0 decoded from pixels, row 255 still checkerboard.
      expect(composeData).not.toBeNull()
      const data = composeData!
      expect(data[0]).toBe(0) // pixel 0: r = 0 % 256
      expect(data[1]).toBe(90)
      expect(data[2]).toBe(200)
      const undecoded = (255 * size + 255) * 4
      expect(data[undecoded]).toBe(15) // checkerboard #0f172a (x+y even)
      expect(data[undecoded + 2]).toBe(42)
    } finally {
      HTMLCanvasElement.prototype.getContext = origGetContext
      window.requestAnimationFrame = origRaf
    }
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

  it('shows the decode-highlight readout on literal steps, on the in-progress row', async () => {
    const { pinia, fileStore, timeline } = setupPng()
    const wrapper = mount(ImagePanel, { global: { plugins: [pinia] } })
    const model = fileStore.model
    if (model?.kind !== 'png') throw new Error('expected png')

    // Before the IDAT literals: no readout.
    expect(wrapper.find('[data-testid="byte-cursor-info"]').exists()).toBe(false)

    // Jump to the first literal step (before its row's scanline completes):
    // it writes the row's filter byte — no pixels yet, but the readout shows.
    const litIdx = model.steps.findIndex((s) => s.type === 'deflate:token:literal')
    expect(litIdx).toBeGreaterThan(0)
    timeline.goTo(litIdx)
    await nextTick()

    const readout = wrapper.find('[data-testid="byte-cursor-info"]')
    expect(readout.exists()).toBe(true)
    expect(readout.text()).toContain('filter byte')
    expect(readout.text()).toContain('image row 0')

    // A literal writing a data byte of a later row highlights that pixel.
    const target = model.scanlines[10]!
    const dataLit = model.steps.findIndex(
      (s) => s.type === 'deflate:token:literal' && s.outputStart > target.filteredStart,
    )
    timeline.goTo(dataLit)
    await nextTick()
    expect(wrapper.find('[data-testid="byte-cursor-info"]').text()).toContain('image row 10')
    expect(wrapper.find('[data-testid="byte-cursor-info"]').text()).toContain('pixels x')

    // A match step highlights a strip (multiple pixels).
    const matchIdx = model.steps.findIndex((s) => s.type === 'deflate:token:match' && s.length >= 8)
    expect(matchIdx).toBeGreaterThan(0)
    timeline.goTo(matchIdx)
    await nextTick()
    const matchText = wrapper.find('[data-testid="byte-cursor-info"]').text()
    expect(matchText).toMatch(/writing \d+ filtered bytes/)
    expect(matchText).toMatch(/pixels x \d+–\d+|strip across image rows/)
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

describe('ImagePanel residual and alpha views (PNG)', () => {
  it('renders the raw residual (the actual encoded bytes), fully opaque', async () => {
    const { pinia, fileStore } = setupPng()
    const model = fileStore.model
    if (model?.kind !== 'png') throw new Error('expected png')
    const wrapper = mount(ImagePanel, { global: { plugins: [pinia] } })
    await wrapper.find('[data-testid="residual-toggle"]').trigger('click')
    await wrapper.find('[data-testid="residual-mode-raw"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="png-view-caption"]').text()).toContain('filtered stream')
    const shown = wrapper.findComponent({ name: 'PixelCanvas' }).props('pixels') as Uint8Array
    expect(shown.length).toBe(model.pixels.length)
    // Every pixel opaque — the filtered alpha delta is not display alpha.
    for (let i = 3; i < shown.length; i += 4) expect(shown[i]).toBe(255)
    // The RGB channels pass through the filtered stream: pixel (0,0)
    // is the first data byte group of scanline 0 (RGBA, 8-bit).
    const s0 = model.scanlines[0]!
    const data = model.filtered.subarray(s0.filteredStart + 1, s0.filteredEnd)
    expect([shown[0], shown[1], shown[2]]).toEqual([data[0], data[1], data[2]])
  })

  it('renders the error view: deltas as a diverging amber/sky tint', async () => {
    const { pinia, fileStore } = setupPng()
    const model = fileStore.model
    if (model?.kind !== 'png') throw new Error('expected png')
    const wrapper = mount(ImagePanel, { global: { plugins: [pinia] } })
    await wrapper.find('[data-testid="residual-toggle"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="residual-mode-error"]').exists()).toBe(true)
    expect(wrapper.find('[data-testid="residual-gain"]').exists()).toBe(true)
    const shown = wrapper.findComponent({ name: 'PixelCanvas' }).props('pixels') as Uint8Array
    // Every pixel opaque, and some tint is present: at least one
    // amber-dominant (r > b) or sky-dominant (b > r) pixel — the photo
    // has both positive and negative deltas at a sane auto-gain.
    let amber = 0
    let sky = 0
    for (let i = 0; i < shown.length; i += 4) {
      expect(shown[i + 3]).toBe(255)
      if (shown[i]! > shown[i + 2]! + 16) amber++
      if (shown[i + 2]! > shown[i]! + 16) sky++
    }
    expect(amber).toBeGreaterThan(50)
    expect(sky).toBeGreaterThan(50)
    // The gain slider overrides the auto-gain (visible intensity
    // changes): slide to minimum, the tint dims.
    await wrapper.find('[data-testid="residual-gain"]').setValue(0)
    await nextTick()
    const dim = wrapper.findComponent({ name: 'PixelCanvas' }).props('pixels') as Uint8Array
    const lit = (arr: Uint8Array): number => {
      let n = 0
      for (let i = 0; i < arr.length; i += 4) {
        if (arr[i]! + arr[i + 1]! + arr[i + 2]! > 60) n++
      }
      return n
    }
    expect(lit(dim)).toBeLessThan(lit(shown))
  })

  it('always renders the view caption so switching views causes no CLS', async () => {
    const { pinia } = setupPng()
    const wrapper = mount(ImagePanel, { global: { plugins: [pinia] } })
    const caption = () => wrapper.find('[data-testid="png-view-caption"]')
    expect(caption().text()).toBe('the final image')

    await wrapper.find('[data-testid="prediction-toggle"]').trigger('click')
    await nextTick()
    expect(caption().text()).toContain('the predicted image')

    await wrapper.find('[data-testid="residual-toggle"]').trigger('click')
    await nextTick()
    expect(caption().text()).toContain('the filtered stream')

    await wrapper.find('[data-testid="alpha-toggle"]').trigger('click')
    await nextTick()
    expect(caption().text()).toBe('the filtered stream — the error view: amber = the prediction undershot, sky = overshot, black = right · the alpha channel')

    await wrapper.find('[data-testid="residual-toggle"]').trigger('click')
    await nextTick()
    expect(caption().text()).toBe('the final image · the alpha channel')

    await wrapper.find('[data-testid="alpha-toggle"]').trigger('click')
    await nextTick()
    expect(caption().text()).toBe('the final image')
  })

  it('renders the alpha view as grayscale of the alpha channel', async () => {
    const { pinia, fileStore } = setupPng()
    const model = fileStore.model
    if (model?.kind !== 'png') throw new Error('expected png')
    const wrapper = mount(ImagePanel, { global: { plugins: [pinia] } })
    await wrapper.find('[data-testid="alpha-toggle"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="png-view-caption"]').text()).toContain('alpha channel')
    const shown = wrapper.findComponent({ name: 'PixelCanvas' }).props('pixels') as Uint8Array
    for (let i = 0; i < shown.length; i += 4) {
      expect([shown[i], shown[i + 1], shown[i + 2]]).toEqual([
        model.pixels[i + 3]!,
        model.pixels[i + 3]!,
        model.pixels[i + 3]!,
      ])
      expect(shown[i + 3]).toBe(255)
    }
  })

  it('disables the residual toggle for sub-byte depths (no per-pixel view)', async () => {
    // A minimal 1-bit grayscale PNG, hand-built (the built-in samples
    // are all 8-bit; the corpus lives outside the component tests).
    const { deflateSync } = await import('node:zlib')
    // PNG's CRC-32 (the reflected IEEE polynomial).
    const crc32 = (buf: Buffer): number => {
      let c = ~0
      for (const b of buf) {
        c ^= b
        for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1
      }
      return ~c >>> 0
    }
    const chunk = (type: string, data: Buffer): Buffer => {
      const len = Buffer.alloc(4)
      len.writeUInt32BE(data.length)
      const crc = Buffer.alloc(4)
      crc.writeUInt32BE(crc32(Buffer.concat([Buffer.from(type, 'latin1'), data])))
      return Buffer.concat([len, Buffer.from(type, 'latin1'), data, crc])
    }
    const ihdr = Buffer.alloc(13)
    ihdr.writeUInt32BE(8, 0) // width: 8 pixels = 1 byte/row
    ihdr.writeUInt32BE(1, 4) // height
    ihdr[8] = 1 // bit depth
    ihdr[9] = 0 // grayscale
    const idat = deflateSync(Buffer.from([0b10101010])) // filter 0 + 8 pixels
    const png = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('IDAT', idat),
      chunk('IEND', Buffer.alloc(0)),
    ])
    const pinia = createPinia()
    setActivePinia(pinia)
    const fileStore = useFileStore()
    fileStore.loadBytes(new Uint8Array(png), 'tiny.png')
    const model = fileStore.model
    if (model?.kind !== 'png') throw new Error('expected png model')
    expect(model.info.bitDepth).toBe(1)
    const wrapper = mount(ImagePanel, { global: { plugins: [pinia] } })
    const toggle = wrapper.find('[data-testid="residual-toggle"]')
    expect((toggle.element as HTMLButtonElement).disabled).toBe(true)
  })

  it('the prediction view: final − residual per byte (the exact identity)', async () => {
    const { pinia, timeline } = setupPng('png-photo')
    const wrapper = mount(ImagePanel, { global: { plugins: [pinia] } })
    await nextTick()
    // Jump to the end so every scanline is reconstructed.
    timeline.goTo(timeline.steps.length - 1)
    await nextTick()
    await wrapper.find('[data-testid="prediction-toggle"]').trigger('click')
    await nextTick()
    // The PixelCanvas's pixels prop = the prediction buffer.
    const canvas = wrapper.findComponent({ name: 'PixelCanvas' })
    const pixels: Uint8Array = canvas.props('pixels')
    const m = useFileStore().model
    if (m?.kind !== 'png') throw new Error('expected png model')
    // The identity: prediction + residual === final per channel for
    // a sample of bytes (walkResidual's own definition — the
    // prediction is exactly what the filters predicted).
    let checked = 0
    const width = m.info.width
    for (const s of m.scanlines) {
      if (s.stepIndex > timeline.current) continue
      const data = m.filtered.subarray(s.filteredStart + 1, s.filteredEnd)
      const channels = channelsPerPixel(m.info.colorType)
      const rowPixels = Math.min(data.length / channels | 0, width)
      for (let i = 0; i < rowPixels && checked < 500; i += 7) {
        const o = (s.rowIndex * width + i) * 4
        for (let c = 0; c < 3; c++) {
          const residual = data[i * channels + c] ?? 0
          const signed = residual > 127 ? residual - 256 : residual
          const pred = pixels[o + c]!
          const final = m.pixels[o + c]!
          expect((pred + signed + 256) % 256, `byte ${o + c}`).toBe(final)
        }
        checked++
      }
    }
    expect(checked).toBeGreaterThan(0)
  })

  it('switching views keeps the zoom (the viewport-reset regression)', async () => {
    const { pinia, timeline } = setupPng('png-photo')
    const wrapper = mount(ImagePanel, { global: { plugins: [pinia] } })
    await nextTick()
    timeline.goTo(timeline.steps.length - 1)
    await nextTick()
    // Zoom in via the toolbar's + button, read the zoom label.
    await wrapper.find('[data-testid="zoom-in"]').trigger('click')
    await nextTick()
    const zoomed = wrapper.find('[data-testid="zoom-label"]').text()
    expect(zoomed).not.toBe('×1.0')
    // Toggle the residual view — the zoom must survive the buffer
    // change (it used to re-fit on every new pixels array).
    await wrapper.find('[data-testid="residual-toggle"]').trigger('click')
    await nextTick()
    expect(wrapper.find('[data-testid="zoom-label"]').text()).toBe(zoomed)
    // ...and the gain slider / raw-error mode (all buffer changes).
    await wrapper.find('[data-testid="residual-gain"]').setValue(20)
    await nextTick()
    expect(wrapper.find('[data-testid="zoom-label"]').text()).toBe(zoomed)
  })
})