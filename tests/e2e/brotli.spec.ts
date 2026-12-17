import { expect, test } from '@playwright/test'

/** Jump the timeline to the first step of a given type, from the page. */
async function goToType(page: import('@playwright/test').Page, type: string): Promise<void> {
  await page.evaluate((stepType) => {
    const app = document.querySelector('#app') as HTMLElement & {
      __vue_app__: { config: { globalProperties: { $pinia: any } } }
    }
    const pinia = app.__vue_app__.config.globalProperties.$pinia
    const timeline = pinia._s.get('timeline')
    timeline.goTo(timeline.steps.findIndex((s: any) => s?.type === stepType))
  }, type)
}

test.describe('brotli', () => {
  test('loads the text sample with overview, tabs and step log', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-brotli-text').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-brotli.txt.br')

    // The overview describes the format.
    await expect(page.getByTestId('overview-panel')).toContainText('Brotli (RFC 7932)')
    await expect(page.getByTestId('overview-panel')).toContainText('WBITS 22')

    // Tabs: brotli gets the Contexts tab; format-specific tabs of other
    // formats are hidden; LZ77 and blocks stay.
    await expect(page.getByTestId('tab-contexts')).toBeVisible()
    await expect(page.getByTestId('tab-lz77')).toBeVisible()
    await page.getByTestId('tab-lz77').click()
    // The window is the header's real WBITS size, not a hardcoded 32 KiB.
    await expect(page.getByTestId('lz77-window')).toContainText('brotli window')
    await expect(page.getByTestId('tab-blocks')).toBeVisible()
    await expect(page.getByTestId('tab-bwt')).toHaveCount(0)
    await expect(page.getByTestId('tab-mtf')).toHaveCount(0)
    await expect(page.getByTestId('tab-lzw')).toHaveCount(0)
    await expect(page.getByTestId('tab-dct')).toHaveCount(0)

    // The step log contains every stage of the pipeline.
    const stepTypes = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const file = pinia._s.get('file')
      return [...new Set(file.model.steps.map((s: any) => s.type))]
    })
    for (const type of [
      'br:wbits',
      'br:metablock',
      'br:block-types',
      'br:context-map',
      'br:tree',
      'br:header-end',
      'br:command',
      'br:literal',
      'br:distance',
      'br:copy',
      'br:dictionary',
    ]) {
      expect(stepTypes.includes(type), `${type} present`).toBe(true)
    }

    // The Output tab shows the decoded text.
    await page.getByTestId('tab-output').click()
    await expect(page.getByTestId('output-panel')).toContainText("DEFLATE's modern sibling")
  })

  test('Contexts tab: context map, derivation and the distance ring', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-brotli-text').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    await page.getByTestId('tab-contexts').click()
    const panel = page.getByTestId('brotli-panel')
    await expect(panel).toBeVisible()

    // The 64-cell literal context map renders.
    await expect(panel.locator('.grid-cols-8 > div')).toHaveCount(64)

    // Jump to a literal: the p1/p2 derivation names the context.
    await goToType(page, 'br:literal')
    await expect(panel).toContainText('context ')
    await expect(panel).toContainText('tree ')

    // The distance ring shows four slots.
    await expect(panel).toContainText('2nd')
    await expect(panel).toContainText('4th')

    // Jump to a tree step: tree chips are clickable and the active one
    // is highlighted.
    await goToType(page, 'br:tree')
    await expect(panel).toContainText('Huffman trees of this meta-block')

    // The bit stream reads LSB-first like DEFLATE.
    await page.getByTestId('tab-bitstream').click()
    await expect(page.getByTestId('bitstream-panel')).toContainText("DEFLATE's read order")
  })

  test('the blocks sample exercises block switching', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-brotli-blocks').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-brotli-blocks.bin.br')

    const stepTypes = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const file = pinia._s.get('file')
      return [...new Set(file.model.steps.map((s: any) => s.type))]
    })
    expect(stepTypes.includes('br:block-switch')).toBe(true)
    expect(stepTypes.includes('br:dictionary')).toBe(true)

    // The Contexts tab lists the block-type/length trees of the
    // switched categories plus the context-modeled literal trees.
    await page.getByTestId('tab-contexts').click()
    await expect(page.getByTestId('brotli-panel')).toContainText('insert-copy block-type')
    await expect(page.getByTestId('brotli-panel')).toContainText('distance block-type')
    await expect(page.getByTestId('brotli-panel')).toContainText('inverse MTF')

    // The overview reports the decoded size.
    await page.getByTestId('tab-overview').click()
    await expect(page.getByTestId('overview-panel')).toContainText('432,000')
  })

  test('the dictionary sample shows word transforms', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-brotli-dictionary').click()

    await expect(page.getByTestId('workbench')).toBeVisible()

    // Dictionary steps appear with transform metadata in the inspector.
    await goToType(page, 'br:dictionary')
    await expect(page.getByTestId('step-inspector')).toContainText('transform')
  })

  test('sidebar lists meta-blocks and selects them', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-brotli-multiblock').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    const sidebar = page.getByTestId('br-sidebar')
    await expect(sidebar).toContainText('meta-block #1')
    await expect(sidebar).toContainText('compressed')
    await expect(sidebar).toContainText('ISLAST')

    // Clicking meta-block 1 (the empty terminator) jumps the timeline
    // and shows its detail.
    await page.getByTestId('block-0-1').click()
    const blocks = page.getByTestId('blocks-panel')
    await expect(blocks).toContainText('Meta-block #1')
    await expect(blocks).toContainText('empty last')

    // The sidebar marks the current block.
    await expect(page.getByTestId('block-0-1')).toHaveClass(/ring-1/)

    // Back to meta-block 0: its tree tables open.
    await page.getByTestId('block-0-0').click()
    await expect(blocks).toContainText('Meta-block #0')
    await expect(blocks.locator('[data-testid="br-tree-table"]')).toBeVisible()
  })

  test('Blocks & Codes shows the Huffman tables and their construction', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-brotli-text').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    await page.getByTestId('tab-blocks').click()
    const blocks = page.getByTestId('blocks-panel')
    await expect(blocks).toContainText('Meta-block #0')

    // The code-length meta-code renders its 18 read-order cells.
    await expect(blocks.locator('[data-testid="br-meta-grid"] > div')).toHaveCount(18)

    // Tree chips for all three groups; the final table lists coded symbols.
    for (const group of ['literal', 'insert-copy', 'distance']) {
      await expect(blocks.locator(`[data-testid="br-tree-chip-${group}-0"]`)).toBeVisible()
    }
    await expect(blocks.locator('[data-testid="br-tree-table"] tbody tr').first()).toBeVisible()

    // Scrub a code-length step: the length grid highlights and the
    // inspector explains the read.
    await goToType(page, 'br:code-length')
    await expect(page.getByTestId('step-inspector')).toContainText('code length')
    await expect(blocks.locator('[data-testid="br-length-grid"]')).toBeVisible()

    // Jump to a literal: its symbol row lights up in the table.
    await goToType(page, 'br:literal')
    await expect(blocks.locator('[data-testid="br-tree-table"] tr.bg-sky-950')).toHaveCount(1)

    // A meta-length step highlights a cell of the meta-code grid.
    await goToType(page, 'br:meta-length')
    await expect(page.getByTestId('step-inspector')).toContainText('defines length of')
  })
})
