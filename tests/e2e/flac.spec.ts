import { expect, test } from '@playwright/test'

test.describe('FLAC audio', () => {
  test('loads the chords sample with segments, audio tab and frame details', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-flac-chords').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-chords.flac')

    // The sidebar shows the stream summary and the segment scrubber.
    await expect(page.getByTestId('flac-sidebar')).toContainText('44,100 Hz')
    await expect(page.getByTestId('flac-sidebar')).toContainText('segments')
    await expect(page.getByTestId('segment-scrubber')).toBeVisible()
    // Segment 1 is decoded automatically.
    await expect(page.getByTestId('flac-sidebar')).toContainText('segment 1 of')

    // The Audio tab renders the waveform canvas.
    await page.getByTestId('tab-audio').click()
    await expect(page.getByTestId('audio-panel')).toBeVisible()
    await expect(page.getByTestId('waveform-canvas')).toBeVisible()

    // Progressive painting: at the start almost nothing is drawn; jumping
    // deep into the segment paints most of the lanes.
    const paintedAt = async () => {
      return page.evaluate(() => {
        const canvas = document.querySelector('[data-testid="waveform-canvas"]') as HTMLCanvasElement
        const ctx = canvas.getContext('2d')!
        const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
        let lit = 0
        for (let i = 3; i < data.length; i += 4) {
          if (data[i]! > 0 && (data[i - 3]! !== 11 || data[i - 2]! !== 18 || data[i - 1]! !== 32)) lit++
        }
        return lit
      })
    }
    await page.waitForTimeout(300)
    const early = await paintedAt()
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.length - 1)
    })
    await page.waitForTimeout(300)
    const late = await paintedAt()
    expect(late).toBeGreaterThan(early)

    // The Blocks tab shows the frame detail with Rice partitions.
    await page.getByTestId('tab-blocks').click()
    await expect(page.getByTestId('flac-frame-detail')).toBeVisible()
    await expect(page.getByTestId('flac-frame-detail')).toContainText('Frame #')
    await expect(page.getByTestId('rice-partition-grid')).toBeVisible()

    // The Bit stream tab renders MSB-first.
    await page.getByTestId('tab-bitstream').click()
    await expect(page.getByTestId('bitstream-panel')).toBeVisible()
  })

  test('the segment scrubber and size selector load other segments', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-flac-chords').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // Clicking deep into the scrubber decodes that segment.
    await page.getByTestId('segment-scrubber').click({ position: { x: 400, y: 40 } })
    await page.waitForTimeout(200)
    const segmentLabel = await page.getByTestId('flac-sidebar').textContent()
    expect(segmentLabel).toContain('segment ')

    // Changing the segment size re-decodes the current position.
    await page.getByTestId('segment-size-1').click()
    await page.waitForTimeout(200)
    await expect(page.getByTestId('flac-sidebar')).toContainText('segment ')

    // The metadata block list jumps the timeline.
    const counter = page.getByTestId('step-counter')
    const before = await counter.textContent()
    await page.getByTestId('flac-sidebar').getByText('STREAMINFO').click()
    await page.waitForTimeout(100)
    expect(await counter.textContent()).not.toBe(before)
  })

  test('the play button toggles playback state', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-flac-sweep').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('tab-audio').click()

    const button = page.getByTestId('play-button')
    await expect(button).toContainText('play segment')
    await button.click()
    await expect(button).toContainText('pause')
    await button.click()
    await expect(button).toContainText('play segment')
  })

  test('silence and noise samples decode (constant + verbatim subframes)', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-flac-silence').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('flac-sidebar')).toContainText('segment 1 of 1')

    await page.getByTestId('sample-flac-noise').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    // Noise = many steps; the step counter shows a large number.
    const counter = await page.getByTestId('step-counter').textContent()
    expect(counter).toMatch(/\d{4,}/)
  })
})
