import { expect, test } from '@playwright/test'

test.describe('Ogg Opus container', () => {
  test('the packet scrubber zooms, reports timing and opens the clicked segment', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-opus-tone').click()
    const scrubber = page.getByTestId('segment-scrubber')
    await expect(scrubber).toBeVisible()
    const before = Number(await scrubber.getAttribute('data-view-visible'))
    expect(before).toBeGreaterThan(1)

    // Hover reports the packet's TOC-derived timing and byte size.
    await scrubber.hover()
    await expect(page.getByTestId('scrubber-hover-info')).toBeVisible()
    await expect(page.getByTestId('scrubber-hover-info')).toContainText('packet #')
    await expect(page.getByTestId('scrubber-hover-info')).toContainText('t=')

    // Wheel zooms toward the cursor; double-click fits again.
    await page.mouse.wheel(0, -500)
    await expect
      .poll(async () => Number(await scrubber.getAttribute('data-view-visible')))
      .toBeLessThan(before)
    await scrubber.dblclick()
    await expect
      .poll(async () => Number(await scrubber.getAttribute('data-view-visible')))
      .toBe(before)

    // A click opens the segment containing that packet and lands the
    // timeline on the packet's first step.
    const visible = Number(await scrubber.getAttribute('data-view-visible'))
    const packetIndex = Math.floor(visible * 0.75)
    const segmentStart = Math.floor(packetIndex / 20) * 20
    const box = (await scrubber.boundingBox())!
    await scrubber.click({ position: { x: box.width * 0.75, y: box.height / 2 } })
    await expect(page.getByTestId('opus-sidebar')).toContainText(
      `packets ${segmentStart}–${segmentStart + 19}`,
    )
    // Packet rows keep the container's packet index (OpusHead + OpusTags
    // are packets 0 and 1), so audio packet N is row N + 2.
    await expect(page.getByTestId(`opus-scope-packet-${segmentStart + 2}`)).toBeVisible()
  })

  test('loads the sample: pages, headers and packets on the timeline', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-opus-tone').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-tone.opus')

    // The overview describes the stream.
    await expect(page.getByTestId('overview-panel')).toContainText('Ogg Opus')
    await expect(page.getByTestId('overview-panel')).toContainText('page CRCs OK')

    // The sidebar carries the stream header and the packet scrubber.
    await expect(page.getByTestId('opus-sidebar')).toBeVisible()
    await expect(page.getByTestId('opus-sidebar')).toContainText('CRCs ✓')
    await expect(page.getByTestId('segment-scrubber')).toBeVisible()
    await expect(page.getByTestId('opus-packet-grid')).toBeVisible()
    await expect(page.getByTestId('opus-packet-0')).toBeVisible()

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

    // Clicking a packet (in the Overview grid) lazily decodes it AND the
    // timeline switches to JUST its steps (the container's page/packet
    // steps are gone) — starting at the TOC byte, with its bit fields in
    // the Bit Stream view.
    await page.getByTestId('tab-overview').click()
    await page.getByTestId('opus-packet-0').click()
    await page.getByTestId('tab-bitstream').click()
    await expect(page.getByTestId('step-description')).toContainText('TOC')
    await expect(page.getByTestId('step-description')).toContainText('celt FB')
    await expect(page.getByTestId('bit-legend')).toBeVisible()
    await expect(page.getByTestId('legend-opus-config-argument')).toContainText('config')
    await expect(page.getByTestId('legend-opus-code-structure')).toContainText('frame count code')

    // The packet's steps are the WHOLE timeline now: the breadcrumb shows
    // the scope, and stepping stays inside the packet.
    await expect(page.getByTestId('scope-breadcrumb')).toContainText('segment 0 — packets 0–19')
    for (let i = 0; i < 6; i++) await page.getByTestId('next-step').click()
    await expect(page.getByTestId('scope-breadcrumb')).toContainText('walk the decode')

    // The breadcrumb returns to the container scope: its steps (Ogg pages,
    // OpusHead) are back and the packet grid highlights where the timeline
    // sits.
    await page.getByTestId('breadcrumb-container').click()
    // The breadcrumb disappears (no packet open) and the packet grid is
    // back — the container scope owns the timeline again.
    await expect(page.getByTestId('scope-breadcrumb')).toBeHidden()
    await page.getByTestId('tab-overview').click()
    await expect(page.getByTestId('opus-packet-grid')).toBeVisible()
  })
})
