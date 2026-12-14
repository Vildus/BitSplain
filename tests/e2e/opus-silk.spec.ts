import { expect, test } from '@playwright/test'

test.describe('Ogg Opus SILK packets', () => {
  test.beforeEach(async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-opus-speech').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('opus-packet-0').click()
  })

  test('the SILK flags decode as steps: VAD + LBRR, verified in the inspector', async ({ page }) => {
    // The packet's steps open with the TOC, then the SILK range coder
    // init and the flag bits. Jump to the first silk:flags summary.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = pinia._s.get('file').activeOpusScope.steps
      timeline.goTo(steps.findIndex((s: { type: string }) => s.type === 'silk:flags'))
    })
    await expect(page.getByTestId('step-inspector')).toContainText('SILK flags')
    await expect(page.getByTestId('step-inspector')).toContainText('voiced')
    await expect(page.getByTestId('step-inspector')).toContainText('LBRR')

    // Walking one step back lands on a silk EC step — the category
    // chip says silk.
    await page.getByTestId('step-inspector').click()
    await page.keyboard.press('ArrowLeft')
    await expect(page.getByTestId('step-inspector')).toContainText('silk decoder')
  })

  test('the frame parameters decode as steps: gains, LSFs, the envelope', async ({ page }) => {
    // Jump to the first LSF step — the spectral envelope landing.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = pinia._s.get('file').activeOpusScope.steps
      timeline.goTo(steps.findIndex((s: { type: string }) => s.type === 'silk:lsf'))
    })
    await expect(page.getByTestId('step-inspector')).toContainText('LSFs (ch mid)')
    await expect(page.getByTestId('step-inspector')).toContainText('spectral envelope')

    // And the gains before it.
    await page.keyboard.press('ArrowLeft')
    await expect(page.getByTestId('step-inspector')).toContainText('Gains (ch mid)')
    await expect(page.getByTestId('step-inspector')).toContainText('delta-coded')

    // The side-information summary follows.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = pinia._s.get('file').activeOpusScope.steps
      timeline.goTo(steps.findIndex((s: { type: string }) => s.type === 'silk:indices'))
    })
    await expect(page.getByTestId('step-inspector')).toContainText('SILK indices (ch mid)')
  })

  test('the excitation and synthesis decode as steps', async ({ page }) => {
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = pinia._s.get('file').activeOpusScope.steps
      timeline.goTo(steps.findIndex((s: { type: string }) => s.type === 'silk:excitation'))
    })
    await expect(page.getByTestId('step-inspector')).toContainText('Excitation + synthesis')
    await expect(page.getByTestId('step-inspector')).toContainText('non-zero pulses')
    await expect(page.getByTestId('step-inspector')).toContainText('LPC filter')
  })

  test('the SILK tab walks the speech model: envelope, pitch, excitation', async ({ page }) => {
    await page.getByTestId('tab-silk').click()
    await expect(page.getByTestId('silk-panel')).toBeVisible()
    await expect(page.getByTestId('silk-panel')).toContainText('speech model')

    // Walk to the first frame's LSF step — the envelope + LSFs land.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = pinia._s.get('file').activeOpusScope.steps
      timeline.goTo(steps.findIndex((s: { type: string }) => s.type === 'silk:lsf'))
    })
    await page.waitForTimeout(150)
    // The envelope canvas has ink (the curve + the LSF ticks).
    const ink = await page.evaluate((id: string) => {
      const canvas = document.querySelector(`[data-testid="${id}"]`) as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let lit = 0
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3]! > 0 && (data[i]! !== 15 || data[i + 1]! !== 23 || data[i + 2]! !== 42)) lit++
      }
      return lit
    }, 'silk-envelope')
    expect(ink).toBeGreaterThan(200)

    // Hovering the envelope shows the kHz readout.
    const box = await page.getByTestId('silk-envelope').boundingBox()
    await page
      .getByTestId('silk-envelope')
      .hover({ position: { x: Math.floor((box?.width ?? 400) / 2), y: 20 } })
    await expect(page.getByTestId('silk-envelope-tooltip')).toBeVisible()
    await expect(page.getByTestId('silk-envelope-tooltip')).toContainText('kHz')

    // Walking to the excitation: the pulses + speech canvases fill,
    // and the frame chips show the signal type.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = pinia._s.get('file').activeOpusScope.steps
      // One step past the excitation — the indices summary (with the
      // signal type) closes the frame.
      timeline.goTo(steps.findIndex((s: { type: string }) => s.type === 'silk:excitation') + 1)
    })
    await page.waitForTimeout(150)
    const pulseInk = await page.evaluate((id: string) => {
      const canvas = document.querySelector(`[data-testid="${id}"]`) as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let lit = 0
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3]! > 0 && (data[i]! !== 15 || data[i + 1]! !== 23 || data[i + 2]! !== 42)) lit++
      }
      return lit
    }, 'silk-pulses')
    expect(pulseInk).toBeGreaterThan(20)
    await expect(page.getByTestId('silk-frames')).toContainText(/voiced|unvoiced/)
    // The pitch + gains track canvas draws too.
    const trackInk = await page.evaluate((id: string) => {
      const canvas = document.querySelector(`[data-testid="${id}"]`) as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let lit = 0
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3]! > 0 && (data[i]! !== 15 || data[i + 1]! !== 23 || data[i + 2]! !== 42)) lit++
      }
      return lit
    }, 'silk-track')
    expect(trackInk).toBeGreaterThan(20)
  })

  test('the EC tab shows the silk flavor of the shared range coder', async ({ page }) => {
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = pinia._s.get('file').activeOpusScope.steps
      timeline.goTo(steps.findIndex((s: { type: string }) => s.type === 'silk:ec'))
    })
    await page.getByTestId('tab-ec').click()
    await expect(page.getByTestId('ec-panel')).toBeVisible()
    // The EC state view: rng + the interval + the context label.
    await expect(page.getByTestId('ec-panel')).toContainText('VAD flag')
  })

  test('the audio tab plays the decoded speech', async ({ page }) => {
    await page.getByTestId('tab-audio').click()
    await expect(page.getByTestId('opus-audio-panel').first()).toBeVisible()
    // The waveform has real ink now (the decode produces speech, not
    // the silence of the earlier stages).
    await page.waitForTimeout(300)
    const ink = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="opus-waveform"]') as HTMLCanvasElement
      if (!canvas) return -1
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let lit = 0
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3]! > 0 && (data[i]! !== 15 || data[i + 1]! !== 23 || data[i + 2]! !== 42)) lit++
      }
      return lit
    })
    expect(ink).toBeGreaterThan(100)
  })
})
