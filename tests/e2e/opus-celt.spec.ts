import { expect, test } from '@playwright/test'

test.describe('Ogg Opus CELT decode visualization', () => {
  test('the CELT tab walks the decode: bands, PVQ pulses, synthesis', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-opus-tone').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // Open a packet — its decode steps are the timeline.
    await page.getByTestId('opus-packet-0').click()
    await expect(page.getByTestId('scope-breadcrumb')).toContainText('segment 0 — packets 0–19')

    // The CELT tab shows the empty state before any band decodes.
    await page.getByTestId('tab-celt').click()
    await expect(page.getByTestId('celt-panel')).toBeVisible()
    await expect(page.getByTestId('celt-spectrum')).toBeVisible()
    await expect(page.getByTestId('celt-pvq')).toBeVisible()
    await expect(page.getByTestId('celt-synthesis')).toBeVisible()

    // Jump to the first band step: the spectrum gains ink (the first
    // band's norms landed).
    const inkAt = async (testid: string): Promise<number> => {
      await page.waitForTimeout(100)
      return page.evaluate((id) => {
        const canvas = document.querySelector(`[data-testid="${id}"]`) as HTMLCanvasElement
        const ctx = canvas.getContext('2d')!
        const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
        // Count pixels that are not the background fill (#0f172a).
        let lit = 0
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3]! > 0 && (data[i]! !== 15 || data[i + 1]! !== 23 || data[i + 2]! !== 42)) lit++
        }
        return lit
      }, testid)
    }
    const jumpTo = async (type: string, occurrence: number): Promise<void> => {
      await page.evaluate(
        ([stepType, n]) => {
          const app = document.querySelector('#app') as HTMLElement & {
            __vue_app__: { config: { globalProperties: { $pinia: any } } }
          }
          const pinia = app.__vue_app__.config.globalProperties.$pinia
          const timeline = pinia._s.get('timeline')
          const file = pinia._s.get('file')
          const steps = file.activeOpusScope.steps
          let seen = 0
          const idx = steps.findIndex((s: { type: string }) => {
            if (s.type === stepType) seen++
            return s.type === stepType && seen === n
          })
          timeline.goTo(idx)
        },
        [type, occurrence] as [string, number],
      )
    }

    const emptySpectrum = await inkAt('celt-spectrum')
    await jumpTo('celt:band', 1)
    const oneBand = await inkAt('celt-spectrum')
    expect(oneBand).toBeGreaterThan(emptySpectrum)
    await jumpTo('celt:band', 21)
    const allBands = await inkAt('celt-spectrum')
    expect(allBands).toBeGreaterThan(oneBand + 50)

    // A PVQ step: the pulse vector paints (the PVQ canvas had only the
    // axis line until the cursor reached a codeword) — with the leaf's
    // path and placement in the header.
    await jumpTo('celt:pvq', 1)
    await expect(page.getByTestId('celt-panel')).toContainText('codeword')
    await expect(page.getByTestId('celt-panel')).toContainText('leaf')
    const pvqInk = await inkAt('celt-pvq')
    expect(pvqInk).toBeGreaterThan(20)

    // A split leaf (an offset > 0): the header shows the path (e.g.
    // "R·L") and the band map strip marks the leaf's region.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const steps = pinia._s.get('file').activeOpusScope.steps
      const idx = steps.findIndex(
        (s: { type: string; offset?: number }) => s.type === 'celt:pvq' && (s.offset ?? 0) > 0,
      )
      pinia._s.get('timeline').goTo(idx)
    })
    await expect(page.getByTestId('celt-panel')).toContainText('→')
    // The spectrum canvas highlights the leaf region: amber-family pixels
    // beyond the background (the band outline + the leaf's fill).
    await page.waitForTimeout(150)
    const amber = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="celt-spectrum"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let ink = 0
      for (let i = 0; i < data.length; i += 4) {
        const [r, g, b] = [data[i]!, data[i + 1]!, data[i + 2]!]
        if (r > 140 && g > 100 && b < 110) ink++
      }
      return ink
    })
    expect(amber).toBeGreaterThan(10)

    // The synthesis stages appear one per step; after the PCM step all
    // three lanes are drawn.
    await jumpTo('celt:synthesis', 3)
    await expect(page.getByTestId('celt-panel')).toContainText('de-emphasis')
    const synInk = await inkAt('celt-synthesis')
    expect(synInk).toBeGreaterThan(200)
  })
})
