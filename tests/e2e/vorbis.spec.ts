import { expect, test, type Page } from '@playwright/test'

async function jumpTimeline(page: Page, to: 'start' | 'end'): Promise<void> {
  const scrubber = page.getByTestId('timeline-scrubber')
  await scrubber.evaluate((el, edge) => {
    const input = el as HTMLInputElement
    input.value = edge === 'end' ? input.max : '0'
    input.dispatchEvent(new Event('input', { bubbles: true }))
  }, to)
}

/** Count the spectrum's colored bars/curve pixels (gray text/background
 *  does not count). Used to prove the canvas fills only as steps decode. */
async function spectrumInk(page: Page): Promise<number> {
  return page.evaluate(() => {
    const canvas = document.querySelector('[data-testid="vorbis-spectrum-canvas"]') as HTMLCanvasElement
    const ctx = canvas.getContext('2d')!
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
    let ink = 0
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i]!
      const g = data[i + 1]!
      const b = data[i + 2]!
      const a = data[i + 3]!
      if (a === 0) continue
      const colored =
        (b > 180 && b > r * 1.8 && g > 80) || // sky bars
        (r > 180 && b > 120 && g < 160) || // pink bars
        (r > 120 && b > 180 && g < 180) || // violet floor/posts
        (r > 200 && g > 140 && b < 100) // amber current vector
      if (colored) ink++
    }
    return ink
  })
}

/** Blue waveform pixels (the background/grid/text do not count). */
async function waveformInk(page: Page): Promise<number> {
  return page.evaluate(() => {
    const canvas = document.querySelector('[data-testid="waveform-canvas"]') as HTMLCanvasElement
    const ctx = canvas.getContext('2d')!
    const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
    let ink = 0
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i]!
      const g = data[i + 1]!
      const b = data[i + 2]!
      const a = data[i + 3]!
      if (a > 0 && b > 120 && b > r * 1.5 && g > 60) ink++
    }
    return ink
  })
}

test.describe('Ogg Vorbis', () => {
  test('the sample opens with Audio, Spectrum, Blocks & Codes and packet scopes', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-vorbis-tone').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-tone.ogg')
    await expect(page.getByTestId('vorbis-sidebar')).toContainText('Ogg Vorbis stream')
    await expect(page.getByTestId('vorbis-sidebar')).toContainText('44,100 Hz')
    await expect(page.getByTestId('tab-audio')).toBeVisible()
    await expect(page.getByTestId('tab-spectrum')).toBeVisible()
    await expect(page.getByTestId('tab-blocks')).toBeVisible()
    await expect(page.getByTestId('tab-setup')).toHaveCount(0)
    await expect(page.getByTestId('tab-ec')).toHaveCount(0)
    await expect(page.getByTestId('tab-reservoir')).toHaveCount(0)

    // Comments live in Overview, not in the codes tab.
    await expect(page.getByTestId('vorbis-comments')).toContainText('vendor')

    // The sidebar selector is the MP3/AAC-style packet scrubber.
    await expect(page.getByTestId('segment-scrubber')).toBeVisible()
    await expect(page.getByTestId('vorbis-segment-size-20')).toBeVisible()

    await page.getByTestId('tab-audio').click()
    await expect(page.getByTestId('audio-panel')).toBeVisible()
    await expect(page.getByTestId('waveform-canvas')).toBeVisible()
    await expect(page.getByTestId('audio-playhead-overlay')).toBeVisible()
    await expect(page.getByTestId('audio-overview')).toBeVisible()
    await expect(page.getByTestId('wave-zoom-in')).toBeVisible()
    // The segment intro has decoded no PCM yet; walk to the end so the
    // waveform is fully painted before measuring its connectivity.
    await jumpTimeline(page, 'end')
    await page.waitForTimeout(300)
    expect(await waveformInk(page)).toBeGreaterThan(100)
    await expect(page.getByTestId('waveform-canvas')).toHaveAttribute('data-render-mode', 'envelope')

    // Medium zoom uses the AAC/MP3 connected polyline, not isolated
    // per-column min/max strokes; deep zoom switches to sample stems/dots.
    for (let i = 0; i < 12; i++) {
      if ((await page.getByTestId('waveform-canvas').getAttribute('data-render-mode')) === 'polyline') break
      await page.getByTestId('wave-zoom-in').click()
    }
    await expect(page.getByTestId('waveform-canvas')).toHaveAttribute('data-render-mode', 'polyline')
    for (let i = 0; i < 20; i++) {
      if ((await page.getByTestId('waveform-canvas').getAttribute('data-render-mode')) === 'samples') break
      await page.getByTestId('wave-zoom-in').click()
    }
    await expect(page.getByTestId('waveform-canvas')).toHaveAttribute('data-render-mode', 'samples')

    await page.getByTestId('tab-spectrum').click()
    await expect(page.getByTestId('spectrum-panel')).toBeVisible()
    await expect(page.getByTestId('vorbis-spectrum-canvas')).toBeVisible()
    await expect(page.getByTestId('vorbis-spectrum-packets')).toBeVisible()
    await jumpTimeline(page, 'start')
    await page.waitForTimeout(100)
    expect(await spectrumInk(page)).toBe(0)
    await jumpTimeline(page, 'end')
    await page.waitForTimeout(100)
    expect(await spectrumInk(page)).toBeGreaterThan(0)
    await page.getByTestId('vorbis-spectrum-residue').click()
    await page.getByTestId('vorbis-spectrum-floor').click()

    await page.getByTestId('tab-blocks').click()
    await jumpTimeline(page, 'start')
    await expect(page.getByTestId('vorbis-blocks')).toBeVisible()
    await expect(page.getByTestId('vorbis-packet-detail')).toBeVisible()
    await expect(page.getByTestId('vorbis-packet-detail')).toContainText('packet #0')
    await expect(page.getByTestId('huffman-tree')).toBeVisible()
    await expect(page.getByTestId('huffman-table')).toBeVisible()
    await expect(page.getByTestId('vorbis-blocks')).toContainText('Floor 0')
    await expect(page.getByTestId('vorbis-blocks')).not.toContainText('Comments')

    await page.getByTestId('tab-bitstream').click()
    await expect(page.getByTestId('bitstream-panel')).toContainText('Vorbis bitstream, LSB first')
    await expect(page.getByTestId('hex-view')).toBeVisible()
  })

  test('the packet scrubber zooms and opens the clicked segment', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-vorbis-tone').click()
    const scrubber = page.getByTestId('segment-scrubber')
    await expect(scrubber).toBeVisible()
    const before = Number(await scrubber.getAttribute('data-view-visible'))
    expect(before).toBeGreaterThan(1)
    await scrubber.hover()
    await page.mouse.wheel(0, -500)
    await expect
      .poll(async () => Number(await scrubber.getAttribute('data-view-visible')))
      .toBeLessThan(before)
    await scrubber.dblclick()
    await expect
      .poll(async () => Number(await scrubber.getAttribute('data-view-visible')))
      .toBe(before)
    const box = (await scrubber.boundingBox())!
    await scrubber.click({ position: { x: box.width * 0.75, y: box.height / 2 } })
    await expect(page.getByTestId('vorbis-sidebar')).toContainText('Segment 4')
    await expect(page.getByTestId('vorbis-scope-packet-80')).toBeVisible()
  })

  test('the Matroska Vorbis track opens the same native scope', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mkv-vp8-vorbis').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('mkv-track-1').click()
    await expect(page.getByTestId('vorbis-sidebar')).toContainText('Matroska Vorbis track')
    await expect(page.getByTestId('tab-audio')).toBeVisible()
    await expect(page.getByTestId('tab-spectrum')).toBeVisible()
    await expect(page.getByTestId('tab-blocks')).toBeVisible()
    await expect(page.getByTestId('tab-setup')).toHaveCount(0)
    await expect(page.getByTestId('scope-trail')).toContainText('Vorbis')
  })
})
