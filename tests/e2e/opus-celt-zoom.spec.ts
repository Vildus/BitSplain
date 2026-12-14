import { expect, test } from '@playwright/test'

test.describe('Ogg Opus CELT zoom + frequency context', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-opus-tone').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('opus-packet-0').click()
    await page.getByTestId('tab-celt').click()
    await expect(page.getByTestId('celt-panel')).toBeVisible()
    // Jump to the synthesis so all three views have data.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const steps = pinia._s.get('file').activeOpusScope.steps
      pinia._s.get('timeline').goTo(steps.length - 1)
    })
    await page.waitForTimeout(200)
  })

  test('the spectrum zooms with the wheel and resets', async ({ page }) => {
    const canvas = page.getByTestId('celt-spectrum')
    const before = await canvas.getAttribute('data-view-visible')
    expect(Number(before)).toBeGreaterThan(700) // fit: the whole 800-bin axis

    // Zoom in (wheel down) around the middle.
    await canvas.hover()
    await page.mouse.wheel(0, -240)
    await page.waitForTimeout(100)
    const after = await canvas.getAttribute('data-view-visible')
    expect(Number(after)).toBeLessThan(Number(before)!)

    // The reset button appears and restores the fit.
    await expect(page.getByTestId('celt-spectrum-reset')).toBeVisible()
    await page.getByTestId('celt-spectrum-reset').click()
    await page.waitForTimeout(100)
    const reset = await canvas.getAttribute('data-view-visible')
    expect(Number(reset)).toBeGreaterThan(700)
  })

  test('the synthesis shows one stage at a time; the selector jumps the timeline', async ({ page }) => {
    const canvas = page.getByTestId('celt-synthesis')

    // After the beforeEach's jump to the end, the active stage is pcm
    // (the last synthesis step) — ONE lane, the ms scale.
    await expect(page.getByTestId('celt-synthesis-stage-pcm')).toHaveClass(/bg-slate-600/)
    await canvas.hover({ position: { x: 100, y: 40 } })
    await expect(page.getByTestId('celt-synthesis-tooltip')).toBeVisible()
    await expect(page.getByTestId('celt-synthesis-tooltip')).toContainText('ch0 pcm')
    await expect(page.getByTestId('celt-synthesis-tooltip')).toContainText('ms')

    // Zoom in (wheel up) and back out.
    const before = await canvas.getAttribute('data-view-visible')
    expect(Number(before)).toBeGreaterThan(900) // fit: the whole 960 samples
    await page.mouse.wheel(0, -240)
    await page.waitForTimeout(100)
    const after = await canvas.getAttribute('data-view-visible')
    expect(Number(after)).toBeLessThan(Number(before)!)
    await expect(page.getByTestId('celt-synthesis-reset')).toBeVisible()
    await page.getByTestId('celt-synthesis-reset').click()
    await page.waitForTimeout(100)

    // The manual selector: clicking a stage jumps the timeline to that
    // stage's step in the current packet — the canvas follows (the
    // denormalise stage reads in kHz).
    await page.getByTestId('celt-synthesis-stage-denormalise').click()
    await page.waitForTimeout(100)
    await expect(page.getByTestId('celt-synthesis-stage-denormalise')).toHaveClass(/bg-slate-600/)
    await canvas.hover({ position: { x: 100, y: 40 } })
    await expect(page.getByTestId('celt-synthesis-tooltip')).toContainText('denormalise')
    await expect(page.getByTestId('celt-synthesis-tooltip')).toContainText('kHz')

    // And the imdct stage: a time stage, back to ms.
    await page.getByTestId('celt-synthesis-stage-imdct').click()
    await page.waitForTimeout(100)
    await expect(page.getByTestId('celt-synthesis-stage-imdct')).toHaveClass(/bg-slate-600/)
    await canvas.hover({ position: { x: 100, y: 40 } })
    await expect(page.getByTestId('celt-synthesis-tooltip')).toContainText('imdct')
    await expect(page.getByTestId('celt-synthesis-tooltip')).toContainText('ms')
  })

  test('the band energies show frequency context: axis + hover tooltip', async ({ page }) => {
    // The Hz axis under the chart.
    await expect(page.getByTestId('celt-energy-axis')).toBeVisible()
    await expect(page.getByTestId('celt-energy-axis')).toContainText('20k')
    await expect(page.getByTestId('celt-energy-axis')).toContainText('2k')

    // Hovering a band column shows the floating readout.
    await page.getByTestId('celt-energy-band-6').hover()
    await expect(page.getByTestId('celt-energy-tooltip')).toBeVisible()
    await expect(page.getByTestId('celt-energy-tooltip')).toContainText('band 6')
    await expect(page.getByTestId('celt-energy-tooltip')).toContainText('Hz')
    await expect(page.getByTestId('celt-energy-tooltip')).toContainText('gain')
  })
})
