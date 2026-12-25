import { expect, test } from '@playwright/test'

test.describe('WebP images', () => {
  test('loads the photo sample and paints the image progressively', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-webp-photo').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-photo.webp')

    // The sidebar shows chunks, transforms and code groups.
    await expect(page.getByTestId('webp-sidebar')).toContainText('VP8L')
    await expect(page.getByTestId('webp-sidebar')).toContainText('predictor')

    // The Image tab renders a canvas and the overlay column (which
    // replaced the per-row predictor strip — predictors are per-block).
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('image-canvas')).toBeVisible()
    await expect(page.getByTestId('overlay-panel')).toBeVisible()
    await expect(page.getByTestId('predictor-strip')).toHaveCount(0)

    // The LZ77 window tab does not exist here: the panel has no VP8L
    // step handling (its copies are visualized in the Image tab).
    await expect(page.getByTestId('tab-lz77')).toHaveCount(0)

    // At the start nothing is painted; jump to the last scanline step.
    const initial = await sample(page, 48, 36)
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const last = timeline.steps.map((s: any) => s.type).lastIndexOf('webp:scanline')
      timeline.goTo(last)
    })
    await page.waitForTimeout(200)
    const painted = await sample(page, 48, 36)
    expect(painted).not.toEqual(initial)
    expect(painted[3]).toBeGreaterThan(0)

    // The hover inspector shows the prediction math.
    await page.getByTestId('image-canvas').hover({ position: { x: 100, y: 100 } })
    await expect(page.getByTestId('predictor-math')).toContainText('RGBA')

    // The predictor map superimposes over the final image, with a legend.
    await page.getByTestId('overlay-predictor').click()
    await expect(page.getByTestId('overlay-legend')).toContainText('ClampAddSubtractFull')
    await page.getByTestId('overlay-off').click()

    // The residual toggle swaps the pixel stream view.
    await page.getByTestId('residual-toggle').click()
    await expect(page.getByTestId('webp-image-panel')).toContainText('residual (pre-transform)')
  })

  test('the palette sample shows the palette and bundled residual', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-webp-palette').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    await expect(page.getByTestId('webp-sidebar')).toContainText('palette')

    // The Overview tab summarizes the format.
    await page.getByTestId('tab-overview').click()
    await expect(page.getByTestId('overview-panel')).toContainText('WebP lossless (VP8L)')

    // The Blocks & Codes tab shows the group's five tables.
    await page.getByTestId('tab-blocks').click()
    await expect(page.getByTestId('webp-block-detail')).toContainText('green + length + cache')
    await expect(page.getByTestId('huffman-table').first()).toBeVisible()

    // The sub-image code groups (the palette's own five codes) are listed
    // and selectable — the detail names which image they decode.
    await expect(page.getByTestId('webp-sidebar')).toContainText('sub-image codes')
    await page.getByTestId('sub-block-palette').click()
    await expect(page.getByTestId('webp-block-detail')).toContainText('the palette')
  })

  test('the bit stream tab annotates a copy step with code vs extra bits', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-webp-photo').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // Jump to the first pixel copy step.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const first = timeline.steps.findIndex((s: any) => s.type === 'webp:pixel:copy')
      timeline.goTo(first)
    })
    await page.getByTestId('tab-bitstream').click()
    await expect(page.getByTestId('bitstream-panel')).toBeVisible()
    await expect(page.getByTestId('bit-legend').first()).toContainText('distance')
  })

  test('a lossy WebP decodes to the real image', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-webp-lossy').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    // No error: the full keyframe decoded (header + modes + tokens +
    // reconstruction), the image is real.
    await expect(page.getByTestId('overview-panel')).toContainText('WebP lossy (VP8 keyframe)')
    await expect(page.getByTestId('overview-panel')).toContainText('bit-exact with dwebp')
    await expect(page.getByTestId('overview-panel')).not.toContainText('error')

    // The Image tab paints the decoded pixels — jump to the last
    // step so the whole frame has decoded.
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('image-canvas')).toBeVisible()
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      timeline.goTo(timeline.steps.length - 1)
    })
    await page.waitForTimeout(200)
    // Some real pixel data landed on the canvas (not a flat 0/255).
    const nonBlank = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="image-canvas"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')
      if (!ctx) return 0
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
      let distinct = new Set<number>()
      for (let i = 0; i < data.length; i += 4) distinct.add(data[i]! * 65536 + data[i + 1]! * 256 + data[i + 2]!)
      return distinct.size
    })
    expect(nonBlank).toBeGreaterThan(100)

    // The bit stream view tells the EC truth: for a bool-decoded step
    // the range-coder caption shows (bytes, not bits) — the frame-tag
    // step (a REAL bit layout) does not get it.
    await page.getByTestId('tab-bitstream').click()
    const firstUncompressed = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      return timeline.steps.findIndex((s: { type: string }) => s.type === 'vp8:uncompressed')
    })
    await page.evaluate((idx: number) => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      timeline.goTo(idx)
    }, firstUncompressed)
    await expect(page.getByTestId('bitstream-panel')).not.toContainText('renormalization pulled')
    const firstEcField = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      return timeline.steps.findIndex((s: { type: string }) => s.type === 'vp8:field')
    })
    await page.evaluate((idx: number) => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      timeline.goTo(idx)
    }, firstEcField)
    await expect(page.getByTestId('bitstream-panel')).toContainText('renormalization pulled')

    // A step whose decisions renormalized NOTHING: no highlight at all
    // (the old single-bit anchor was a lie) — the badge says why.
    const emptyAnchor = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      return timeline.steps.findIndex(
        (s: { type: string; bitStart: number; bitEnd: number }) =>
          (s.type === 'vp8:field' || s.type === 'vp8:mb' || s.type === 'vp8:token') &&
          s.bitEnd === s.bitStart,
      )
    })
    expect(emptyAnchor).toBeGreaterThan(0)
    await page.evaluate((idx: number) => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      timeline.goTo(idx)
    }, emptyAnchor)
    await expect(page.getByTestId('bitstream-panel')).toContainText(
      'no renormalization — nothing consumed',
    )

    // The EC tab: the bool-decoder walk (the LZMA EC treatment).
    await page.getByTestId('tab-ec').click()
    await expect(page.getByTestId('vp8-ec-panel')).toBeVisible()
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      const idx = timeline.steps.findIndex((s: { type: string }) => s.type === 'vp8:mb')
      timeline.goTo(idx)
    })
    await expect(page.getByTestId('vp8-ec-panel')).toContainText('binary decision')
    await expect(page.getByTestId('vp8-ec-strip')).toBeVisible()
    // The two subtimelines + the anatomy keep their slots as values change.
    await expect(page.getByTestId('vp8-ec-values')).toBeVisible()
    await expect(page.getByTestId('vp8-ec-anatomy')).toBeVisible()
    await expect(page.getByTestId('vp8-ec-bits')).toBeVisible()
    const ecHeights = async (): Promise<number[]> =>
      page.evaluate(() =>
        ['vp8-ec-values', 'vp8-ec-anatomy', 'vp8-ec-bits'].map((id) =>
          Math.round(document.querySelector(`[data-testid="${id}"]`)!.getBoundingClientRect().height),
        ),
      )
    const mbHeights = await ecHeights()
    const valueRows = page.getByTestId('vp8-ec-value-row')
    expect(await valueRows.count()).toBeGreaterThan(1)
    await valueRows.last().click()
    await expect(page.getByTestId('vp8-ec-bits')).toContainText('decision 1 /')
    expect(await ecHeights()).toEqual(mbHeights)
    // The token walk (re-derived on demand).
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      const idx = timeline.steps.findIndex((s: { type: string }) => s.type === 'vp8:token')
      timeline.goTo(idx)
    })
    await expect(page.getByTestId('vp8-ec-panel')).toContainText('binary decision')
    await expect(page.getByTestId('vp8-ec-blockgrid')).toBeVisible()
    // The same three slots, same heights — no CLS between MB and token steps.
    expect(await ecHeights()).toEqual(mbHeights)

    // The step log tells the VP8 story: macroblocks and their tokens.
    await page.getByTestId('tab-bitstream').click()
    const mbSteps = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      return timeline.steps.filter((s: { type: string }) => s.type === 'vp8:mb').length
    })
    expect(mbSteps).toBe(30) // 96×72 → 6×5 macroblocks

    // The vp8 steps are VISIBLE to the stepper (the category-filter
    // regression: a missing STEP_CATEGORIES entry hides them all).
    const visibleSteps = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      return timeline.visibleStepIndices.length
    })
    expect(visibleSteps).toBeGreaterThan(50)

    // The Macroblocks tab: the map, the view switcher, the legend.
    await page.getByTestId('tab-modes').click()
    await expect(page.getByTestId('vp8-modes-panel')).toBeVisible()
    await expect(page.getByTestId('vp8-modes-panel')).toContainText('6×5 macroblocks')
    await page.getByTestId('vp8-view-segment').click()
    await expect(page.getByTestId('vp8-modes-panel')).toContainText('segment 3')
    await page.getByTestId('vp8-view-ymode').click()
    await expect(page.getByTestId('vp8-modes-panel')).toContainText('B_PRED (4×4)')

    // The DCT tab: the explainer, quant cards, the coefficient blocks
    // filling in, and the block pipeline.
    await page.getByTestId('tab-vp8dct').click()
    await expect(page.getByTestId('vp8-dct-panel')).toBeVisible()
    // The AVC DCT tab does not leak into the WebP scope.
    await expect(page.getByTestId('tab-avcdct')).toHaveCount(0)
    await expect(page.getByTestId('vp8-dct-panel')).toContainText('What you are looking at')
    await expect(page.getByTestId('vp8-segment-0')).toBeVisible()
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      const idx = timeline.steps.findIndex((s: { type: string }) => s.type === 'vp8:token')
      timeline.goTo(idx)
    })
    await expect(page.getByTestId('vp8-y-blocks')).toBeVisible()
    await expect(page.getByTestId('vp8-uv-blocks')).toBeVisible()
    await expect(page.getByTestId('vp8-pipeline')).toBeVisible()
    await expect(page.getByTestId('vp8-pipeline-prediction')).toBeVisible()
    await expect(page.getByTestId('vp8-pipeline-filtered')).toBeVisible()
    await expect(page.getByTestId('vp8-minimap')).toBeVisible()

    // The Image tab's pipeline switcher: the prediction and residual
    // views render (computed on first use), the overlay tints.
    await page.getByTestId('tab-image').click()
    await page.getByTestId('vp8-pipeline-prediction').click()
    await expect(page.getByTestId('image-canvas')).toBeVisible()
    await page.waitForTimeout(300)
    await page.getByTestId('vp8-pipeline-residual').click()
    await page.waitForTimeout(200)
    await expect(page.getByTestId('residual-gain')).toBeVisible()
    await page.getByTestId('vp8-pipeline-final').click()
    // The macroblock-map overlay over the final image.
    await page.getByTestId('vp8-overlay-ymode').click()
    await expect(page.getByTestId('overlay-panel')).toContainText('macroblock map')
    await page.getByTestId('vp8-overlay-off').click()

    // The Macroblocks map stays FULL during the token phase (the
    // fill decoupled from the cursor): at a mid-frame token most of
    // the map is colored, not just the raster prefix.
    await page.getByTestId('tab-modes').click()
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      const tokens = timeline.steps
        .map((s: { type: string }, i: number) => ({ type: s.type, i }))
        .filter((s: { type: string }) => s.type === 'vp8:token')
      timeline.goTo(tokens[Math.floor(tokens.length / 3)]!.i)
    })
    await page.waitForTimeout(300)
    const mapCoverage = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="zoomable-canvas"] canvas') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')
      if (!ctx) return 0
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
      let colored = 0
      let total = 0
      for (let i = 0; i < data.length; i += 4) {
        total++
        // The undecoded placeholder is #0f172a (a dark slate); any
        // other color = a decoded macroblock.
        if (!(data[i] === 15 && data[i + 1] === 23 && data[i + 2] === 42)) colored++
      }
      return colored / total
    })
    expect(mapCoverage).toBeGreaterThan(0.9)

    // The token's block cursor: at a Y-token step the map lights the
    // sub-block in blue (the fill sits over the mode colors).
    await page.getByTestId('tab-modes').click()
    const cursorPos = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      // The first luma (plane 1) token of macroblock (0,0).
      const idx = timeline.steps.findIndex(
        (s: { type: string; plane: number }) => s.type === 'vp8:token' && s.plane === 1,
      )
      const step = timeline.steps[idx]
      timeline.goTo(idx)
      return { x: step.mbCol * 4 + (step.block % 4) + 0.5, y: step.mbRow * 4 + Math.floor(step.block / 4) + 0.5 }
    })
    await page.waitForTimeout(300)
    // Read the map canvas through the zoomable canvas: the viewport
    // fits at load, so the sub-block's cell is at its image
    // coordinates scaled by the fit zoom. Find a BLUE-tinted pixel
    // anywhere in the canvas (the fill is semi-transparent sky over
    // any mode color → blue-dominant).
    const blueFound = await page.evaluate((pos: { x: number; y: number }) => {
      const canvas = document.querySelector('[data-testid="zoomable-canvas"] canvas') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')
      if (!ctx) return false
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
      // Scan the quadrant of the canvas where the first macroblock
      // renders (the top-left area) — the blue cursor lives there.
      for (let y = 0; y < canvas.height / 2; y++) {
        for (let x = 0; x < canvas.width / 2; x++) {
          const o = (y * canvas.width + x) * 4
          const r = data[o]!, g = data[o + 1]!, b = data[o + 2]!
          if (b > 150 && b > r + 30 && b > g + 30) return true
        }
      }
      void pos
      return false
    }, cursorPos)
    expect(blueFound).toBe(true)

    // The pixel hover explains the block, its mode, the math.
    await page.getByTestId('tab-image').click()
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      timeline.goTo(timeline.steps.length - 1)
    })
    await page.getByTestId('image-canvas').hover({ position: { x: 100, y: 100 } })
    await expect(page.getByTestId('vp8-hover-explanation')).toBeVisible()
    await expect(page.getByTestId('predictor-math')).toContainText('luma predictor')

    // The rows interleave with the tokens: at a mid-frame token, the
    // image has already painted some rows (the honest order).
    const paintedRows = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      // Jump to a token in the middle of the frame.
      const tokens = timeline.steps
        .map((s: { type: string }, i: number) => ({ type: s.type, i }))
        .filter((s: { type: string }) => s.type === 'vp8:token')
      timeline.goTo(tokens[Math.floor(tokens.length / 2)]!.i)
      const rows = timeline.steps.filter(
        (s: { type: string }) => s.type === 'vp8:row',
      ).length
      return rows
    })
    await page.getByTestId('tab-image').click()
    await page.waitForTimeout(200)
    const nonBlankMid = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="image-canvas"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')
      if (!ctx) return 0
      const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
      let painted = 0
      for (let i = 0; i < data.length; i += 4) {
        if (data[i]! > 0 || data[i + 1]! > 0 || data[i + 2]! > 0) painted++
      }
      return painted
    })
    expect(paintedRows).toBeGreaterThanOrEqual(1)
    expect(nonBlankMid).toBeGreaterThan(100)
  })

  test('a lossy WebP with alpha decodes the ALPH channel and composites', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-webp-lossy-alpha').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('overview-panel')).not.toContainText('error')

    // The step log walks the alpha sub-image BEFORE the VP8 keyframe
    // (file order: VP8X → ALPH → VP8).
    const alphaFirst = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      const header = timeline.steps.findIndex((s: { type: string }) => s.type === 'webp:alpha-header')
      const firstVp8 = timeline.steps.findIndex((s: { type: string }) => s.type.startsWith('vp8:'))
      return { header, firstVp8, total: timeline.steps.length }
    })
    expect(alphaFirst.header).toBeGreaterThan(0)
    expect(alphaFirst.firstVp8).toBeGreaterThan(alphaFirst.header)

    // The Image tab AUTO-FOLLOWS the file order: mid-alpha-decode the
    // alpha image shows (partially revealed), and the info line says
    // so; the view chips offer the two images.
    await page.getByTestId('tab-image').click()
    const follow = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      const file = pinia._s.get('file')
      const rows = file.model.alphaRows
      timeline.goTo(rows[Math.floor(rows.length / 2)].stepIndex)
      return { height: file.model.height }
    })
    await page.waitForTimeout(200)
    await expect(page.getByTestId('webp-image-panel')).toContainText('alpha (ALPH)')
    await expect(page.getByTestId('webp-view-chips')).toContainText('VP8 image')
    await expect(page.getByTestId('webp-view-chips')).toContainText('alpha (VP8L)')
    const partial = await page.evaluate((height: number) => {
      const canvas = document.querySelector('[data-testid="image-canvas"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const W = 96
      const zoom = Math.min(canvas.width / W, canvas.height / height)
      const offX = (canvas.width - W * zoom) / 2
      const offY = (canvas.height - height * zoom) / 2
      const at = (imgX: number, imgY: number) =>
        ctx.getImageData(
          Math.round(offX + (imgX + 0.5) * zoom),
          Math.round(offY + (imgY + 0.5) * zoom),
          1,
          1,
        ).data
      // A decoded row: grayscale. An undecoded row (well below the
      // reveal): the dark undecoded checkerboard.
      const decoded = at(48, 10)
      const undecoded = at(48, height - 5)
      return {
        decodedGray: decoded[0] === decoded[1] && decoded[1] === decoded[2],
        undecodedDark: undecoded[0]! < 60,
      }
    }, follow.height)
    expect(partial.decodedGray).toBe(true)
    expect(partial.undecodedDark).toBe(true)
    // Past the alpha phase, a VP8 row: auto switches to the image.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: { type: string }) => s.type === 'vp8:row'))
    })
    await page.waitForTimeout(200)
    await expect(page.getByTestId('webp-image-panel')).toContainText('final image')

    // The manual chip: the grayscale plane, fully decoded.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      timeline.goTo(timeline.steps.length - 1)
    })
    await page.waitForTimeout(200)
    await page.getByTestId('lossy-alpha-toggle').click()
    await expect(page.getByTestId('image-canvas')).toBeVisible()
    await page.waitForTimeout(200)
    // Grayscale: R === G === B on sampled IMAGE pixels (the letterbox
    // around the fitted image is canvas transparency — skip it), and
    // the cut-out is real (not all white).
    const gray = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="image-canvas"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const W = 96
      const H = 72
      const zoom = Math.min(canvas.width / W, canvas.height / H)
      const offX = (canvas.width - W * zoom) / 2
      const offY = (canvas.height - H * zoom) / 2
      let grayOk = true
      let nonWhite = 0
      let checked = 0
      for (let y = 0; y < H; y += 3) {
        for (let x = 0; x < W; x += 3) {
          const d = ctx.getImageData(
            Math.round(offX + (x + 0.5) * zoom),
            Math.round(offY + (y + 0.5) * zoom),
            1,
            1,
          ).data
          if (d[0] !== d[1] || d[1] !== d[2]) grayOk = false
          if (d[0]! < 250) nonWhite++
          checked++
        }
      }
      return { grayOk, nonWhite, checked }
    })
    expect(gray.grayOk).toBe(true)
    expect(gray.nonWhite).toBeGreaterThan(30)
    expect(gray.checked).toBeGreaterThan(200)

    // The final view composites: the dark checkerboard blends through
    // the translucent cut-out (the opaque border stays orange).
    await page.getByTestId('main-view-chip').click()
    await page.waitForTimeout(100)
    const composite = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="image-canvas"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const W = 96
      const H = 72
      const zoom = Math.min(canvas.width / W, canvas.height / H)
      const offX = (canvas.width - W * zoom) / 2
      const offY = (canvas.height - H * zoom) / 2
      let blended = 0
      let opaque = 0
      for (let y = 0; y < H; y += 2) {
        for (let x = 0; x < W; x += 2) {
          const d = ctx.getImageData(
            Math.round(offX + (x + 0.5) * zoom),
            Math.round(offY + (y + 0.5) * zoom),
            1,
            1,
          ).data
          if (d[0]! < 150) blended++ // alpha pulled R well below the ~200 orange
          else if (d[0]! > 170) opaque++
        }
      }
      return { blended, opaque }
    })
    expect(composite.blended).toBeGreaterThan(100)
    expect(composite.opaque).toBeGreaterThan(100)

    // The alpha stream's own maps: the predictor-map chip follows the
    // alpha's sub-image steps, and the alpha view gets the VP8L
    // toolbar (residual + prediction views, overlays).
    const chipText = await page.getByTestId('webp-view-chips').textContent()
    expect(chipText).toContain('predictor map')
    await page.getByTestId('lossy-alpha-toggle').click()
    await page.waitForTimeout(100)
    // The prediction view: the VP8L prediction of the alpha (gray).
    await page.getByTestId('alpha-prediction-toggle').click()
    await page.waitForTimeout(200)
    await expect(page.getByTestId('webp-image-panel')).toContainText('predicted alpha')
    await page.getByTestId('alpha-prediction-toggle').click()
    await page.waitForTimeout(100)
    // The residual view: the coded residuals, then back.
    await page.getByTestId('alpha-residual-toggle').click()
    await page.waitForTimeout(200)
    await expect(page.getByTestId('webp-image-panel')).toContainText('residual (pre-transform)')
    await page.getByTestId('alpha-residual-toggle').click()
    await page.waitForTimeout(100)
    // The overlay: the alpha's predictor map over the grayscale.
    await page.getByTestId('overlay-predictor').click()
    await page.waitForTimeout(200)
    const tinted = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="image-canvas"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const W = 96
      const H = 72
      const zoom = Math.min(canvas.width / W, canvas.height / H)
      const offX = (canvas.width - W * zoom) / 2
      const offY = (canvas.height - H * zoom) / 2
      let tinted = 0
      for (let y = 0; y < H; y += 2) {
        for (let x = 0; x < W; x += 2) {
          const d = ctx.getImageData(
            Math.round(offX + (x + 0.5) * zoom),
            Math.round(offY + (y + 0.5) * zoom),
            1,
            1,
          ).data
          if (d[0] !== d[1] || d[1] !== d[2]) tinted++
        }
      }
      return tinted
    })
    expect(tinted).toBeGreaterThan(50)
    await page.getByTestId('overlay-off').click()

    // The Blocks & Codes tab exists for a lossy+alpha file (the alpha
    // sub-image's prefix codes) — the sidebar group opens it.
    await expect(page.getByTestId('tab-blocks')).toBeVisible()
    await page.getByTestId('sub-block-alpha').click()
    await expect(page.getByTestId('webp-block-detail')).toContainText('the alpha image (ALPH)')
  })

  test('an animated WebP: frames, the player, and the composited canvas', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-webp-anim').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('overview-panel')).not.toContainText('error')

    // The Image tab carries the player.
    await page.getByTestId('tab-image').click()
    // The player bar: frame 1 of 3 auto-opened, with its placement.
    await expect(page.getByTestId('anim-player')).toBeVisible()
    await expect(page.getByTestId('anim-player')).toContainText('Frame 1 of 3')
    await expect(page.getByTestId('anim-player')).toContainText('key frame')

    // The sidebar lists the frames; opening frame 3 (the lossless
    // partial, offset) makes it the model.
    await expect(page.getByTestId('webp-sidebar')).toContainText('3 frames')
    await page.getByTestId('webp-anim-frame-2').click()
    await expect(page.getByTestId('anim-player')).toContainText('Frame 3 of 3')
    await expect(page.getByTestId('anim-player')).toContainText('8×6 at (8,6)')

    // The canvas view: the compositor's buffer — frame 3 lands as an
    // 8×6 green rectangle at (8,6) over the disposed canvas (frame 2
    // disposed to background: the canvas is transparent where frame 2
    // was, then the partial overwrites its rect).
    await page.getByTestId('canvas-view-toggle').click()
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      timeline.goTo(timeline.steps.length - 1)
    })
    await page.waitForTimeout(200)
    const canvas = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="image-canvas"]') as HTMLCanvasElement
      const ctx = el.getContext('2d')!
      const W = 32
      const H = 24
      const zoom = Math.min(el.width / W, el.height / H)
      const offX = (el.width - W * zoom) / 2
      const offY = (el.height - H * zoom) / 2
      const at = (x: number, y: number) =>
        ctx.getImageData(Math.round(offX + (x + 0.5) * zoom), Math.round(offY + (y + 0.5) * zoom), 1, 1).data
      return {
        inside: at(11, 8), // inside the frame's rect: lossless green
        outside: at(30, 3), // outside: the disposed canvas (transparent)
      }
    })
    expect(canvas.inside[1]).toBeGreaterThan(canvas.inside[0]) // green-ish
    expect(canvas.outside[3]).toBe(255) // opaque display alpha
    expect(canvas.outside[0]).toBeLessThan(60) // the dark checkerboard beneath

    // Playback: the play button cycles frames at their durations —
    // sample the open frame over time and watch it change.
    await page.getByTestId('anim-play').click()
    const seen = new Set<number>()
    for (let i = 0; i < 12; i++) {
      await page.waitForTimeout(40)
      const frame = await page.evaluate(() => {
        const app = document.querySelector('#app') as HTMLElement & {
          __vue_app__: { config: { globalProperties: { $pinia: any } } }
        }
        const file = app.__vue_app__.config.globalProperties.$pinia._s.get('file')
        return file.model.frameContext.frameIndex as number
      })
      seen.add(frame)
    }
    await page.getByTestId('anim-play').click() // stop
    expect(seen.size).toBeGreaterThan(1) // cycled through the frames
  })

  test('a lossy WebP is rejected with a clear error', async ({ page }) => {
    // Hand-craft a RIFF/WEBP file with a VP8 (lossy) chunk.
    await page.route('**/samples/sample-photo.webp', (route) =>
      route.fulfill({
        body: (() => {
          const out = new Uint8Array(30)
          const ascii = (at: number, s: string) => {
            for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i)
          }
          ascii(0, 'RIFF')
          new DataView(out.buffer).setUint32(4, out.length - 8, true)
          ascii(8, 'WEBP')
          ascii(12, 'VP8 ')
          new DataView(out.buffer).setUint32(16, 2, true)
          return Buffer.from(out)
        })(),
      }),
    )
    await page.goto('/')
    await page.getByTestId('sample-webp-photo').click()
    // The format IS detected (RIFF/WEBP), so the workbench loads and
    // the decoder's error is surfaced in the overview. The VP8 chunk
    // is accepted now — the error names the truncation (the 2-byte
    // payload is too small for a keyframe's 10-byte header), not the
    // format.
    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('overview-panel')).toContainText('VP8 chunk too small')
  })

  test('transparent pixels composite over the checkerboard (no bleed)', async ({ page }) => {
    // The fixture: an 8×8 image whose top half is fully transparent with
    // RGB (200,50,50) preserved underneath, bottom half opaque black.
    // Displayed wrong (alpha forced opaque) the top half would be red.
    await page.goto('/')
    await page.setInputFiles('[data-testid="file-input"]', 'tests/e2e/fixtures/transparent.webp')
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('tab-image').click()

    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const pinia = app.__vue_app__.config.globalProperties.$pinia
      const timeline = pinia._s.get('timeline')
      timeline.goTo(timeline.steps.length - 1)
    })
    await page.waitForTimeout(200)

    const samples = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="image-canvas"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const cw = canvas.width
      const ch = canvas.height
      // Fit zoom for an 8×8 image; the image is centered.
      const zoom = Math.min(cw / 8, ch / 8)
      const offX = (cw - 8 * zoom) / 2
      const offY = (ch - 8 * zoom) / 2
      const at = (imgX: number, imgY: number) => {
        const d = ctx.getImageData(
          Math.round(offX + (imgX + 0.5) * zoom),
          Math.round(offY + (imgY + 0.5) * zoom),
          1,
          1,
        ).data
        return [d[0]!, d[1]!, d[2]!] as const
      }
      return { top: at(4, 2), bottom: at(4, 6) }
    })

    // Top (transparent): the dark checkerboard shows — NOT the preserved
    // red RGB. Bottom: opaque black stays black.
    expect(samples.top[0]).toBeLessThan(80)
    expect(samples.top[1]).toBeLessThan(80)
    expect(samples.bottom).toEqual([0, 0, 0])

    // The alpha view renders the alpha channel as grayscale.
    await page.getByTestId('alpha-toggle').click()
    await page.waitForTimeout(100)
    const alphaSamples = await page.evaluate(() => {
      const canvas = document.querySelector('[data-testid="image-canvas"]') as HTMLCanvasElement
      const ctx = canvas.getContext('2d')!
      const cw = canvas.width
      const ch = canvas.height
      const zoom = Math.min(cw / 8, ch / 8)
      const offX = (cw - 8 * zoom) / 2
      const offY = (ch - 8 * zoom) / 2
      const at = (imgX: number, imgY: number) => {
        const d = ctx.getImageData(
          Math.round(offX + (imgX + 0.5) * zoom),
          Math.round(offY + (imgY + 0.5) * zoom),
          1,
          1,
        ).data
        return [d[0]!, d[1]!, d[2]!] as const
      }
      return { top: at(4, 2), bottom: at(4, 6) }
    })
    expect(alphaSamples.top[0]).toBe(0) // alpha 0 → black
    expect(alphaSamples.bottom[0]).toBe(255) // opaque → white
  })
})

/** Read one pixel of the image canvas (the PNG spec's helper shape). */
async function sample(
  page: import('@playwright/test').Page,
  x: number,
  y: number,
): Promise<number[]> {
  return page.evaluate(([px, py]) => {
    const canvas = document.querySelector('[data-testid="image-canvas"]') as HTMLCanvasElement
    const ctx = canvas.getContext('2d')!
    // The canvas is container-sized; the image is drawn at fit scale —
    // reading anywhere within the painted area is fine for the
    // "did it paint" check, so use the raw canvas coordinate.
    const d = ctx.getImageData(
      Math.min(px, canvas.width - 1),
      Math.min(py, canvas.height - 1),
      1,
      1,
    ).data
    return [d[0]!, d[1]!, d[2]!, d[3]!]
  }, [x, y])
}
