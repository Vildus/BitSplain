import { expect, test } from '@playwright/test'

test.describe('MP4 files', () => {
  test('the container loads: the box tree, the samples, and the bit stream fields', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mp4-baseline').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    // The overview summarizes the container.
    await expect(page.getByTestId('overview-panel')).toContainText('MP4 (ISO BMFF)')
    await expect(page.getByTestId('overview-panel')).toContainText('1 track')
    await expect(page.getByTestId('overview-panel')).not.toContainText('error')
    await expect(page.getByTestId('overview-panel')).toContainText('sync samples (I-frames)')

    // The sidebar: the box tree and the sample list with the I-frame.
    await expect(page.getByTestId('mp4-sidebar')).toContainText('4 samples · 1 sync (I-frame)')
    // Expand the path down to stsd (moov → trak → mdia → minf → stbl).
    for (const type of ['moov', 'trak', 'mdia', 'minf', 'stbl']) {
      await page.locator(`[data-testid^="mp4-box-toggle-${type}-"]`).first().click()
    }
    await expect(page.getByTestId('mp4-sidebar')).toContainText('mvhd')
    await expect(page.getByTestId('mp4-sidebar')).toContainText('stsd')

    // Clicking a box jumps the timeline to its step; the step
    // inspector shows a box step.
    await page.locator('[data-testid^="mp4-box-stsd-"]').first().click()
    await expect(page.getByTestId('mp4-sidebar')).toBeVisible()
    // The bit stream tab: MP4 fields are big-endian, byte-aligned.
    await page.getByTestId('tab-bitstream').click()
    await expect(page.getByTestId('bitstream-panel')).toBeVisible()
    await expect(page.getByTestId('bitstream-panel')).toContainText('box stream, big-endian and byte-aligned')

    // Jump to a field step (ftyp's major_brand) via the first steps.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      timeline.goTo(1) // ftyp.major_brand
    })
    await expect(page.getByTestId('bitstream-panel')).toContainText('isom')
  })
})
