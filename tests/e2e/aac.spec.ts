import { expect, test } from '@playwright/test'

async function goToStep(page: import('@playwright/test').Page, predicate: string): Promise<void> {
  await page.evaluate((expr) => {
    const app = document.querySelector('#app') as HTMLElement & {
      __vue_app__: { config: { globalProperties: { $pinia: any } } }
    }
    const pinia = app.__vue_app__.config.globalProperties.$pinia
    const timeline = pinia._s.get('timeline')
    const steps = timeline.steps
    // The predicate is a source expression over `s`, mirroring the other
    // e2e specs' in-page step searches.
    const find = new Function('s', `return (${expr})`)
    timeline.goTo(steps.findIndex((s: any) => s && find(s)))
  }, predicate)
}

test.describe('AAC audio', () => {
  test('the ADTS sample has Audio, Spectrum, Blocks & Codes and Overview', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-aac-tone').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-tone.aac')
    await expect(page.getByTestId('aac-sidebar')).toContainText('AAC-LC stream')
    await expect(page.getByTestId('aac-sidebar')).toContainText('ADTS transport')
    await expect(page.getByTestId('aac-sidebar')).toContainText('44,100 Hz')
    await expect(page.getByTestId('aac-sidebar')).toContainText('frames in this segment')
    await expect(page.getByTestId('segment-scrubber')).toBeVisible()

    // AAC has no MP3 bit-reservoir tab.
    await expect(page.getByTestId('tab-audio')).toBeVisible()
    await expect(page.getByTestId('tab-spectrum')).toBeVisible()
    await expect(page.getByTestId('tab-blocks')).toBeVisible()
    await expect(page.getByTestId('tab-reservoir')).toHaveCount(0)

    await goToStep(page, "s?.type === 'aac:spectral'")
    await expect(page.getByTestId('step-inspector')).toContainText('spectral')

    await page.getByTestId('tab-blocks').click()
    await expect(page.getByTestId('aac-frame-detail')).toBeVisible()
    await expect(page.getByTestId('aac-frame-detail')).toContainText('Sections')
    await expect(page.getByTestId('aac-frame-detail')).toContainText('Scalefactors')
    await expect(page.getByTestId('aac-frame-detail')).toContainText('Current spectral tuple')

    await page.getByTestId('tab-spectrum').click()
    await expect(page.getByTestId('spectrum-panel')).toBeVisible()
    await expect(page.getByTestId('spectrum-canvas')).toBeVisible()
    await expect(page.getByTestId('spectrum-panel')).toContainText('dequantized AAC MDCT coefficients')
    await expect(page.getByTestId('spectrum-panel')).toContainText('lines decoded')
    await page.getByTestId('spectrum-channel-1').click()
    await expect(page.getByTestId('spectrum-panel')).toContainText('channel 1')

    // The Audio tab paints the synthesized PCM (go to a synthesis step
    // first — spectral steps precede the frame's own PCM).
    await goToStep(page, "s?.type === 'aac:synthesis' && s.frameIndex === 1")
    await page.getByTestId('tab-audio').click()
    await expect(page.getByTestId('audio-panel')).toBeVisible()
    await expect(page.getByTestId('waveform-canvas')).toBeVisible()
    await page.waitForTimeout(250)
    const painted = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="waveform-canvas"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let lit = 0
      for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) lit++
      return lit
    })
    expect(painted).toBeGreaterThan(100)

    await page.getByTestId('tab-overview').click()
    await expect(page.getByTestId('overview-panel')).toContainText('AAC-LC')
    await expect(page.getByTestId('overview-panel')).toContainText('how AAC decodes')
    await expect(page.getByTestId('overview-panel')).toContainText('channel configuration 2')
  })

  test('the MP4 AAC track opens the same AAC scope', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mp4-aac').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-aac.mp4')

    const row = page.locator('[data-testid^="mp4-track-"]', { hasText: 'AAC' }).first()
    await expect(row).toContainText('decodable')
    await row.click()
    await expect(page.getByTestId('aac-sidebar')).toContainText('AAC-LC')
    await expect(page.getByTestId('aac-sidebar')).toContainText('AudioSpecificConfig')
    await expect(page.getByTestId('audio-panel')).toBeVisible()
    await expect(page.getByTestId('scope-trail')).toContainText('AAC')

    await page.getByTestId('scope-trail-file-0').click()
    await expect(page.getByTestId('mp4-sidebar')).toBeVisible()
  })

  test('the MKV AAC track opens the same AAC scope', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mkv-aac').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-aac.mkv')

    const row = page.locator('[data-testid^="mkv-track-"]', { hasText: 'AAC' }).first()
    await expect(row).toContainText('decodable')
    await row.click()
    await expect(page.getByTestId('aac-sidebar')).toContainText('AAC-LC')
    await expect(page.getByTestId('aac-sidebar')).toContainText('AudioSpecificConfig')
    await expect(page.getByTestId('audio-panel')).toBeVisible()
    await expect(page.getByTestId('scope-trail')).toContainText('AAC')

    await page.getByTestId('scope-trail-file-0').click()
    await expect(page.getByTestId('mkv-sidebar')).toBeVisible()
  })
})