import { join } from 'node:path'

import { expect, test } from '@playwright/test'

import { ensureCorpus, runScript } from '../helpers/corpus'

const corpus = ensureCorpus('av1-corpus', () => runScript('make-av1-corpus.py'))

test.describe('AV1 decode preview', () => {
  test('WebM: track/sample scope, image views, codes, EC and breadcrumb', async ({ page }) => {
    await page.goto('/')
    await page.setInputFiles('[data-testid="file-input"]', join(corpus, 'av1-keyframe.webm'))
    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('mkv-track-0')).toContainText('AV1')
    await expect(page.getByTestId('mkv-track-0')).toContainText('decodable')
    // Compact I/P badges, the same row vocabulary as the other codecs.
    await expect(page.getByTestId('mkv-sample-0')).toContainText('· I')

    await page.getByTestId('mkv-sample-0').click()
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('av1-image-panel')).toBeVisible({ timeout: 30000 })
    await expect(page.getByTestId('av1-image-canvas')).toBeVisible()
    await expect(page.getByTestId('av1-caption')).toContainText('reconstructed')

    // Single-image template: right-aligned switcher, raw plane views.
    await expect(page.getByTestId('av1-view-switcher')).toHaveClass(/ml-auto/)
    await page.getByTestId('av1-view-y').click()
    await expect(page.getByTestId('av1-caption')).toContainText('luma')

    // Blocks & Codes and the arithmetic-symbol view are real panels.
    await page.getByTestId('tab-blocks').click()
    await expect(page.getByTestId('av1-codes-panel')).toBeVisible()
    await page.getByTestId('av1-code-row-1').click()
    await page.getByTestId('tab-ec').click()
    await expect(page.getByTestId('av1-ec-panel')).toBeVisible()
    await page.locator('[data-testid^="av1-ec-symbol-"]').first().click()
    await expect(page.getByTestId('av1-ec-field')).toBeVisible()

    // The global breadcrumb pops the sample back to the container.
    await page.getByTestId('scope-trail-track-1').click()
    await expect(page.getByTestId('av1-image-panel')).toHaveCount(0)
  })

  test('WebM: an inter sample opens through the reference chain', async ({ page }) => {
    await page.goto('/')
    await page.setInputFiles('[data-testid="file-input"]', join(corpus, 'av1-inter.webm'))
    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('mkv-sample-0')).toContainText('· I')
    await expect(page.getByTestId('mkv-sample-1')).toContainText('· P')
    await page.getByTestId('mkv-sample-1').click()
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('av1-image-panel')).toBeVisible({ timeout: 30000 })
    await expect(page.getByTestId('av1-caption')).toContainText('reconstructed')
    await expect(page.getByTestId('mkv-open-error')).toHaveCount(0)
  })

  test('MP4: an av01 keyframe opens the same Image tab', async ({ page }) => {
    await page.goto('/')
    await page.setInputFiles('[data-testid="file-input"]', join(corpus, 'av1-keyframe.mp4'))
    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('mp4-track-0')).toContainText('AV1')
    await page.getByTestId('mp4-sample-0').click()
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('av1-image-panel')).toBeVisible({ timeout: 30000 })
  })
})
