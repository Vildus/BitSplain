import { join } from 'node:path'

import { expect, test } from '@playwright/test'

import { ensureCorpus, runScript } from '../helpers/corpus'

const corpus = ensureCorpus('quicktime-corpus', () => runScript('make-quicktime-corpus.py'))
const movPath = join(corpus, 'quicktime.mov')

test.describe('QuickTime (.mov)', () => {
  test('the AAC and AVC tracks are clickable and open their native scopes', async ({ page }) => {
    await page.goto('/')
    await page.setInputFiles('[data-testid="file-input"]', movPath)

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('quicktime.mov')
    await expect(page.getByTestId('mp4-sidebar')).toContainText('QuickTime')

    const videoRow = page.locator('[data-testid^="mp4-track-"]', { hasText: 'video' }).first()
    const audioRow = page.locator('[data-testid^="mp4-track-"]', { hasText: 'audio' }).first()
    await expect(videoRow).toContainText('H.264 / AVC')
    await expect(videoRow).toContainText('decodable')
    await expect(videoRow).toBeEnabled()
    await expect(audioRow).toContainText('AAC')
    await expect(audioRow).toContainText('decodable')
    await expect(audioRow).toBeEnabled()

    // The video track opens its sample list and a real AVC decode.
    await videoRow.click()
    await expect(page.getByTestId('mp4-sample-0')).toBeVisible()
    await page.getByTestId('mp4-sample-0').click()
    await expect(page.getByTestId('mp4-open-error')).toHaveCount(0)
    const steps = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      return {
        count: timeline.steps.length,
        types: [...new Set(timeline.steps.map((s: { type: string }) => s.type))],
      }
    })
    expect(steps.count).toBeGreaterThan(100)
    expect(steps.types).toContain('avc:mb')
    expect(steps.types).not.toContain('mp4:box')

    // Back to the container, then the AAC track opens as an AAC scope.
    await page.getByTestId('scope-trail-file-0').click()
    await audioRow.click()
    await expect(page.getByTestId('aac-sidebar')).toBeVisible()
    await expect(page.getByTestId('audio-panel')).toBeVisible()
    await expect(page.getByTestId('scope-trail')).toContainText('AAC')
  })
})