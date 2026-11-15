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
    const halfPainted = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="image-canvas"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const top = ctx.getImageData(canvas.width >> 1, 2, 1, 1).data
      const bottom = ctx.getImageData(canvas.width >> 1, canvas.height - 2, 1, 1).data
      return { top: [...top], bottom: [...bottom] }
    })
    // The top row shows the gradient image (r ≈ 129 at x=32), the bottom row
    // is still covered by the dark "not yet decoded" fill (r ≈ 30).
    expect(halfPainted.top[0]).toBeGreaterThan(80)
    expect(halfPainted.bottom[0]).toBeLessThan(60)
  })
})
