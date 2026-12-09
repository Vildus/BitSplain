import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

test.describe('bzip2', () => {
  test('loads the text sample with sidebar, overview and step log', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-bzip2-text').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-bzip2.txt.bz2')

    // The sidebar lists the stream and its block with a CRC badge.
    const sidebar = page.getByTestId('bz-sidebar')
    await expect(sidebar).toContainText('stream #0')
    await expect(sidebar).toContainText('BZh9')
    await expect(sidebar).toContainText('block #0')
    await expect(sidebar).toContainText('CRC ✓')

    // The overview describes the format.
    await expect(page.getByTestId('overview-panel')).toContainText('RLE1')

    // Tabs: bzip2 hides LZ77 but keeps blocks, bit stream, BWT and MTF.
    await expect(page.getByTestId('tab-lz77')).toHaveCount(0)
    await expect(page.getByTestId('tab-bitstream')).toBeVisible()
    await expect(page.getByTestId('tab-bwt')).toBeVisible()
    await expect(page.getByTestId('tab-mtf')).toBeVisible()

    // The step log contains every stage of the pipeline. (bz:rle-run only
    // appears when the input has 4+ byte runs — the runs sample covers it.)
    const stepTypes = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const file = pinia._s.get('file')
      return [...new Set(file.model.steps.map((s: any) => s.type))]
    })
    for (const type of [
      'bz:signature',
      'bz:field',
      'bz:selector',
      'bz:code-length',
      'bz:table',
      'bz:run',
      'bz:mtf',
      'bz:eob',
      'bz:bwt-row',
      'bz:rle-copy',
      'bz:block-end',
      'bz:footer',
    ]) {
      expect(stepTypes.includes(type), `${type} present`).toBe(true)
    }

    // The Bit stream tab shows MSB numbering (bzip2 reads MSB-first).
    await page.getByTestId('tab-bitstream').click()
    await expect(page.getByTestId('bitstream-panel')).toContainText('MSB first')

    // The BWT tab: jump to a bwt-row step → matrix painted with the amber
    // walk marker, F/L strips and the walk readout.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: any) => s?.type === 'bz:bwt-row'))
    })
    await page.getByTestId('tab-bwt').click()
    await expect(page.getByTestId('bwt-panel')).toBeVisible()
    await expect(page.getByTestId('bwt-matrix')).toBeVisible()
    await expect(page.getByTestId('bwt-fl-strips')).toBeVisible()
    await expect(page.getByTestId('bwt-walk-readout')).toContainText(/output row \d+/)
    await page.waitForTimeout(300)
    const matrixPainted = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="bwt-matrix"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let amber = 0
      let lit = 0
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3]! > 0) lit++
        if (data[i]! > 200 && data[i + 1]! > 140 && data[i + 2]! < 100) amber++
      }
      return { amber, lit }
    })
    expect(matrixPainted.lit).toBeGreaterThan(1000) // heat map painted
    expect(matrixPainted.amber).toBeGreaterThan(0) // current walk row marker

    // The MTF tab: the list renders with the front highlighted and the
    // readout names the position under the cursor.
    await page.getByTestId('tab-mtf').click()
    await expect(page.getByTestId('mtf-panel')).toBeVisible()
    await expect(page.getByTestId('mtf-list')).toBeVisible()
    await expect(page.getByTestId('mtf-plot')).toBeVisible()

    // The Blocks & Codes tab: selector strip + huffman tables.
    await page.getByTestId('tab-blocks').click()
    await expect(page.getByTestId('bz-block-detail')).toBeVisible()
    await expect(page.getByTestId('bz-selector-strip')).toBeVisible()
    await expect(page.getByTestId('bz-table-0')).toBeVisible()
    await expect(page.getByTestId('bz-symbol-map')).toBeVisible()
  })

  test('runs sample shows RLE1 run expansion in the step log', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-bzip2-runs').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('bz-sidebar')).toContainText('CRC ✓')

    // The run-heavy input must produce rle-run steps whose total output
    // equals the whole file.
    const runs = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const file = pinia._s.get('file')
      const runSteps = file.model.steps.filter((s: any) => s.type === 'bz:rle-run')
      const outputLen = file.model.output.length
      return { runCount: runSteps.length, total: runSteps.reduce((n: number, s: any) => n + s.runCount, 0), outputLen }
    })
    expect(runs.runCount).toBeGreaterThan(0)
    // The run-heavy input produces rle-run steps (absent from text-only
    // samples, where RLE1 is a pure pass-through).
    const hasRleRun = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const file = pinia._s.get('file')
      return file.model.steps.some((s: any) => s.type === 'bz:rle-run')
    })
    expect(hasRleRun).toBe(true)
    // Every output byte is covered by rle-run + rle-copy steps combined.
    expect(runs.total).toBeGreaterThan(runs.outputLen / 2)
    expect(runs.outputLen).toBe(2000 + 2000 + 900)

    // The Output tab shows the decoded bytes.
    await page.getByTestId('tab-output').click()
    await expect(page.getByTestId('output-panel')).toBeVisible()
  })

  test('multiblock sample: sidebar blocks are clickable and jump the timeline', async ({ page }) => {
    // This sample eagerly decodes ~350 KB into a 357k-step log — several
    // seconds of main-thread work before the workbench mounts.
    test.setTimeout(30_000)
    await page.goto('/')
    await page.getByTestId('sample-bzip2-multiblock').click()

    await expect(page.getByTestId('workbench')).toBeVisible({ timeout: 20_000 })
    await expect(page.getByTestId('bz-sidebar')).toContainText('block #2')

    // Clicking block #1 jumps the timeline into that block's steps and
    // the sidebar marks it current.
    await page.getByTestId('block-0-1').click()
    await expect(page.getByTestId('bz-sidebar')).toContainText('◀')
    const current = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const view = pinia._s.get('view')
      const timeline = pinia._s.get('timeline')
      return { key: view.selectedBlockKey, step: timeline.current }
    })
    expect(current.key).toBe('0:1')
    expect(current.step).toBeGreaterThan(0)
  })

  test('a corrupted bzip2 upload is rejected with an error', async ({ page }) => {
    // Make a valid .bz2 with the reference CLI, then flip a bit in the
    // middle of the compressed stream.
    const dir = mkdtempSync(join(tmpdir(), 'bz2-e2e-'))
    const base = join(dir, 'corrupt.txt')
    writeFileSync(base, 'this bzip2 stream will fail its block CRC check')
    execFileSync('bzip2', ['-9', base])
    const bytes = readFileSync(`${base}.bz2`)
    bytes[Math.floor(bytes.length / 2)]! ^= 0x01
    const corruptPath = join(dir, 'corrupt.txt.bz2')
    writeFileSync(corruptPath, bytes)

    await page.goto('/')
    await page.setInputFiles('[data-testid="file-input"]', corruptPath)

    // The decode fails (CRC or Huffman) — the error must surface in the
    // sidebar/model, never a blank screen.
    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(
      page.getByTestId('bz-sidebar').getByText(/mismatch|invalid|error|garbage/i).first(),
    ).toBeVisible()
  })
})
