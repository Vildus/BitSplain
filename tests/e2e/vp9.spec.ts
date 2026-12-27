import { expect, test } from '@playwright/test'

test.describe('VP9 profile 0', () => {
  test('opens a VP9 sample and walks the Image, Macroblocks, DCT, EC, Motion and Playback tabs', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-webm-vp9-opus').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('mkv-track-0')).toContainText('VP9')
    await expect(page.getByTestId('mkv-track-0')).toBeEnabled()

    // The keyframe opens in the Image tab (the timeline replaces the
    // container steps). The final picture is the default view.
    await page.getByTestId('mkv-sample-0').click()
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('vp9-image-panel')).toBeVisible()
    await expect(page.getByTestId('vp9-view-final')).toHaveClass(/bg-sky-600/)
    await page.getByTestId('vp9-view-prefilter').click()
    await expect(page.getByTestId('vp9-view-prefilter')).toHaveClass(/bg-sky-600/)

    // An inter frame brings the reference chips and the motion/EC/DCT
    // tabs to life.
    await page.getByTestId('mkv-sample-1').click()
    await expect(page.getByTestId('vp9-ref-chips')).toBeVisible()
    await expect(page.getByTestId('vp9-ref-last')).toContainText('last')
    await page.getByTestId('tab-modes').click()
    await expect(page.getByTestId('vp9-modes-panel')).toBeVisible()
    await page.getByTestId('vp9-modes-view-ymode').click()
    await expect(page.getByTestId('vp9-modes-readout')).toContainText('block')
    // Scrub into the frame's decode so the DCT/EC tabs read a real
    // block at the cursor (the map is the other way to pick one).
    await page.getByTestId('timeline-scrubber').evaluate((el: HTMLInputElement) => {
      el.value = String(Math.floor(Number(el.max) * 0.6))
      el.dispatchEvent(new Event('input', { bubbles: true }))
    })

    await page.getByTestId('tab-vp9dct').click()
    await expect(page.getByTestId('vp9-dct-panel')).toBeVisible()
    await expect(page.getByTestId('vp9-dct-quant')).toBeVisible()

    await page.getByTestId('tab-ec').click()
    await expect(page.getByTestId('vp9-ec-panel')).toBeVisible()

    await page.getByTestId('tab-motion').click()
    await expect(page.getByTestId('vp9-motion-panel')).toBeVisible()
    await expect(page.getByTestId('vp9-motion-anatomy')).toContainText('block')

    // Playback is track-level (no sample needs to be open) and its
    // manual window decodes real frames.
    await page.getByTestId('tab-playback').click()
    await expect(page.getByTestId('vp9-playback-panel')).toBeVisible()
    await page.getByTestId('vp9-play-range-length').fill('3')
    await page.getByTestId('vp9-play-decode').click()
    await expect(page.getByTestId('vp9-play-thumbs')).toBeVisible({ timeout: 30000 })
    await expect(page.locator('[data-testid^="vp9-play-thumb-"]').first()).toBeVisible()
  })
})
