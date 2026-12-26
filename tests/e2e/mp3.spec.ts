import { expect, test } from '@playwright/test'

test.describe('MP3 audio', () => {
  test('loads the tone sample with segments, tabs and step details', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mp3-tone').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-tone.mp3')

    // The sidebar shows the stream summary and the segment scrubber.
    await expect(page.getByTestId('mp3-sidebar')).toContainText('Layer III')
    await expect(page.getByTestId('mp3-sidebar')).toContainText('44,100 Hz')
    await expect(page.getByTestId('mp3-sidebar')).toContainText('segments')
    await expect(page.getByTestId('segment-scrubber')).toBeVisible()
    await expect(page.getByTestId('mp3-sidebar')).toContainText('segment 1 of')

    // The gapless note is present (LAME tag parsed).
    await expect(page.getByTestId('mp3-sidebar')).toContainText('gapless')

    // Segment 0 is decoded automatically: frames listed, current frame
    // highlighted once the timeline enters a frame's steps.
    await expect(page.getByTestId('mp3-sidebar')).toContainText('frames in this segment')
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: any) => s?.type === 'mp3:huffman'))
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
    expect(scrubberColors.sky).toBeGreaterThan(100) // active segment
    expect(scrubberColors.amber).toBeGreaterThan(0) // current frame marker

    // The step inspector shows the Huffman pair's fields.
    await expect(page.getByTestId('step-inspector')).toContainText('Huffman pair')

    // Blocks & Codes is step-driven: at a Huffman step the stage view
    // shows the codebook (tree + code list) and the mini spectrum.
    await page.getByTestId('tab-blocks').click()
    await expect(page.getByTestId('blocks-panel')).toBeVisible()
    await page.getByTestId('block-0-3').click()
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = timeline.steps
      timeline.goTo(steps.findIndex((s: any) => s?.type === 'mp3:huffman' && s.frameIndex === 3))
    })
    await expect(page.getByTestId('mp3-stage-view')).toContainText('Huffman decode')
    await expect(page.getByTestId('mp3-huffman-view')).toBeVisible()
    await expect(page.getByTestId('mp3-huffman-view')).toContainText(/big-value table \d+/)
    await expect(page.getByTestId('mp3-mini-spectrum')).toBeVisible()

    // Jump into frame 2's granule (frame 0 is the silent Xing frame) and
    // open the Spectrum tab: the current granule's 576 lines, painted.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = timeline.steps
      const at = steps.findIndex((s: any) => s?.type === 'mp3:granule' && s.frameIndex === 2)
      timeline.goTo(at)
    })
    await page.getByTestId('tab-spectrum').click()
    await expect(page.getByTestId('spectrum-panel')).toBeVisible()
    await expect(page.getByTestId('spectrum-canvas')).toBeVisible()
    await expect(page.getByTestId('spectrum-panel')).toContainText('frame #2')
    await page.waitForTimeout(300)

    // The granule selector: clicking f2 g0 selects g0 — each entry jumps
    // to its OWN granule step, not the frame start (which resolved to
    // the last granule).
    await page.getByTestId('spectrum-granule-2-0').click()
    await expect(page.getByTestId('spectrum-panel')).toContainText('granule 0')
    const g0State = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      return timeline.currentStep?.type
    })
    expect(g0State).toBe('mp3:granule')

    // Stepping into a Huffman step mid-granule shows the live fill.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const steps = timeline.steps
      timeline.goTo(steps.findIndex((s: any) => s?.type === 'mp3:huffman' && s.frameIndex === 3 && s.granule === 0) + 5)
    })
    await page.waitForTimeout(200)
    await expect(page.getByTestId('spectrum-panel')).toContainText(/decoding: \d+\/576 lines/)
    const spectrumPainted = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="spectrum-canvas"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let lit = 0
      for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) lit++
      return lit
    })
    expect(spectrumPainted).toBeGreaterThan(100)

    // The Bit Reservoir tab: one row per frame in the segment.
    await page.getByTestId('tab-reservoir').click()
    await expect(page.getByTestId('reservoir-panel')).toBeVisible()
    await expect(page.getByTestId('reservoir-panel')).toContainText('main data')

    // The Audio tab renders the waveform canvas immediately on switch —
    // the timeline sits in frame 2, so frames 0–1 are drawn.
    await page.getByTestId('tab-audio').click()
    await expect(page.getByTestId('audio-panel')).toBeVisible()
    await expect(page.getByTestId('waveform-canvas')).toBeVisible()
    await page.waitForTimeout(300)
    const paintedOnMount = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="waveform-canvas"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let lit = 0
      for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) lit++
      return lit
    })
    expect(paintedOnMount).toBeGreaterThan(100)

    // The waveform crosses the midline BOTH ways (a sign-extension bug
    // used to clip every negative sample to full positive height).
    const halves = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="waveform-canvas"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data, height, width } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let above = 0
      let below = 0
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const a = data[(y * width + x) * 4 + 3]!
          if (a > 0) {
            // The sky-blue waveform color (b > g excludes the teal
            // gapless dashes and the dim hatch).
            const r = data[(y * width + x) * 4]!
            const g = data[(y * width + x) * 4 + 1]!
            const b = data[(y * width + x) * 4 + 2]!
            if (b > 150 && b > g && b > r) {
              if (y < height / 2) above++
              else below++
            }
          }
        }
      }
      return { above, below }
    })
    expect(halves.above).toBeGreaterThan(50)
    expect(halves.below).toBeGreaterThan(50)

    // The Blocks tab shows the step-driven frame detail.
    await page.getByTestId('tab-blocks').click()
    await expect(page.getByTestId('blocks-panel')).toBeVisible()
    await expect(page.getByTestId('mp3-frame-detail')).toBeVisible()
    await expect(page.getByTestId('mp3-frame-detail')).toContainText('granule')

    // Clicking a frame in the sidebar jumps the timeline to its steps.
    await page.getByTestId('block-0-2').click()
    await expect(page.getByTestId('mp3-sidebar')).toContainText('frame #2')

    // The Overview tab shows the format cards and the pipeline prose.
    await page.getByTestId('tab-overview').click()
    await expect(page.getByTestId('overview-panel')).toContainText('bit reservoir')
  })

  test('the chords sample decodes joint stereo with a working reservoir view', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mp3-chords').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-chords.mp3')
    await expect(page.getByTestId('mp3-sidebar')).toContainText('joint stereo')

    // Jump the timeline to a granule step; the spectrum follows it.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: any) => s?.type === 'mp3:granule'))
    })
    await page.getByTestId('tab-spectrum').click()
    await expect(page.getByTestId('spectrum-panel')).toContainText('granule')

    // The reservoir ledger lists the frames of segment 0 and shows the
    // borrowed-byte strips.
    await page.getByTestId('tab-reservoir').click()
    await expect(page.getByTestId('reservoir-panel')).toContainText('frame #0')
    await expect(page.getByTestId('reservoir-strip').first()).toBeVisible()

    // The segment-wide reach map draws every frame's main-data window.
    await expect(page.getByTestId('reservoir-reach-map')).toBeVisible()
    await page.waitForTimeout(300)
    const mapPainted = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="reservoir-reach-map"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let teal = 0
      let sky = 0
      for (let i = 0; i < data.length; i += 4) {
        const [r, g, b] = [data[i]!, data[i + 1]!, data[i + 2]!]
        // Borrowed teal ≈ (36, 164, 151) and own-data sky ≈ (45, 146, 194)
        // blended over the dark background (0.75 alpha, brighter when
        // the timeline is on that frame's row).
        if (r < 100 && g > 120 && b > 120) {
          if (g > b) teal++
          else sky++
        }
      }
      return { teal, sky }
    })
    expect(mapPainted.sky).toBeGreaterThan(20)
    expect(mapPainted.teal).toBeGreaterThan(20)

    // The read cursor: while the timeline reads a borrowing frame's
    // Huffman data, the byte being read is marked on the map (a tall
    // amber column) and in the strips of every affected row — including
    // the earlier frames it borrows from.
    const amberColumn = () =>
      page.evaluate(() => {
        const canvas = document.querySelector('[data-testid="reservoir-reach-map"]') as HTMLCanvasElement
        const ctx = canvas.getContext('2d')!
        const { data, width, height } = ctx.getImageData(0, 0, canvas.width, canvas.height)
        let amber = 0
        for (let i = 0; i < data.length; i += 4) {
          const [r, g, b] = [data[i]!, data[i + 1]!, data[i + 2]!]
          if (r > 200 && g > 140 && b < 100) amber++
        }
        // A full-height 2px column out of the ~42px-tall map.
        return { amber, height, width }
      })
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(
        timeline.steps.findIndex((s: any) => s?.type === 'mp3:huffman' && s.frameIndex === 2),
      )
    })
    await page.waitForTimeout(300)
    const withCursor = await amberColumn()
    // ~10 amber pixels come from the row markers alone; the cursor is a
    // full-height 2px column on the 42px-tall segment map.
    expect(withCursor.amber).toBeGreaterThan(30)
    const cursorRows = await page.getByTestId('reservoir-read-cursor').count()
    expect(cursorRows).toBeGreaterThanOrEqual(1)
    await expect(page.getByTestId('reservoir-readout')).toContainText('reading byte')

    // On a synthesis step nothing is read — the cursor hides (its
    // bitStart is just the frame header, which would fake a read).
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(
        timeline.steps.findIndex((s: any) => s?.type === 'mp3:synthesis' && s.frameIndex === 2),
      )
    })
    await page.waitForTimeout(300)
    expect(await page.getByTestId('reservoir-read-cursor').count()).toBe(0)
    await expect(page.getByTestId('reservoir-readout')).toHaveCount(0)
  })

  test('the bit stream tab annotates every MP3 field, and scalefactors get visuals', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mp3-chords').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    const goTo = (predicate: string) =>
      page.evaluate((p) => {
        const app = document.querySelector('#app') as HTMLElement & {
          __vue_app__: { config: { globalProperties: { $pinia: any } } }
        }
        const pinia = app.__vue_app__.config.globalProperties.$pinia
        const timeline = pinia._s.get('timeline')
        const fn = new Function('s', `return ${p}`)
        timeline.goTo(timeline.steps.findIndex((s: any) => fn(s)))
      }, predicate)

    // Frame header: the 13 fields' labels appear as cell tooltips and
    // the legend lists the semantic groups.
    await page.getByTestId('tab-bitstream').click()
    await goTo("s?.type === 'mp3:frame-header'")
    await expect(page.getByTestId('legend-sync-structure')).toBeVisible()
    await expect(page.getByTestId('legend-format-structure')).toBeVisible()
    await expect(page.getByTestId('legend-bitrate-structure')).toBeVisible()
    await expect(page.getByTestId('legend-mode-structure')).toBeVisible()
    await expect(page.getByTestId('legend-flags-structure')).toBeVisible()
    const cellTitles = (needle: string) =>
      page.locator('[data-testid="bit-stream"]').locator(`[title*="${needle}"]`)
    await expect(cellTitles('sync — all ones')).toHaveCount(11)
    await expect(cellTitles('bitrate index')).toHaveCount(4)
    await expect(cellTitles('emphasis')).toHaveCount(2)

    // Side info: the granule's fields, in read order.
    await goTo("s?.type === 'mp3:side-info'")
    await expect(cellTitles('part2_3_length')).toHaveCount(12)
    await expect(cellTitles('global_gain')).toHaveCount(8)
    await expect(cellTitles('window_switching')).toHaveCount(1)

    // Reservoir: the anchor is the main_data_begin bits in the side
    // info (not the frame header).
    await goTo("s?.type === 'mp3:reservoir'")
    await expect(cellTitles('main_data_begin')).toHaveCount(9)
    await expect(cellTitles('scfsi').first()).toBeAttached()

    // Scalefactors: each value's bits are labeled with its band.
    await goTo("s?.type === 'mp3:scf' && s.bits > 0")
    await expect(cellTitles('band 0 = ').first()).toBeAttached()
    await expect(page.getByTestId('legend-scf g0-code')).toBeVisible()

    // A zero-bit group (scfsi reuse or slen 0) shows the badge instead
    // of a phantom highlighted bit.
    await goTo("s?.type === 'mp3:scf' && s.bitEnd === s.bitStart")
    await expect(page.getByTestId('scf-no-bits-badge')).toBeVisible()

    // The scf staircase canvas paints in the Blocks stage.
    await page.getByTestId('tab-blocks').click()
    await goTo("s?.type === 'mp3:scf'")
    await expect(page.getByTestId('mp3-scf-staircase')).toBeVisible()
    await page.waitForTimeout(300)
    const stairPainted = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="mp3-scf-staircase"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
      let painted = 0
      for (let i = 3; i < data.length; i += 4) if (data[i]! > 0) painted++
      return painted
    })
    expect(stairPainted).toBeGreaterThan(200)

    // The Spectrum tab's scalefactor-floor overlay paints (violet
    // steps under the lines), and the toggle turns it off.
    await page.getByTestId('tab-spectrum').click()
    await goTo("s?.type === 'mp3:granule'")
    await expect(page.getByTestId('spectrum-floor-toggle')).toBeVisible()
    const violet = async () =>
      page.evaluate(() => {
        const canvas = document.querySelector('[data-testid="spectrum-canvas"]') as HTMLCanvasElement
        const ctx = canvas.getContext('2d')!
        const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
        let violetPixels = 0
        for (let i = 0; i < data.length; i += 4) {
          const [r, g, b] = [data[i]!, data[i + 1]!, data[i + 2]!]
          // The floor steps blend to ≈ (144, 121, 217) over the background.
          if (r > 120 && r < 200 && g > 95 && g < 175 && b > 190) violetPixels++
        }
        return violetPixels
      })
    await page.waitForTimeout(200)
    expect(await violet()).toBeGreaterThan(50)
    await page.getByTestId('spectrum-floor-toggle').click()
    await page.waitForTimeout(200)
    expect(await violet()).toBe(0)
  })

  test('the Audio tab shows the IMDCT overlap and names the QMF history separately', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mp3-tone').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: any) => s?.type === 'mp3:synthesis' && s.frameIndex === 2))
    })
    await page.getByTestId('tab-audio').click()
    await expect(page.getByTestId('audio-panel')).toBeVisible()
    await page.getByTestId('mp3-overlap-toggle').click()
    const wave = page.getByTestId('waveform-canvas')
    await expect(wave).toHaveAttribute('data-overlap-current', '2')
    await expect(wave).toHaveAttribute('data-overlap-previous', '1')
    const inspector = page.getByTestId('mp3-overlap-inspector')
    await expect(inspector).toBeVisible()
    await expect(inspector).toContainText('previous tail (A)')
    await expect(inspector).toContainText('mixed (A+B)')
    await expect(inspector).toContainText('integer PCM the waveform paints')
    // The exact IMDCT view is one subband at a time, not 32 concatenated
    // subbands: pick it and check the subband selector appears.
    await page.getByTestId('mp3-overlap-domain-imdct').click()
    await expect(page.getByTestId('mp3-overlap-subband')).toBeVisible()
    await expect(inspector).toContainText('subband')
    await expect(inspector).toContainText('not the PCM waveform')
    await page.waitForTimeout(200)
    const ink = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="mp3-overlap-inspector-canvas"]') as HTMLCanvasElement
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
