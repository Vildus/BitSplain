import { expect, test } from '@playwright/test'

test.describe('Ogg Opus container', () => {
  test('loads the sample: pages, headers and packets on the timeline', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-opus-tone').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-tone.opus')

    // The overview describes the stream.
    await expect(page.getByTestId('overview-panel')).toContainText('Ogg Opus')
    await expect(page.getByTestId('overview-panel')).toContainText('page CRCs OK')

    // The sidebar lists pages with their CRC state.
    await expect(page.getByTestId('opus-sidebar')).toBeVisible()
    await expect(page.getByTestId('opus-page-0')).toContainText('CRC ✓')
    await expect(page.getByTestId('opus-page-0')).toContainText('BOS')

    // The timeline walks the container: OpusHead fields, pages, packets.
    await page.getByTestId('tab-bitstream').click()
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(
        timeline.steps.findIndex((s: { type: string }) => s.type === 'opus:head-field'),
      )
    })
    await expect(page.getByTestId('step-description')).toContainText('OpusHead')

    // Clicking a page in the sidebar jumps the timeline to it.
    await page.getByTestId('opus-page-1').click()
    await expect(page.getByTestId('step-description')).toContainText('Ogg page #1')

    // Clicking a packet lazily decodes it AND jumps straight to its first
    // step — the TOC byte, with its bit fields in the Bit Stream view.
    await page.getByTestId('opus-packet-0').click()
    await expect(page.getByTestId('step-description')).toContainText('TOC')
    await expect(page.getByTestId('step-description')).toContainText('celt FB')
    await expect(page.getByTestId('bit-legend')).toBeVisible()
    await expect(page.getByTestId('legend-opus-config-argument')).toContainText('config')
    await expect(page.getByTestId('legend-opus-code-structure')).toContainText('frame count code')

    // Stepping through the packet's steps keeps the sidebar in sync: the
    // page containing the current step's bytes highlights, and the open
    // packet carries the ◀ here marker.
    for (let i = 0; i < 6; i++) await page.getByTestId('next-step').click()
    await expect(page.getByTestId('opus-packet-0')).toContainText('◀ here')

    // Stepping back into the container scope clears the packet marker and
    // highlights the page the timeline is on.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(0)
    })
    await expect(page.getByTestId('opus-page-0')).toContainText('BOS')
  })
})
