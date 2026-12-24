import { expect, test } from '@playwright/test'

test.describe('MP4 files', () => {
  test('the container loads: the box tree, the samples, and the bit stream fields', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mp4-baseline').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    // The overview summarizes the container.
    await expect(page.getByTestId('overview-panel')).toContainText('MP4 (ISO BMFF)')
    await expect(page.getByTestId('overview-panel')).toContainText('1 track')
    await expect(page.getByTestId('overview-panel')).not.toContainText('error')
    await expect(page.getByTestId('overview-panel')).toContainText('1 I · 3 P')

    // The sidebar: the box tree and the sample list with the I-frame.
    await expect(page.getByTestId('mp4-sidebar')).toContainText('4 samples · 1 I · 3 P')
    // Expand the path down to stsd (moov → trak → mdia → minf → stbl).
    for (const type of ['moov', 'trak', 'mdia', 'minf', 'stbl']) {
      await page.locator(`[data-testid^="mp4-box-toggle-${type}-"]`).first().click()
    }
    await expect(page.getByTestId('mp4-sidebar')).toContainText('mvhd')
    await expect(page.getByTestId('mp4-sidebar')).toContainText('stsd')

    // Clicking a box jumps the timeline to its step; the step
    // inspector shows a box step.
    await page.locator('[data-testid^="mp4-box-stsd-"]').first().click()
    await expect(page.getByTestId('mp4-sidebar')).toBeVisible()
    // The bit stream tab: MP4 fields are big-endian, byte-aligned.
    await page.getByTestId('tab-bitstream').click()
    await expect(page.getByTestId('bitstream-panel')).toBeVisible()
    await expect(page.getByTestId('bitstream-panel')).toContainText('box stream, big-endian and byte-aligned')

    // Jump to a field step (ftyp's major_brand) via the first steps.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      timeline.goTo(1) // ftyp.major_brand
    })
    await expect(page.getByTestId('bitstream-panel')).toContainText('isom')
  })

  test('clicking a P frame of the BASELINE (CAVLC) video opens its inter decode (S3.5)', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mp4-baseline').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // The P frames are CAVLC inter — formerly the named rejection
    // ("CAVLC P slices are not decoded yet"), now a full inter walk.
    await page.locator('[data-testid="mp4-sample-1"]').click()
    // The timeline now walks the P frame's decode (the container
    // steps are replaced).
    const steps = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      return {
        types: [...new Set(timeline.steps.map((s: { type: string }) => s.type))],
        count: timeline.steps.length,
      }
    })
    expect(steps.count).toBeGreaterThan(400)
    expect(steps.types).toContain('avc:mb')
    expect(steps.types).toContain('avc:cavlc') // the residual VLC reads
    expect(steps.types).not.toContain('mp4:box') // the container is gone
    // No error state — the rose box is GONE (the rejection's remnant).
    await expect(page.getByTestId('mp4-open-error')).toHaveCount(0)
    // The Motion tab carries the P frame's vectors.
    await page.getByTestId('tab-motion').click()
    await expect(page.getByTestId('avc-motion-panel')).toBeVisible()
    await expect(page.getByTestId('avc-motion-panel')).toContainText('P-frame motion')

    // A subsequent open of the I frame clears nothing (both stay
    // working — the shared picture cache).
    await page.locator('[data-testid^="scope-trail-"]').first().click()
    await page.locator('[data-testid="mp4-sample-0"]').click()
    await expect(page.getByTestId('mp4-open-error')).toHaveCount(0)
  })

  test('clicking the I-frame opens its AVC decode (the slice header walks)', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mp4-baseline').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // The sidebar's sync sample is a button; click it.
    await page.locator('[data-testid="mp4-sample-0"]').click()
    // The timeline now walks the sample ONLY (the container steps are
    // replaced, the Opus lesson — not appended after them).
    const steps = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      return {
        count: timeline.steps.length,
        types: [...new Set(timeline.steps.map((s: { type: string }) => s.type))],
      }
    })
    expect(steps.count).toBeGreaterThan(400) // NALs + header + the macroblock walk
    expect(steps.types).toContain('avc:field')
    expect(steps.types).toContain('avc:mb') // the macroblock layer walks
    expect(steps.types).toContain('avc:cavlc') // one hot step per VLC read
    expect(steps.types).not.toContain('mp4:box') // the container is gone
    // The breadcrumb returns to the container scope.
    await expect(page.getByTestId('scope-trail')).toBeVisible()
    await page.locator('[data-testid^="scope-trail-"]').first().click()
    const containerTypes = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      return [...new Set(timeline.steps.map((s: { type: string }) => s.type))]
    })
    expect(containerTypes).toContain('mp4:box')
    // (The container scope also carries the avcC's SPS/PPS avc:field
    // steps — that is correct; the box steps are what distinguish it.)
    // Re-open: the sample scope works both ways.
    await page.locator('[data-testid="mp4-sample-0"]').click()
    // The step inspector shows a slice field with its meaning.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      const idx = timeline.steps.findIndex((s: { type: string; field?: string }) => s.type === 'avc:field' && s.field === 'slice_type')
      timeline.goTo(idx)
    })
    await expect(page.getByTestId('step-description')).toContainText('slice')
    // The bit stream view annotates the sample's bytes: the forward
    // big-endian caption (not the backwards one) and highlighted bits.
    await page.getByTestId('tab-bitstream').click()
    await expect(page.getByTestId('bitstream-panel')).toBeVisible()
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      const idx = timeline.steps.findIndex((s: { type: string }) => s.type === 'avc:field' && (s as { field?: string }).field === 'slice_type')
      timeline.goTo(idx)
    })
    await expect(page.getByTestId('bit-stream')).toContainText('MSB-first within each byte (big-endian)')
  })

  test('the Image tab paints the reconstructed frame row by row', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mp4-baseline').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.locator('[data-testid="mp4-sample-0"]').click()

    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('avc-image-panel')).toBeVisible()
    await expect(page.getByTestId('avc-image-panel')).toContainText('96×64')
    await expect(page.getByTestId('avc-image-panel')).toContainText('final picture')
    // The view switcher sits RIGHT-aligned in the caption line (the
    // standard single-image layout).
    await expect(page.getByTestId('avc-view-chips')).toHaveClass(/ml-auto/)
    // The canvas exists (the frame's compose target).
    await expect(page.getByTestId('image-canvas')).toBeVisible()

    // Scrub to the LAST row step: all rows painted — the canvas's
    // data reflects 64 composed scanlines. Jump via the store and
    // assert through the description of a row step on the timeline.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      const idx = timeline.steps.map((s: { type: string }, i: number) => ({ s, i }))
        .filter(({ s }: { s: { type: string } }) => s.type === 'avc:row')
        .pop()!.i
      timeline.goTo(idx)
    })
    await expect(page.getByTestId('step-description')).toContainText('row 3 reconstructed')

    // The final (deblocked) picture is the default view.
    await expect(page.getByTestId('avc-view-filtered')).toHaveClass(/bg-sky-950/)

    // The pipeline views: prediction, then the residual with its
    // controls (the gain slider + the error/raw switcher).
    await page.getByTestId('avc-view-prediction').click()
    await expect(page.getByTestId('avc-view-prediction')).toHaveClass(/bg-sky-950/)
    await expect(page.getByTestId('avc-view-caption')).toContainText('the prediction')
    await page.getByTestId('avc-view-residual').click()
    await expect(page.getByTestId('avc-view-caption')).toContainText('luma delta')
    await expect(page.getByTestId('residual-mode')).toBeVisible()
    await expect(page.getByTestId('residual-gain')).toBeVisible()
    await page.getByTestId('residual-mode-raw').click()
    await expect(page.getByTestId('avc-view-caption')).toContainText('luma delta')

    // The plane views switch.
    await page.getByTestId('avc-view-y').click()
    await expect(page.getByTestId('avc-view-y')).toHaveClass(/bg-sky-950/)
    await page.getByTestId('avc-view-image').click()
    await expect(page.getByTestId('avc-view-image')).toHaveClass(/bg-sky-950/)

    // The macroblock map overlay column: the modes over the image.
    await page.getByTestId('avc-overlay-luma').click()
    await expect(page.getByTestId('avc-overlay-legend')).toContainText('I_16x16')

    // The LZ77 window tab does not apply to the AVC scope (no LZ77
    // anywhere in MP4/H.264).
    await expect(page.getByTestId('tab-lz77')).toHaveCount(0)
  })

  test('the Macroblocks tab maps the prediction modes', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mp4-baseline').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.locator('[data-testid="mp4-sample-0"]').click()

    await page.getByTestId('tab-modes').click()
    await expect(page.getByTestId('avc-modes-panel')).toBeVisible()
    await expect(page.getByTestId('avc-modes-panel')).toContainText('6×4 macroblocks')
    await expect(page.getByTestId('avc-modes-panel')).toContainText('no macroblocks decoded yet')
    // The legend names the mode families.
    await expect(page.getByTestId('avc-modes-panel')).toContainText('I_16x16 plane')

    // Scrub into the macroblock walk: the readout follows the cursor.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      const idx = timeline.steps.findIndex((s: { type: string }) => s.type === 'avc:mb')
      timeline.goTo(idx)
    })
    await expect(page.getByTestId('avc-modes-readout')).toContainText('decoding MB (0,0)')

    // The view switcher: chroma modes, then the quantizer.
    await page.getByTestId('avc-modes-view-chroma').click()
    await expect(page.getByTestId('avc-modes-panel')).toContainText('chroma plane')
    await page.getByTestId('avc-modes-view-qp').click()
    await expect(page.getByTestId('avc-modes-panel')).toContainText('each cell shaded by its running quantizer')
  })

  test('the DCT tab walks the coefficients and the block pipeline', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mp4-baseline').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.locator('[data-testid="mp4-sample-0"]').click()

    // Jump into the macroblock walk, then open the DCT tab.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      const idx = timeline.steps.findIndex(
        (s: { type: string; kind?: string }) => s.type === 'avc:cavlc' && (s.kind === 't1' || s.kind === 'level'),
      )
      timeline.goTo(idx)
    })
    await page.getByTestId('tab-avcdct').click()
    await expect(page.getByTestId('avc-dct-panel')).toBeVisible()
    // The WebP DCT tab does not leak into the AVC sample's scope.
    await expect(page.getByTestId('tab-vp8dct')).toHaveCount(0)
    await expect(page.getByTestId('avc-quant')).toContainText('qpY')
    await expect(page.getByTestId('avc-coeff-blocks')).toBeVisible()
    await expect(page.getByTestId('avc-pipeline')).toBeVisible()
    await expect(page.getByTestId('avc-pipeline-prediction')).toBeVisible()
    await expect(page.getByTestId('avc-pipeline-filtered')).toBeVisible()
    // The comprehension intro names the Hadamard detour.
    await expect(page.getByTestId('avc-dct-panel')).toContainText('Hadamard')
  })

  test('the Blocks & Codes tab walks the CAVLC codes of the open sample', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mp4-baseline').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.locator('[data-testid="mp4-sample-0"]').click()

    // Jump to a coeff_token step, then the codes tab shows its table
    // with the matched entry highlighted.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      const idx = timeline.steps.findIndex(
        (s: { type: string; kind?: string }) => s.type === 'avc:cavlc' && s.kind === 'coeff-token',
      )
      timeline.goTo(idx)
    })
    await page.getByTestId('tab-blocks').click()
    await expect(page.getByTestId('avc-codes-panel')).toBeVisible()
    await expect(page.getByTestId('avc-code-anatomy')).toBeVisible()
    await expect(page.getByTestId('avc-vlc-table')).toContainText('Table 9-5')
    // The matched entry is highlighted in the shared table view (the
    // first block's token code) and the tree shows its path.
    await expect(page.getByTestId('avc-vlc-table').locator('tr.bg-sky-900\\/60')).toHaveCount(1)
    expect(await page.getByTestId('avc-vlc-table').locator('svg').count()).toBeGreaterThan(0)
    // The nC derivation explains where the context came from.
    await expect(page.getByTestId('avc-code-anatomy')).toContainText('no neighbors available → 0')

    // An avc:mb step scrubs the macroblock's own codes — with the
    // substep scrubber and the per-code anatomy.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      const idx = timeline.steps.findIndex((s: { type: string }) => s.type === 'avc:mb')
      timeline.goTo(idx)
    })
    await expect(page.getByTestId('avc-mb-codes')).toBeVisible()
    await expect(page.getByTestId('avc-mb-codes')).toContainText('mb_type')
    await expect(page.getByTestId('avc-mb-codes')).toContainText('Table 9-4')
    await expect(page.getByTestId('avc-mb-code-anatomy')).toBeVisible()
    await expect(page.getByTestId('avc-mbtype-table')).toBeVisible()
    // The table stays (sticky) with the reason explaining why the MB
    // codes have no VLC table.
    await expect(page.getByTestId('avc-vlc-table')).toContainText('not table reads')
    // Pin a variant: the auto chip (selected by default) deactivates;
    // auto is the only way back.
    await page.getByTestId('avc-variant-token:m1').click()
    await expect(page.getByTestId('avc-vlc-table')).toContainText('pinned')
    await page.getByTestId('avc-vlc-table').getByTestId('auto-follow-chip').click()
    await expect(page.getByTestId('avc-vlc-table')).not.toContainText('pinned —')
    // The substep scrubber follows the code cursor.
    const slider = page.getByTestId('avc-mb-codes').locator('input[type="range"]')
    await expect(slider).toBeVisible()
  })

  test('clicking the CABAC I-frame decodes it (S5: the arithmetic walk)', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mp4-cabac').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('mp4-sidebar')).toContainText('4 samples · 1 I · 1 P · 2 B')

    // Click the I-frame: the CABAC slice opens (no S5 rejection
    // anymore) and the timeline walks the sample only.
    await page.locator('[data-testid="mp4-sample-0"]').click()
    const steps = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      return {
        count: timeline.steps.length,
        types: [...new Set(timeline.steps.map((s: { type: string }) => s.type))],
      }
    })
    expect(steps.types).toContain('avc:field')
    expect(steps.types).toContain('avc:mb') // the CABAC macroblock walk
    expect(steps.types).toContain('avc:row') // the reconstruction rows
    expect(steps.types).not.toContain('avc:cavlc') // CABAC, not VLC
    expect(steps.types).not.toContain('mp4:box') // the container is gone
    await expect(page.getByTestId('scope-trail')).toBeVisible()

    // The Image tab paints the reconstructed frame row by row —
    // scrub to the LAST row step: all rows composed.
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('avc-image-panel')).toBeVisible()
    await expect(page.getByTestId('avc-image-panel')).toContainText('96×64')
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      const idx = timeline.steps.map((s: { type: string }, i: number) => ({ s, i }))
        .filter(({ s }: { s: { type: string } }) => s.type === 'avc:row')
        .pop()!.i
      timeline.goTo(idx)
    })
    await expect(page.getByTestId('step-description')).toContainText('row 3 reconstructed')
    // The final (deblocked) picture is the default view.
    await expect(page.getByTestId('avc-view-filtered')).toHaveClass(/bg-sky-950/)

    // The Macroblocks tab follows the CABAC walk too — the cursor
    // stays on the read steps (the highlight parity with VLC).
    await page.getByTestId('tab-modes').click()
    await expect(page.getByTestId('avc-modes-panel')).toContainText('6×4 macroblocks')
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      const idx = timeline.steps.findIndex((s: { type: string }) => s.type === 'avc:mb')
      timeline.goTo(idx)
    })
    await expect(page.getByTestId('avc-modes-readout')).toContainText('decoding MB (0,0)')
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      const idx = timeline.steps.findIndex((s: { type: string }) => s.type === 'avc:cabac')
      timeline.goTo(idx)
    })
    await expect(page.getByTestId('avc-modes-readout')).toContainText('decoding MB')

    // The codes tab is the CABAC view: the bins, the EC strip inline
    // (the interval bar), and the context table. (Jump back to an
    // avc:mb step first — the read-step jump above left the cursor
    // on a read, whose codes view is the read anatomy instead.)
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      const idx = timeline.steps.findIndex((s: { type: string }) => s.type === 'avc:mb')
      timeline.goTo(idx)
    })
    await page.getByTestId('tab-blocks').click()
    await expect(page.getByTestId('avc-cabac-panel')).toBeVisible()
    await expect(page.getByTestId('avc-cabac-mb-codes')).toBeVisible()
    await expect(page.getByTestId('avc-cabac-panel')).toContainText('CABAC')
    await expect(page.getByTestId('avc-ec-strip')).toBeVisible()
    await expect(page.getByTestId('avc-ec-interval')).toBeVisible()
    await expect(page.getByTestId('avc-context-table')).toBeVisible()
    await expect(page.getByTestId('avc-context-table')).toContainText('coded_block_flag')

    // Jump to a residual read: the read anatomy + the block chips.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      const idx = timeline.steps.findIndex((s: { type: string; kind?: string }) => s.type === 'avc:cabac' && s.kind === 'level')
      timeline.goTo(idx)
    })
    await expect(page.getByTestId('avc-cabac-read-anatomy')).toBeVisible()
    await expect(page.getByTestId('avc-cabac-read-anatomy')).toContainText('level[')
    await expect(page.getByTestId('avc-cabac-block-chips')).toBeVisible()
    await expect(page.getByTestId('avc-ec-strip')).toBeVisible()

    // The Contexts tab: the drifting grid of contexts.
    await page.getByTestId('tab-contexts').click()
    await expect(page.getByTestId('avc-contexts-panel')).toBeVisible()
    await expect(page.getByTestId('avc-contexts-cbf')).toBeVisible()
    await expect(page.getByTestId('avc-contexts-sig')).toBeVisible()
    const ctxCells = await page.getByTestId('avc-contexts-panel').locator('[data-testid^="avc-ctx-"]').count()
    expect(ctxCells).toBeGreaterThan(50)

    // The DCT tab follows the read steps (the fill-in-one-at-a-time
    // over the CABAC level reads, like CAVLC's VLC reads).
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      const idx = timeline.steps.findIndex((s: { type: string; kind?: string }) => s.type === 'avc:cabac' && s.kind === 'level')
      timeline.goTo(idx)
    })
    await page.getByTestId('tab-avcdct').click()
    await expect(page.getByTestId('avc-dct-panel')).toBeVisible()
    await expect(page.getByTestId('avc-coeff-blocks')).toBeVisible()
  })

  test('the Motion tab maps a B frame\'s vectors, lists and anatomy (S3)', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mp4-cabac').click()
    // Samples: 0=I, 1=P (POC 6), 2=B (POC 2), 3=B (POC 4) — open
    // the first B frame.
    await page.locator('[data-testid="mp4-sample-2"]').click()

    // The Motion tab appears for an inter frame.
    await page.getByTestId('tab-motion').click()
    await expect(page.getByTestId('avc-motion-panel')).toBeVisible()
    await expect(page.getByTestId('avc-motion-panel')).toContainText('B-frame motion')
    // The DPB strip names both lists with POCs.
    await expect(page.getByTestId('avc-motion-dpb')).toContainText('list 0')
    await expect(page.getByTestId("avc-motion-dpb")).toContainText('list 1')
    await expect(page.getByTestId('avc-motion-dpb')).toContainText('this picture: POC')
    await expect(page.getByTestId('avc-motion-readout')).toContainText('no macroblocks decoded yet')

    // Scrub into the walk: the readout follows, the anatomy shows
    // the partitions with the MVP rule and A/B/C candidates.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      const idx = timeline.steps.findIndex((s: { type: string }) => s.type === 'avc:mb')
      timeline.goTo(idx)
    })
    await expect(page.getByTestId('avc-motion-readout')).toContainText('decoding MB')
    await expect(page.getByTestId('avc-motion-anatomy')).toBeVisible()
    await expect(page.getByTestId('avc-motion-anatomy')).toContainText('mvp rule')

    // Click the vector map at an IMAGE point, re-derived from the
    // live canvas box via the fit each time: the anatomy table below
    // the canvas GROWS when a macroblock pins, which shrinks and
    // REFITS the canvas — a fixed screen point would drift onto a
    // different macroblock between clicks (the map is 96×64, the
    // frame's own resolution).
    const canvas = page.getByTestId('avc-motion-panel').locator('canvas').first()
    const clickAtImage = async (x: number, y: number): Promise<void> => {
      const b = await canvas.boundingBox()
      expect(b).not.toBeNull()
      const zoom = Math.min(b!.width / 96, b!.height / 64)
      const ox = (b!.width - 96 * zoom) / 2
      const oy = (b!.height - 64 * zoom) / 2
      await page.mouse.click(b!.x + ox + x * zoom, b!.y + oy + y * zoom)
    }
    await clickAtImage(40, 24) // the center of macroblock (1, 2)
    await expect(page.getByTestId('avc-motion-anatomy')).toContainText('pinned')
    await page.getByTestId('avc-motion-view-landing').click()
    await expect(page.getByTestId('avc-motion-panel')).toContainText('reference landing')
    // Back to the vector map and unpin with a second click on the
    // SAME macroblock.
    await page.getByTestId('avc-motion-view-vector').click()
    await clickAtImage(40, 24)
    await expect(page.getByTestId('avc-motion-anatomy')).not.toContainText('pinned')
  })

  test('the Motion tab\'s DPB thumbnails, interpolation view and linked hover (S3 depth)', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mp4-cabac').click()
    await page.locator('[data-testid="mp4-sample-2"]').click()
    await page.getByTestId('tab-motion').click()
    await expect(page.getByTestId('avc-motion-panel')).toBeVisible()

    // The DPB strip paints the REAL reference pictures — thumbnails
    // per slot (both lists for a B frame), the ones this frame's
    // partitions read carry the ring.
    const thumbs = page.locator('[data-testid="avc-motion-dpb"] img')
    await expect(thumbs.first()).toBeVisible()
    expect(await thumbs.count()).toBeGreaterThanOrEqual(2)

    // The interpolation view: scrub into the walk, pin an inter MB —
    // the anatomy carries the derivation of the selected partition's
    // prediction sample.
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      timeline.goTo(timeline.steps.findIndex((s: { type: string }) => s.type === 'avc:mb'))
    })
    const interp = page.getByTestId('avc-motion-interpolation')
    await expect(interp).toBeVisible()
    await expect(interp).toContainText('interpolation — partition 0 of')
    await expect(interp).toContainText('prediction')

    // The LINKED hover: over the reference-landing canvas, the cursor
    // selects the partition whose landing rect contains it — the
    // anatomy row, the landing's solid/dashed, and the interpolation
    // derivation all follow (the same selection the table drives,
    // both directions).
    // Pick a multi-partition MB's SECOND partition's landing center
    // (from the store — deterministic), pin the MB, switch to the
    // landing view, and hover there.
    const target = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const file = app.__vue_app__.config.globalProperties.$pinia._s.get('file')
      const mbs = file.activeAvcFrame.mbs as Array<{
        mbCol: number; mbRow: number
        inter: { partitions: Array<{ raster: number; w4: number; h4: number; mvX: number; mvY: number }> } | undefined
      }>
      for (const mb of mbs) {
        if (mb.inter && mb.inter.partitions.length > 1) {
          const p = mb.inter.partitions[1]!
          const px = mb.mbCol * 16 + (p.raster % 4) * 4
          const py = mb.mbRow * 16 + Math.floor(p.raster / 4) * 4
          return {
            mb: { col: mb.mbCol, row: mb.mbRow },
            x: px + p.mvX / 4 + (p.w4 * 4) / 2,
            y: py + p.mvY / 4 + (p.h4 * 4) / 2,
          }
        }
      }
      return null
    })
    expect(target).not.toBeNull()
    // Pin the MB (a click on the vector map at its center).
    const vector = page.getByTestId('avc-motion-view-vector')
    await vector.click()
    const canvas = page.getByTestId('avc-motion-panel').locator('canvas').first()
    let b = await canvas.boundingBox()
    expect(b).not.toBeNull()
    const zoom = Math.min(b!.width / 96, b!.height / 64)
    const ox = (b!.width - 96 * zoom) / 2
    const oy = (b!.height - 64 * zoom) / 2
    const mbX = target!.mb.col * 16 + 8
    const mbY = target!.mb.row * 16 + 8
    await page.mouse.click(b!.x + ox + mbX * zoom, b!.y + oy + mbY * zoom)
    await expect(page.getByTestId('avc-motion-anatomy')).toContainText('pinned')
    // Switch to the landing view and hover the SECOND partition's
    // landing center. (The vector canvas now stays mounted under
    // v-show — HIDDEN — so the landing canvas is the VISIBLE one;
    // the landing view also adds the note line, so the geometry
    // differs from the vector view's.)
    await page.getByTestId('avc-motion-view-landing').click()
    await expect(page.getByTestId('avc-motion-panel')).toContainText('reference landing')
    // The landing canvas is SHORTER (the note line) — recompute the
    // fit for its own box.
    const landingCanvas = page.getByTestId('avc-motion-panel').locator('canvas:visible').first()
    b = await landingCanvas.boundingBox()
    expect(b).not.toBeNull()
    const zoomL = Math.min(b!.width / 96, b!.height / 64)
    const oxL = (b!.width - 96 * zoomL) / 2
    const oyL = (b!.height - 64 * zoomL) / 2
    await page.mouse.move(b!.x + oxL + target!.x * zoomL, b!.y + oyL + target!.y * zoomL)
    await expect(interp).toContainText('interpolation — partition 1 of')
    // Moving OFF every landing rect clears the selection (back to
    // partition 0).
    await page.mouse.move(b!.x + oxL + 95.5 * zoomL, b!.y + oyL + 0.5 * zoomL)
    await expect(interp).toContainText('interpolation — partition 0 of')
  })

  test('the Motion tab pins a sub-block — the interpolation slot never collapses mid-read', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mp4-cabac').click()
    // Sample 1 (the P frame) carries the reported case: an MB whose
    // FIRST sub-block is a phase-0 copy (a three-line derivation) and
    // whose SECOND has a fractional phase (the tall 7×7 grid).
    await page.locator('[data-testid="mp4-sample-1"]').click()
    await page.getByTestId('tab-motion').click()
    await expect(page.getByTestId('avc-motion-panel')).toBeVisible()

    // Find that MB (from the store — deterministic) and pin it.
    const target = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const file = app.__vue_app__.config.globalProperties.$pinia._s.get('file')
      const mbs = file.activeAvcFrame.mbs as Array<{
        mbCol: number; mbRow: number
        inter: { partitions: Array<{ mvX: number; mvY: number }> } | undefined
      }>
      const frac = (p: { mvX: number; mvY: number }): boolean => p.mvX % 4 !== 0 || p.mvY % 4 !== 0
      for (const mb of mbs) {
        if (mb.inter && mb.inter.partitions.length > 1 && !frac(mb.inter.partitions[0]!) && frac(mb.inter.partitions[1]!)) {
          return { col: mb.mbCol, row: mb.mbRow }
        }
      }
      return null
    })
    expect(target).not.toBeNull()
    // Pin it (a click on the vector map at its centre — the same fit
    // math the neighbouring tests use for this 96×64 frame).
    const canvas = page.getByTestId('avc-motion-panel').locator('canvas').first()
    const b = await canvas.boundingBox()
    expect(b).not.toBeNull()
    const zoom = Math.min(b!.width / 96, b!.height / 64)
    const ox = (b!.width - 96 * zoom) / 2
    const oy = (b!.height - 64 * zoom) / 2
    await page.mouse.click(b!.x + ox + (target!.col * 16 + 8) * zoom, b!.y + oy + (target!.row * 16 + 8) * zoom)
    await expect(page.getByTestId('avc-motion-anatomy')).toContainText('pinned')

    const interp = page.getByTestId('avc-motion-interpolation')
    await expect(interp).toBeVisible()
    // AUTO: the first sub-block — the SHORT copy form.
    await expect(interp).toContainText('interpolation — partition 0 of')
    await expect(interp).toContainText('No filter runs')
    const shortHeight = (await interp.boundingBox())!.height

    // Pin the SECOND sub-block (the tall form) with its chip.
    await page.getByTestId('avc-motion-partition-chip-1').click()
    await expect(interp).toContainText('interpolation — partition 1 of')
    await expect(interp).toContainText('the ringed cell is the integer landing sample')
    const tallHeight = (await interp.boundingBox())!.height

    // The slot's body carries the TALL form's min-height: switching
    // sub-blocks must not change the section's height (the reported
    // bug: hovering the second sub-block, scrolling moved the mouse
    // off the row, the selection snapped back to sub-block 0's
    // three-line copy form, the scroll root lost its height and
    // threw the reader back up — unable to read the 7×7 grid).
    expect(Math.abs(tallHeight - shortHeight)).toBeLessThanOrEqual(1)

    // The PIN survives the mouse leaving: scroll to the bottom of
    // the panel, move the mouse off every row — the derivation must
    // NOT change and nothing may shift under the reader.
    const panel = page.getByTestId('avc-motion-panel')
    await panel.evaluate((el) => (el as HTMLElement).scrollTo(0, el.scrollHeight))
    const scrollTop = await panel.evaluate((el) => (el as HTMLElement).scrollTop)
    expect(scrollTop).toBeGreaterThan(0)
    await page.mouse.move(10, 10)
    await expect(interp).toContainText('interpolation — partition 1 of')
    expect(await panel.evaluate((el) => (el as HTMLElement).scrollTop)).toBe(scrollTop)
    // And the section kept its height.
    expect(Math.abs((await interp.boundingBox())!.height - tallHeight)).toBeLessThanOrEqual(1)

    // Scrubbing across an INTRA macroblock keeps the card's height:
    // the anatomy card deactivates (one frame, the intra note inside
    // it, a matching min-height) instead of collapsing to a one-line
    // box — the old behaviour threw the reader back up mid-scroll.
    const intraStep = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const stores = app.__vue_app__.config.globalProperties.$pinia._s
      const file = stores.get('file')
      const timeline = stores.get('timeline')
      const modes = new Map((file.activeAvcFrame.modes as Array<{ mbIndex: number; inter: unknown }>).map((m) => [m.mbIndex, m]))
      return timeline.steps.findIndex((s: { type: string; mbIndex?: number }) => s.type === 'avc:mb' && !modes.get(s.mbIndex!)?.inter)
    })
    expect(intraStep).toBeGreaterThan(-1)
    // Unpin the map pin first (the pin outlives the cursor move) —
    // scroll back so the map canvas is under the click again.
    await panel.evaluate((el) => (el as HTMLElement).scrollTo(0, 0))
    await page.mouse.click(b!.x + ox + (target!.col * 16 + 8) * zoom, b!.y + oy + (target!.row * 16 + 8) * zoom)
    await expect(page.getByTestId('avc-motion-anatomy')).not.toContainText('pinned')
    const card = page.getByTestId('avc-motion-anatomy')
    const cardHeight = (await card.boundingBox())!.height
    // The reader is back at the bottom of the panel…
    await panel.evaluate((el) => (el as HTMLElement).scrollTo(0, el.scrollHeight))
    const scrollTopIntra = await panel.evaluate((el) => (el as HTMLElement).scrollTop)
    expect(scrollTopIntra).toBeGreaterThan(0)
    // …and scrubbing onto an INTRA macroblock must not throw them
    // back up: the card keeps its height (the intra note replaces
    // the body inside the SAME frame).
    await page.evaluate((idx: number) => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      app.__vue_app__.config.globalProperties.$pinia._s.get('timeline').goTo(idx)
    }, intraStep)
    await expect(page.getByTestId('avc-motion-anatomy-intra')).toBeVisible()
    await expect(card).toContainText('intra-coded')
    // The card's height moved by at most a hair — and the scroll
    // position the reader was at survived the scrub.
    expect(Math.abs((await card.boundingBox())!.height - cardHeight)).toBeLessThanOrEqual(2)
    expect(await panel.evaluate((el) => (el as HTMLElement).scrollTop)).toBe(scrollTopIntra)
  })

  test('the vector map keeps its zoom across view switches (§4.3)', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mp4-cabac').click()
    await page.locator('[data-testid="mp4-sample-2"]').click()
    await page.getByTestId('tab-motion').click()
    await expect(page.getByTestId('avc-motion-panel')).toBeVisible()

    // The VECTOR canvas's own readout — the FIRST zoomable canvas in
    // the panel (it stays mounted under v-show; the landing canvas
    // mounts and unmounts around it).
    const panel = page.getByTestId('avc-motion-panel')
    const readout = panel.getByTestId('zoom-ratio').first()
    const fitted = ((await readout.textContent()) ?? '').trim()
    // Zoom in past the fit.
    await panel.getByTestId('zoom-in').first().click()
    await panel.getByTestId('zoom-in').first().click()
    const zoomed = ((await readout.textContent()) ?? '').trim()
    expect(zoomed).not.toBe(fitted)
    // Switching to the reference landing and back must NOT reset the
    // zoom — the old behavior (an unmount/remount, and the ResizeObserver
    // counting the 0×0 → real-size show transition as a geometry change)
    // re-fitted on every switch.
    await page.getByTestId('avc-motion-view-landing').click()
    await expect(page.getByTestId('avc-motion-panel')).toContainText('reference landing')
    await page.getByTestId('avc-motion-view-vector').click()
    expect(((await readout.textContent()) ?? '').trim()).toBe(zoomed)
    // The fit button still restores the fit (a real re-fit works).
    await panel.getByTestId('zoom-fit').first().click()
    expect(((await readout.textContent()) ?? '').trim()).toBe(fitted)
  })

  test('the Image tab\'s frame strip opens samples with their kind letters', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mp4-cabac').click()
    await page.locator('[data-testid="mp4-sample-2"]').click()
    await page.getByTestId('tab-image').click()

    // The strip lists every sample of the track with the slice-kind
    // letter (the sample-table order: I, P, B, B for this file).
    const strip = page.getByTestId('avc-image-frame-strip')
    await expect(strip).toBeVisible()
    await expect(page.getByTestId('avc-image-frame-chip-0')).toContainText('I')
    await expect(page.getByTestId('avc-image-frame-chip-1')).toContainText('P')
    await expect(page.getByTestId('avc-image-frame-chip-2')).toContainText('B')
    await expect(page.getByTestId('avc-image-frame-chip-3')).toContainText('B')
    // The open chip (sample 2) carries the full fill.
    await expect(page.getByTestId('avc-image-frame-chip-2')).toHaveClass(/bg-sky-600/)

    // Clicking a chip opens that sample's decode (the payload
    // REPLACES the container steps — the sidebar's open, from the
    // Image tab).
    await page.getByTestId('avc-image-frame-chip-1').click()
    await expect(page.getByTestId('avc-image-frame-chip-1')).toHaveClass(/bg-sky-600/)
    await expect(page.getByTestId('avc-image-frame-chip-2')).not.toHaveClass(/bg-sky-600/)
    // The sidebar's active marker followed (both selectors agree).
    await expect(page.locator('[data-testid="mp4-sample-1"]')).toHaveClass(/border-amber-600/)
  })

  test('the Image tab\'s ref-role chips and the vectors overlay (S4)', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mp4-cabac').click()
    await page.locator('[data-testid="mp4-sample-2"]').click()
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('avc-image-panel')).toBeVisible()

    // The reference-role chips: the frame's own picture plus one
    // chip per reference-list slot (the Motion tab's list colors —
    // L0 amber, L1 sky).
    const chips = page.getByTestId('avc-ref-chips')
    await expect(chips).toBeVisible()
    await expect(page.getByTestId('avc-ref-chip-frame')).toBeVisible()
    await expect(page.getByTestId('avc-ref-chip-l0-0')).toBeVisible()
    await expect(page.getByTestId('avc-ref-chip-l1-0')).toBeVisible()

    // Pinning an L1 reference: the canvas shows THAT picture — the
    // caption names it (list, slot, POC, sample) and the view
    // switcher deactivates (a silently decoded reference has no
    // pipeline stages).
    await page.getByTestId('avc-ref-chip-l1-0').click()
    await expect(page.getByTestId('avc-ref-chip-l1-0')).toHaveClass(/bg-sky-600/)
    await expect(page.getByTestId('avc-view-caption')).toContainText('the reference picture — list 1 slot 0')
    await expect(page.getByTestId('avc-view-caption')).toContainText('POC')
    await expect(page.getByTestId('avc-view-chips')).toHaveClass(/pointer-events-none/)
    // The frame chip comes back (explicit selection only — no auto
    // chip, the frame-strip rule).
    await page.getByTestId('avc-ref-chip-frame').click()
    await expect(page.getByTestId('avc-view-caption')).toContainText('the final picture')

    // The vectors overlay on the P frame: the motion arrows over the
    // decoded picture, with the legend naming the lists. Scrub to the
    // END of the walk first (the vectors appear with their macroblock
    // rows — the reveal gate); the strokes are REAL canvas vectors (a
    // data-URL diff proves the picture changed without re-decoding).
    await page.getByTestId('avc-image-frame-chip-1').click()
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      timeline.goTo(timeline.steps.length - 1)
    })
    const imageCanvas = page.getByTestId('image-canvas').first()
    const before = await imageCanvas.evaluate((el) => (el as HTMLCanvasElement).toDataURL())
    await page.getByTestId('avc-overlay-vectors').click()
    await expect(page.getByTestId('avc-overlay-legend')).toContainText('list 0 — copied from the past')
    await expect(page.getByTestId('avc-overlay-legend')).toContainText('intra — predicts from its own frame')
    await expect
      .poll(async () => imageCanvas.evaluate((el) => (el as HTMLCanvasElement).toDataURL()), { timeout: 3000 })
      .not.toBe(before)

    // The DPB strip pins from the Motion tab: clicking a list-0
    // thumbnail shows that reference in the Image tab (the tab
    // switches — the plan's "clicking pins the ref in the Image
    // tab").
    await page.getByTestId('tab-motion').click()
    await expect(page.getByTestId('avc-motion-panel')).toBeVisible()
    await page.getByTestId('avc-motion-dpb-l0-0').click()
    await expect(page.getByTestId('avc-image-panel')).toBeVisible()
    await expect(page.getByTestId('avc-view-caption')).toContainText('the reference picture — list 0 slot 0')
  })

  test('the container revolution: tracks with codec chips, selection, and the global trail', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mp4-baseline').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // The tracks section: the video track's codec chip names the
    // codec and says it is decodable.
    await expect(page.getByTestId('mp4-track-0')).toContainText('video')
    await expect(page.getByTestId('mp4-track-0')).toContainText('H.264 / AVC')
    await expect(page.getByTestId('mp4-track-0')).toContainText('decodable')

    // The global trail: file › track with NO sample open, and the
    // sample level lands when a sample opens.
    await page.getByTestId('tab-playback').click()
    await expect(page.getByTestId('scope-trail')).toContainText('Video track #1 (H.264 / AVC)')
    await expect(page.getByTestId('scope-trail')).not.toContainText('sample 1')
    await page.getByTestId('avc-play-decode').click()
    await expect(page.getByTestId('avc-play-status')).toContainText('pictures decoded', { timeout: 10_000 })
    await page.getByTestId('avc-thumb-0').click()
    await expect(page.getByTestId('tab-image')).toHaveClass(/bg-sky-600/)
    await expect(page.getByTestId('scope-trail')).toContainText('sample 1')

    // Clicking the file crumb pops back to the container scope.
    await page.locator('[data-testid="scope-trail-file-0"]').click()
    await expect(page.getByTestId('tab-bar')).toBeVisible()
    await expect(page.getByTestId('overview-panel')).toBeVisible()
  })

  test('the Playback tab: exists right after load, silent decode, thumbnails, the jump (S5)', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mp4-cabac').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    // NO sample opened — the tab exists right after the file loads,
    // and is visible in the bar.
    await expect(page.getByTestId('tab-playback')).toBeVisible()

    // Enter it: the honest pre-decode state (nothing decodes until
    // asked) and the empty canvas note.
    await page.getByTestId('tab-playback').click()
    await expect(page.getByTestId('avc-playback-panel')).toBeVisible()
    await expect(page.getByTestId('avc-playback-panel')).toContainText('4 display frames (ctts order)')
    await expect(page.getByTestId('avc-playback-panel')).toContainText('video only — audio is not decoded')
    await expect(page.getByTestId('avc-play-status')).toContainText('no frames decoded yet')
    await expect(page.getByTestId('avc-playback-empty')).toBeVisible()

    // The manual decode: click, and the SILENT window lands — no
    // scope change (no sample open yet).
    await page.getByTestId('avc-play-decode').click()
    await expect(page.getByTestId('avc-play-status')).toContainText('4 pictures decoded', { timeout: 10_000 })
    await expect(page.getByTestId('avc-playback-empty')).toBeHidden()
    await expect(page.getByTestId('avc-playback-caption')).toContainText('display frame 1 of 4')

    // The thumbnails: one per decoded display frame, each a real
    // rendered image; thumb 2 is display frame 2 = video sample 3 (a
    // B — the ctts order differs from the sample table's).
    const thumbs = page.locator('[data-testid^="avc-thumb-"]')
    await expect(thumbs).toHaveCount(4)
    const src = await thumbs.nth(1).locator('img').evaluate((el) => (el as HTMLImageElement).src)
    expect(src).toMatch(/^data:image\/png/)
    await expect(thumbs.nth(1)).toHaveAttribute('title', /video sample 3/)
    await expect(thumbs.nth(1)).toHaveAttribute('title', /B frame/)

    // The big canvas REALLY paints (a real regression: the wrapper
    // was a plain block, so PixelCanvas's flex-1 root collapsed and
    // the canvas rendered 628×1 — "always empty"). The data URL holds
    // actual picture content, not just the checkerboard/blank.
    const playCanvas = page.locator('[data-testid="avc-playback-canvas"] [data-testid="image-canvas"]')
    await expect
      .poll(
        async () => {
          const nonBlank = await playCanvas.evaluate((el) => {
            const canvas = el as HTMLCanvasElement
            const ctx = canvas.getContext('2d')!
            const w = Math.min(canvas.width, 300)
            const h = Math.min(canvas.height, 300)
            const data = ctx.getImageData(0, 0, w, h).data
            let n = 0
            for (let i = 0; i < data.length; i += 4) {
              // Not the dark slate background and not the undecoded
              // checkerboard's A/B pair (both dominated by 8/16-ish
              // grays): real picture samples.
              if (data[i]! > 32 || data[i + 1]! > 32 || data[i + 2]! > 32) n++
            }
            return n
          })
          return nonBlank > 100
        },
        { timeout: 5000 },
      )
      .toBe(true)
    // The toolbar's hint is HONEST here: the playback canvas has no
    // pixel-click jump (nothing to jump to — finished pictures), so
    // it must not promise one.
    await expect(page.getByTestId('avc-playback-canvas').locator('[data-testid="canvas-toolbar"]'))
      .toContainText('scroll = zoom · drag = pan')
    await expect(page.getByTestId('avc-playback-canvas').locator('[data-testid="canvas-toolbar"]'))
      .not.toContainText('click a pixel to jump')

    // Scrub to display frame 2 (the scrubber) — the canvas shows it,
    // the thumbnail ring follows.
    await page.getByTestId('avc-play-frame-1').click()
    await expect(page.getByTestId('avc-playback-caption')).toContainText('display frame 2 of 4')
    await expect(page.getByTestId('avc-thumb-1')).toHaveClass(/border-sky-400/)

    // The JUMP: clicking a thumbnail opens that frame's decode (the
    // sidebar's video-samples behavior) and lands on the Image tab,
    // where the row-by-row decode walks.
    await page.getByTestId('avc-thumb-1').click()
    await expect(page.getByTestId('tab-image')).toHaveClass(/bg-sky-600/)
    await expect(page.getByTestId('avc-image-panel')).toBeVisible()
    await expect(page.getByTestId('scope-trail')).toBeVisible()
    await expect(page.getByTestId('avc-view-caption')).toContainText('final picture')
    // The timeline walks the opened sample's own steps (video sample
    // 3, a B frame).
    const steps = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      return [...new Set(timeline.steps.map((s: { type: string }) => s.type))]
    })
    expect(steps).toContain('avc:mb')
    // The decoded window survives the open — back on the Playback
    // tab, the pictures are still there.
    await page.getByTestId('tab-playback').click()
    await expect(page.getByTestId('avc-play-status')).toContainText('4 pictures decoded')
  })
})

test.describe('MP4 files — the FLAC audio track (the fLaC sample entry)', () => {
  test('the FLAC track opens as a native FLAC scope', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mp4-flac').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // The FLAC chip claims decodable; clicking the row opens the
    // Audio tab with the native FLAC decode (the dfLa gold).
    await expect(page.getByTestId('mp4-track-1')).toContainText('FLAC')
    await expect(page.getByTestId('mp4-track-1')).toContainText('decodable')
    await page.getByTestId('mp4-track-1').click()
    await expect(page.getByTestId('audio-panel')).toBeVisible()
    await expect(page.getByTestId('flac-sidebar')).toBeVisible()
    await expect(page.getByTestId('waveform-canvas')).toBeVisible()
    // The trail: file › track (the FLAC scope).
    await expect(page.getByTestId('scope-trail-track-1')).toContainText('FLAC')

    // The file crumb pops back to the MP4 container.
    await page.getByTestId('scope-trail-file-0').click()
    await expect(page.getByTestId('mp4-sidebar')).toBeVisible()
  })
})
