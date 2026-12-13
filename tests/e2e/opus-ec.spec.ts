import { expect, test } from '@playwright/test'

test.describe('Ogg Opus entropy decoder tab', () => {
  test('shows the interval, the window state and the buffer bytes', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-opus-tone').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // Open a packet, then walk to a decode step.
    await page.getByTestId('opus-packet-0').click()
    await page.getByTestId('tab-ec').click()
    const panel = page.getByTestId('ec-panel')
    await expect(panel).toBeVisible()

    // At step 0 (the TOC byte, not an EC step) the panel prompts.
    await expect(panel).toContainText('Walk the timeline to a decode step')

    // Jump to the first celt:ec step (the silence flag or the first
    // Laplace delta — the packet's decode steps).
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const file = pinia._s.get('file')
      const steps = file.activeOpusScope.steps
      timeline.goTo(steps.findIndex((s: { type: string }) => s.type === 'celt:ec'))
    })
    await expect(panel).toContainText('the range coder')
    await expect(page.getByTestId('ec-interval')).toBeVisible()
    await expect(page.getByTestId('ec-rng')).toBeVisible()
    await expect(page.getByTestId('ec-buffer')).toBeVisible()
    await expect(panel).toContainText('% of the range')

    // A Laplace step (the coarse energies): the interval bar shows the
    // window's slot inside the delta's probability.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const file = pinia._s.get('file')
      const steps = file.activeOpusScope.steps
      timeline.goTo(steps.findIndex((s: { type: string; method?: string }) => s.type === 'celt:ec' && s.method === 'laplace'))
    })
    await expect(panel).toContainText('Laplace')
    await expect(panel).toContainText('of 32768')
  })
})
