import { expect, test } from '@playwright/test'

/** Jump the timeline to the first step matching a predicate on its type. */
function goToStepOf(page: import('@playwright/test').Page, type: string, nth = 0): Promise<unknown> {
  return page.evaluate(
    ({ type, nth }) => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      let seen = 0
      for (let i = 0; i < timeline.steps.length; i++) {
        if (timeline.steps[i].type === type) {
          if (seen === nth) {
            timeline.goTo(i)
            return timeline.currentStep
          }
          seen++
        }
      }
      throw new Error(`no ${type} step #${nth}`)
    },
    { type, nth },
  )
}

test.describe('bit stream per-field highlighting', () => {
  test('a DEFLATE match colors length/distance code and extra bits, with a legend', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-dynamic').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('tab-bitstream').click()

    // Jump to a match WITH extra bits (the full four-field layout).
    const match = (await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const index = timeline.steps.findIndex(
        (s: { type: string; lengthExtraCount?: number; distExtraCount?: number }) =>
          s.type === 'deflate:token:match' &&
          (s.lengthExtraCount ?? 0) > 0 &&
          (s.distExtraCount ?? 0) > 0,
      )
      if (index < 0) throw new Error('no match with extra bits')
      timeline.goTo(index)
      return timeline.currentStep
    })) as { bitStart: number; bitFields: { group: string; role: string; bitStart: number }[] }

    // The legend explains every (group, role) of this step's bits.
    await expect(page.getByTestId('bit-legend')).toBeVisible()
    await expect(page.getByTestId('legend-length-code')).toContainText('literal/length')
    await expect(page.getByTestId('legend-length-argument')).toContainText('extra bits')
    await expect(page.getByTestId('legend-distance-code')).toContainText('distance')
    await expect(page.getByTestId('legend-distance-argument')).toBeVisible()

    // The bits render per-field: the length code's first bit is solid
    // sky (background-color, no pattern), the length extra bits carry the
    // checkerboard background-image.
    const codeStyle = await page
      .getByTestId(`bit-cell-${match.bitFields[0]!.bitStart}`)
      .getAttribute('style')
    expect(codeStyle).toContain('background-color')
    expect(codeStyle).not.toContain('repeating-linear-gradient')
    const argumentField = match.bitFields.find((f) => f.role === 'argument')!
    const argumentStyle = await page
      .getByTestId(`bit-cell-${argumentField.bitStart}`)
      .getAttribute('style')
    expect(argumentStyle).toContain('repeating-linear-gradient(45deg')
    // The distance code is amber.
    const distanceField = match.bitFields.find((f) => f.group === 'distance' && f.role === 'code')!
    const distanceStyle = await page
      .getByTestId(`bit-cell-${distanceField.bitStart}`)
      .getAttribute('style')
    expect(distanceStyle).toContain('rgb(251, 191, 36)')
  })

  test('the legend disappears on steps without field annotations', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-dynamic').click()
    await page.getByTestId('tab-bitstream').click()

    // A gzip header field step carries no bitFields → no legend.
    await goToStepOf(page, 'gzip:header-field')
    await expect(page.getByTestId('bit-legend')).toHaveCount(0)
  })

  test('a zstd sequence colors the three state streams', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-zstd-dynamic').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('tab-bitstream').click()

    // Jump to a sequence whose LL extra field exists (LL code 0 means no
    // literal-length extra bits — pick a fuller sequence).
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const index = timeline.steps.findIndex(
        (s: { type: string; bitFields?: { group: string; role: string }[] }) =>
          s.type === 'zstd:sequence' &&
          (s.bitFields ?? []).some((f) => f.group === 'literal-length-state' && f.role === 'argument'),
      )
      if (index < 0) throw new Error('no sequence with an LL extra field')
      timeline.goTo(index)
    })

    await expect(page.getByTestId('bit-legend')).toBeVisible()
    await expect(page.getByTestId('legend-literal-length-state-argument')).toContainText(
      'literal-length stream',
    )
    await expect(page.getByTestId('legend-offset-state-argument')).toContainText('offset stream')
    // The three state machines' code bits (the FSE transitions that load
    // the next sequence's codes) are each in the legend.
    await expect(page.getByTestId('legend-literal-length-state-code')).toBeVisible()
    await expect(page.getByTestId('legend-match-length-state-code')).toBeVisible()
    await expect(page.getByTestId('legend-offset-state-code')).toBeVisible()
  })
})
