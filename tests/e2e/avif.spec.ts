import { join } from 'node:path'

import { expect, test } from '@playwright/test'

import { ensureCorpus, runScript } from '../helpers/corpus'

const corpus = ensureCorpus('avif-corpus', () => runScript('make-avif-corpus.py'))
const sample = (name: string): string => join(process.cwd(), 'public', 'samples', name)

async function load(page: import('@playwright/test').Page, path: string): Promise<void> {
  await page.goto('/')
  await page.setInputFiles('[data-testid="file-input"]', path)
  await expect(page.getByTestId('workbench')).toBeVisible()
}

test.describe('AVIF still images', () => {
  test('still item auto-opens into the Image and AV1 inspection tabs', async ({ page }) => {
    await load(page, sample('sample-still.avif'))
    await expect(page.getByTestId('avif-sidebar')).toBeVisible()
    await expect(page.getByTestId('avif-item-0')).toContainText('primary')
    await expect(page.getByTestId('avif-item-0')).toContainText('av1C')

    await page.getByTestId('tab-image').click()
    // A single av01 item is a normal AV1 picture, not a composite.
    await expect(page.getByTestId('av1-image-panel')).toBeVisible({ timeout: 30000 })
    await expect(page.getByTestId('avif-image-panel')).toHaveCount(0)
    await expect(page.getByTestId('av1-image-canvas')).toBeVisible()
    await expect(page.getByTestId('av1-caption')).toContainText('decoded picture')

    await page.getByTestId('av1-view-y').click()
    await expect(page.getByTestId('av1-caption')).toContainText('luma')

    await page.getByTestId('tab-modes').click()
    await expect(page.getByTestId('av1-modes-panel')).toBeVisible()
    await page.getByTestId('tab-av1dct').click()
    await expect(page.getByTestId('av1-dct-panel')).toBeVisible()
    await page.getByTestId('tab-ec').click()
    await expect(page.getByTestId('av1-ec-panel')).toBeVisible()
  })

  test('grid composes four tiles and opens one tile decode', async ({ page }) => {
    await load(page, sample('sample-grid.avif'))
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('avif-image-panel')).toBeVisible({ timeout: 30000 })
    await expect(page.getByTestId('avif-caption')).toContainText('2×2 tiles')
    await expect(page.getByTestId('avif-tile-chip-0')).toBeVisible()
    await expect(page.getByTestId('avif-tile-chip-3')).toBeVisible()
    await page.getByTestId('avif-tile-chip-2').click()
    await page.getByTestId('avif-mode-tile').click()
    await expect(page.getByTestId('av1-image-panel')).toBeVisible()
    await expect(page.getByTestId('av1-member-chips')).toContainText('tile')
  })

  test('irot changes the display geometry and is named in the caption', async ({ page }) => {
    await load(page, sample('sample-rotated.avif'))
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('av1-image-panel')).toBeVisible({ timeout: 30000 })
    await expect(page.getByTestId('avif-image-panel')).toHaveCount(0)
    await expect(page.getByTestId('av1-caption')).toContainText('rotate 90°')
    await expect(page.getByTestId('pixel-canvas-container')).toHaveAttribute('data-zoom', /.+/)
  })

  test('Exif and XMP metadata are visible in Overview', async ({ page }) => {
    await load(page, sample('sample-metadata.avif'))
    await expect(page.getByTestId('avif-metadata')).toBeVisible()
    await expect(page.getByTestId('avif-metadata')).toContainText('BitSplain')
    await expect(page.getByTestId('avif-metadata')).toContainText('AVIF Test')
    await expect(page.getByTestId('avif-metadata')).toContainText('BitSplain AVIF')
  })

  test('alpha and clap fail visibly instead of showing a false picture', async ({ page }) => {
    await load(page, join(corpus, 'avif-alpha.avif'))
    await expect(page.getByTestId('avif-open-error')).toContainText('alpha auxiliary images')
    await expect(page.getByTestId('avif-image-panel')).toHaveCount(0)

    await load(page, join(corpus, 'avif-clap.avif'))
    await expect(page.getByTestId('avif-open-error')).toContainText('clap')
    await expect(page.getByTestId('avif-image-panel')).toHaveCount(0)
  })
})