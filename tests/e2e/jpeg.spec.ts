import { expect, test } from '@playwright/test'

test.describe('JPEG', () => {
  test('loads the photo sample with sidebar, image channels and DCT inspector', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-jpeg-photo').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-photo.jpg')

    // The sidebar shows the scan and structure summary.
    const sidebar = page.getByTestId('jpeg-sidebar')
    await expect(sidebar).toContainText('scan #0')
    await expect(sidebar).toContainText('4:2:0')
    await expect(sidebar).toContainText('DQT')

    // The Image tab paints and the channel buttons switch views.
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('jpeg-image-panel')).toBeVisible()
    await expect(page.getByTestId('jpeg-canvas')).toBeVisible()
    await page.waitForTimeout(300)
    const painted = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="jpeg-canvas"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let lit = 0
      for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) lit++
      return lit
    })
    expect(painted).toBeGreaterThan(96 * 72 * 0.9)

    // The Cb channel shows the half-resolution plane.
    await page.getByTestId('jpeg-channel-cb').click()
    await expect(page.getByTestId('jpeg-frame-readout')).toContainText('CB plane')
    await expect(page.getByTestId('jpeg-frame-readout')).toContainText('48×36')

    // Back to RGB.
    await page.getByTestId('jpeg-channel-rgb').click()

    // The DCT tab: DC map, click a block → coefficients + quant + zigzag.
    await page.getByTestId('tab-dct').click()
    await expect(page.getByTestId('dct-panel')).toBeVisible()
    const cells = page.getByTestId('dct-dc-map').locator('button')
    expect(await cells.count()).toBeGreaterThan(20)
    await cells.nth(5).click()
    await expect(page.getByTestId('dct-coefficients')).toBeVisible()
    await expect(page.getByTestId('dct-quant')).toBeVisible()
    await expect(page.getByTestId('dct-zigzag')).toBeVisible()
    await expect(page.getByTestId('dct-panel')).toContainText(/of 64 coefficients non-zero/)

    // Clicking the canvas jumps to a block's DC step.
    await page.getByTestId('tab-image').click()
    await page.getByTestId('jpeg-canvas').click({ position: { x: 20, y: 20 } })
    const current = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      return { type: timeline.steps[timeline.current]?.type, step: timeline.current }
    })
    expect(current.step).toBeGreaterThan(0)
  })

  test('the grayscale sample decodes one component', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-jpeg-gray').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('jpeg-sidebar')).toContainText('grayscale')
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('jpeg-frame-readout')).toContainText('grayscale')
  })

  test('the edges sample shows chroma subsampling artifacts', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-jpeg-edges').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('tab-image').click()
    // The Cb/Cr planes are half-size in 4:2:0.
    await page.getByTestId('jpeg-channel-cr').click()
    await expect(page.getByTestId('jpeg-frame-readout')).toContainText('40×30')
  })

  test('a corrupted JPEG surfaces its error', async ({ page }) => {
    // Take: take the valid sample, flip a marker byte, upload.
    // Take the valid sample (node side), flip a marker byte, upload.
    const { getSampleBytes } = await import('@/samples')
    const sampleBytes = Array.from(getSampleBytes('jpeg-photo')!)
    // Corrupt the SOF marker (should be FFC0) → parse error.
    const sofIndex = sampleBytes.findIndex((b, i) => b === 0xff && sampleBytes[i + 1] === 0xc0)
    expect(sofIndex).toBeGreaterThan(0)
    sampleBytes[sofIndex + 1] = 0xc2 // progressive SOF → rejected
    const file = {
      name: 'corrupt.jpg',
      mimeType: 'image/jpeg',
      buffer: Buffer.from(sampleBytes),
    }

    await page.goto('/')
    await page.setInputFiles('input[type=file]', file)
    // The container error surfaces in the sidebar — never a blank screen.
    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('jpeg-sidebar').getByText(/progressive|SOF|error/i).first()).toBeVisible()
  })
})
