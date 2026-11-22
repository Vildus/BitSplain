import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from '@playwright/test'

test.describe('7z', () => {
  test('loads the solid sample with sidebar, files tab, blocks and model', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-7z-solid').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-solid.7z')

    // The sidebar lists the folder (LZMA) and the file table.
    const sidebar = page.getByTestId('7z-sidebar')
    await expect(sidebar).toContainText('folder #0')
    await expect(sidebar).toContainText('LZMA')
    await expect(sidebar).toContainText('src/notes.txt')
    await expect(sidebar).toContainText('CRC ✓')

    // The container steps include the encoded-header decode (the first
    // thing on the timeline is the end header's LZMA stream).
    const hasHeaderDecode = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const file = pinia._s.get('file')
      return file.model.steps.some((s: any) => s?.type === 'lzma:literal')
    })
    expect(hasHeaderDecode).toBe(true)

    // The Files tab lists entries with methods and CRCs.
    await page.getByTestId('tab-files').click()
    await expect(page.getByTestId('7z-files-panel')).toBeVisible()
    await expect(page.getByTestId('7z-file-table')).toContainText('src/blob.bin')
    await expect(page.getByTestId('7z-file-table')).toContainText('LZMA')

    // Blocks & Codes shows the coder chain sandwich + substream strip.
    await page.getByTestId('tab-blocks').click()
    await expect(page.getByTestId('7z-folder-detail')).toBeVisible()
    await expect(page.getByTestId('7z-folder-detail')).toContainText('LZMA')
    await expect(page.getByTestId('7z-substream-strip')).toBeVisible()
    await expect(page.getByTestId('7z-folder-detail')).toContainText('src/notes.txt')

    // The Model tab renders the probability grids from the folder's
    // LZMA steps.
    await page.getByTestId('tab-model').click()
    await expect(page.getByTestId('model-panel')).toBeVisible()
    const cells = page.locator('[data-testid="model-panel"] div[style*="rgb"]')
    expect(await cells.count()).toBeGreaterThan(1000)
  })

  test('the non-solid sample: file decode buttons open folders and jump', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-7z-nonsolid').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // Three folders in the sidebar; open the last one.
    await expect(page.getByTestId('7z-sidebar')).toContainText('folder #2')
    await page.getByTestId('block-0-2').click()
    await expect(page.getByTestId('7z-sidebar')).toContainText('◀')

    const info = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const file = pinia._s.get('file')
      const timeline = pinia._s.get('timeline')
      return {
        folder: file.activeSevenzFolder?.index,
        crcOk: file.activeSevenzFolder?.crcOk,
        step: timeline.current,
      }
    })
    expect(info.folder).toBe(2)
    expect(info.crcOk).toBe(true)
    expect(info.step).toBeGreaterThan(0)
  })

  test('a corrupted 7z upload surfaces its error', async ({ page }) => {
    const dir = mkdtempSync(join(tmpdir(), '7z-e2e-'))
    const src = join(dir, 'a.txt')
    writeFileSync(src, 'corruption target — the folder CRC must catch this\n')
    const archive = join(dir, 'corrupt.7z')
    execFileSync('7z', ['a', '-bd', '-m0=lzma', archive, src], { stdio: 'pipe' })
    const bytes = readFileSync(archive)
    // Flip a byte in the packed data (between the signature header and
    // the end header).
    const dataStart = 32
    const dataEnd = bytes.length - 120
    bytes[Math.floor((dataStart + dataEnd) / 2)]! ^= 0xff
    writeFileSync(archive, bytes)

    await page.goto('/')
    await page.setInputFiles('[data-testid="file-input"]', archive)
    await expect(page.getByTestId('workbench')).toBeVisible()
    // The folder CRC mismatch surfaces in the sidebar (or the container
    // failed loudly) — never a blank screen.
    await expect(
      page
        .getByTestId('7z-sidebar')
        .getByText(/CRC ✗|exceeds|error|invalid|truncat|mismatch/i)
        .first(),
    ).toBeVisible({ timeout: 8000 })
  })
})
