import { expect, test } from '@playwright/test'

test.describe('LZ4', () => {
  test('loads the text sample with overview, sidebar and the LZ77 window', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-lz4-text').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-lz4.txt.lz4')

    // The overview describes the format.
    await expect(page.getByTestId('overview-panel')).toContainText('LZ4 frame format v1.6')

    // The sidebar lists the frame with its checksum badge.
    const sidebar = page.getByTestId('lz4-sidebar')
    await expect(sidebar).toContainText('frame #0')
    await expect(sidebar).toContainText('xxh32 ✓')

    // Tabs: LZ4 gets the LZ77 window; blocks is hidden (the sidebar is
    // the structure view). The window is the honest 64 KiB BLOCK —
    // LZ4 has no sliding window.
    await expect(page.getByTestId('tab-lz77')).toBeVisible()
    await expect(page.getByTestId('tab-blocks')).toHaveCount(0)
    await page.getByTestId('tab-lz77').click()
    await expect(page.getByTestId('lz77-window')).toContainText('64 KiB LZ4 block window')

    // The step log covers the format vocabulary.
    const stepTypes = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const file = pinia._s.get('file')
      return [...new Set(file.model.steps.map((s: any) => s.type))]
    })
    for (const type of [
      'lz4:magic',
      'lz4:descriptor',
      'lz4:block-header',
      'lz4:token',
      'lz4:literals',
      'lz4:match',
      'lz4:content-checksum',
    ]) {
      expect(stepTypes.includes(type), `${type} present`).toBe(true)
    }

    // Jump to a match: the inspector explains offset and overlap.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: any) => s?.type === 'lz4:match'))
    })
    await expect(page.getByTestId('step-inspector')).toContainText('offset')
    await expect(page.getByTestId('step-inspector')).toContainText('overlapping')

    // A token step explains the nibbles.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: any) => s?.type === 'lz4:token'))
    })
    await expect(page.getByTestId('step-inspector')).toContainText('literal length')
    await expect(page.getByTestId('step-inspector')).toContainText('match nibble')

    // The Output tab shows the decoded text with amber match bytes.
    await page.getByTestId('tab-output').click()
    await expect(page.getByTestId('output-panel')).toContainText('compression ratio for speed')
  })

  test('the multiblock sample: sidebar blocks are clickable', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-lz4-multiblock').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    const sidebar = page.getByTestId('lz4-sidebar')
    await expect(sidebar).toContainText('block #1')

    // Clicking a block jumps the timeline into its commands.
    await page.getByTestId('block-0-1').click()
    await expect(page.getByTestId('lz4-sidebar')).toContainText('block #1')
    const inBlock = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const view = pinia._s.get('view')
      const block = view.selectedBlock
      return block ? timeline.current >= block.stepStart && timeline.current < block.stepEnd : false
    })
    expect(inBlock).toBe(true)
  })

  test('the runs sample shows the overlapping self-copy', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-lz4-runs').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: any) => s?.type === 'lz4:match'))
    })
    await expect(page.getByTestId('step-inspector')).toContainText('overlapping — the pattern repeats')
  })

  test('the stored sample: raw blocks are shown as stored', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-lz4-stored').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    await expect(page.getByTestId('lz4-sidebar')).toContainText('stored')
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: any) => s?.type === 'lz4:raw-block'))
    })
    await expect(page.getByTestId('step-inspector')).toContainText('copied verbatim')
  })
})
