import type { Page } from '@playwright/test'
import { expect, test } from '@playwright/test'

test.describe('Ogg Opus CELT: dynalloc boosts, leaf-by-leaf spectrum', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-opus-tone').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('opus-packet-0').click()
    await page.getByTestId('tab-celt').click()
    await expect(page.getByTestId('celt-panel')).toBeVisible()
  })

  /** Jump the timeline to the n-th (1-based) step of a type. */
  async function jumpTo(page: Page, type: string, occurrence = 1): Promise<void> {
    await page.evaluate(
      ([stepType, n]) => {
        const app = document.querySelector('#app') as HTMLElement & {
          __vue_app__: { config: { globalProperties: { $pinia: any } } }
        }
        const pinia = app.__vue_app__.config.globalProperties.$pinia
        const timeline = pinia._s.get('timeline')
        const steps = pinia._s.get('file').activeOpusScope.steps
        let seen = 0
        const idx = steps.findIndex((s: { type: string }) => {
          if (s.type === stepType) seen++
          return s.type === stepType && seen === n
        })
        timeline.goTo(idx)
      },
      [type, occurrence] as [string, number],
    )
    await page.waitForTimeout(100)
  }

  test('the dynalloc boosts fill band by band; the allocation lands in one shot', async ({ page }) => {
    // Mid-opening: the first 11 boosts decoded (bands 0–10), the rest
    // not yet — and the allocation row is still absent.
    await jumpTo(page, 'celt:boost', 11)
    const mid = await page.evaluate(() => {
      const boost = (b: number) =>
        document
          .querySelector(`[data-testid="celt-energy-band-${b}"]`)
          ?.getAttribute('data-boost') ?? 'missing'
      return {
        boost0: boost(0),
        boost9: boost(9),
        boost15: boost(15),
        greenRows: document
          .querySelector('[data-testid="celt-energies"]')
          ?.querySelectorAll('[class*="bg-emerald"]').length ?? 0,
      }
    })
    expect(mid.boost0).not.toBe('NaN')
    expect(mid.boost9).not.toBe('NaN')
    expect(mid.boost15).toBe('NaN') // its boost hasn't decoded yet
    expect(mid.greenRows).toBe(0) // the allocation hasn't landed

    // After the allocation step: every green row appears AT ONCE and
    // every boost is set — the contrast the chart is teaching.
    await jumpTo(page, 'celt:allocation')
    const done = await page.evaluate(() => ({
      greenRows: document
        .querySelector('[data-testid="celt-energies"]')
        ?.querySelectorAll('[class*="bg-emerald"]').length ?? 0,
      boost15: document
        .querySelector('[data-testid="celt-energy-band-15"]')
        ?.getAttribute('data-boost'),
    }))
    expect(done.greenRows).toBe(21)
    expect(done.boost15).not.toBe('NaN')
  })

  test('the spectrum paints leaves as their codewords land, band by band', async ({ page }) => {
    // Transient frames decode in a tf-rearranged domain (their bands
    // paint at the band step); find a steady packet for leaf painting.
    const idx = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const steps = pinia._s.get('file').activeOpusScope.steps
      const steady = steps.find(
        (s: { type: string; isTransient?: boolean }) =>
          s.type === 'celt:allocation' && s.isTransient === false,
      ) as { packetIndex: number } | undefined
      if (!steady) return -1
      return steps.findIndex(
        (s: { type: string; packetIndex: number; n?: number }) =>
          s.type === 'celt:pvq' && s.packetIndex === steady.packetIndex && (s.n ?? 0) >= 16,
      )
    })
    expect(idx).toBeGreaterThan(0)

    /** The blue-green stem pixels (leaf-painted and band-step stems
     *  alike — antialiased against the amber wash, hence the loose
     *  bounds; the separators/labels/amber fail b > r + 40). */
    const blueInk = async (): Promise<number> => {
      await page.waitForTimeout(100)
      return page.evaluate(() => {
        const canvas = document.querySelector('[data-testid="celt-spectrum"]') as HTMLCanvasElement
        const ctx = canvas.getContext('2d')!
        const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
        let blue = 0
        for (let i = 0; i < data.length; i += 4) {
          const [r, , b] = [data[i]!, data[i + 1]!, data[i + 2]!]
          if (b > r + 40 && b > 100) blue++
        }
        return blue
      })
    }

    // Just before the packet's first codeword: only the completed
    // bands' stems (the band under decode has no leaves yet).
    await page.evaluate((i) => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      pinia._s.get('timeline').goTo(i - 1)
    }, idx)
    const before = await blueInk()

    // The first leaf lands: its samples paint immediately — the band
    // step hasn't happened yet.
    await page.evaluate((i) => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      pinia._s.get('timeline').goTo(i)
    }, idx)
    const firstLeaf = await blueInk()
    expect(firstLeaf).toBeGreaterThan(before)

    // The next leaf (same packet) adds more ink — the shape fills
    // piece by piece.
    await page.evaluate((i) => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const steps = pinia._s.get('file').activeOpusScope.steps
      const packet = steps[i] as { packetIndex: number }
      const next = steps.findIndex(
        (s: { type: string; packetIndex: number }, j: number) =>
          j > i && s.type === 'celt:pvq' && s.packetIndex === packet.packetIndex,
      )
      pinia._s.get('timeline').goTo(next)
    }, idx)
    const secondLeaf = await blueInk()
    expect(secondLeaf).toBeGreaterThan(firstLeaf)

    // The hover tooltip reads the leaf's provisional value (a band
    // still filling in, no band step yet).
    const hover = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="celt-spectrum"]') as HTMLCanvasElement
      const rect = canvas.getBoundingClientRect()
      return { w: rect.width, h: rect.height }
    })
    await page
      .getByTestId('celt-spectrum')
      .hover({ position: { x: Math.floor(hover.w / 2), y: Math.floor(hover.h / 2) } })
    await expect(page.getByTestId('celt-spectrum-tooltip')).toBeVisible()
  })
})
