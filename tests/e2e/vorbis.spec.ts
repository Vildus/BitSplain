import { expect, test } from '@playwright/test'

test.describe('Ogg Vorbis', () => {
  test('the sample opens with Audio, Spectrum, Setup and packet scopes', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-vorbis-tone').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-tone.ogg')
    await expect(page.getByTestId('vorbis-sidebar')).toContainText('Ogg Vorbis stream')
    await expect(page.getByTestId('vorbis-sidebar')).toContainText('44,100 Hz')
    await expect(page.getByTestId('tab-audio')).toBeVisible()
    await expect(page.getByTestId('tab-spectrum')).toBeVisible()
    await expect(page.getByTestId('tab-setup')).toBeVisible()
    await expect(page.getByTestId('tab-blocks')).toBeVisible()
    await expect(page.getByTestId('tab-ec')).toHaveCount(0)
    await expect(page.getByTestId('tab-reservoir')).toHaveCount(0)

    await page.getByTestId('tab-audio').click()
    await expect(page.getByTestId('audio-panel')).toBeVisible()
    await expect(page.getByTestId('waveform-canvas')).toBeVisible()
    await page.waitForTimeout(300)
    const painted = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="waveform-canvas"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let lit = 0
      for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) lit++
      return lit
    })
    expect(painted).toBeGreaterThan(1000)

    await page.getByTestId('tab-spectrum').click()
    await expect(page.getByTestId('spectrum-panel')).toBeVisible()
    await expect(page.getByTestId('vorbis-spectrum-canvas')).toBeVisible()
    await page.getByTestId('vorbis-spectrum-residue').click()

    await page.getByTestId('tab-setup').click()
    await expect(page.getByTestId('vorbis-setup')).toBeVisible()
    await expect(page.getByTestId('huffman-tree')).toBeVisible()
    await expect(page.getByTestId('huffman-table')).toBeVisible()
    await expect(page.getByTestId('vorbis-setup')).toContainText('Floor 0')

    await page.getByTestId('tab-blocks').click()
    await expect(page.getByTestId('vorbis-packet-detail')).toBeVisible()
    await expect(page.getByTestId('vorbis-packet-detail')).toContainText('packet #0')

    await page.getByTestId('tab-bitstream').click()
    await expect(page.getByTestId('bitstream-panel')).toContainText('Vorbis bitstream, LSB first')
    await expect(page.getByTestId('hex-view')).toBeVisible()
  })

  test('the Matroska Vorbis track opens the same native scope', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mkv-vp8-vorbis').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('mkv-track-1').click()
    await expect(page.getByTestId('vorbis-sidebar')).toContainText('Matroska Vorbis track')
    await expect(page.getByTestId('tab-audio')).toBeVisible()
    await expect(page.getByTestId('tab-spectrum')).toBeVisible()
    await expect(page.getByTestId('tab-setup')).toBeVisible()
    await expect(page.getByTestId('scope-trail')).toContainText('Vorbis')
  })
})