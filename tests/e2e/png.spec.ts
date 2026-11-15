import { expect, test } from '@playwright/test'

test.describe('PNG images', () => {
  test('loads the photo sample and paints the image progressively', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-png-photo').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-photo.png')

    // The sidebar shows chunks and deflate blocks.
    await expect(page.getByTestId('png-sidebar')).toContainText('IHDR')
    await expect(page.getByTestId('png-sidebar')).toContainText('IDAT')
    await expect(page.getByTestId('png-sidebar')).toContainText('deflate blocks')

    // The Image tab renders a canvas and the filter strip.
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('image-canvas')).toBeVisible()
    await expect(page.getByTestId('filter-strip')).toBeVisible()

    // At step 0 nothing is painted; after walking onto scanline steps, rows appear.
    const initial = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="image-canvas"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      // Sample the center pixel before any scanline.
      const data = ctx.getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data
      return [...data]
    })

    // Jump to the last scanline step: the full image is painted.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const last = timeline.steps.map((s: any) => s.type).lastIndexOf('png:scanline')
      timeline.goTo(last)
    })
    // Let the repaint animation frame run.
    await page.waitForTimeout(200)
    const painted = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="image-canvas"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const data = ctx.getImageData(canvas.width >> 1, canvas.height >> 1, 1, 1).data
      return [...data]
    })

    // The unpainted region is the dark "unknown" fill; painted is a real color.
    expect(painted).not.toEqual(initial)
    // The center pixel of the gradient image is a real RGBA value.
    expect(painted[3]).toBeGreaterThan(0)

    // The hover inspector shows filter math.
    await page.getByTestId('image-canvas').hover({ position: { x: 30, y: 20 } })
    await expect(page.getByTestId('filter-math')).toContainText('filter')
    await expect(page.getByTestId('filter-math')).toContainText('Recon')
  })

  test('the palette sample shows PLTE swatches and tRNS', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-png-palette').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    await page.getByTestId('tab-overview').click()
    await expect(page.getByTestId('overview-panel')).toContainText('Palette (PLTE)')
    // Palette swatches render.
    const swatches = await page.locator('[data-testid="overview-panel"] span[style*="background-color"]').count()
    expect(swatches).toBeGreaterThan(0)

    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('image-canvas')).toBeVisible()
  })

  test('the interlaced sample shows the Adam7 pass map', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-png-interlaced').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('image-canvas')).toBeVisible()
    await expect(page.getByTestId('pass-map')).toBeVisible()
    await expect(page.getByTestId('image-panel')).toContainText('Adam7')
  })

  test('the Blocks & Codes tab shows the deflate block and follows clicks', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-png-photo').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // Before the fix this showed "No block selected" forever.
    await page.getByTestId('tab-blocks').click()
    await expect(page.getByTestId('block-detail')).toContainText('Block #0')

    // Clicking the sidebar block jumps the timeline into the stream.
    await page.getByTestId('block-0-0').click()
    await expect(page.getByTestId('step-description')).toContainText('Block #0:')

    // The Output tab renders the filtered stream with a PNG caption.
    await page.getByTestId('tab-output').click()
    await expect(page.getByTestId('output-view')).toBeVisible()
    const chars = await page.locator('[data-testid="output-view"] [data-testid^="output-row-"]').count()
    expect(chars).toBeGreaterThan(0)
    await expect(page.getByTestId('output-panel')).toContainText('filtered scanline stream')
  })

  test('chunks highlight and jump from the sidebar', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-png-photo').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // At step 0 the IHDR chunk (step 1) is not yet current; walk onto it.
    await page.getByTestId('next-step').click()
    const ringed = await page
      .locator('[data-testid="png-sidebar"] [data-testid^="png-chunk-"].ring-1')
      .count()
    expect(ringed).toBeGreaterThanOrEqual(1)

    // Clicking a chunk jumps the timeline to its step.
    await page.getByTestId('png-chunk-2').click() // IDAT
    await expect(page.getByTestId('step-description')).toContainText('IDAT')

    // Chunk steps carry the PNG CHUNK badge, not ZSTD CONTAINER.
    await expect(page.getByTestId('step-inspector')).toContainText('png chunk')
  })

  test('walking the timeline paints scanlines one by one', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-png-photo').click()
    await page.getByTestId('tab-image').click()

    const progress = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      return {
        scanlineCount: timeline.steps.filter((s: any) => s.type === 'png:scanline').length,
      }
    })
    expect(progress.scanlineCount).toBe(48) // 48 rows

    // Halfway through the scanlines, roughly half the image is painted.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const scanlineSteps = timeline.steps
        .map((s: any, i: any) => ({ type: s.type, i }))
        .filter((s: any) => s.type === 'png:scanline')
      timeline.goTo(scanlineSteps[24].i)
    })
    // Let the repaint animation frame run.
    await page.waitForTimeout(200)
    // Sample mid-cell (off the pixel grid lines, which are visible at fit zoom).
    const scale = await canvasScale(page)
    const halfPainted = await page.evaluate(
      ({ zoom }) => {
        const canvas = document.querySelector('[data-testid="image-canvas"]') as HTMLCanvasElement
        const ctx = canvas.getContext('2d')!
        const x = Math.round(32 * zoom + zoom / 2)
        const top = ctx.getImageData(x, Math.round(2 * zoom + zoom / 2), 1, 1).data
        const bottom = ctx.getImageData(x, Math.round(46 * zoom + zoom / 2), 1, 1).data
        return { top: [...top], bottom: [...bottom] }
      },
      { zoom: scale.zoom },
    )
    // The top row shows the gradient image (r ≈ 129 at x=32), the bottom row
    // is still covered by the dark "not yet decoded" checkerboard (r ≈ 30).
    expect(halfPainted.top[0]).toBeGreaterThan(80)
    expect(halfPainted.bottom[0]).toBeLessThan(60)
  })

  /** Read the canvas' exact scale (CSS px per image px) and image size. */
  async function canvasScale(page: import('@playwright/test').Page) {
    return page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="image-canvas"]') as HTMLCanvasElement
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const file = pinia._s.get('file')
      const width = file.model.info.width as number
      const height = file.model.info.height as number
      const dpr = window.devicePixelRatio || 1
      return { zoom: canvas.width / (dpr * width), width, height, dpr }
    })
  }

  test('wheel zooms to the cursor and the pixel grid appears', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-png-photo').click()
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('image-canvas')).toBeVisible()

    // Anchor at 1:1, then wheel up 9 notches → ×1.25⁹ ≈ ×7.5.
    await page.getByTestId('zoom-100').click()
    const container = page.getByTestId('pixel-canvas-container')
    const box = await container.boundingBox()
    expect(box).not.toBeNull()
    // The wheel zooms around the cursor — park it mid-container first.
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2)
    for (let i = 0; i < 9; i++) {
      await page.mouse.wheel(0, -100)
    }
    await page.waitForTimeout(200)
    await expect(page.getByTestId('zoom-label')).toHaveText('×7.5')

    const { zoom } = await canvasScale(page)
    expect(zoom).toBeGreaterThan(6) // grid threshold

    // The grid line at the pixel-5/6 boundary is tinted slate; the center of
    // pixel 6 is the pure image color — they must differ noticeably.
    const colors = await page.evaluate((zoom: number) => {
      const canvas = document.querySelector('[data-testid="image-canvas"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const lineX = Math.round(6 * zoom) // the 1px boundary line's pixel
      const centerX = Math.round(6 * zoom + zoom / 2)
      const y = Math.round(5 * zoom + zoom / 2)
      return {
        line: [...ctx.getImageData(lineX, y, 1, 1).data],
        center: [...ctx.getImageData(centerX, y, 1, 1).data],
      }
    }, zoom)
    const dr = Math.abs(colors.line[0]! - colors.center[0]!)
    const dg = Math.abs(colors.line[1]! - colors.center[1]!)
    const db = Math.abs(colors.line[2]! - colors.center[2]!)
    expect(Math.max(dr, dg, db)).toBeGreaterThan(8)
  })

  test('the amber current-scanline highlight follows the timeline', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-png-photo').click()
    await page.getByTestId('tab-image').click()

    // Jump to scanline #24 (25 rows completed → glow on image row 24).
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const scanlineSteps = timeline.steps
        .map((s: any, i: any) => ({ type: s.type, i }))
        .filter((s: any) => s.type === 'png:scanline')
      timeline.goTo(scanlineSteps[24].i)
    })
    await page.waitForTimeout(200)

    const { zoom } = await canvasScale(page)
    const glow = await page.evaluate((zoom: number) => {
      const canvas = document.querySelector('[data-testid="image-canvas"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const x = Math.round(32 * zoom + zoom / 2) // mid-cell: off the grid lines
      const at = (row: number) => [...ctx.getImageData(x, Math.round(row * zoom), 1, 1).data]
      return { glowing: at(24), other: at(10) }
    }, zoom)
    const isAmber = (p: number[]) => p[0]! > 140 && p[1]! > 90 && p[2]! < 140
    // The boundary of the just-completed row glows amber #fbbf24.
    expect(isAmber(glow.glowing)).toBe(true)
    // An earlier row is pure image content, not amber.
    expect(isAmber(glow.other)).toBe(false)
  })

  test('the byte cursor sweeps the in-progress row on literal steps', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-png-photo').click()
    await page.getByTestId('tab-image').click()

    // The first literal writes filtered byte 0 of row 0 (the filter byte).
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: any) => s.type === 'deflate:token:literal'))
    })
    await page.waitForTimeout(200)
    const readout = page.getByTestId('byte-cursor-info')
    await expect(readout).toContainText('writing filtered byte 1/')
    await expect(readout).toContainText('image row 0')

    // The cursor itself is a sky-blue sliver at the row's start.
    const { zoom } = await canvasScale(page)
    const cursorColor = await page.evaluate((zoom: number) => {
      const canvas = document.querySelector('[data-testid="image-canvas"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      return [...ctx.getImageData(1, Math.round(zoom / 2), 1, 1).data]
    }, zoom)
    expect(cursorColor[2]).toBeGreaterThan(160) // sky blue dominant
    expect(cursorColor[0]).toBeLessThan(140)

    // A literal further in the stream moves the readout to a later row.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const file = pinia._s.get('file')
      const scanline = file.model.scanlines[10]
      const index = timeline.steps.findIndex(
        (s: any) =>
          s.type === 'deflate:token:literal' &&
          s.outputStart >= scanline.filteredStart &&
          s.outputStart < scanline.filteredEnd,
      )
      timeline.goTo(index)
    })
    await page.waitForTimeout(200)
    await expect(page.getByTestId('byte-cursor-info')).toContainText('image row 10')
  })

  test('clicking a pixel jumps to its scanline step', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-png-photo').click()
    await page.getByTestId('tab-image').click()

    const { zoom } = await canvasScale(page)
    const canvas = page.getByTestId('image-canvas')
    const box = await canvas.boundingBox()
    expect(box).not.toBeNull()
    // Click the center of image pixel (10, 10).
    await page.mouse.click(box!.x + 10 * zoom + zoom / 2, box!.y + 10 * zoom + zoom / 2)
    await page.waitForTimeout(100)

    const jumped = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const file = pinia._s.get('file')
      return { current: timeline.current, expected: file.model.scanlines[10].stepIndex }
    })
    expect(jumped.current).toBe(jumped.expected)
  })

  test('the minimap tracks pan, and fit restores the overview', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-png-photo').click()
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('minimap-canvas')).toBeVisible()

    // Zoom in enough that the image overflows the container, then pan.
    await page.getByTestId('zoom-100').click()
    for (let i = 0; i < 12; i++) {
      await page.getByTestId('zoom-in').click()
    }
    const canvas = page.getByTestId('image-canvas')
    const box = await canvas.boundingBox()
    expect(box).not.toBeNull()

    const minimapData = () =>
      page.evaluate(() => {
        const minimap = document.querySelector('[data-testid="minimap-canvas"]') as HTMLCanvasElement
        const ctx = minimap.getContext('2d')!
        return [...ctx.getImageData(0, 0, minimap.width, minimap.height).data].join(',')
      })

    const before = await minimapData()
    // Drag the image (pan) — the viewport rect in the minimap moves. The drag
    // happens over the container (the canvas may extend past the viewport).
    const containerBox = await page.getByTestId('pixel-canvas-container').boundingBox()
    await page.mouse.move(containerBox!.x + 200, containerBox!.y + 150)
    await page.mouse.down()
    await page.mouse.move(containerBox!.x + 80, containerBox!.y + 60, { steps: 4 })
    await page.mouse.up()
    await page.waitForTimeout(200)
    const after = await minimapData()
    expect(after).not.toBe(before)

    // Fit restores the whole-image view (canvas fills the container again).
    await page.getByTestId('zoom-fit').click()
    await page.waitForTimeout(200)
    const fitted = await canvas.boundingBox()
    expect(fitted!.width).toBeGreaterThan(400)
    const containerBox2 = await page.getByTestId('pixel-canvas-container').boundingBox()
    expect(fitted!.width).toBeLessThanOrEqual(containerBox2!.width + 1)
  })
})
