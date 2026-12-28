import { expect, test, type Page } from '@playwright/test'

async function goToFrameStep(page: Page, frameIndex: number, edge: 'start' | 'end'): Promise<void> {
  await page.evaluate(({ frameIndex, edge }) => {
    const app = document.querySelector('#app') as HTMLElement & {
      __vue_app__: { config: { globalProperties: { $pinia: any } } }
    }
    const pinia = app.__vue_app__.config.globalProperties.$pinia
    const fileStore = pinia._s.get('file')
    const timeline = pinia._s.get('timeline')
    const frame = fileStore.model.frames.get(frameIndex)
    if (!frame) throw new Error(`frame ${frameIndex} not decoded`)
    timeline.goTo(edge === 'start' ? frame.stepStart : frame.stepEnd - 1)
  }, { frameIndex, edge })
}

async function sample(page: Page, x: number, y: number): Promise<number[]> {
  return page.evaluate(({ x, y }) => {
    const container = document.querySelector('[data-testid="pixel-canvas-container"]') as HTMLElement
    const zoom = parseFloat(container.dataset.zoom!)
    const offsetX = parseFloat(container.dataset.offsetX!)
    const offsetY = parseFloat(container.dataset.offsetY!)
    const canvas = document.querySelector('[data-testid="image-canvas"]') as HTMLCanvasElement
    const ctx = canvas.getContext('2d')!
    return [...ctx.getImageData(Math.round(offsetX + x * zoom), Math.round(offsetY + y * zoom), 1, 1).data]
  }, { x, y })
}

test.describe('APNG', () => {
  test('the sample decodes lazily with a default image, frames and playback controls', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-png-apng').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-animated.png')
    await expect(page.getByTestId('png-sidebar')).toContainText('APNG animation')

    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('apng-image-panel')).toBeVisible()
    await expect(page.getByTestId('apng-frame-scrubber')).toBeVisible()
    await expect(page.getByTestId('apng-play')).toBeVisible()
    await expect(page.getByTestId('apng-role-animation')).toBeVisible()
    await expect(page.getByTestId('apng-role-default')).toBeVisible()
    await expect(page.getByTestId('apng-frame-readout')).toContainText('frame 0')

    // Frame 0 starts as a dim backdrop; its last scanline shows the
    // composited source frame.
    const start = await sample(page, 24.5, 16.5)
    await goToFrameStep(page, 0, 'end')
    await page.waitForTimeout(100)
    const end = await sample(page, 24.5, 16.5)
    expect(end[2]).toBeGreaterThan(start[2])

    // Frame 1 is a subrectangle blended over the previous canvas.
    await page.getByTestId('apng-frame-1').click()
    await expect(page.getByTestId('apng-frame-readout')).toContainText('frame 1')
    await goToFrameStep(page, 1, 'end')
    await page.waitForTimeout(100)
    const frame1 = await sample(page, 10.5, 15.5)
    expect(frame1[0]).toBeGreaterThan(100)

    // The raw frame view and the separate default image remain available.
    await page.getByTestId('apng-view-frame').click()
    await expect(page.getByTestId('apng-view-frame')).toHaveClass(/bg-sky-600/)
    await expect(page.getByTestId('apng-canvas')).toBeVisible()
    await page.getByTestId('apng-role-default').click()
    await expect(page.getByTestId('apng-frame-readout')).toContainText('default image')
    await expect(page.getByTestId('apng-role-default')).toHaveClass(/bg-sky-600/)

    // The Blocks & Codes tab follows the open frame's DEFLATE stream.
    await page.getByTestId('apng-role-animation').click()
    await page.getByTestId('apng-frame-2').click()
    await page.getByTestId('tab-blocks').click()
    await expect(page.getByTestId('block-detail')).toBeVisible()
    await expect(page.getByTestId('block-detail')).toContainText('Block #0')

    // The sidebar's frame list opens frames too.
    await page.getByTestId('apng-sidebar-frame-3').click()
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('apng-frame-readout')).toContainText('frame 3')
  })
})