import { expect, test } from '@playwright/test'

test.describe('Ogg Opus audio', () => {
  test('the Audio tab decodes in segments: waveform, energy map, player, packet interaction', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-opus-tone').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // The Audio tab appears for Opus and decodes the first segment on mount.
    await page.getByTestId('tab-audio').click()
    const panel = page.getByTestId('opus-audio-panel')
    await expect(panel).toBeVisible()
    await expect(panel).toContainText('48 kHz · 1 channel')
    await expect(panel).toContainText('packets')

    // The waveform paints: a 440 Hz tone at full scale fills the lane.
    await page.waitForTimeout(300)
    const waveInk = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="opus-waveform"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let lit = 0
      for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) lit++
      return lit
    })
    expect(waveInk).toBeGreaterThan(1000)

    // The energy map paints the tone's harmonics: the sample is a 440 Hz +
    // 1320 Hz tone, so the low bands (~200–600 Hz, ~1.2–1.4 kHz rows) must
    // be hotter than the empty high bands.
    const mapColors = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="opus-energy-map"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      // Mean brightness of one band row over the DECODED columns only
      // (segment 0 paints the first stretch; the rest is background).
      const rowBrightness = (row: number) => {
        const y = Math.floor((row / 21) * canvas.height)
        let sum = 0
        let n = 0
        for (let x = 0; x < Math.floor(canvas.width * 0.12); x++) {
          const i = (y * canvas.width + x) * 4
          sum += data[i]! + data[i + 1]! + data[i + 2]!
          n++
        }
        return n ? sum / n : 0
      }
      // Band 2 ≈ 400–600 Hz (row 18 from the top), band 6 ≈ 1.2–1.4 kHz
      // (row 14); the top rows (bands 15+) carry no tone energy.
      return {
        band2: rowBrightness(18),
        band6: rowBrightness(14),
        high: rowBrightness(3),
      }
    })
    expect(mapColors.band2).toBeGreaterThan(mapColors.high + 120)
    expect(mapColors.band6).toBeGreaterThan(mapColors.high + 40)
    expect(mapColors.high).toBeLessThan(150)

    // The player: the play button starts segment playback (Web Audio).
    await expect(page.getByTestId('play-button')).toContainText('play segment')
    await page.getByTestId('play-button').click()
    await expect(page.getByTestId('play-button')).toContainText('pause')
    await page.getByTestId('play-button').click() // and back

    // The overview strip shows the decoded coverage + the active segment.
    await expect(page.getByTestId('opus-overview')).toBeVisible()

    // Clicking the ENERGY MAP opens that packet's decode: the timeline
    // jumps to its TOC step and the panel shows the packet's frames.
    await page.getByTestId('opus-energy-map').click({ position: { x: 40, y: 100 } })
    await expect(page.getByTestId('step-description')).toContainText('TOC')
    await expect(panel).toContainText('Open packet #')
    await expect(page.getByTestId('opus-frame-energies').first()).toBeVisible()

    // The opened packet is outlined in the energy map (amber pixels).
    await page.waitForTimeout(200)
    const outline = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="opus-energy-map"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let amber = 0
      for (let i = 0; i < data.length; i += 4) {
        const [r, g, b] = [data[i]!, data[i + 1]!, data[i + 2]!]
        if (r > 200 && g > 120 && b < 100) amber++
      }
      return amber
    })
    expect(outline).toBeGreaterThan(10)
  })

  test('the waveform navigates segments; the timeline stays put', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-opus-tone').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('tab-audio').click()
    await expect(page.getByTestId('opus-audio-panel')).toBeVisible()

    // Note the timeline position, then click deep into the waveform: the
    // audio view decodes through and switches segments — WITHOUT touching
    // the timeline (no re-decode of step scopes, no scope yank).
    const timelineBefore = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      return pinia._s.get('timeline').current
    })
    // The overview spans the WHOLE stream: clicking 60% into it seeks to
    // that segment (a fresh-state decode — uniform cost, no decode-through).
    const box = await page.getByTestId('opus-overview').boundingBox()
    await page.getByTestId('opus-overview').click({
      position: { x: Math.floor((box?.width ?? 400) * 0.6), y: 18 },
    })
    await page.waitForTimeout(400)
    const after = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const file = pinia._s.get('file')
      const decoded = [...(file.opusDecode?.segments?.values() ?? [])]
      const packets = decoded.reduce((n: number, s: { perPacket: unknown[] }) => n + s.perPacket.length, 0)
      return {
        current: pinia._s.get('timeline').current,
        packets,
        approximate: decoded.some((s: { approximate?: boolean }) => s.approximate),
      }
    })
    expect(after.current).toBe(timelineBefore)
    // The sample is 3 s ≈ 144 packets at 20 ms — clicking deep decodes
    // the target segment immediately (uniform cost) — marked approximate
    // (a fresh-state seek, not a decode-through).
    expect(after.packets).toBeGreaterThan(20)
    expect(after.approximate).toBe(true)
  })

  test('the overlap inspector shows the CELT previous tail, current head and mix', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-opus-tone').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('tab-audio').click()
    await expect(page.getByTestId('opus-audio-panel')).toBeVisible()

    // Open a CELT packet's decode from the energy map.
    await page.getByTestId('opus-energy-map').click({ position: { x: 40, y: 100 } })
    await expect(page.getByTestId('step-description')).toContainText('TOC')
    await page.getByTestId('opus-overlap-toggle').click()
    const inspector = page.getByTestId('opus-overlap-inspector')
    await expect(inspector).toBeVisible()
    await expect(inspector).toContainText('previous tail (A)')
    await expect(inspector).toContainText('mixed (A+B)')
    await expect(inspector).toContainText('no future audio is mixed in')
    await page.waitForTimeout(200)
    const ink = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="opus-overlap-inspector-canvas"]') as HTMLCanvasElement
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

  test('the overlap inspector follows packets in a later seeked segment', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-opus-tone').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('tab-audio').click()
    await expect(page.getByTestId('opus-audio-panel')).toBeVisible()

    // Seek the audio view to a later segment (a fresh-state decode).
    const box = await page.getByTestId('opus-overview').boundingBox()
    await page.getByTestId('opus-overview').click({
      position: { x: Math.floor((box?.width ?? 400) * 0.6), y: 18 },
    })
    await page.waitForTimeout(400)

    // Open a packet in that segment and walk to its steps. The old
    // flattened-index lookup resolved this to a packet from segment 0
    // (or null), so the inspector stayed empty.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const file = pinia._s.get('file')
      const timeline = pinia._s.get('timeline')
      const segment = file.activeOpusSegment
      const position = segment.packetStart + 1
      file.openOpusPacketAt(position)
      const scope = file.activeOpusScope
      timeline.goTo(scope.packetStepIndex[position - scope.segment.packetStart] ?? 0)
    })
    await page.getByTestId('opus-overlap-toggle').click()
    const inspector = page.getByTestId('opus-overlap-inspector')
    await expect(inspector).toBeVisible()
    await expect(inspector).toContainText('previous tail (A)')
    await expect(inspector).toContainText('mixed (A+B)')
    await expect(inspector).not.toContainText('No MDCT overlap trace')
    await page.waitForTimeout(200)
    const ink = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="opus-overlap-inspector-canvas"]') as HTMLCanvasElement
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
