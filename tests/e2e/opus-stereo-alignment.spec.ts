import { copyFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'

import { corpusPath, ensureCorpus, runScript } from '../helpers/corpus'

import { expect, test } from '@playwright/test'

test.describe('Ogg Opus stereo waveform alignment', () => {
  test('the amber current-packet band tracks the decode, not 2× ahead (stereo)', async ({ page }) => {
    // A stereo corpus fixture: for stereo, a ×channels bug in the sample
    // offsets puts every marker at double position — invisible on mono.
    // Self-generating: the corpus (and its oracle) builds under
    // .corpus/ on the first run — nothing is expected to pre-exist.
    const corpus = ensureCorpus('opus-corpus', () => runScript('make-opus-corpus.py'))
    const fixtures = corpusPath('e2e-fixtures')
    mkdirSync(fixtures, { recursive: true })
    const stereoPath = join(fixtures, 'stereo.opus')
    copyFileSync(join(corpus, 'tones-stereo.opus'), stereoPath)

    await page.goto('/')
    await page.setInputFiles('[data-testid="file-input"]', stereoPath)
    await expect(page.getByTestId('workbench')).toBeVisible()

    await page.getByTestId('tab-audio').click()
    await expect(page.getByTestId('opus-audio-panel')).toBeVisible()

    // Open a packet mid-segment (the first segment holds 20 packets): the
    // amber band marks the packet under the cursor, the painted fill holds
    // the packets before it. Measure both as fractions of the canvas width.
    await page.getByTestId('tab-overview').click()
    await page.getByTestId('opus-packet-10').click()
    await page.getByTestId('tab-audio').click()
    await page.waitForTimeout(300)

    const { amberLeft, paintedX, width } = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="opus-waveform"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      const w = canvas.width
      const h = canvas.height
      const isAmber = (i: number) =>
        data[i]! > 180 && data[i + 1]! > 110 && data[i + 2]! < 120 && data[i + 3]! > 0
      // The amber band's outline: the leftmost strong-amber column.
      let amberLeft = -1
      for (let x = 0; x < w && amberLeft < 0; x++) {
        for (let y = 0; y < h; y++) {
          if (isAmber((y * w + x) * 4)) {
            amberLeft = x
            break
          }
        }
      }
      // The painted boundary: the leftmost hatch pixel (the dim diagonal
      // strokes start exactly where the decoded audio ends).
      let paintedX = -1
      for (let x = 0; x < w && paintedX < 0; x++) {
        for (let y = 0; y < h; y++) {
          const i = (y * w + x) * 4
          // Hatch: grayish, dimmer than the waveform, not amber.
          if (
            data[i + 3]! > 0 &&
            Math.abs(data[i]! - data[i + 1]!) < 24 &&
            data[i]! > data[i + 2]! + 14 &&
            data[i]! < 150 &&
            !isAmber(i)
          ) {
            paintedX = x
            break
          }
        }
      }
      return { amberLeft, paintedX, width: w }
    })

    // Packet 10 of 20: the painted boundary sits at ≈50% of the canvas
    // (10 packets of 20 decoded); the amber band starts at the same
    // place (the band covers packet 10, whose audio is arriving). The
    // ×channels bug put the amber at 2× — off the canvas or at 100%.
    expect(paintedX).toBeGreaterThan(width * 0.3)
    expect(paintedX).toBeLessThan(width * 0.75)
    expect(amberLeft).toBeGreaterThan(width * 0.3)
    expect(amberLeft).toBeLessThan(width * 0.75)
    // And the two agree within one packet's width (±6% of the canvas).
    expect(Math.abs(amberLeft - paintedX)).toBeLessThan(width * 0.06 + 4)
  })
})
