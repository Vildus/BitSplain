import { expect, test } from '@playwright/test'

test.describe('FLAC audio', () => {
  test('loads the chords sample with segments, audio tab and frame details', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-flac-chords').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-chords.flac')

    // The sidebar shows the stream summary and the segment scrubber.
    await expect(page.getByTestId('flac-sidebar')).toContainText('44,100 Hz')
    await expect(page.getByTestId('flac-sidebar')).toContainText('segments')
    await expect(page.getByTestId('segment-scrubber')).toBeVisible()
    // Segment 1 is decoded automatically.
    await expect(page.getByTestId('flac-sidebar')).toContainText('segment 1 of')

    // The scrubber renders the whole file: one bar per frame (height =
    // compressed size), the active segment blue, the current frame amber.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: any) => s?.type === 'flac:sample'))
    })
    await page.waitForTimeout(300)
    const scrubberColors = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="segment-scrubber"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let slate = 0
      let sky = 0
      let amber = 0
      for (let i = 0; i < data.length; i += 4) {
        const [r, g, b] = [data[i]!, data[i + 1]!, data[i + 2]!]
        if (r === 11 && g === 18 && b === 32) continue // background
        if (Math.abs(r - 51) < 10 && Math.abs(g - 65) < 10 && Math.abs(b - 85) < 10) slate++
        else if (Math.abs(r - 14) < 12 && Math.abs(g - 165) < 20 && Math.abs(b - 233) < 20) sky++
        else if (r > 200 && g > 140 && b < 100) amber++
      }
      return { slate, sky, amber }
    })
    expect(scrubberColors.slate).toBeGreaterThan(100) // undecoded frames
    expect(scrubberColors.sky).toBeGreaterThan(100) // active segment
    expect(scrubberColors.amber).toBeGreaterThan(0) // current frame marker

    // The Audio tab renders the waveform canvas — and paints IMMEDIATELY
    // on the tab switch (no timeline movement needed).
    await page.getByTestId('tab-audio').click()
    await expect(page.getByTestId('audio-panel')).toBeVisible()
    await expect(page.getByTestId('waveform-canvas')).toBeVisible()
    await page.waitForTimeout(300)
    const paintedOnMount = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="waveform-canvas"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let lit = 0
      for (let i = 3; i < data.length; i += 4) {
        if (data[i]! > 0) lit++
      }
      return lit
    })
    expect(paintedOnMount).toBeGreaterThan(1000) // waveform + lanes, no timeline jump

    // Progressive painting: waveform ink (blue-family pixels — the
    // undecoded hatch that paints on mount is gray and must not count)
    // grows as the timeline advances into the FULL segment, including
    // frames beyond the first (the old first-frame-only bug).
    const paintedAt = async () => {
      return page.evaluate(() => {
        const canvas = document.querySelector('[data-testid="waveform-canvas"]') as HTMLCanvasElement
        const ctx = canvas.getContext('2d')!
        const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
        let ink = 0
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 2]! - data[i]! > 60) ink++
        }
        return ink
      })
    }
    await page.waitForTimeout(300)
    const early = await paintedAt()
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.length - 1)
    })
    await page.waitForTimeout(300)
    const late = await paintedAt()
    expect(late).toBeGreaterThan(early)
    // The whole waveform width is painted: the dim undecoded area is gone —
    // the lit pixels reach the right edge in every lane.
    const coverage = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="waveform-canvas"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      // Check the rightmost 10% of both lanes for any waveform ink.
      const xStart = Math.floor(width * 0.9)
      let lit = 0
      for (let y = 0; y < height; y++) {
        for (let x = xStart; x < width; x++) {
          const i = (y * width + x) * 4
          if (data[i + 3]! > 0 && (data[i]! !== 11 || data[i + 1]! !== 18 || data[i + 2]! !== 32)) lit++
        }
      }
      return lit
    })
    expect(coverage).toBeGreaterThan(100)

    // The Blocks tab shows the frame detail with Rice partitions.
    await page.getByTestId('tab-blocks').click()
    await expect(page.getByTestId('flac-frame-detail')).toBeVisible()
    await expect(page.getByTestId('flac-frame-detail')).toContainText('Frame #')
    await expect(page.getByTestId('rice-partition-grid').first()).toBeVisible()

    // The Bit stream tab renders MSB-first.
    await page.getByTestId('tab-bitstream').click()
    await expect(page.getByTestId('bitstream-panel')).toBeVisible()
  })

  test('the segment scrubber and size selector load other segments', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-flac-chords').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // Clicking deep into the scrubber decodes that segment.
    await page.getByTestId('segment-scrubber').click({ position: { x: 200, y: 32 } })
    await page.waitForTimeout(200)
    const segmentLabel = await page.getByTestId('flac-sidebar').textContent()
    expect(segmentLabel).toContain('segment ')

    // Changing the segment size re-decodes the current position.
    await page.getByTestId('segment-size-1').click()
    await page.waitForTimeout(200)
    await expect(page.getByTestId('flac-sidebar')).toContainText('segment ')

    // The scrubber is interactive: wheel zoom narrows the frame window
    // (exposed as data attributes), hover shows the frame readout.
    const before = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="segment-scrubber"]') as HTMLElement
      return { start: canvas.dataset.viewStart, visible: canvas.dataset.viewVisible }
    })
    await page.getByTestId('segment-scrubber').hover({ position: { x: 130, y: 30 } })
    for (let i = 0; i < 6; i++) {
      await page.mouse.wheel(0, -100)
    }
    await page.waitForTimeout(300)
    const after = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="segment-scrubber"]') as HTMLElement
      return { start: canvas.dataset.viewStart, visible: canvas.dataset.viewVisible }
    })
    expect(Number(after.visible)).toBeLessThan(Number(before.visible))
    // Hovering shows the frame readout with time and size.
    await page.getByTestId('segment-scrubber').hover({ position: { x: 100, y: 30 } })
    await page.waitForTimeout(300)
    await expect(page.getByTestId('scrubber-hover-info')).toContainText('frame #')
    await expect(page.getByTestId('scrubber-hover-info')).toContainText('samples')
    // Double-click fits again.
    await page.getByTestId('segment-scrubber').dblclick({ position: { x: 100, y: 30 } })
    await page.waitForTimeout(300)
    const fitted = await page.evaluate(() =>
      (document.querySelector('[data-testid="segment-scrubber"]') as HTMLElement).dataset.viewVisible,
    )
    expect(Number(fitted)).toBeGreaterThanOrEqual(Number(before.visible))

    // Frame buttons jump the timeline from a LATER segment too (the old
    // local-index bug failed silently outside segment 0).
    await page.getByTestId('segment-size-4').click()
    await page.waitForTimeout(200)
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      pinia._s.get('file').openFlacSegmentAt(5)
    })
    await page.waitForTimeout(200)
    const targetStep = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const file = pinia._s.get('file')
      const seg = file.activeFlacSegment
      return { index: seg.frames[seg.frames.length - 1].index, stepStart: seg.frames[seg.frames.length - 1].stepStart }
    })
    await page.getByTestId(`block-0-${targetStep.index}`).click()
    await page.waitForTimeout(200)
    const current = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      return app.__vue_app__.config.globalProperties.$pinia._s.get('timeline').current
    })
    expect(current).toBe(targetStep.stepStart)

    // The metadata block list jumps the timeline.
    const counter = page.getByTestId('step-counter')
    const counterBefore = await counter.textContent()
    await page.getByTestId('flac-sidebar').getByText('STREAMINFO').click()
    await page.waitForTimeout(100)
    expect(await counter.textContent()).not.toBe(counterBefore)
  })

  test('the play button toggles playback state', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-flac-sweep').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('tab-audio').click()

    const button = page.getByTestId('play-button')
    await expect(button).toContainText('play segment')
    await button.click()
    await expect(button).toContainText('pause')
    await button.click()
    await expect(button).toContainText('play segment')
  })

  test('zoom modes, pan and the overview strip', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-flac-chords').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('tab-audio').click()
    await expect(page.getByTestId('audio-panel')).toBeVisible()

    // Jump to the end so the whole segment is decoded (rendering is stable
    // while we test the view modes).
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.length - 1)
    })
    await page.waitForTimeout(300)

    // Zoom in with the button until the sample view (dots) appears.
    const canvasBox = await page.getByTestId('waveform-canvas').boundingBox()
    expect(canvasBox).not.toBeNull()
    const countDots = async () => {
      return page.evaluate(() => {
        const canvas = document.querySelector('[data-testid="waveform-canvas"]') as HTMLCanvasElement
        const ctx = canvas.getContext('2d')!
        const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
        // Sample dots are the saturated sky blue #38bdf8.
        let dots = 0
        for (let i = 0; i < data.length; i += 4) {
          if (Math.abs(data[i]! - 56) < 6 && Math.abs(data[i + 1]! - 189) < 6 && Math.abs(data[i + 2]! - 248) < 6) dots++
        }
        return dots
      })
    }
    // Zoomed out (fit): envelope mode, few exact-color pixels.
    const fitDots = await countDots()
    // Zoom in until the minimum window (16 samples) — the sample view.
    for (let i = 0; i < 40; i++) {
      const label = await page.getByTestId('wave-zoom-label').textContent()
      if (/^16 samples/.test(label ?? '')) break
      await page.getByTestId('wave-zoom-in').click()
    }
    await expect(page.getByTestId('wave-zoom-label')).toContainText('16 samples')
    await page.waitForTimeout(300)
    const zoomedDots = await countDots()
    // The sample view draws solid 3×3 dots — hundreds of exact-color pixels.
    expect(zoomedDots).toBeGreaterThan(200)
    expect(fitDots).toBeGreaterThan(0)

    // Fit restores the whole segment view.
    await page.getByTestId('wave-zoom-fit').click()
    await page.waitForTimeout(200)
    expect(await page.getByTestId('wave-zoom-label').textContent()).not.toContain('16 samples')

    // Wheel zoom toward the left edge keeps the view anchored there.
    await page.getByTestId('waveform-canvas').hover({ position: { x: 10, y: 100 } })
    for (let i = 0; i < 5; i++) {
      await page.mouse.wheel(0, -100)
    }
    await page.waitForTimeout(300)
    // Drag pans (view start changes → the zoom label keeps a small window).
    await page.mouse.down()
    await page.mouse.move(canvasBox!.x + 300, canvasBox!.y + 100, { steps: 4 })
    await page.mouse.up()
    await page.waitForTimeout(200)
    expect(await page.getByTestId('wave-zoom-label').textContent()).toMatch(/samples/)

    // The overview strip is present and carries the viewport rectangle.
    await expect(page.getByTestId('waveform-overview')).toBeVisible()
    const overviewStroke = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="waveform-overview"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let lit = 0
      for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3]! > 0) lit++
      }
      return lit
    })
    expect(overviewStroke).toBeGreaterThan(0)
  })

  test('the prediction overlay shows predicted vs actual with history', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-flac-chords').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('tab-audio').click()

    // Jump to a residual sample step.
    const fraction = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      let index = -1
      for (let i = 0; i < timeline.steps.length; i++) {
        const s = timeline.steps[i]
        if (s?.type === 'flac:sample' && s.kind === 'residual' && s.residual !== 0) {
          index = i
          break
        }
      }
      timeline.goTo(index)
      const step = timeline.steps[index]
      const frameStart = step.frameIndex === 0 ? 0 : 4096
      return (frameStart + step.index) / 16384
    })

    // The numeric readout appears for residual steps.
    await expect(page.getByTestId('prediction-readout')).toBeVisible()
    await expect(page.getByTestId('prediction-readout')).toContainText('predicted')

    // Non-residual steps (e.g. the frame header) have no overlay.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: any) => s?.type === 'flac:frame-end'))
    })
    await expect(page.getByTestId('prediction-readout')).toHaveCount(0)

    // Back on the residual step, zoomed in: the amber residual connector
    // and the violet history trail are drawn on the canvas.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: any) => s?.type === 'flac:sample' && s.kind === 'residual' && s.residual !== 0))
    })
    for (let i = 0; i < 14; i++) {
      await page.getByTestId('wave-zoom-in').click()
    }
    const overview = await page.getByTestId('waveform-overview').boundingBox()
    await page.mouse.click(overview!.x + overview!.width * fraction, overview!.y + overview!.height / 2)
    await page.waitForTimeout(400)
    const colors = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="waveform-canvas"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let amber = 0
      let violet = 0
      for (let i = 0; i < data.length; i += 4) {
        if (Math.abs(data[i]! - 245) < 25 && Math.abs(data[i + 1]! - 158) < 25) amber++
        if (Math.abs(data[i]! - 139) < 25 && Math.abs(data[i + 1]! - 92) < 25) violet++
      }
      return { amber, violet }
    })
    expect(colors.amber).toBeGreaterThan(0)
    expect(colors.violet).toBeGreaterThan(0)
  })

  test('autopan follows the timeline while playing, zoomed in', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-flac-chords').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('tab-audio').click()

    // Jump to a LATE residual step (frame 3) and zoom in, so the follow
    // position is mid-segment — autopan and the later manual pan have room.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      for (let i = timeline.steps.length - 1; i >= 0; i--) {
        const s = timeline.steps[i]
        if (s?.type === 'flac:sample' && s.kind === 'residual' && s.frameIndex === 3 && s.index > 200) {
          timeline.goTo(i)
          return
        }
      }
    })
    for (let i = 0; i < 14; i++) {
      await page.getByTestId('wave-zoom-in').click()
    }
    const startBefore = await page.evaluate(() =>
      (document.querySelector('[data-testid="waveform-canvas"]') as HTMLElement).dataset.viewStart,
    )

    // Playing at high speed advances the decode position; the view follows.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.setSpeed(16)
      timeline.play()
    })
    await page.waitForTimeout(1500)
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      pinia._s.get('timeline').pause()
    })
    const startAfter = await page.evaluate(() =>
      (document.querySelector('[data-testid="waveform-canvas"]') as HTMLElement).dataset.viewStart,
    )
    expect(Number(startAfter)).not.toBe(Number(startBefore))

    // Paused: manual pan still works and is not overridden.
    const canvas = await page.getByTestId('waveform-canvas').boundingBox()
    await page.mouse.move(canvas!.x + 100, canvas!.y + 100)
    await page.mouse.down()
    await page.mouse.move(canvas!.x + 400, canvas!.y + 100, { steps: 4 })
    await page.mouse.up()
    await page.waitForTimeout(200)
    const startPanned = await page.evaluate(() =>
      (document.querySelector('[data-testid="waveform-canvas"]') as HTMLElement).dataset.viewStart,
    )
    expect(Number(startPanned)).not.toBe(Number(startAfter))
  })

  test('sample view draws exactly the decoded samples (no extra dot)', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-flac-chords').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('tab-audio').click()

    // Frame 1 (independent channels): jump to ch0's 104th sample step —
    // done(ch0)=104, done(ch1)=0 — and view [4096, 4112] (16 samples, all
    // decoded, current step outside the view so nothing overlays the dots).
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      let ch0Count = 0
      for (let i = 0; i < timeline.steps.length; i++) {
        const s = timeline.steps[i]
        if (s?.type === 'flac:sample' && s.frameIndex === 1 && s.channel === 0) {
          ch0Count++
          if (ch0Count === 104) {
            timeline.goTo(i)
            return
          }
        }
      }
    })
    for (let i = 0; i < 40; i++) {
      const label = await page.getByTestId('wave-zoom-label').textContent()
      if (/^16 samples/.test(label ?? '')) break
      await page.getByTestId('wave-zoom-in').click()
    }
    const overview = await page.getByTestId('waveform-overview').boundingBox()
    await page.mouse.click(
      overview!.x + overview!.width * ((4096 + 8) / 16384),
      overview!.y + overview!.height / 2,
    )
    await page.waitForTimeout(400)
    const dots = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="waveform-canvas"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let lane0 = 0
      for (let y = 0; y < Math.floor(height / 2); y++) {
        for (let x = 0; x < width; x++) {
          const i = (y * width + x) * 4
          if (data[i] === 56 && data[i + 1] === 189 && data[i + 2] === 248) lane0++
        }
      }
      return lane0 / 9
    })
    // 16 visible samples, all decoded — the old off-by-one drew a 17th
    // (undecoded) dot; allow one dot of edge clipping.
    expect(dots).toBeGreaterThanOrEqual(15)
    expect(dots).toBeLessThanOrEqual(16)
  })

  test('future samples can be hovered and clicked to jump to their step', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-flac-chords').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('tab-audio').click()

    // Stay near the START of the decode (few samples decoded), pan the
    // view deep into the segment, hover and click an undecoded sample.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(50) // early: only a handful of samples decoded
    })
    for (let i = 0; i < 14; i++) {
      await page.getByTestId('wave-zoom-in').click()
    }
    const overview = await page.getByTestId('waveform-overview').boundingBox()
    await page.mouse.click(overview!.x + overview!.width * 0.9, overview!.y + overview!.height / 2)
    await page.waitForTimeout(300)

    const canvas = await page.getByTestId('waveform-canvas').boundingBox()
    await page.mouse.move(canvas!.x + canvas!.width * 0.5, canvas!.y + canvas!.height * 0.25)
    await page.waitForTimeout(200)
    await expect(page.getByTestId('audio-hover-info')).toContainText('ahead of the decode position')

    const before = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      return app.__vue_app__.config.globalProperties.$pinia._s.get('timeline').current
    })
    await page.mouse.click(canvas!.x + canvas!.width * 0.5, canvas!.y + canvas!.height * 0.25)
    await page.waitForTimeout(200)
    const after = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      return app.__vue_app__.config.globalProperties.$pinia._s.get('timeline').current
    })
    expect(after).not.toBe(before)
  })

  test('the view follows manual timeline shifts while paused', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-flac-chords').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('tab-audio').click()

    // Zoom in near the start, paused, then jump far: the view follows.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: any) => s?.type === 'flac:sample'))
    })
    for (let i = 0; i < 14; i++) {
      await page.getByTestId('wave-zoom-in').click()
    }
    const before = await page.evaluate(() =>
      (document.querySelector('[data-testid="waveform-canvas"]') as HTMLElement).dataset.viewStart,
    )
    // Manual shift: the Next step button walks the timeline.
    for (let i = 0; i < 30; i++) {
      await page.getByTestId('next-step').click()
    }
    await page.waitForTimeout(300)
    const after = await page.evaluate(() =>
      (document.querySelector('[data-testid="waveform-canvas"]') as HTMLElement).dataset.viewStart,
    )
    expect(Number(after)).not.toBe(Number(before))
  })

  test('the follow checkbox gates audio-playback autoscroll', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-flac-chords').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('tab-audio').click()

    const checkbox = page.getByTestId('follow-audio-checkbox')
    await expect(checkbox).toBeVisible()
    await expect(checkbox).toBeChecked()

    // Zoom into the start; with follow ON, audio playback scrolls the view.
    for (let i = 0; i < 14; i++) {
      await page.getByTestId('wave-zoom-in').click()
    }
    const before = await page.evaluate(() =>
      (document.querySelector('[data-testid="waveform-canvas"]') as HTMLElement).dataset.viewStart,
    )
    await page.getByTestId('play-button').click()
    await page.waitForTimeout(700)
    await page.getByTestId('play-button').click() // pause
    const followed = await page.evaluate(() =>
      (document.querySelector('[data-testid="waveform-canvas"]') as HTMLElement).dataset.viewStart,
    )
    expect(Number(followed)).not.toBe(Number(before))

    // Unchecked: playback no longer scrolls the view.
    await checkbox.uncheck()
    await expect(checkbox).not.toBeChecked()
    const before2 = await page.evaluate(() =>
      (document.querySelector('[data-testid="waveform-canvas"]') as HTMLElement).dataset.viewStart,
    )
    await page.getByTestId('play-button').click()
    await page.waitForTimeout(700)
    await page.getByTestId('play-button').click()
    const unfollowed = await page.evaluate(() =>
      (document.querySelector('[data-testid="waveform-canvas"]') as HTMLElement).dataset.viewStart,
    )
    expect(Number(unfollowed)).toBe(Number(before2))
  })

  test('silence and noise samples decode (constant + verbatim subframes)', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-flac-silence').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('flac-sidebar')).toContainText('segment 1 of 1')

    await page.goto('/')
    await page.getByTestId('sample-flac-noise').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    // Noise = many steps; the step counter shows a large number.
    const counter = await page.getByTestId('step-counter').textContent()
    expect(counter?.replace(/,/g, '')).toMatch(/\d{4,}/)
  })
})
