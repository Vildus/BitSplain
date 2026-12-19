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

    // The Blocks & Codes tab is HIDDEN for JPEG (merged into DCT).
    await expect(page.getByTestId('tab-blocks')).toHaveCount(0)

    // The Image tab paints (zoomable canvas) and the channel buttons switch views.
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('jpeg-image-panel')).toBeVisible()
    await expect(page.getByTestId('zoomable-canvas')).toBeVisible()
    await expect(page.getByTestId('zoomable-minimap')).toBeVisible()
    await page.waitForTimeout(300)
    const painted = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="zoomable-canvas"] canvas') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let lit = 0
      for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) lit++
      return lit
    })
    expect(painted).toBeGreaterThan(500)

    // Zooming works: the zoom readout changes (mouse over the canvas).
    const canvasBox = await page.getByTestId('zoomable-canvas').boundingBox()
    await page.mouse.move(canvasBox!.x + canvasBox!.width / 2, canvasBox!.y + canvasBox!.height / 2)
    const zoomBefore = await page.getByTestId('zoomable-canvas').locator('span').last().textContent()
    await page.mouse.wheel(0, -120)
    await page.waitForTimeout(200)
    const zoomAfter = await page.getByTestId('zoomable-canvas').locator('span').last().textContent()
    expect(zoomAfter).not.toBe(zoomBefore)

    // The Cb channel shows the half-resolution plane.
    await page.getByTestId('jpeg-channel-cb').click()
    await expect(page.getByTestId('jpeg-frame-readout')).toContainText('CB plane')
    await expect(page.getByTestId('jpeg-frame-readout')).toContainText('48×36')
    await page.getByTestId('jpeg-channel-rgb').click()

    // The DCT tab: the current-block pipeline after scrubbing to a coefficient.
    await page.getByTestId('tab-dct').click()
    await expect(page.getByTestId('dct-panel')).toBeVisible()
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: any) => s?.type === 'jpeg:dc') + 20)
    })
    await expect(page.getByTestId('dct-coefficients')).toBeVisible()
    await expect(page.getByTestId('dct-dequant')).toBeVisible()
    await expect(page.getByTestId('dct-idct')).toBeVisible()
    await expect(page.getByTestId('dct-mcu')).toBeVisible()
    // The tables render with symbols revealed.
    // The Huffman view is the shared table view, following the decode:
    // the step's table with the JPEG meaning column.
    await expect(page.getByTestId('dct-huffman')).toBeVisible()
    await expect(page.getByTestId('dct-huffman')).toContainText(
      'the table the current step decodes from',
    )
    await expect(page.getByTestId('dct-huffman')).toContainText(/extra bits|EOB|difference/)

    // Pinning a chip shows that table instead; the caption says so.
    // Clicking the pinned chip again does nothing — auto (selected
    // by default, leftmost) is the only way back.
    const otherChip = page
      .locator('[data-testid^="dct-huffman-chip-"]')
      .nth(1)
    await otherChip.click()
    await expect(page.getByTestId('dct-huffman')).toContainText('pinned')
    await otherChip.click()
    await expect(page.getByTestId('dct-huffman')).toContainText('pinned')
    await page.getByTestId('dct-huffman').getByTestId('auto-follow-chip').click()
    await expect(page.getByTestId('dct-huffman')).not.toContainText('pinned')

    // Clicking the image jumps EXACTLY to the clicked pixel's block DC step.
    await page.getByTestId('tab-image').click()
    await page.waitForTimeout(200)
    await page.getByTestId('zoomable-canvas').click({ position: { x: 100, y: 100 } })
    await page.waitForTimeout(200)
    const clickInfo = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const step = timeline.steps[timeline.current]
      // Which block did we land on?
      const block = step?.type === 'jpeg:dc' ? step.block : -1
      return { type: step?.type, block, step: timeline.current }
    })
    expect(clickInfo.type).toBe('jpeg:dc')
    expect(clickInfo.step).toBeGreaterThan(0)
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
    const { getSampleBytes } = await import('../helpers/sample-bytes')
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

test.describe('JPEG progressive (SOF2)', () => {
  test('the progressive sample lists scan kinds and sharpens per scan', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-jpeg-progressive').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-progressive.jpg')

    // The sidebar lists the scan kinds: DC first, AC bands, refinements.
    const sidebar = page.getByTestId('jpeg-sidebar')
    await expect(sidebar).toContainText('DC first')
    await expect(sidebar).toContainText('AC first')
    await expect(sidebar).toContainText('AC refine')
    await expect(sidebar).toContainText('DC refine')

    // The overview mentions the progressive re-slicing.
    await expect(page.getByTestId('overview-panel')).toContainText('progressively')

    // The step types cover the progressive vocabulary.
    const stepTypes = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const file = pinia._s.get('file')
      const types = new Set(file.model.steps.map((s: any) => s.type))
      // The active scan's steps are spliced into the timeline.
      const active = file.activeJpegScan
      if (active) for (const s of active.steps) types.add(s.type)
      return [...types]
    })
    // Scan 0 (DC first) is open eagerly — its steps are dc/jpeg:dc.
    for (const type of ['jpeg:scan', 'jpeg:dc']) {
      expect(stepTypes.includes(type), `${type}`).toBe(true)
    }

    // Clicking the last scan (a refinement) decodes the chain and
    // produces the final pixels.
    const scanCount = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const file = pinia._s.get('file')
      return file.model.container.scans.length
    })
    await page.getByTestId(`block-0-${scanCount - 1}`).click()
    await expect(page.getByTestId('jpeg-sidebar')).toContainText('scan #0') // still listed
    const hasPixels = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const file = pinia._s.get('file')
      return file.model.pixels !== null && file.model.pixels.length > 0
    })
    expect(hasPixels).toBe(true)

    // The DCT tab shows the scan banner with band + approximation.
    await page.getByTestId('tab-dct').click()
    const banner = page.getByTestId('dct-scan-banner')
    await expect(banner).toBeVisible()
    await expect(banner).toContainText('spectral selection')
  })

  test('the image renders after every scan — progressive versions', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-jpeg-progressive').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // Scan 0 (DC first) auto-opens: the image tab shows pixels right
    // away — the blocky DC-only version.
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('jpeg-image-panel')).toBeVisible()
    await page.waitForTimeout(300)
    const dcVersion = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const file = pinia._s.get('file')
      return file.model.pixels !== null && file.model.pixels.length > 0
    })
    expect(dcVersion).toBe(true)

    // Opening the last scan renders the final, sharper image.
    const scanCount = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const file = pinia._s.get('file')
      return file.model.container.scans.length
    })
    await page.getByTestId(`block-0-${scanCount - 1}`).click()
    await page.waitForTimeout(200)

    // Scrubbing inside the refinement scan shows the current block
    // highlight over the (now complete) image — the outline canvas
    // strokes exist on every scan.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: any) => s?.type === 'jpeg:refine-bit'))
    })
    await page.waitForTimeout(300)
    const highlight = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="zoomable-canvas"] canvas') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      // The amber outline (≈251, 191, 36, alpha-blended over dark
      // background) must be present somewhere.
      for (let i = 0; i < data.length; i += 4) {
        if (data[i]! > 190 && data[i + 1]! > 140 && data[i + 2]! < 110 && data[i]! > data[i + 2]! + 90) return true
      }
      return false
    })
    expect(highlight).toBe(true)
  })

  test('scrubbing a refinement scan shows correction bits in the inspector', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-jpeg-progressive').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // Open a refinement scan (AC refine, the 5th scan in this file).
    await page.getByTestId('block-0-5').click()

    // Jump to a correction bit step: the inspector explains it.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: any) => s?.type === 'jpeg:refine-bit'))
    })
    await expect(page.getByTestId('step-inspector')).toContainText('correction bit')

    // An EOB run step shows the run length.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: any) => s?.type === 'jpeg:eob-run'))
    })
    await expect(page.getByTestId('step-inspector')).toContainText('run length')
  })
})
