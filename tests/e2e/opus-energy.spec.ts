import { expect, test } from '@playwright/test'

test.describe('Ogg Opus energy envelope walkthrough', () => {
  test('the CELT tab shows the envelope filling band by band during the opening', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-opus-tone').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('opus-packet-0').click()
    await page.getByTestId('tab-celt').click()
    await expect(page.getByTestId('celt-panel')).toBeVisible()
    await expect(page.getByTestId('celt-energies')).toBeVisible()

    const jumpToFirst = async (type: string): Promise<void> => {
      await page.evaluate((stepType) => {
        const app = document.querySelector('#app') as HTMLElement & {
          __vue_app__: { config: { globalProperties: { $pinia: any } } }
        }
        const pinia = app.__vue_app__.config.globalProperties.$pinia
        const timeline = pinia._s.get('timeline')
        const steps = pinia._s.get('file').activeOpusScope.steps
        timeline.goTo(steps.findIndex((s: { type: string }) => s.type === stepType))
      }, type)
    }

    /** How many energy bars are non-zero (have height > 2%). */
    const filledBands = async (): Promise<number> => {
      await page.waitForTimeout(80)
      return page.evaluate(() => {
        let filled = 0
        for (let band = 0; band < 21; band++) {
          const el = document.querySelector(`[data-testid="celt-energy-band-${band}"]`)
          if (!el) continue
          const bar = el.querySelector('.h-24 > div') as HTMLElement | null
          // Filled bands render ≥ the 2% minimum (~1–2 px); unfilled are 0.
          if (bar && bar.offsetHeight >= 1) filled++
        }
        return filled
      })
    }

    // At the first coarse energy step: exactly band 0 has landed (the
    // step under the cursor counts as decoded).
    await jumpToFirst('celt:energy')
    const start = await filledBands()
    expect(start).toBe(1)

    // Walk to the 11th energy step: bands 0–10 landed.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const steps = pinia._s.get('file').activeOpusScope.steps
      let seen = 0
      const idx = steps.findIndex((s: { type: string }) => {
        if (s.type === 'celt:energy') seen++
        return s.type === 'celt:energy' && seen === 11
      })
      pinia._s.get('timeline').goTo(idx)
    })
    const mid = await filledBands()
    expect(mid).toBeGreaterThanOrEqual(10)

    // After the last energy step: all 21 bands have their coarse energy.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const steps = pinia._s.get('file').activeOpusScope.steps
      let last = 0
      steps.forEach((s: { type: string }, i: number) => {
        if (s.type === 'celt:energy') last = i
      })
      pinia._s.get('timeline').goTo(last)
    })
    const full = await filledBands()
    expect(full).toBe(21)

    // The allocation summary lands after the energies: the description
    // and the bits row appear.
    await jumpToFirst('celt:allocation')
    await expect(page.getByTestId('celt-panel')).toContainText('Bit allocation:')
    await expect(page.getByTestId('celt-panel')).toContainText('bits of PVQ')

    // The current energy step is described under the chart.
    await jumpToFirst('celt:energy')
    await expect(page.getByTestId('celt-panel')).toContainText('Coarse energy ch0 band 0')

    // The effective-gain row: the LINEAR multiplier 2^(E+eMean). For the
    // tone sample (440 Hz ≈ band 2, 1320 Hz ≈ band 6) the low bands'
    // gains tower over the empty high bands — the log-flat bars above
    // hide exactly this.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const steps = pinia._s.get('file').activeOpusScope.steps
      let last = 0
      steps.forEach((s: { type: string }, i: number) => {
        if (s.type === 'celt:energy') last = i
      })
      pinia._s.get('timeline').goTo(last)
    })
    await page.waitForTimeout(100)
    const gainHeights = await page.evaluate(() => {
      const height = (band: number) => {
        const el = document.querySelector(`[data-testid="celt-energy-band-${band}"]`)
        const bar = el?.querySelector('[data-testid="celt-gain-row"] > div') as HTMLElement | null
        return bar ? bar.offsetHeight : 0
      }
      return { band2: height(2), band6: height(6), band18: height(18) }
    })
    expect(gainHeights.band2).toBeGreaterThan(gainHeights.band18)
    expect(gainHeights.band6).toBeGreaterThan(gainHeights.band18)
  })
})
