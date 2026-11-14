import { expect, test } from '@playwright/test'

test.describe('loading a built-in sample and walking the decode', () => {
  test('loads the dynamic sample and shows the workbench', async ({ page }) => {
    await page.goto('/')
    await expect(page.getByTestId('sample-picker')).toBeVisible()

    await page.getByTestId('sample-dynamic').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-bar')).toContainText('sample-dynamic.txt.gz')
    await expect(page.getByTestId('member-tree')).toContainText('Member #0')
    await expect(page.getByTestId('member-tree')).toContainText('dynamic Huffman')
    await expect(page.getByTestId('step-inspector')).toBeVisible()
  })

  test('steps through the decode with buttons and keyboard', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-dynamic').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    const counter = page.getByTestId('step-counter')
    const initial = await counter.textContent()

    await page.getByTestId('next-step').click()
    const afterNext = await counter.textContent()
    expect(afterNext).not.toBe(initial)

    await page.keyboard.press('ArrowRight')
    const afterKey = await counter.textContent()
    expect(afterKey).not.toBe(afterNext)

    await page.keyboard.press('ArrowLeft')
    const afterLeft = await counter.textContent()
    expect(afterLeft).not.toBe(afterKey)
    // ArrowLeft retraced exactly one step: back to where "next" left us.
    expect(afterLeft).toBe(afterNext)
  })

  test('the step inspector follows the timeline', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-dynamic').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    const description = page.getByTestId('step-description')
    const first = await description.textContent()

    // Jump ahead in the timeline via the scrubber.
    await page.getByTestId('timeline-scrubber').fill('40')
    await page.keyboard.press('ArrowRight')
    const later = await description.textContent()
    expect(later).toBeTruthy()
    expect(later).not.toBe(first)
  })

  test('all five tabs render their panels', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-dynamic').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    await page.getByTestId('tab-overview').click()
    await expect(page.getByTestId('overview-panel')).toBeVisible()
    await expect(page.getByTestId('gzip-header-card')).toContainText('MTIME')

    await page.getByTestId('tab-bitstream').click()
    await expect(page.getByTestId('bitstream-panel')).toBeVisible()
    await expect(page.getByTestId('bit-stream')).toBeVisible()
    await expect(page.getByTestId('hex-view')).toBeVisible()

    await page.getByTestId('tab-blocks').click()
    await expect(page.getByTestId('blocks-panel')).toBeVisible()
    await expect(page.getByTestId('block-detail')).toContainText('Block #')
    await expect(page.getByTestId('block-detail')).toContainText('step 1 — code-length alphabet')

    await page.getByTestId('tab-lz77').click()
    await expect(page.getByTestId('lz77-panel')).toBeVisible()
    await expect(page.getByTestId('lz77-window')).toBeVisible()

    await page.getByTestId('tab-output').click()
    await expect(page.getByTestId('output-panel')).toBeVisible()
    await expect(page.getByTestId('output-view')).toBeVisible()
  })

  test('the output view fills the available vertical space', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-dynamic').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    await page.getByTestId('tab-output').click()
    const box = await page.getByTestId('output-view').boundingBox()
    const viewport = page.viewportSize()
    expect(box).not.toBeNull()
    expect(viewport).not.toBeNull()
    // Well over half the viewport height (it used to be a fixed h-72 strip).
    expect(box!.height).toBeGreaterThan(viewport!.height * 0.6)

    // And it fits exactly: the panel's scroll container must not scroll
    // (the tab bar's height is no longer double-counted).
    const overflow = await page.evaluate(() => {
      const panel = document.querySelector('[data-testid="output-panel"]')!
      const scroller = panel.parentElement as HTMLElement
      return scroller.scrollHeight - scroller.clientHeight
    })
    expect(overflow).toBeLessThanOrEqual(1)
  })

  test('selecting a block jumps the timeline to its first step', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-dynamic').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // Walk into the middle of the block first.
    await page.getByTestId('timeline-scrubber').fill('200')

    await page.getByTestId('block-0-0').click()
    await expect(page.getByTestId('block-detail')).toContainText('BTYPE = 10')
    // A dynamic block renders three Huffman tables (code-length, litlen, dist).
    await expect(page.getByTestId('huffman-table').first()).toBeVisible()
    expect(await page.getByTestId('huffman-table').count()).toBe(3)
    // The timeline jumped to the block's first step.
    await expect(page.getByTestId('step-description')).toContainText('Block #0')
  })

  test('category filters reduce the visible step count', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-dynamic').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    const counter = page.getByTestId('step-counter')
    const before = await counter.textContent()

    await page.getByTestId('filter-token').uncheck()
    const after = await counter.textContent()
    expect(after).not.toBe(before)

    await page.getByTestId('filter-token').check()
    const restored = await counter.textContent()
    expect(restored).toBe(before)
  })

  test('playing the timeline advances the current step', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-dynamic').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    const counter = page.getByTestId('step-counter')
    const before = await counter.textContent()

    await page.getByTestId('play-pause').click()
    await expect
      .poll(async () => counter.textContent(), { timeout: 5000 })
      .not.toBe(before)
    await page.getByTestId('play-pause').click()
  })

  test('multi-member sample shows two members', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-multimember').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    await expect(page.getByTestId('member-tree')).toContainText('Member #0')
    await expect(page.getByTestId('member-tree')).toContainText('Member #1')
  })

  test('stored sample shows a stored block', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-stored').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    await expect(page.getByTestId('member-tree')).toContainText('stored')
    await page.getByTestId('block-0-0').click()
    await expect(page.getByTestId('block-detail')).toContainText('BTYPE = 00')
  })
})
