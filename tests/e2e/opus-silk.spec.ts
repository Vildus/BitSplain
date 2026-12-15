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
    // Jump to the first LSF stage-1 step — the coarse envelope landing.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = pinia._s.get('file').activeOpusScope.steps
      timeline.goTo(
        steps.findIndex(
          (s: { type: string; stage?: string }) => s.type === 'silk:lsf' && s.stage === 'stage1',
        ),
      )
    })
    await expect(page.getByTestId('step-inspector')).toContainText('LSF stage-1 (ch mid)')
    await expect(page.getByTestId('step-inspector')).toContainText('coarse envelope')

    // And the gains before it — one subframe per landing.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = pinia._s.get('file').activeOpusScope.steps
      timeline.goTo(steps.findIndex((s: { type: string }) => s.type === 'silk:gain'))
    })
    await expect(page.getByTestId('step-inspector')).toContainText('Gain subframe')
    await expect(page.getByTestId('step-inspector')).toContainText('dB')

    // The residuals refine coefficient by coefficient after the stage 1.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = pinia._s.get('file').activeOpusScope.steps
      timeline.goTo(
        steps.findIndex(
          (s: { type: string; stage?: string }) => s.type === 'silk:lsf' && s.stage === 'residual',
        ),
      )
    })
    await expect(page.getByTestId('step-inspector')).toContainText('LSF residual')
    await expect(page.getByTestId('step-inspector')).toContainText("notch refines")
  })

  test('the pulses land as a step, then the synthesis walks its stages', async ({ page }) => {
    // The pulses are read before the synthesis runs — the step lands
    // mid-frame, right after the shell decoding.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = pinia._s.get('file').activeOpusScope.steps
      timeline.goTo(steps.findIndex((s: { type: string }) => s.type === 'silk:pulses'))
    })
    await expect(page.getByTestId('step-inspector')).toContainText('Excitation block')
    await expect(page.getByTestId('step-inspector')).toContainText('16 samples')

    // The synthesis follows as staged steps: excitation → pitch → LPC.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = pinia._s.get('file').activeOpusScope.steps
      timeline.goTo(steps.findIndex((s: { type: string }) => s.type === 'silk:synthesis'))
    })
    await expect(page.getByTestId('step-inspector')).toContainText('Excitation (ch mid')
    await expect(page.getByTestId('step-inspector')).toContainText('prediction filters')

    // The LPC output closes the frame.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = pinia._s.get('file').activeOpusScope.steps
      timeline.goTo(
        steps.findIndex(
          (s: { type: string; stage?: string }) =>
            s.type === 'silk:synthesis' && s.stage === 'xq',
        ),
      )
    })
    await expect(page.getByTestId('step-inspector')).toContainText('LPC synthesis')
    await expect(page.getByTestId('step-inspector')).toContainText("the LSFs' resonators")
  })

  test('the parameters fill sequentially: gains, envelope, pulses', async ({ page }) => {
    await page.getByTestId('tab-silk').click()
    await expect(page.getByTestId('silk-panel')).toBeVisible()

    const goToNth = async (predicate: string, occurrence: number): Promise<void> => {
      await page.evaluate(
        ([pred, n]) => {
          const app = document.querySelector('#app') as HTMLElement & {
            __vue_app__: { config: { globalProperties: { $pinia: any } } }
          }
          const pinia = app.__vue_app__.config.globalProperties.$pinia
          const timeline = pinia._s.get('timeline')
          const steps = pinia._s.get('file').activeOpusScope.steps
          const fn = new Function('s', `return (${pred})(s)`) as (s: unknown) => boolean
          let seen = 0
          const idx = steps.findIndex((s: unknown) => {
            if (fn(s)) {
              seen++
              return seen === n
            }
            return false
          })
          timeline.goTo(idx)
        },
        [predicate, occurrence],
      )
      await page.waitForTimeout(120)
    }
    const ink = async (id: string): Promise<number> =>
      page.evaluate((testId) => {
        const canvas = document.querySelector(`[data-testid="${testId}"]`) as HTMLCanvasElement
        const ctx = canvas.getContext('2d')!
        const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
        let lit = 0
        for (let i = 0; i < data.length; i += 4) {
          // Tolerance: the current-frame highlight tints the whole
          // canvas ~6% — count only clearly-drawn pixels (the bars,
          // curves, stems), not that wash.
          if (
            data[i + 3]! > 0 &&
            (Math.abs(data[i]! - 15) > 16 || Math.abs(data[i + 1]! - 23) > 16 || Math.abs(data[i + 2]! - 42) > 16)
          ) lit++
        }
        return lit
      }, id)

    // After subframe 1's gain lands (of 4), the gains panel has ONE
    // bar more than after subframe 0's — the bars fill one at a time.
    // (Skip the silent start: its gains sit at the −10 dB floor with
    // zero-height bars. Find the first frame whose base gain is above
    // the floor, then its subframe-1 landing.)
    const activeFrame = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const steps = pinia._s.get('file').activeOpusScope.steps
      const base = steps.find(
        (s: { type: string; subframe: number; gainsDb: number[]; packetIndex: number; channel: number }) =>
          s.type === 'silk:gain' && s.subframe === 0 && (s.gainsDb[0] ?? -99) > 10,
      ) as
        | { packetIndex: number; channel: number }
        | undefined
      return base ? { packetIndex: base.packetIndex, channel: base.channel } : null
    })
    expect(activeFrame).not.toBeNull()
    await goToNth(
      `s => s.type === 'silk:gain' && s.subframe === 0 && s.packetIndex === ${activeFrame!.packetIndex} && s.channel === ${activeFrame!.channel}`,
      1,
    )
    const gains0 = await ink('silk-gains')
    await goToNth(
      `s => s.type === 'silk:gain' && s.subframe === 1 && s.packetIndex === ${activeFrame!.packetIndex} && s.channel === ${activeFrame!.channel}`,
      1,
    )
    const gains1 = await ink('silk-gains')
    expect(gains1).toBeGreaterThan(gains0)

    // The envelope appears at the stage-1 step (the coarse estimate)
    // — before any residual has landed.
    await goToNth("s => s.type === 'silk:lsf' && s.stage === 'stage1'", 1)
    expect(await ink('silk-envelope')).toBeGreaterThan(200)
    // And it GROWS as the residuals refine it (the curve sharpens).
    const env1 = await ink('silk-envelope')
    await goToNth("s => s.type === 'silk:lsf' && s.stage === 'residual'", 1)
    expect(await ink('silk-envelope')).toBeGreaterThan(env1)

    // The pulse stems fill block by block: after the frame's first
    // block only its 16 samples are inked; after the sign pass (the
    // frame's last pulse step) all the stems stand. (Pick a frame
    // whose excitation extends beyond block 0 — the silent start has
    // all-zero excitation.)
    const activePulseFrame = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const steps = pinia._s.get('file').activeOpusScope.steps
      const signed = steps.find(
        (s: { type: string; stage: string; pulses: number[]; packetIndex: number; channel: number }) =>
          s.type === 'silk:pulses' &&
          s.stage === 'signed' &&
          s.pulses.slice(16).some((p) => p !== 0),
      ) as { packetIndex: number; channel: number } | undefined
      return signed ? { packetIndex: signed.packetIndex, channel: signed.channel } : null
    })
    expect(activePulseFrame).not.toBeNull()
    await goToNth(
      `s => s.type === 'silk:pulses' && s.stage === 'block' && s.blockIndex === 0 && s.packetIndex === ${activePulseFrame!.packetIndex} && s.channel === ${activePulseFrame!.channel}`,
      1,
    )
    const pulses0 = await ink('silk-pulses')
    await goToNth(
      `s => s.type === 'silk:pulses' && s.stage === 'signed' && s.packetIndex === ${activePulseFrame!.packetIndex} && s.channel === ${activePulseFrame!.channel}`,
      1,
    )
    const pulsesSigned = await ink('silk-pulses')
    expect(pulsesSigned).toBeGreaterThan(pulses0)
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

    // Walking to the frame's close: the pulses fill (they landed with
    // their own step), the pitch + gains panels each have ink, and the
    // frame chips show the signal type.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = pinia._s.get('file').activeOpusScope.steps
      // One step past the synthesis' xq — the frame has closed.
      timeline.goTo(
        steps.findIndex(
            (s: { type: string; stage?: string }) =>
              s.type === 'silk:synthesis' && s.stage === 'xq',
          ) + 1,
      )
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
    // The pitch and gains panels draw too — each with its own axis.
    const panelInk = async (id: string): Promise<number> =>
      page.evaluate((testId) => {
        const canvas = document.querySelector(`[data-testid="${testId}"]`) as HTMLCanvasElement
        const ctx = canvas.getContext('2d')!
        const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
        let lit = 0
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3]! > 0 && (data[i]! !== 15 || data[i + 1]! !== 23 || data[i + 2]! !== 42)) lit++
        }
        return lit
      }, id)
    expect(await panelInk('silk-pitch')).toBeGreaterThan(20)
    expect(await panelInk('silk-gains')).toBeGreaterThan(20)
  })

  test('the synthesis stage selector switches the speech view', async ({ page }) => {
    await page.getByTestId('tab-silk').click()
    await expect(page.getByTestId('silk-panel')).toBeVisible()

    // Walk to the first frame's synthesis — the output stage draws.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = pinia._s.get('file').activeOpusScope.steps
      timeline.goTo(
        steps.findIndex(
          (s: { type: string; stage?: string }) => s.type === 'silk:synthesis' && s.stage === 'xq',
        ),
      )
    })
    const ink = (): Promise<number> =>
      page.evaluate(() => {
        const canvas = document.querySelector('[data-testid="silk-speech"]') as HTMLCanvasElement
        const ctx = canvas.getContext('2d')!
        const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
        let lit = 0
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3]! > 0 && (data[i]! !== 15 || data[i + 1]! !== 23 || data[i + 2]! !== 42)) lit++
        }
        return lit
      })
    await page.waitForTimeout(150)
    expect(await ink()).toBeGreaterThan(100)

    // Jumping to the excitation stage rewinds the timeline — the
    // same canvas now shows the pre-filter signal (still inked, a
    // different waveform).
    await page.getByTestId('silk-synthesis-stage-excitation').click()
    await page.waitForTimeout(150)
    expect(await ink()).toBeGreaterThan(100)
    await expect(page.getByTestId('step-inspector')).toContainText('Excitation (ch mid')

    // And the pitch stage between them.
    await page.getByTestId('silk-synthesis-stage-ltp').click()
    await page.waitForTimeout(150)
    expect(await ink()).toBeGreaterThan(100)

    // The formula line spells out the pipeline.
    await expect(page.getByTestId('silk-synthesis-formula')).toContainText('1/A formant filter')

    // The LTP tap strip: on a VOICED frame's pitch stage the 5 taps
    // per subframe draw (the lag-annotated bar groups).
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = pinia._s.get('file').activeOpusScope.steps
      timeline.goTo(
        steps.findIndex(
          (s: { type: string; stage: string; ltpTaps?: unknown[] }) =>
            s.type === 'silk:synthesis' && s.stage === 'ltp' && (s.ltpTaps?.length ?? 0) > 0,
        ),
      )
    })
    await page.waitForTimeout(150)
    const ltpInk = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="silk-ltp"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let lit = 0
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3]! > 0 && (data[i]! !== 15 || data[i + 1]! !== 23 || data[i + 2]! !== 42)) lit++
      }
      return lit
    })
    expect(ltpInk).toBeGreaterThan(20)
  })

  test('the audio path strips show the resampled 48 kHz chunk', async ({ page }) => {
    await page.getByTestId('tab-silk').click()

    // Walk past the first frame's synthesis — the audio steps follow
    // at the payload end; the strip draws the frame's output chunk.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = pinia._s.get('file').activeOpusScope.steps
      timeline.goTo(
        steps.findIndex((s: { type: string; stage?: string }) => s.type === 'silk:audio'),
      )
    })
    await expect(page.getByTestId('step-inspector')).toContainText('Resample')
    await expect(page.getByTestId('step-inspector')).toContainText('48 kHz')
    await page.waitForTimeout(150)
    const ink = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="silk-resampled"]') as HTMLCanvasElement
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

    // The frame band: with the cursor inside the packet's synthesis,
    // the waveform carries an amber band over the SILK frame's chunk
    // of the output (amber pixels on the playhead overlay).
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = pinia._s.get('file').activeOpusScope.steps
      timeline.goTo(
        steps.findIndex(
          (s: { type: string; stage?: string }) => s.type === 'silk:synthesis' && s.stage === 'xq',
        ),
      )
    })
    await page.waitForTimeout(200)
    const bandInk = await page.evaluate(() => {
      const overlay = document.querySelector('[data-testid="opus-playhead"]') as HTMLCanvasElement
      if (!overlay) return -1
      const ctx = overlay.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, overlay.width, overlay.height)
      let amber = 0
      for (let i = 0; i < data.length; i += 4) {
        // The band's rgba(245, 158, 11, 0.13) over #0f172a ≈ (42, 32, 25).
        if (data[i + 3]! > 0 && data[i]! > data[i + 1]! && data[i + 1]! >= data[i + 2]!) amber++
      }
      return amber
    })
    expect(bandInk).toBeGreaterThan(100)
  })
})
