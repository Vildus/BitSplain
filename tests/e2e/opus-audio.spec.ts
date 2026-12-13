import { expect, test } from '@playwright/test'

test.describe('Ogg Opus audio', () => {
  test('the Audio tab decodes the stream: waveform, energy map and packet interaction', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-opus-tone').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // The Audio tab appears for Opus and decodes the whole stream on mount.
    await page.getByTestId('tab-audio').click()
    const panel = page.getByTestId('opus-audio-panel')
    await expect(panel).toBeVisible()
    await expect(panel).toContainText('48 kHz · 1 channel')
    await expect(panel).toContainText('packets')

    // The waveform paints: a 440 Hz tone at full scale fills the lane.
    await page.waitForTimeout(300)
    const waveInk = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="opus-waveform"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let lit = 0
      for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) lit++
      return lit
    })
    expect(waveInk).toBeGreaterThan(1000)

    // The energy map paints the tone's harmonics: the sample is a 440 Hz +
    // 1320 Hz tone, so the low bands (~200–600 Hz, ~1.2–1.4 kHz rows) must
    // be hotter (amber-family pixels) than the empty high bands.
    const mapColors = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="opus-energy-map"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      // Mean brightness of one band row (the background is #0f172a = 80).
      const rowBrightness = (row: number) => {
        const y = Math.floor((row / 21) * canvas.height)
        let sum = 0
        for (let x = 0; x < canvas.width; x++) {
          const i = (y * canvas.width + x) * 4
          sum += data[i]! + data[i + 1]! + data[i + 2]!
        }
        return sum / canvas.width
      }
      // Band 2 ≈ 400–600 Hz (row 18 from the top), band 6 ≈ 1.2–1.4 kHz
      // (row 14); the top rows (bands 15+) carry no tone energy.
      return {
        band2: rowBrightness(18),
        band6: rowBrightness(14),
        high: rowBrightness(3),
      }
    })
    // The tone's fundamentals light up their bands far above the dark
    // high bands (the encoded noise floor).
    expect(mapColors.band2).toBeGreaterThan(mapColors.high + 120)
    expect(mapColors.band6).toBeGreaterThan(mapColors.high + 40)
    expect(mapColors.high).toBeLessThan(150)

    // Clicking the waveform opens that packet: the timeline jumps to its
    // TOC step and the panel shows the packet's decoded frames.
    await page.getByTestId('opus-waveform').click({ position: { x: 40, y: 100 } })
    await expect(page.getByTestId('step-description')).toContainText('TOC')
    await expect(panel).toContainText('Open packet #')
    await expect(page.getByTestId('opus-frame-energies').first()).toBeVisible()

    // The opened packet is outlined in the energy map (amber border pixels).
    await page.waitForTimeout(200)
    const outline = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="opus-energy-map"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let amber = 0
      for (let i = 0; i < data.length; i += 4) {
        const [r, g, b] = [data[i]!, data[i + 1]!, data[i + 2]!]
        if (r > 200 && g > 120 && b < 100) amber++
      }
      return amber
    })
    expect(outline).toBeGreaterThan(10)
  })
})
