import { expect, test } from '@playwright/test'

test.describe('WebP images', () => {
  test('loads the photo sample and paints the image progressively', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-webp-photo').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-photo.webp')

    // The sidebar shows chunks, transforms and code groups.
    await expect(page.getByTestId('webp-sidebar')).toContainText('VP8L')
    await expect(page.getByTestId('webp-sidebar')).toContainText('predictor')

    // The Image tab renders a canvas and the predictor strip.
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('image-canvas')).toBeVisible()
    await expect(page.getByTestId('predictor-strip')).toBeVisible()

    // At the start nothing is painted; jump to the last scanline step.
    const initial = await sample(page, 48, 36)
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const last = timeline.steps.map((s: any) => s.type).lastIndexOf('webp:scanline')
      timeline.goTo(last)
    })
    await page.waitForTimeout(200)
    const painted = await sample(page, 48, 36)
    expect(painted).not.toEqual(initial)
    expect(painted[3]).toBeGreaterThan(0)

    // The hover inspector shows the prediction math.
    await page.getByTestId('image-canvas').hover({ position: { x: 100, y: 100 } })
    await expect(page.getByTestId('predictor-math')).toContainText('RGBA')

    // The residual toggle swaps the pixel stream view.
    await page.getByTestId('residual-toggle').click()
    await expect(page.getByTestId('webp-image-panel')).toContainText('residual (pre-transform)')
  })

  test('the palette sample shows the palette and bundled residual', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-webp-palette').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    await expect(page.getByTestId('webp-sidebar')).toContainText('palette')

    // The Overview tab summarizes the format.
    await page.getByTestId('tab-overview').click()
    await expect(page.getByTestId('overview-panel')).toContainText('WebP lossless (VP8L)')

    // The Blocks & Codes tab shows the group's five tables.
    await page.getByTestId('tab-blocks').click()
    await expect(page.getByTestId('webp-block-detail')).toContainText('green + length + cache')
    await expect(page.getByTestId('huffman-table').first()).toBeVisible()
  })

  test('the bit stream tab annotates a copy step with code vs extra bits', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-webp-photo').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // Jump to the first pixel copy step.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const first = timeline.steps.findIndex((s: any) => s.type === 'webp:pixel:copy')
      timeline.goTo(first)
    })
    await page.getByTestId('tab-bitstream').click()
    await expect(page.getByTestId('bitstream-panel')).toBeVisible()
    await expect(page.getByTestId('bit-legend').first()).toContainText('distance')
  })

  test('a lossy WebP is rejected with a clear error', async ({ page }) => {
    // Hand-craft a RIFF/WEBP file with a VP8 (lossy) chunk.
    await page.route('**/samples/sample-photo.webp', (route) =>
      route.fulfill({
        body: (() => {
          const out = new Uint8Array(30)
          const ascii = (at: number, s: string) => {
            for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i)
          }
          ascii(0, 'RIFF')
          new DataView(out.buffer).setUint32(4, out.length - 8, true)
          ascii(8, 'WEBP')
          ascii(12, 'VP8 ')
          new DataView(out.buffer).setUint32(16, 2, true)
          return Buffer.from(out)
        })(),
      }),
    )
    await page.goto('/')
    await page.getByTestId('sample-webp-photo').click()
    // The format IS detected (RIFF/WEBP), so the workbench loads and the
    // decoder's error is surfaced in the overview.
    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('overview-panel')).toContainText('lossy')
  })
})

/** Read one pixel of the image canvas (the PNG spec's helper shape). */
async function sample(
  page: import('@playwright/test').Page,
  x: number,
  y: number,
): Promise<number[]> {
  return page.evaluate(([px, py]) => {
    const canvas = document.querySelector('[data-testid="image-canvas"]') as HTMLCanvasElement
    const ctx = canvas.getContext('2d')!
    // The canvas is container-sized; the image is drawn at fit scale —
    // reading anywhere within the painted area is fine for the
    // "did it paint" check, so use the raw canvas coordinate.
    const d = ctx.getImageData(
      Math.min(px, canvas.width - 1),
      Math.min(py, canvas.height - 1),
      1,
      1,
    ).data
    return [d[0]!, d[1]!, d[2]!, d[3]!]
  }, [x, y])
}
