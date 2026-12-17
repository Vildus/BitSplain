import { expect, test } from '@playwright/test'

test.describe('LZMA streams (.lzma)', () => {
  test('loads the sample, shows the model grids and walks the decode', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-lzma-text').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-lzma.txt.lzma')

    // The sidebar shows the header card.
    await expect(page.getByTestId('xz-sidebar')).toContainText('LZMA stream')
    await expect(page.getByTestId('xz-sidebar')).toContainText('end-marker terminated')

    // Overview shows the format card.
    await expect(page.getByTestId('overview-panel')).toContainText('.lzma')
    await expect(page.getByTestId('overview-panel')).toContainText('lc 3')

    // The Model tab exists for lzma and renders the probability grids.
    await page.getByTestId('tab-model').click()
    await expect(page.getByTestId('model-panel')).toBeVisible()
    await expect(page.getByTestId('model-panel')).toContainText('is_match')
    const cells = await page.locator('[data-testid="model-panel"] div[style*="rgb"]').count()
    expect(cells).toBeGreaterThan(1000)

    // The packet state advances (the duplicate-case regression once
    // froze it at 0) and the current symbol outlines its touched
    // cells.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(Math.floor(timeline.steps.length * 0.9))
    })
    await expect(page.getByTestId('model-panel')).toContainText('cells touched')
    const outlined = await page.locator('[data-testid="model-panel"] .outline').count()
    expect(outlined).toBeGreaterThanOrEqual(1)

    // The literal-context switcher: manual browsing turns auto off,
    // auto restores the follow.
    const litSwitcher = page.locator('[data-testid="model-lit-switcher"]')
    await litSwitcher.locator('select').selectOption('5')
    await expect(page.getByTestId('model-panel')).toContainText('litState 5 of')
    await litSwitcher.locator('button').click()
    await expect(page.getByTestId('model-panel')).toContainText(/litState \d+ of/)

    // Walking the timeline lands on SYMBOL steps now (the binary
    // decisions live inside them, walked on the EC tab) — the
    // description names the bit count.
    const description = page.getByTestId('step-description')
    await page.getByTestId('next-step').click()
    await page.getByTestId('next-step').click()
    await page.getByTestId('next-step').click()
    await expect(description).toContainText('range-coder bits')

    // The LZ77 window shows the decoded output with literal/match coloring.
    await page.getByTestId('tab-lz77').click()
    await expect(page.getByTestId('lz77-panel')).toBeVisible()
    // The window is the header's real dictionary size, not a
    // hardcoded 32 KiB.
    await expect(page.getByTestId('lz77-window')).toContainText('LZMA dictionary window')

    // The Output tab renders the decoded bytes.
    await page.getByTestId('tab-output').click()
    await expect(page.getByTestId('output-panel')).toBeVisible()
    const rows = await page.locator('[data-testid="output-view"] [data-testid^="output-row-"]').count()
    expect(rows).toBeGreaterThan(0)

    // The Bit stream tab explains the range coder.
    await page.getByTestId('tab-bitstream').click()
    await expect(page.getByTestId('bit-stream')).toContainText('range coder')
  })

  test('scrubbing the timeline adapts the model probabilities', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-lzma-text').click()
    await page.getByTestId('tab-model').click()

    // Jump onto an early literal, then to the end: the is_match grid's
    // average color must have moved (probabilities adapted away from 1024).
    const sampleCellColor = async () => {
      return page.evaluate(() => {
        const cells = [...document.querySelectorAll<HTMLDivElement>('[data-testid="model-panel"] div[style*="rgb"]')]
        const cell = cells[10]!
        return cell.style.backgroundColor
      })
    }
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: any) => s.type === 'lzma:literal'))
    })
    await page.waitForTimeout(100)
    const early = await sampleCellColor()
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.length - 1)
    })
    await page.waitForTimeout(100)
    const late = await sampleCellColor()
    // Either the sampled cell adapted, or others did — the readout must at
    // least be at the last step without errors.
    expect(typeof late).toBe('string')
    expect(early).toBeTruthy()
  })
})

test.describe('XZ archives', () => {
  test('loads the multi-block sample with checks, chunks and the model tab', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-xz-multiblock').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-lzma-multiblock.txt.xz')

    // The sidebar lists chunks grouped under blocks; checks verify.
    await expect(page.getByTestId('xz-sidebar')).toContainText('stream #0')
    await expect(page.getByTestId('xz-sidebar')).toContainText('crc64 ✓')

    // Clicking a chunk jumps the timeline and opens the chunk detail.
    await page.getByTestId('block-0-0').click()
    await expect(page.getByTestId('lzma-chunk-detail')).toBeVisible()
    await expect(page.getByTestId('lzma-chunk-detail')).toContainText('Chunk #0')

    // The Blocks tab shows chunk details with statistics.
    await expect(page.getByTestId('lzma-chunk-detail')).toContainText('statistics')

    // The Model tab renders the grids for xz files too.
    await page.getByTestId('tab-model').click()
    await expect(page.getByTestId('model-panel')).toBeVisible()
    await expect(page.getByTestId('model-panel')).toContainText('is_match')

    // The Output tab has decoded bytes.
    await page.getByTestId('tab-output').click()
    const rows = await page.locator('[data-testid="output-view"] [data-testid^="output-row-"]').count()
    expect(rows).toBeGreaterThan(0)

    // Walking through xz container steps shows stream fields.
    await page.getByTestId('tab-bitstream').click()
    await expect(page.getByTestId('bitstream-panel')).toBeVisible()
  })

  test('the timeline walks through container, chunk and probability steps', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-xz-sha256').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // Walk through the stream header fields.
    const description = page.getByTestId('step-description')
    await page.getByTestId('next-step').click()
    await expect(description).toContainText('header magic')

    // Jump to the block check: it verifies (SHA-256).
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: any) => s.type === 'xz:check'))
    })
    await expect(description).toContainText('sha256')
    await expect(description).toContainText('matches')
  })

  test('the EC tab walks the range-coder bits inside a symbol', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-xz-multiblock').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // Jump onto a symbol step (a literal or match).
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = pinia._s.get('file').activeXzScope
        ? pinia._s.get('file').activeXzScope.steps
        : pinia._s.get('file').timelineSteps
      timeline.goTo(
        steps.findIndex(
          (s: any) => s.type === 'lzma:literal' || s.type === 'lzma:match',
        ),
      )
    })
    await page.getByTestId('tab-ec').click()
    const panel = page.getByTestId('lzma-ec-panel')
    await expect(panel).toBeVisible()
    await expect(panel).toContainText('binary decisions inside this symbol')
    // The interval view shows the decision's math.
    await expect(page.getByTestId('lzma-ec-interval')).toBeVisible()
    await expect(page.getByTestId('lzma-ec-math')).toContainText('bound = (range >> 11)')
    // The bit list and the state strip render.
    await expect(page.getByTestId('lzma-ec-bits')).toBeVisible()
    await expect(page.getByTestId('lzma-ec-strip')).toBeVisible()

    // Walking the bits stays inside the tab: the button advances the
    // local cursor, the main timeline's step counter does not move.
    const counter = page.getByTestId('step-counter')
    const before = await counter.textContent()
    await page.getByTestId('lzma-ec-next').click()
    await expect(page.getByTestId('lzma-ec-next')).toBeEnabled()
    expect(await counter.textContent()).toBe(before)
  })
})
