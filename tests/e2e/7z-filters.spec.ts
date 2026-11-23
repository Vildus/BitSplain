import { expect, test } from '@playwright/test'

test.describe('7z filters', () => {
  test('the BCJ chain sample decodes with filter steps', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-7z-bcj').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-7z-bcj.7z')

    // The sidebar shows the folder; opening it decodes the chain.
    const ok = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const file = pinia._s.get('file')
      const folder = file.activeSevenzFolder
      if (!folder) return null
      const types = new Set<string>()
      for (const s of folder.steps) types.add(s.type)
      return {
        crcOk: folder.crcOk,
        hasBranch: types.has('xz:filter-branch'),
        hasDelta: types.has('xz:filter-delta'),
        hasFilterSummary: types.has('xz:filter'),
        size: folder.output.length,
      }
    })
    expect(ok).toMatchObject({ crcOk: true, hasBranch: true, hasDelta: true, hasFilterSummary: true, size: 30000 })

    // Jump to a branch conversion: the inspector shows the targets.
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
  })
})
