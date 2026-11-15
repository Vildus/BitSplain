import { expect, test } from '@playwright/test'

test.describe('DEFLATE interactive table building', () => {
  test('the CL lengths are read step by step with the row highlighted', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-dynamic').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('tab-blocks').click()

    // Step onto the first 3-bit CL read.
    const symbol = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(
        timeline.steps.findIndex((s: { type: string }) => s.type === 'deflate:dynamic:cl-length'),
      )
      return (timeline.currentStep as { symbol: number }).symbol
    })
    await expect(page.getByTestId('step-description')).toContainText('CL length read 1/')
    // The row for the symbol being read lights up in the CL table (the
    // first table — symbol 16 also exists in the litlen table).
    const row = page.locator(`[data-testid="huffman-row-${symbol}"]`).first()
    await expect(row).toHaveClass(/bg-sky-900\/60/)
  })

  test('the code-lengths grid fills in and highlights segments', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-dynamic').click()
    await page.getByTestId('tab-blocks').click()

    // Before the table-building steps: the grid is blank (dashed cells).
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(
        timeline.steps.findIndex((s: { type: string }) => s.type === 'deflate:dynamic:counts'),
      )
    })
    const blank = await page.locator('[data-testid^="cl-lit-"].border-dashed').count()
    expect(blank).toBeGreaterThan(0)

    // Step onto a repeat operator: the whole segment highlights.
    const repeatCount = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(
        timeline.steps.findIndex(
          (s: { type: string }) => s.type === 'deflate:dynamic:code-length-repeat',
        ),
      )
      return (timeline.currentStep as { repeat: number }).repeat
    })
    const highlighted = await page.locator('[data-testid^="cl-lit-"].bg-sky-500, [data-testid^="cl-dist-"].bg-sky-500').count()
    expect(highlighted).toBe(repeatCount)
  })

  test('the final trees are always visible (no expanding)', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-dynamic').click()
    await page.getByTestId('tab-blocks').click()

    // No "show as a tree" toggles remain; trees render directly.
    await expect(page.getByText('show as a tree')).toHaveCount(0)
    await expect(page.locator('[data-testid="huffman-tree"]').first()).toBeVisible()
    // Both litlen and dist trees render.
    const trees = await page.locator('[data-testid="huffman-tree"]').count()
    expect(trees).toBeGreaterThanOrEqual(2)
  })
})
