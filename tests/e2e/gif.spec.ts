import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from '@playwright/test'

test.describe('GIF', () => {
  test('loads the animated sample with sidebar, image tab and player', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-gif-animated').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-animated.gif')

    // The sidebar lists the six frames with loop info.
    const sidebar = page.getByTestId('gif-sidebar')
    await expect(sidebar).toContainText('GIF89a')
    await expect(sidebar).toContainText('loop: forever')
    await expect(sidebar).toContainText('frame #5')

    // The Image tab paints the canvas and shows the frame scrubber.
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('gif-image-panel')).toBeVisible()
    await expect(page.getByTestId('gif-canvas')).toBeVisible()
    await expect(page.getByTestId('gif-play-button')).toBeVisible()
    await expect(page.getByTestId('gif-frame-scrubber')).toBeVisible()
    const cells = page.getByTestId('gif-frame-scrubber')!.locator('button')
    await expect(cells).toHaveCount(6)

    // Frame 0 is decoded eagerly: the canvas paints. Jump to the END of
    // the codes first (fully revealed), then back to the start — the
    // dim overlay over undecoded pixels must cover most of the screen.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const idx = timeline.steps.map((s: any) => s?.type).lastIndexOf('gif:code')
      timeline.goTo(idx)
    })
    await page.waitForTimeout(300)
    const snapshot = async () =>
      page.evaluate(() => {
        const canvas = document.querySelector(
          '[data-testid="gif-canvas"] canvas',
        ) as HTMLCanvasElement
        const ctx = canvas.getContext('2d')!
        const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
        return { data: Array.from(data), w: canvas.width, h: canvas.height }
      })
    const revealed = await snapshot()
    expect(revealed.data.filter((v) => v > 0).length).toBeGreaterThan(1000)

    // Back to the very start: undecoded pixels are dimmed.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(0)
    })
    await page.waitForTimeout(300)
    const dimmed = await snapshot()
    let differing = 0
    for (let i = 0; i < revealed.data.length; i += 4) {
      const a = revealed.data.slice(i, i + 4)
      const b = dimmed.data.slice(i, i + 4)
      if (a.some((v, k) => Math.abs(v - b[k]!) > 24)) differing++
    }
    expect(differing).toBeGreaterThan(revealed.w * revealed.h * 0.5)

    // The Bit stream tab works at a code step (the NaN bug: the frame
    // decoder's dead reader produced NaN bit ranges and an empty view).
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: any) => s?.type === 'gif:code') + 10)
    })
    await page.getByTestId('tab-bitstream').click()
    await expect(page.getByTestId('bitstream-panel')).toBeVisible()
    await expect(page.getByTestId('bitstream-panel')).not.toContainText('NaN')

    // The LZW tab: code readout, width plot and the dictionary.
    await page.getByTestId('tab-lzw').click()
    await expect(page.getByTestId('lzw-panel')).toBeVisible()
    await expect(page.getByTestId('lzw-width-plot')).toBeVisible()
    await expect(page.getByTestId('lzw-dictionary')).toBeVisible()

    // Back to the image tab: the frame scrubber opens another frame
    // (and the sidebar marks it current).
    await page.getByTestId('tab-image').click()
    await cells.nth(2).click()
    await expect(sidebar).toContainText('◀')
    const frameInfo = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const file = pinia._s.get('file')
      return { index: file.activeGifFrame?.index, codes: file.activeGifFrame?.codeCount }
    })
    expect(frameInfo.index).toBe(2)
    expect(frameInfo.codes).toBeGreaterThan(0)
  })

  test('the interlaced sample decodes with the interlace flag', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-gif-interlaced').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('gif-sidebar')).toContainText('interlaced')
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('gif-frame-readout')).toContainText('interlaced')
  })

  test('the Blocks & Codes tab shows the frame detail and the app keeps working', async ({
    page,
  }) => {
    await page.goto('/')
    await page.getByTestId('sample-gif-animated').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // The blocks tab renders the GIF frame detail (it used to crash the
    // whole view — the panel fell through to the DEFLATE BlockDetail).
    await page.getByTestId('tab-blocks').click()
    await expect(page.getByTestId('gif-frame-detail')).toBeVisible()
    await expect(page.getByTestId('gif-frame-detail')).toContainText('Frame #0')

    // Tab switching after visiting the blocks tab still works.
    await page.getByTestId('tab-lzw').click()
    await expect(page.getByTestId('lzw-panel')).toBeVisible()
    await page.getByTestId('tab-overview').click()
    await expect(page.getByTestId('overview-panel')).toBeVisible()
    await page.getByTestId('tab-blocks').click()
    await expect(page.getByTestId('gif-frame-detail')).toBeVisible()
  })

  test('a corrupted GIF upload surfaces its error', async ({ page }) => {
    const dir = mkdtempSync(join(tmpdir(), 'gif-e2e-'))
    const base = join(dir, 'corrupt.gif')
    writeFileSync(base, Buffer.from('GIF89a' + 'x'.repeat(30)))
    const bytes = readFileSync(base)
    bytes[20] = 0x77 // garbage block byte
    writeFileSync(base, bytes)

    await page.goto('/')
    await page.setInputFiles('[data-testid="file-input"]', base)
    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('gif-sidebar').getByText(/error|unknown block/i).first()).toBeVisible()
    void execFileSync
  })
})
