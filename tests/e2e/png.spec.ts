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
    const initial = await sample(page, 32.5, 24.5)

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
    const painted = await sample(page, 32.5, 24.5)

    // The unpainted region is the dark "unknown" fill; painted is a real color.
    expect(painted).not.toEqual(initial)
    // The center pixel of the gradient image is a real RGBA value.
    expect(painted[3]).toBeGreaterThan(0)

    // The hover inspector shows filter math. (The image is centered in the
    // container at fit, so hover well inside it.)
    await page.getByTestId('image-canvas').hover({ position: { x: 100, y: 100 } })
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

    // The residual view works on interlaced files too (the pixel
    // groups land at their pass positions); the alpha view layers.
    await page.getByTestId('residual-toggle').click()
    await expect(page.getByTestId('png-view-caption')).toContainText('filtered stream')
    // The error view is the default, with its gain control; the raw
    // mode shows the actual encoded bytes.
    await expect(page.getByTestId('residual-gain')).toBeVisible()
    await page.getByTestId('residual-mode-raw').click()
    await expect(page.getByTestId('png-view-caption')).toContainText('actual encoded bytes')
    await page.getByTestId('alpha-toggle').click()
    await expect(page.getByTestId('png-view-caption')).toContainText('alpha channel')
    await expect(page.getByTestId('image-canvas')).toBeVisible()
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
    // Sample mid-cell (off the pixel grid lines, which are visible at fit zoom):
    // the top row is painted, the bottom row is still the dark checkerboard.
    const top = await sample(page, 32.5, 2.5)
    const bottom = await sample(page, 32.5, 46.5)
    const halfPainted = { top, bottom }
    // The top row shows the gradient image (r ≈ 129 at x=32), the bottom row
    // is still covered by the dark "not yet decoded" checkerboard (r ≈ 30).
    expect(halfPainted.top[0]).toBeGreaterThan(80)
    expect(halfPainted.bottom[0]).toBeLessThan(60)
  })

  /**
   * The canvas viewport transform (from the container's data attributes):
   * screen = offset + image × zoom. Lets tests sample exact image pixels.
   */
  async function canvasTransform(page: import('@playwright/test').Page) {
    return page.evaluate(() => {
      const el = document.querySelector('[data-testid="pixel-canvas-container"]') as HTMLElement
      return {
        zoom: parseFloat(el.dataset.zoom!),
        offsetX: parseFloat(el.dataset.offsetX!),
        offsetY: parseFloat(el.dataset.offsetY!),
      }
    })
  }

  /**
   * Sample the canvas at a (possibly fractional) image coordinate. Pass
   * x+0.5/y+0.5 for a pixel's center, or an exact integer to hit a boundary
   * (grid line, amber scanline glow).
   */
  function sample(page: import('@playwright/test').Page, x: number, y: number) {
    return page.evaluate(
      ({ x, y }) => {
        const el = document.querySelector('[data-testid="pixel-canvas-container"]') as HTMLElement
        const zoom = parseFloat(el.dataset.zoom!)
        const offsetX = parseFloat(el.dataset.offsetX!)
        const offsetY = parseFloat(el.dataset.offsetY!)
        const canvas = document.querySelector('[data-testid="image-canvas"]') as HTMLCanvasElement
        const ctx = canvas.getContext('2d')!
        const sx = Math.round(offsetX + x * zoom)
        const sy = Math.round(offsetY + y * zoom)
        return [...ctx.getImageData(sx, sy, 1, 1).data]
      },
      { x, y },
    )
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

    const transform = await canvasTransform(page)
    expect(transform.zoom).toBeGreaterThan(6) // grid threshold

    // The grid line at the pixel-5/6 boundary is tinted slate; the center of
    // pixel 6 is the pure image color — they must differ noticeably.
    const line = await sample(page, 6, 5.5)
    const center = await sample(page, 6.5, 5.5)
    const dr = Math.abs(line[0]! - center[0]!)
    const dg = Math.abs(line[1]! - center[1]!)
    const db = Math.abs(line[2]! - center[2]!)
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

    // The amber stroke straddles the row boundary; sample the strip around it
    // and require an amber pixel somewhere (the exact covered pixel depends
    // on where the boundary falls between device pixels).
    const t = await canvasTransform(page)
    const glowStrip = await page.evaluate(
      ({ t }) => {
        const canvas = document.querySelector('[data-testid="image-canvas"]') as HTMLCanvasElement
        const ctx = canvas.getContext('2d')!
        const x = Math.round(t.offsetX + 32.5 * t.zoom)
        const yb = Math.round(t.offsetY + 24 * t.zoom)
        const strip: number[][] = []
        for (let y = yb - 2; y <= yb + 2; y++) {
          strip.push([...ctx.getImageData(x, y, 1, 1).data])
        }
        return strip
      },
      { t },
    )
    const other = await sample(page, 32.5, 10.5)
    const isAmber = (p: number[]) => p[0]! > 140 && p[1]! > 90 && p[2]! < 140
    // The boundary of the just-completed row glows amber #fbbf24.
    expect(glowStrip.some((row) => isAmber(row))).toBe(true)
    // An earlier row is pure image content, not amber.
    expect(isAmber(other)).toBe(false)
  })

  test('the decode highlight covers the pixels being written', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-png-photo').click()
    await page.getByTestId('tab-image').click()

    // The first literal writes the filter byte of row 0 — no pixels yet.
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
    await expect(readout).toContainText('filter byte')
    await expect(readout).toContainText('image row 0')

    // A literal writing a data byte lights exactly its pixel: the same
    // canvas pixel changes color between "no highlight" and the step.
    const target = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      // RGBA, 64 px wide: pixel = floor((byteInRow - 1) / 4) of the row.
      const lit = timeline.steps.find(
        (s: any) => s.type === 'deflate:token:literal' && s.outputStart >= 5,
      )
      return { index: timeline.steps.indexOf(lit), pixel: Math.floor((lit.outputStart - 1) / 4) }
    })
    const unlit = await sample(page, target.pixel + 0.5, 0.5)
    await page.evaluate((index: number) => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      pinia._s.get('timeline').goTo(index)
    }, target.index)
    await page.waitForTimeout(200)
    const litColor = await sample(page, target.pixel + 0.5, 0.5)
    await expect(readout).toContainText('pixels x ')
    expect(litColor).not.toEqual(unlit)
    // The sky-blue highlight is blue-dominant over the dark checkerboard.
    expect(litColor[2]).toBeGreaterThan(litColor[0])

    // A long match lights a strip of pixels — and nothing beyond it.
    const strip = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const file = pinia._s.get('file')
      const match = timeline.steps.find(
        (s: any) => s.type === 'deflate:token:match' && s.length >= 24,
      )
      const index = timeline.steps.indexOf(match)
      // Which row and pixels does it cover? (RGBA, rows of 257 bytes.)
      const rowLength = 1 + file.model.info.width * 4
      const row = Math.floor(match.outputStart / rowLength)
      const byteInRow = match.outputStart - row * rowLength
      const x0 = Math.floor((byteInRow - 1) / 4)
      const x1 = x0 + Math.floor(match.length / 4) // last covered pixel (approx)
      return { index, row, x0, x1 }
    })
    const beforeIn = await sample(page, strip.x0 + 0.5 + 2, strip.row + 0.5) // inside the strip
    const beforeOut = await sample(page, strip.x1 + 3.5, strip.row + 0.5) // beyond it
    await page.evaluate((index: number) => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      pinia._s.get('timeline').goTo(index)
    }, strip.index)
    await page.waitForTimeout(200)
    await expect(readout).toContainText('filtered bytes')
    const afterIn = await sample(page, strip.x0 + 0.5 + 2, strip.row + 0.5)
    const afterOut = await sample(page, strip.x1 + 3.5, strip.row + 0.5)
    expect(afterIn).not.toEqual(beforeIn) // inside the strip: highlighted
    expect(afterOut).toEqual(beforeOut) // beyond the strip: untouched
  })

  test('clicking a pixel jumps to its scanline step', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-png-photo').click()
    await page.getByTestId('tab-image').click()

    const t = await canvasTransform(page)
    const canvas = page.getByTestId('image-canvas')
    const box = await canvas.boundingBox()
    expect(box).not.toBeNull()
    // Click the center of image pixel (10, 10) — screen = offset + image × zoom.
    await page.mouse.click(
      box!.x + t.offsetX + 10 * t.zoom + t.zoom / 2,
      box!.y + t.offsetY + 10 * t.zoom + t.zoom / 2,
    )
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

  test('zoomed out with margins: overlays stay on the image (scale regression)', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-png-photo').click()
    await page.getByTestId('tab-image').click()

    // Amber line on image row 24 (25 scanlines completed).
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

    // Zoom out until the image is smaller than the container (margins).
    for (let i = 0; i < 12; i++) {
      await page.getByTestId('zoom-out').click()
    }
    await page.waitForTimeout(200)
    const t = await canvasTransform(page)
    expect(t.zoom).toBeLessThan(1) // margins around the image now
    const imageRight = t.offsetX + 64 * t.zoom

    // The amber highlight must not overflow the image: just past the right
    // edge (on the amber row's boundary) there is no amber. Before the fix
    // the stroke was drawn at width × 1 and bled past the image.
    const amberY = t.offsetY + 24 * t.zoom
    const s = await page.evaluate(
      ({ x, y }) => {
        const canvas = document.querySelector('[data-testid="image-canvas"]') as HTMLCanvasElement
        const ctx = canvas.getContext('2d')!
        return {
          outside: [...ctx.getImageData(Math.round(x) + 4, Math.round(y), 1, 1).data],
          edge: [...ctx.getImageData(Math.round(x) - 2, Math.round(y), 1, 1).data],
        }
      },
      { x: imageRight, y: amberY },
    )
    const isAmber = (p: number[]) => p[0]! > 140 && p[1]! > 90 && p[2]! < 140
    expect(isAmber(s.outside)).toBe(false) // beyond the image: plain background
    expect(isAmber(s.edge)).toBe(true) // at the image edge: the amber line

    // Hover: the outline sits on the pixel under the cursor, not offset
    // from it. Park the mouse over image pixel (10, 10).
    const container = await page.getByTestId('pixel-canvas-container').boundingBox()
    await page.mouse.move(
      container!.x + t.offsetX + 10 * t.zoom + t.zoom / 2,
      container!.y + t.offsetY + 10 * t.zoom + t.zoom / 2,
    )
    await page.waitForTimeout(200)
    await expect(page.getByTestId('filter-math')).toContainText('pixel (10, 10)')
    // The hover outline (sky blue) is drawn around that pixel's position:
    // its left boundary is at offset + 10 × zoom — the sample there is
    // blue-dominant. (Before the fix it was drawn at 10 × 1, off the pixel.)
    const outline = await sample(page, 10, 10.5)
    expect(outline[2]).toBeGreaterThan(outline[0])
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

    // Fit restores the whole-image view: back to fit zoom (≈×8) with the
    // image centered — offsets non-negative (image fully inside the view).
    await page.getByTestId('zoom-fit').click()
    await page.waitForTimeout(200)
    const fittedTransform = await canvasTransform(page)
    expect(fittedTransform.zoom).toBeLessThan(10) // was ~×14.5 while zoomed in
    expect(fittedTransform.offsetX).toBeGreaterThanOrEqual(-1)
    expect(fittedTransform.offsetY).toBeGreaterThanOrEqual(-1)
  })
})
