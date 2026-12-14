import { expect, test } from '@playwright/test'

test.describe('Ogg Opus SILK packets', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-opus-speech').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('opus-packet-0').click()
  })

  test('the SILK flags decode as steps: VAD + LBRR, verified in the inspector', async ({ page }) => {
    // The packet's steps open with the TOC, then the SILK range coder
    // init and the flag bits. Jump to the first silk:flags summary.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = pinia._s.get('file').activeOpusScope.steps
      timeline.goTo(steps.findIndex((s: { type: string }) => s.type === 'silk:flags'))
    })
    await expect(page.getByTestId('step-inspector')).toContainText('SILK flags')
    await expect(page.getByTestId('step-inspector')).toContainText('voiced')
    await expect(page.getByTestId('step-inspector')).toContainText('LBRR')

    // Walking one step back lands on a silk EC step — the category
    // chip says silk.
    await page.getByTestId('step-inspector').click()
    await page.keyboard.press('ArrowLeft')
    await expect(page.getByTestId('step-inspector')).toContainText('silk decoder')
  })

  test('the EC tab shows the silk flavor of the shared range coder', async ({ page }) => {
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = pinia._s.get('file').activeOpusScope.steps
      timeline.goTo(steps.findIndex((s: { type: string }) => s.type === 'silk:ec'))
    })
    await page.getByTestId('tab-ec').click()
    await expect(page.getByTestId('ec-panel')).toBeVisible()
    // The EC state view: rng + the interval + the context label.
    await expect(page.getByTestId('ec-panel')).toContainText('VAD flag')
  })

  test('the audio tab stays coherent for silent silk packets', async ({ page }) => {
    await page.getByTestId('tab-audio').click()
    await expect(page.getByTestId('opus-audio-panel').first()).toBeVisible()
  })
})
