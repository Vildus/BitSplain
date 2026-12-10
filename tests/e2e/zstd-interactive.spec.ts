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

  test('LITERALS and SEQUENCE badges differentiate the steps', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-zstd-dynamic').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // Step onto a literal: the badge says 'literal'.
    const literalBadge = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: { type: string }) => s.type === 'zstd:literal'))
      return pinia._s.get('timeline').currentStep.category as string
    })
    expect(literalBadge).toBe('literal')

    const sequenceBadge = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: { type: string }) => s.type === 'zstd:sequence'))
      return pinia._s.get('timeline').currentStep.category as string
    })
    expect(sequenceBadge).toBe('sequence')
    await expect(page.getByTestId('step-inspector')).toContainText('sequence')
  })

  test('the Literals tab shows the buffer, cursor, and consumed segments', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-zstd-dynamic').click()
    await page.getByTestId('tab-literals').click()
    await expect(page.getByTestId('literals-view')).toBeVisible()

    // Step onto a literal: exactly one blue cursor byte.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: { type: string }) => s.type === 'zstd:literal'))
    })
    const blueCount = await page.locator('[data-testid="literals-view"] .bg-sky-600').count()
    expect(blueCount).toBe(1)

    // Step onto a sequence: the consumed segment lights green.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = timeline.steps
      const seqIndex = steps.findIndex(
        (s: { type: string; literalsLength?: number }) =>
          s.type === 'zstd:sequence' && (s.literalsLength ?? 0) > 0,
      )
      timeline.goTo(seqIndex)
    })
    const greenCount = await page.locator('[data-testid="literals-view"] .bg-emerald-600').count()
    expect(greenCount).toBeGreaterThan(0)
  })

  test('the Output tab splits sequences into blue literals and amber matches', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-zstd-dynamic').click()
    await page.getByTestId('tab-output').click()
    await expect(page.getByTestId('output-view')).toBeVisible()

    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = timeline.steps
      const seqIndex = steps.findIndex(
        (s: { type: string; literalsLength?: number; matchLength?: number }) =>
          s.type === 'zstd:sequence' && (s.literalsLength ?? 0) > 0 && (s.matchLength ?? 0) > 0,
      )
      timeline.goTo(seqIndex)
    })
    // Blue (literal part) and amber (match part) both present.
    const blue = await page.locator('[data-testid="output-view"] .bg-sky-600').count()
    const amber = await page.locator('[data-testid="output-view"] .bg-amber-500').count()
    expect(blue).toBeGreaterThan(0)
    expect(amber).toBeGreaterThan(0)
  })

  test('the weight-FSE grid appears during weight decoding', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-zstd-dynamic').click()
    await page.getByTestId('tab-blocks').click()

    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: { type: string }) => s.type === 'zstd:huffman-weight'))
    })
    await expect(page.getByTestId('weight-fse-grid')).toBeVisible()
    await expect(page.locator('[data-testid="weight-fse-grid"] .ring-sky-400').first()).toBeVisible()

    // The full tree-description walk is on the timeline: the header byte
    // explains itself, the table description is walked count by count,
    // and the region strip shows what the header byte's size covers.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: { type: string }) => s.type === 'zstd:huffman-header'))
    })
    await expect(page.getByTestId('step-description')).toContainText('Huffman tree description header')
    await expect(page.getByTestId('step-description')).toContainText('bytes are the whole description')

    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(
        timeline.steps.findIndex(
          (s: { type: string; which?: string }) => s.type === 'zstd:fse-count' && s.which === 'HUF',
        ),
      )
    })
    await expect(page.getByTestId('step-description')).toContainText('Weights table description')
    // The grid is only partially revealed during the walk.
    await expect(page.getByTestId('weight-fse-grid')).toBeVisible()

    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: { type: string }) => s.type === 'zstd:weights-init'))
    })
    await expect(page.getByTestId('step-description')).toContainText('Initialize the two weight-decoding FSE states')

    // Back on a weight step: both streams render, the sibling parked.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: { type: string }) => s.type === 'zstd:huffman-weight'))
    })
    await expect(page.getByTestId('weight-stream-1')).toBeVisible()
    await expect(page.getByTestId('weight-stream-2')).toBeVisible()
    await expect(page.getByTestId('weights-region-strip')).toBeVisible()
    await expect(page.getByTestId('weights-region-strip')).toContainText('table ')
    await expect(page.getByTestId('weights-region-strip')).toContainText('bitstream ')

    // Away from the weight steps it disappears.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: { type: string }) => s.type === 'zstd:sequence'))
    })
    await expect(page.getByTestId('weight-fse-grid')).toHaveCount(0)
  })
})
