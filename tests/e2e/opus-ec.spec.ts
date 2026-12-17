import { expect, test } from '@playwright/test'

test.describe('Ogg Opus entropy decoder tab', () => {
  test('shows the interval, the window state and what it means', async ({ page }) => {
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
    await expect(page.getByTestId('ec-rng')).toBeVisible()
    await expect(panel).toContainText('% of the range')

    // The meaning panel: the caller's semantics (and the alphabet
    // table when the decision is a symbol) — at the bottom, always
    // rendered (deactivated without data, so nothing shifts).
    await expect(page.getByTestId('ec-meaning')).toBeVisible()
    await expect(page.getByTestId('ec-meaning')).toContainText('feeds')
    // The probability + interval blocks stay rendered on raw-bit
    // steps too — deactivated, not gone (no layout shift).
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = pinia._s.get('file').activeOpusScope.steps
      timeline.goTo(
        steps.findIndex(
          (s: { type: string; method?: string }) => s.type === 'celt:ec' && s.method === 'raw-bits',
        ),
      )
    })
    await expect(page.getByTestId('ec-probability')).toBeVisible()
    await expect(page.getByTestId('ec-probability')).toContainText('raw bits')
    // The interval BAR itself stays too — empty but present.
    await expect(page.getByTestId('ec-interval')).toBeVisible()
    // Step inspector rows carry the meaning too.
    await expect(page.getByTestId('step-inspector')).toContainText('meaning')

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

    // The frame layout strip: the two read directions explained, the
    // anchor marked. A range step anchors from the FRONT.
    await expect(page.getByTestId('ec-layout')).toBeVisible()
    await expect(panel).toContainText('range coder — consuming from the FRONT')
    // The live budget readout: the actual region sizes + the gap.
    await expect(page.getByTestId('ec-layout-readout')).toContainText('untouched')

    // A raw-bits step (fine energy): the anchor hops to the END and the
    // strip explains it.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const file = pinia._s.get('file')
      const steps = file.activeOpusScope.steps
      timeline.goTo(steps.findIndex((s: { type: string; method?: string }) => s.type === 'celt:ec' && s.method === 'raw-bits'))
    })
    await expect(panel).toContainText('raw bits — packed from the END')
    // The bit stream tab carries the badge on this step too.
    await page.getByTestId('tab-bitstream').click()
    await expect(page.getByTestId('ec-raw-bits-badge')).toBeVisible()
    await page.getByTestId('tab-ec').click()

    // The probability line: the fraction and the percentage.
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
    await expect(page.getByTestId('ec-probability')).toBeVisible()
    await expect(page.getByTestId('ec-probability')).toContainText('P =')
    await expect(page.getByTestId('ec-probability')).toContainText('%')
  })
})
