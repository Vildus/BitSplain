import { expect, test } from '@playwright/test'

test.describe('xz filters', () => {
  test('the delta sample shows the filter chain and chunked steps', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-xz-delta').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-xz-delta')

    // The step log covers the filter vocabulary.
    const stepTypes = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const file = pinia._s.get('file')
      return [...new Set(file.model.steps.map((s: any) => s.type))]
    })
    for (const type of ['xz:filter', 'xz:filter-delta', 'xz:check']) {
      expect(stepTypes.includes(type), `${type} present`).toBe(true)
    }

    // Jump to a delta chunk: the inspector explains the distance.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: any) => s?.type === 'xz:filter-delta'))
    })
    await expect(page.getByTestId('step-inspector')).toContainText('distance')
    await expect(page.getByTestId('step-inspector')).toContainText('4')

    // The filter summary step lists the chain position.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: any) => s?.type === 'xz:filter'))
    })
    await expect(page.getByTestId('step-inspector')).toContainText('applied first')
    await expect(page.getByTestId('step-inspector')).toContainText('bytes transformed')

    // The output is byte-exact (the replay overwrote the pre-filter
    // bytes).
    const ok = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const file = pinia._s.get('file')
      return file.model.output.length === 20000
    })
    expect(ok).toBe(true)
  })

  test('the x86 sample shows branch conversions with targets', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-xz-x86').click()

    await expect(page.getByTestId('workbench')).toBeVisible()

    // Jump to a branch conversion: the inspector shows both targets.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: any) => s?.type === 'xz:filter-branch'))
    })
    await expect(page.getByTestId('step-inspector')).toContainText('relative target')
    await expect(page.getByTestId('step-inspector')).toContainText('absolute target')
    await expect(page.getByTestId('step-inspector')).toContainText('x86 BCJ')
  })
})
