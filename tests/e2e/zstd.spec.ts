import { expect, test } from '@playwright/test'

test.describe('zstandard archives', () => {
  test('loads the zstd sample and walks the decode', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-zstd-dynamic').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-dynamic.txt.zst')

    // The sidebar lists frames and blocks.
    await expect(page.getByTestId('zstd-sidebar')).toContainText('Frame #0')
    await expect(page.getByTestId('zstd-sidebar')).toContainText('XXH64 ✓')

    // Overview shows frames with checksum verification.
    await expect(page.getByTestId('overview-panel')).toContainText('Frames')
    await expect(page.getByTestId('overview-panel')).toContainText('XXH64 ✓ verified')

    // Blocks tab shows the zstd block detail with FSE tables.
    await page.getByTestId('tab-blocks').click()
    await expect(page.getByTestId('zstd-block-detail')).toContainText('Block #')
    await expect(page.getByTestId('zstd-block-detail')).toContainText('FSE tables')
    await expect(page.getByTestId('zstd-block-detail')).toContainText('accuracy log')

    // Stepping through the timeline changes the current step.
    const counter = page.getByTestId('step-counter')
    const initial = await counter.textContent()
    await page.getByTestId('next-step').click()
    expect(await counter.textContent()).not.toBe(initial)

    // The LZ77 window shows sequence matches once stepped onto one —
    // with the frame's REAL window size (windowLog), not a hardcoded
    // 32 KiB.
    await page.getByTestId('tab-lz77').click()
    await expect(page.getByTestId('lz77-window')).toBeVisible()
    await expect(page.getByTestId('lz77-window')).toContainText('zstd window')
  })

  test('the long-run zstd sample shows giant matches', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-zstd-rle').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // 35,001 bytes in a single compressed block with 2 sequences.
    await expect(page.getByTestId('zstd-sidebar')).toContainText('2 seq')
    await page.getByTestId('tab-blocks').click()
    await expect(page.getByTestId('zstd-block-detail')).toContainText('34,997')
  })

  test('the bit stream tab follows each zstd stream convention', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-zstd-dynamic').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    await page.getByTestId('tab-bitstream').click()
    // At a frame header step (forward): little-endian, LSB-first.
    await expect(page.getByTestId('bit-stream')).toContainText('LSB-first')

    // Jump to a Huffman literal (reverse stream): MSB-first within each
    // byte, read backwards from the end — and the highlighted cells are
    // the literal's exact code bits.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: any) => s.type === 'zstd:literal'))
    })
    await expect(page.getByTestId('bit-stream')).toContainText('MSB-first')
    await expect(page.getByTestId('bit-stream')).toContainText('BACKWARDS')
  })
})
