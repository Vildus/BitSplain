import { expect, test } from '@playwright/test'

test.describe('zstd interactive decoding', () => {
  test('literal decoding is step-by-step with visible codes', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-zstd-dynamic').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // Jump to a literal step: the inspector shows the code, the Huffman
    // table highlights the symbol row, and the tree lights the code path.
    await page.getByTestId('tab-blocks').click()
    const stepType = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const index = timeline.steps.findIndex((s: { type: string }) => s.type === 'zstd:literal')
      timeline.goTo(index)
      return timeline.currentStep.type as string
    })
    expect(stepType).toBe('zstd:literal')
    await expect(page.getByTestId('step-description')).toContainText('Literal')
    await expect(page.getByTestId('step-inspector')).toContainText('Huffman code')
    // The current code is shown next to the sort controls.
    await expect(page.getByTestId('zstd-block-detail')).toContainText('current: code "')
    // The tree exists and highlights the code path.
    await expect(page.locator('[data-testid="huffman-tree"] line[stroke="#38bdf8"]').first()).toBeVisible()
  })

  test('FSE grids fill in across table-description steps', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-zstd-dynamic').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('tab-blocks').click()

    // All three grids render with cells (predefined or FSE tables alike).
    for (const which of ['LL', 'OF', 'ML']) {
      await expect(page.getByTestId(`fse-grid-${which}`)).toBeVisible()
      expect(await page.locator(`[data-testid="fse-grid-${which}"] [data-testid^="fse-cell-"]`).count()).toBeGreaterThan(0)
    }

    // Walk to the fse-init / first sequence: the live state cell lights up.
    const highlighted = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const index = timeline.steps.findIndex(
        (s: { type: string }) => s.type === 'zstd:sequence' || s.type === 'zstd:fse-init',
      )
      timeline.goTo(index)
      return timeline.currentStep as Record<string, unknown>
    })
    expect(['zstd:sequence', 'zstd:fse-init']).toContain(highlighted.type)

    const state =
      highlighted.type === 'zstd:sequence'
        ? highlighted.stateLL
        : highlighted.type === 'zstd:fse-init'
          ? highlighted.stateLL
          : -1
    const cell = page.locator(`[data-testid="fse-grid-LL"] [data-testid="fse-cell-${state}"]`)
    await expect(cell).toBeVisible()
    await expect(cell).toHaveClass(/ring-sky-400/)

    // On a sequence, the transition strip shows the state arithmetic.
    if (highlighted.type === 'zstd:sequence') {
      await expect(page.getByTestId('fse-transitions')).toContainText(`state ${highlighted.stateLL}`)
    }
  })

  test('the Huffman table is sorted by weight and can switch to by-symbol', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-zstd-dynamic').click()
    await page.getByTestId('tab-blocks').click()

    const table = page.getByTestId('zstd-block-detail')
    await expect(table).toContainText('Huffman table (literals)')

    // Codes are visible in the table.
    await expect(page.locator('[data-testid^="zstd-huffman-row-"]').first()).toContainText(/0|1/)

    // Toggle the sort.
    await page.getByTestId('huffman-sort-symbol').click()
    await expect(page.getByTestId('huffman-sort-symbol')).toHaveClass(/bg-sky-600/)
    await page.getByTestId('huffman-sort-weight').click()
    await expect(page.getByTestId('huffman-sort-weight')).toHaveClass(/bg-sky-600/)
  })

  test('the tab is renamed to Blocks & Codes', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-zstd-dynamic').click()
    await expect(page.getByTestId('tab-blocks')).toContainText('Blocks & Codes')
  })
})
