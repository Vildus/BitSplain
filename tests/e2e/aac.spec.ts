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
    await expect(page.getByTestId('aac-spectral-huffman')).toBeVisible()
    await expect(page.getByTestId('aac-mini-spectrum')).toBeVisible()
    await expect(page.getByTestId('aac-frame-detail')).toContainText('spectral Huffman decode')
    // Grid: row 1 = code table | spectrum; row 2 = the tree, full width.
    const spectralTable = await page.getByTestId('aac-spectral-huffman-table').boundingBox()
    const spectralTree = await page.getByTestId('aac-spectral-huffman-tree').boundingBox()
    expect(spectralTree!.y).toBeGreaterThan(spectralTable!.y + spectralTable!.height - 2)
    expect(spectralTree!.width).toBeGreaterThan(spectralTable!.width * 1.5)
    // The standard shared table: code order by default, symbol order on demand.
    const spectralTableView = page.getByTestId('aac-spectral-huffman-table')
    await expect(spectralTableView.getByTestId('huffman-table')).toBeVisible()
    await expect(spectralTableView.getByTestId('huffman-sort-canonical')).toHaveClass(/bg-sky-600/)
    const spectralLengths = (await spectralTableView.locator('tbody tr td:nth-child(3)').allTextContents()).map(Number)
    expect(spectralLengths).toEqual([...spectralLengths].sort((a, b) => a - b))
    await spectralTableView.getByTestId('huffman-sort-symbol').click()
    const spectralSymbols = (await spectralTableView.locator('tbody tr td:first-child').allTextContents()).map(Number)
    expect(spectralSymbols).toEqual([...spectralSymbols].sort((a, b) => a - b))

    // Section data: a real band map with the current section outlined.
    await goToStep(page, "s?.type === 'aac:section'")
    await expect(page.getByTestId('aac-section-band-map')).toBeVisible()
    await expect(page.getByTestId('aac-frame-detail')).toContainText('section data (band codebooks)')
    await expect(page.getByTestId('aac-frame-detail')).toContainText('long window')

    // Scalefactors: the Huffman tree/table and the gain lane.
    await goToStep(page, "s?.type === 'aac:scalefactor'")
    await expect(page.getByTestId('aac-scalefactor-huffman')).toBeVisible()
    await expect(page.getByTestId('aac-scalefactor-band-map')).toBeVisible()
    await expect(page.getByTestId('aac-frame-detail')).toContainText('scalefactor Huffman decode')
    const scalefactorTable = await page.getByTestId('aac-scalefactor-huffman-table').boundingBox()
    const scalefactorTree = await page.getByTestId('aac-scalefactor-huffman-tree').boundingBox()
    expect(scalefactorTree!.y).toBeGreaterThan(scalefactorTable!.y + scalefactorTable!.height - 2)
    expect(scalefactorTree!.width).toBeGreaterThan(scalefactorTable!.width * 1.5)
    const scalefactorTableView = page.getByTestId('aac-scalefactor-huffman-table')
    await expect(scalefactorTableView.getByTestId('huffman-table')).toBeVisible()
    await expect(scalefactorTableView.getByTestId('huffman-sort-canonical')).toHaveClass(/bg-sky-600/)
    const scalefactorLengths = (await scalefactorTableView.locator('tbody tr td:nth-child(3)').allTextContents()).map(Number)
    expect(scalefactorLengths).toEqual([...scalefactorLengths].sort((a, b) => a - b))
    await scalefactorTableView.getByTestId('huffman-sort-symbol').click()
    const scalefactorSymbols = (await scalefactorTableView.locator('tbody tr td:first-child').allTextContents()).map(Number)
    expect(scalefactorSymbols).toEqual([...scalefactorSymbols].sort((a, b) => a - b))

    await page.getByTestId('tab-spectrum').click()
    await expect(page.getByTestId('spectrum-panel')).toBeVisible()
    await expect(page.getByTestId('spectrum-canvas')).toBeVisible()
    await expect(page.getByTestId('aac-scalefactor-lane')).toBeVisible()
    await expect(page.getByTestId('spectrum-panel')).toContainText('dequantized AAC MDCT coefficients')
    await expect(page.getByTestId('spectrum-panel')).toContainText('scalefactor gain per band')
    await expect(page.getByTestId('spectrum-panel')).toContainText('lines decoded')
    // The toggle deactivates the lane in place (no layout shift).
    const laneBox = await page.getByTestId('aac-scalefactor-lane').evaluate((el) => ({
      top: (el as HTMLElement).offsetTop,
      width: (el as HTMLElement).offsetWidth,
      height: (el as HTMLElement).offsetHeight,
    }))
    await page.getByTestId('aac-scalefactors-toggle').click()
    await expect(page.getByTestId('aac-scalefactor-lane')).toBeVisible()
    const laneAfter = await page.getByTestId('aac-scalefactor-lane').evaluate((el) => ({
      top: (el as HTMLElement).offsetTop,
      width: (el as HTMLElement).offsetWidth,
      height: (el as HTMLElement).offsetHeight,
    }))
    expect(laneAfter).toEqual(laneBox)
    await page.getByTestId('spectrum-channel-1').click()
    await expect(page.getByTestId('spectrum-panel')).toContainText('channel 1')

    // The Audio tab paints the synthesized PCM (go to a synthesis step
    // first — spectral steps precede the frame's own PCM).
    await goToStep(page, "s?.type === 'aac:synthesis' && s.frameIndex === 1")
    await page.getByTestId('tab-audio').click()
    await expect(page.getByTestId('audio-panel')).toBeVisible()
    await expect(page.getByTestId('waveform-canvas')).toBeVisible()
    await expect(page.getByTestId('audio-playhead-overlay')).toBeVisible()
    await expect(page.getByTestId('audio-playhead-time')).toContainText('playhead')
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

    // The playback cursor is a full-height amber line over the waveform,
    // not a separate strip: playing advances it, pausing freezes it.
    const overlay = page.getByTestId('audio-playhead-overlay')
    await page.getByTestId('audio-play').click()
    await expect
      .poll(async () => Number(await overlay.getAttribute('data-playhead-sample')))
      .toBeGreaterThan(0)
    await page.getByTestId('audio-play').click()
    const pausedAt = Number(await overlay.getAttribute('data-playhead-sample'))
    await page.waitForTimeout(150)
    expect(Number(await overlay.getAttribute('data-playhead-sample'))).toBe(pausedAt)
    const cursorPixels = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="audio-playhead-overlay"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let amber = 0
      for (let i = 0; i < data.length; i += 4) {
        if (data[i]! > 200 && data[i + 1]! > 140 && data[i + 2]! < 100) amber++
      }
      return amber
    })
    expect(cursorPixels).toBeGreaterThan(10)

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

  test('the Audio tab shows the exact AAC overlap-add decomposition', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-aac-tone').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await goToStep(page, "s?.type === 'aac:synthesis' && s.frameIndex === 1")
    await page.getByTestId('tab-audio').click()
    await expect(page.getByTestId('audio-panel')).toBeVisible()
    await page.getByTestId('aac-overlap-toggle').click()
    const wave = page.getByTestId('waveform-canvas')
    await expect(wave).toHaveAttribute('data-overlap-current', '1')
    await expect(wave).toHaveAttribute('data-overlap-previous', '0')
    const inspector = page.getByTestId('aac-overlap-inspector')
    await expect(inspector).toBeVisible()
    await expect(inspector).toContainText('previous tail (A)')
    await expect(inspector).toContainText('current head (B)')
    await expect(inspector).toContainText('mixed (A+B)')
    await expect(inspector).toContainText('windowed saved-tail contribution')
    await page.waitForTimeout(200)
    const ink = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="aac-overlap-inspector-canvas"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let lit = 0
      for (let i = 0; i < data.length; i += 4) {
        const [r, g, b] = [data[i]!, data[i + 1]!, data[i + 2]!]
        if (r > 40 || g > 60 || b > 80) lit++
      }
      return lit
    })
    expect(ink).toBeGreaterThan(50)
  })
})