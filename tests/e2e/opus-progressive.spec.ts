import { expect, test } from '@playwright/test'

test.describe('Ogg Opus progressive waveform painting', () => {
  test('the packet under the cursor is not painted yet — its location is highlighted', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-opus-tone').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('tab-audio').click()
    await expect(page.getByTestId('opus-audio-panel')).toBeVisible()
    await page.waitForTimeout(300)

    /** Count sky-blue waveform pixels (the channel-0 envelope color). */
    const envelopeInk = async (): Promise<number> => {
      await page.waitForTimeout(100)
      return page.evaluate(() => {
        const canvas = document.querySelector('[data-testid="opus-waveform"]') as HTMLCanvasElement
        const ctx = canvas.getContext('2d')!
        const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
        let ink = 0
        for (let i = 0; i < data.length; i += 4) {
          const [r, g, b] = [data[i]!, data[i + 1]!, data[i + 2]!]
          if (r > 30 && r < 90 && g > 150 && g < 220 && b > 210) ink++
        }
        return ink
      })
    }
    const jumpToScopeIndex = async (index: number): Promise<void> => {
      await page.evaluate((i) => {
        const app = document.querySelector('#app') as HTMLElement & {
          __vue_app__: { config: { globalProperties: { $pinia: any } } }
        }
        const pinia = app.__vue_app__.config.globalProperties.$pinia
        pinia._s.get('timeline').goTo(i)
      }, index)
    }

    // Open a packet mid-segment (segment 0 = 20 packets of ~144): its
    // decode steps become the timeline, positioned at packet 10's TOC.
    // The grid lives in the Overview tab.
    await page.getByTestId('tab-overview').click()
    await page.getByTestId('opus-packet-10').click()
    await page.getByTestId('tab-audio').click()
    await page.waitForTimeout(200)

    // Packets 0–9 are decoded: some envelope ink, but well under the
    // full-segment paint (the sample has 144 packets; a full paint is
    // the whole canvas width).
    const partial = await envelopeInk()
    const full = await (async () => {
      // Jump to the very last step: everything is decoded.
      await jumpToScopeIndex(await page.evaluate(() => {
        const app = document.querySelector('#app') as HTMLElement & {
          __vue_app__: { config: { globalProperties: { $pinia: any } } }
        }
        const pinia = app.__vue_app__.config.globalProperties.$pinia
        return pinia._s.get('file').activeOpusScope.steps.length - 1
      }))
      return envelopeInk()
    })()
    expect(partial).toBeGreaterThan(30) // packets 0–9 painted
    expect(partial).toBeLessThan(full * 0.9) // the cursor packet + the rest were not
    expect(full).toBeGreaterThan(partial)

    // At packet 0's first step NOTHING is painted yet (packet 0 is the
    // one being decoded — no audio before it in this segment).
    await jumpToScopeIndex(0)
    const start = await envelopeInk()
    expect(start).toBeLessThan(10)

    // The cursor packet's location is highlighted: amber-family pixels
    // (the band around the packet being decoded) in the waveform.
    await jumpToScopeIndex(0)
    await page.waitForTimeout(100)
    const amber = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="opus-waveform"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let ink = 0
      for (let i = 0; i < data.length; i += 4) {
        const [r, g, b] = [data[i]!, data[i + 1]!, data[i + 2]!]
        if (r > 180 && g > 120 && b < 110) ink++
      }
      return ink
    })
    expect(amber).toBeGreaterThan(20)
  })
})
