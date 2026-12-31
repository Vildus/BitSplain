import { join } from 'node:path'

import { expect, test } from '@playwright/test'

import { corpusPath, ensureCorpus, runScript } from '../helpers/corpus'

const corpus = ensureCorpus('av1-corpus', () => runScript('make-av1-corpus.py'))
const featureCorpus = ensureCorpus('av1-feature-corpus', () => {
  runScript('make-av1-corpus.py', [corpusPath('av1-feature-corpus')])
})

async function goToAv1Block(page: import('@playwright/test').Page, inter = false): Promise<void> {
  await page.evaluate((wantInter) => {
    const app = document.querySelector('#app') as HTMLElement & {
      __vue_app__: { config: { globalProperties: { $pinia: any } } }
    }
    const pinia = app.__vue_app__.config.globalProperties.$pinia
    const timeline = pinia._s.get('timeline')
    const steps = timeline.steps
    const at = steps.findIndex((s: any) => s?.type === 'av1:block' && (!wantInter || s.isInter))
    if (at >= 0) timeline.goTo(at)
  }, inter)
}

test.describe('AV1 video UI', () => {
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
    await expect(page.getByTestId('av1-caption')).toContainText('decoded picture')

    // Single-image template: right-aligned switcher, raw plane views.
    await expect(page.getByTestId('av1-view-switcher')).toHaveClass(/ml-auto/)
    await page.getByTestId('av1-view-y').click()
    await expect(page.getByTestId('av1-caption')).toContainText('luma')

    // Macroblocks, DCT and the arithmetic-symbol view are real panels.
    await page.getByTestId('tab-modes').click()
    await expect(page.getByTestId('av1-modes-panel')).toBeVisible()
    await page.getByTestId('av1-modes-view-ymode').click()
    await page.getByTestId('tab-av1dct').click()
    await expect(page.getByTestId('av1-dct-panel')).toBeVisible()
    await page.getByTestId('tab-ec').click()
    await expect(page.getByTestId('av1-ec-panel')).toBeVisible()
    await page.locator('[data-testid^="av1-ec-value-"]').first().click()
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
    await expect(page.getByTestId('av1-caption')).toContainText('decoded picture')
    await expect(page.getByTestId('mkv-open-error')).toHaveCount(0)

    // Motion: the block map, anatomy, interpolation and landing.
    await page.getByTestId('tab-motion').click()
    await expect(page.getByTestId('av1-motion-panel')).toBeVisible()
    await goToAv1Block(page, true)
    await expect(page.getByTestId('av1-motion-anatomy')).toBeVisible()
    await expect(page.getByTestId('av1-motion-interpolation')).toBeVisible()
    await expect(page.getByTestId('av1-motion-landing')).toBeVisible()

    // Playback: a manual window decodes in one state walk and shows
    // thumbnails that open the real sample decode.
    await page.getByTestId('tab-playback').click()
    await expect(page.getByTestId('av1-playback-panel')).toBeVisible()
    await page.getByTestId('av1-play-range-length').fill('2')
    await page.getByTestId('av1-play-decode').click()
    await expect(page.getByTestId('av1-play-thumbs')).toBeVisible({ timeout: 30000 })
    await page.locator('[data-testid^="av1-play-thumb-"]').first().click()
    await expect(page.getByTestId('av1-image-panel')).toBeVisible({ timeout: 30000 })
  })

  test('WebM: a palette frame opens and labels palette blocks', async ({ page }) => {
    await page.goto('/')
    await page.setInputFiles('[data-testid="file-input"]', join(corpus, 'av1-palette.webm'))
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('mkv-sample-0').click()
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('av1-image-panel')).toBeVisible({ timeout: 30000 })
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const at = timeline.steps.findIndex(
        (s: any) => s?.type === 'av1:block' && (s.paletteY || s.paletteUv),
      )
      if (at >= 0) timeline.goTo(at)
    })
    await page.getByTestId('av1-view-prediction').click()
    await expect(page.getByTestId('av1-caption')).toContainText('current-frame copies')
    await page.getByTestId('tab-modes').click()
    await expect(page.getByTestId('av1-modes-readout')).toContainText('palette')
  })

  test('WebM: an intra-block-copy frame labels current-frame prediction', async ({ page }) => {
    await page.goto('/')
    await page.setInputFiles('[data-testid="file-input"]', join(corpus, 'av1-intrabc.webm'))
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('mkv-sample-0').click()
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('av1-image-panel')).toBeVisible({ timeout: 30000 })
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const at = timeline.steps.findIndex((s: any) => s?.type === 'av1:block' && s.useIntrabc)
      if (at >= 0) timeline.goTo(at)
    })
    await page.getByTestId('av1-view-prediction').click()
    await expect(page.getByTestId('av1-caption')).toContainText('current-frame copies')
    await page.getByTestId('tab-motion').click()
    await expect(page.getByTestId('av1-motion-anatomy')).toContainText('intra block copy')
    await expect(page.getByTestId('av1-motion-anatomy')).toContainText('current frame')
    // IBC has no reference slot: its landing is the current frame.
    await expect(page.getByTestId('av1-motion-landing')).toBeVisible()
    await expect(page.getByTestId('av1-motion-landing-caption')).toContainText('current frame')
    await expect(page.getByTestId('av1-motion-landing-caption')).toContainText('DV')
    await expect(page.getByTestId('av1-motion-panel')).not.toContainText('this reference slot is empty')
  })

  test('WebM: segmentation, super-resolution and film-grain fixtures expose their tools', async ({ page }) => {
    await page.goto('/')
    await page.setInputFiles('[data-testid="file-input"]', join(featureCorpus, 'av1-segmentation.webm'))
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('mkv-sample-1').click()
    await page.getByTestId('tab-modes').click()
    await expect(page.getByTestId('av1-modes-panel')).toBeVisible({ timeout: 30000 })
    await page.getByTestId('av1-modes-view-segment').click()
    await expect(page.getByTestId('av1-modes-legend')).toContainText('segment')
    await goToAv1Block(page)
    await expect(page.getByTestId('av1-modes-readout')).toContainText('segment')

    await page.goto('/')
    await page.setInputFiles('[data-testid="file-input"]', join(featureCorpus, 'av1-superres.webm'))
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('mkv-sample-1').click()
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('av1-image-panel')).toBeVisible({ timeout: 30000 })
    await expect(page.getByTestId('av1-caption')).toContainText('super-resolution')

    await page.goto('/')
    await page.setInputFiles('[data-testid="file-input"]', join(featureCorpus, 'av1-film-grain.webm'))
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('mkv-sample-0').click()
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('av1-image-panel')).toBeVisible({ timeout: 30000 })
    await expect(page.getByTestId('av1-caption')).toContainText('film grain applied')
  })

  test('WebM: 4:4:4 super-resolution and film grain compose in the Image tab', async ({ page }) => {
    await page.goto('/')
    await page.setInputFiles(
      '[data-testid="file-input"]',
      join(featureCorpus, 'av1-high444-superres-grain.webm'),
    )
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('mkv-sample-0').click()
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('av1-image-panel')).toBeVisible({ timeout: 30000 })
    await expect(page.getByTestId('av1-caption')).toContainText('super-resolution')
    await expect(page.getByTestId('av1-caption')).toContainText('film grain applied')
    await page.getByTestId('av1-view-cb').click()
    await expect(page.getByTestId('av1-caption')).toContainText('full-resolution chroma')
  })

  test('MP4: an av01 keyframe opens the same Image tab', async ({ page }) => {
    await page.goto('/')
    await page.setInputFiles('[data-testid="file-input"]', join(corpus, 'av1-keyframe.mp4'))
    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('mp4-track-0')).toContainText('AV1')
    await page.getByTestId('mp4-sample-0').click()
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('av1-image-panel')).toBeVisible({ timeout: 30000 })

    await page.getByTestId('tab-playback').click()
    await expect(page.getByTestId('av1-playback-panel')).toBeVisible()
    await page.getByTestId('av1-play-range-length').fill('2')
    await page.getByTestId('av1-play-decode').click()
    await expect(page.getByTestId('av1-play-thumbs')).toBeVisible({ timeout: 30000 })
  })
})
