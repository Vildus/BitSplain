import { expect, test } from '@playwright/test'

test.describe('WebM / MKV files', () => {
  test('the container loads: the element tree, the track chips with honest capability, and the audio scope', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-webm-vp9-opus').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    // The overview summarizes the container (no error).
    await expect(page.getByTestId('overview-panel')).toContainText('Matroska')
    await expect(page.getByTestId('overview-panel')).not.toContainText('error', { ignoreCase: true })

    // The sidebar: the element tree and BOTH tracks with their codec chips.
    await expect(page.getByTestId('mkv-sidebar')).toBeVisible()
    await expect(page.getByTestId('mkv-sidebar')).toContainText('EBML header')
    await expect(page.getByTestId('mkv-track-0')).toContainText('VP9')
    await expect(page.getByTestId('mkv-track-1')).toContainText('Opus')
    // The honest capability: profile-0 VP9 and Opus both claim
    // decodable (the registry flip); unsupported codecs stay badges.
    await expect(page.getByTestId('mkv-track-0')).toBeEnabled()
    await expect(page.getByTestId('mkv-track-1')).toBeEnabled()

    // Expand the Segment and jump to a cluster's step.
    const segmentRow = page.locator('[data-testid^="mkv-el-"]').filter({ hasText: 'Segment' }).first()
    const segTestid = await segmentRow.getAttribute('data-testid')
    await page.locator(`[data-testid="mkv-el-toggle-${segTestid!.replace('mkv-el-', '')}"]`).click()
    await expect(page.getByTestId('mkv-sidebar')).toContainText('Cluster')
    await page.locator('[data-testid^="mkv-el-"]').filter({ hasText: 'Cluster' }).first().click()

    // Opening the Opus audio track switches to the Audio tab presenting
    // the track's scope (the zip-inner pattern).
    await page.getByTestId('mkv-track-1').click()
    await expect(page.getByTestId('opus-audio-panel')).toBeVisible()
    // The scope trail gained the track crumb.
    await expect(page.getByTestId('scope-trail-track-1')).toContainText('Opus')
    // The opus sidebar presents the track (no Ogg pages — named honestly)
    // and the same packet scrubber as a native Ogg Opus file.
    await expect(page.getByTestId('opus-sidebar')).toContainText('Matroska track packets')
    await expect(page.getByTestId('segment-scrubber')).toBeVisible()
    // The audio tab decodes the track's packets: the wave view renders.
    await expect(page.getByTestId('opus-audio-panel')).toContainText('48 kHz')

    // The global breadcrumb bar now shows file › track (the scope's
    // own crumb). Clicking the file crumb pops back to the container.
    await page.getByTestId('scope-trail-file-0').click()
    await expect(page.getByTestId('mkv-sidebar')).toBeVisible()
    // Profile-0 VP9 is decodable now: the container's track-level
    // crumb stays (the sample scope closed).
    await expect(page.getByTestId('scope-trail-track-1')).toContainText('VP9')
  })

  test('the overview follows the scope: Opus cards while the track scope is open, Matroska cards after', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-webm-vp9-opus').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('overview-panel')).toContainText('WebM (EBML)')

    // Open the audio track scope (the sidebar jumps to the Audio
    // tab), then visit the Overview tab: the cards must follow the
    // scope (they once kept reading the container).
    await page.getByTestId('mkv-track-1').click()
    await expect(page.getByTestId('opus-audio-panel')).toBeVisible()
    await page.getByTestId('tab-overview').click()
    await expect(page.getByTestId('overview-panel')).toContainText('Matroska track —')
    await expect(page.getByTestId('overview-panel')).not.toContainText('WebM (EBML)')
    // No Ogg pages for a Matroska scope — the fields stay absent.
    await expect(page.getByTestId('overview-panel')).not.toContainText('page CRCs OK')

    // Popping the scope brings the container cards back.
    await page.getByTestId('scope-trail-file-0').click()
    await expect(page.getByTestId('overview-panel')).toContainText('WebM (EBML)')
  })

  test('a new file begins at the subfile selection (no memory effect)', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-webm-vp9-opus').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // Open the Opus track, then leave via "Load another file".
    await page.getByTestId('mkv-track-1').click()
    await expect(page.getByTestId('opus-audio-panel')).toBeVisible()
    await page.getByTestId('load-another').click()
    await expect(page.getByTestId('sample-picker')).toBeVisible()

    // The SAME webm loads again (standing in for the user's Vorbis
    // file): nothing of the previous file's scope survives — no track
    // crumb, no audio scope, the overview is the container's.
    await page.getByTestId('sample-webm-vp9-opus').click()
    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('mkv-sidebar')).toBeVisible()
    await expect(page.getByTestId('scope-trail-track-1')).toContainText('VP9')
    await expect(page.getByTestId('overview-panel')).toContainText('WebM (EBML)')
    await expect(page.getByTestId('opus-audio-panel')).not.toBeVisible()
    // The audio tab is not the active one (the loader reset the tab):
    // for the container scope the Audio tab is not even rendered, and
    // the overview carries the active fill.
    const overviewTab = page.getByTestId('tab-overview')
    await expect(overviewTab).toHaveClass(/bg-sky-600/)
    await expect(page.getByTestId('tab-audio')).toHaveCount(0)
  })

  test('a VP8 track decodes keyframes and inter frames: the Image tab, reference views, and Motion', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-webm-vp8-opus').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // The VP8 track's chip claims decodable (the registry flip), and
    // its samples list with the frame-tag letters.
    await expect(page.getByTestId('mkv-track-0')).toContainText('VP8')
    await expect(page.getByTestId('mkv-track-0')).toBeEnabled()
    await expect(page.getByTestId('mkv-sidebar')).toContainText('· I')
    await expect(page.getByTestId('mkv-sidebar')).toContainText('· P')

    // Opening the keyframe replaces the container steps; the Image
    // tab becomes available and shows the VP8 panel with the canvas.
    await page.getByTestId('mkv-sample-0').click()
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('vp8-video-panel')).toBeVisible()
    await expect(page.getByTestId('vp8-canvas')).toBeVisible()
    // No frame strip in the Image tab — the sidebar row carries the
    // amber active marker.
    await expect(page.getByTestId('vp8-frame-strip')).toHaveCount(0)
    await expect(page.getByTestId('mkv-sample-0')).toHaveClass(/border-amber-600/)

    // The pipeline views switch: AVC order, pre-filter (not iDCT),
    // and the raw Y/Cb/Cr planes.
    await expect(page.getByTestId('vp8-view-prefilter')).toBeVisible()
    await expect(page.getByTestId('vp8-view-y')).toBeVisible()
    await expect(page.getByTestId('vp8-view-cb')).toBeVisible()
    await expect(page.getByTestId('vp8-view-cr')).toBeVisible()
    await expect(page.getByTestId('vp8-video-panel')).not.toContainText('iDCT')
    await page.getByTestId('vp8-view-prefilter').click()
    await page.getByTestId('vp8-view-prediction').click()
    await expect(page.getByTestId('vp8-video-panel')).toContainText('prediction')
    await page.getByTestId('vp8-view-y').click()
    await page.getByTestId('vp8-view-cb').click()
    await page.getByTestId('vp8-view-cr').click()
    await page.getByTestId('vp8-view-final').click()

    // The irrelevant tabs are GONE for the mkv scopes: no Blocks &
    // Codes, no LZ77 window (the container's framing is the element
    // tree; the video scopes have their own codes tabs).
    await expect(page.getByTestId('tab-blocks')).toHaveCount(0)
    await expect(page.getByTestId('tab-lz77')).toHaveCount(0)

    // The codes tabs walk the video scope's frame (the same panels
    // the WebP lossy image uses, now serving the video scope).
    await page.getByTestId('tab-modes').click()
    await expect(page.getByTestId('workbench')).toContainText('macroblock', { ignoreCase: true })

    // The EC tab: the bool-decoder view — never the Opus fallback.
    await page.getByTestId('tab-ec').click()
    await expect(page.getByTestId('vp8-ec-panel')).toBeVisible()

    // The Image tab's macroblock-map overlay column exists.
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('vp8-overlay-panel')).toBeVisible()
    await page.getByTestId('vp8-overlay-ymode').click()

    // An inter frame decodes against the silently-walked state (no
    // stage error): the caption names an inter frame, the reference
    // row pins the pre-frame buffers, and the Motion tab opens.
    await page.getByTestId('mkv-sample-1').click()
    await expect(page.getByTestId('mkv-open-error')).toHaveCount(0)
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('vp8-video-panel')).toContainText('inter frame')
    await expect(page.getByTestId('vp8-ref-views')).toBeVisible()
    await page.getByTestId('vp8-ref-last').click()
    await expect(page.getByTestId('vp8-ref-last')).toHaveClass(/bg-amber-600/)
    await expect(page.getByTestId('vp8-video-panel')).toContainText('reference picture')
    await page.getByTestId('vp8-ref-frame').click()

    // The vectors overlay paints the reference-colored block tints
    // AND the arrows: the canvas really changes (not just vectors).
    // Walk to the end so every MB is decoded (the overlay reveals
    // with the timeline, like the vectors themselves).
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      timeline.goTo(timeline.steps.length - 1)
    })
    await page.waitForTimeout(50)
    await page.getByTestId('vp8-overlay-off').click()
    await page.waitForTimeout(100)
    const beforeVectors = await page.getByTestId('image-canvas').evaluate(
      (c) => (c as HTMLCanvasElement).toDataURL(),
    )
    await page.getByTestId('vp8-overlay-vectors').click()
    await page.waitForTimeout(100)
    const afterVectors = await page.getByTestId('image-canvas').evaluate(
      (c) => (c as HTMLCanvasElement).toDataURL(),
    )
    expect(afterVectors).not.toBe(beforeVectors)

    await page.getByTestId('tab-motion').click()
    await expect(page.getByTestId('vp8-motion-panel')).toBeVisible()
    await expect(page.getByTestId('vp8-motion-anatomy')).toBeVisible()
    await expect(page.getByTestId('vp8-motion-explanation')).toBeVisible()
    await expect(page.getByTestId('vp8-motion-interpolation')).toBeVisible()
    await page.getByTestId('vp8-motion-view-landing').click()
    await expect(page.getByTestId('vp8-motion-landing-note')).toBeVisible()
    await expect(page.getByTestId('vp8-motion-landing-note')).toContainText('reference')
  })

  test('a far VP8 frame opens with a progress banner, never a silent freeze', async ({ page }) => {
    // Delay timers so the chunked walk is observable (the decoder
    // yields to the UI between frames).
    await page.addInitScript(() => {
      const orig = window.setTimeout
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      window.setTimeout = ((fn: TimerHandler, ms?: number, ...args: any[]) =>
        orig(fn, (ms ?? 0) + 40, ...args)) as typeof window.setTimeout
    })
    await page.goto('/')
    await page.getByTestId('sample-webm-vp8-opus').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    await page.getByTestId('mkv-sample-10').click()
    await expect(page.getByTestId('vp8-decode-progress')).toBeVisible()
    await expect(page.getByTestId('vp8-decode-progress')).toContainText('sample 11')
    await expect(page.getByTestId('vp8-decode-progress')).toHaveCount(0, { timeout: 15000 })
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('vp8-video-panel')).toContainText('frame 11')
    await expect(page.getByTestId('vp8-video-panel')).toContainText('inter frame')
  })

  test('VP8 Motion hover moves the white outline without a click', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-webm-vp8-opus').click()
    await page.getByTestId('mkv-sample-1').click()
    await page.getByTestId('tab-motion').click()
    await expect(page.getByTestId('vp8-motion-panel')).toBeVisible()
    const canvas = page.getByTestId('vp8-motion-map').locator('canvas').first()
    const box = (await canvas.boundingBox())!
    const y = box.y + box.height / 2
    const data = async (): Promise<string> => canvas.evaluate((c) => (c as HTMLCanvasElement).toDataURL())
    await page.mouse.move(box.x + box.width * 0.4, y)
    await page.waitForTimeout(120)
    const first = await data()
    await page.mouse.move(box.x + box.width * 0.6, y)
    await page.waitForTimeout(120)
    const second = await data()
    // The hover moved the selected MB and the canvas repainted — the
    // white outline is on a different macroblock now.
    expect(second).not.toBe(first)
  })

  test('the VP8 Motion controls keep their geometry across MBs and views', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-webm-vp8-opus').click()
    await page.getByTestId('mkv-sample-1').click()
    await page.getByTestId('tab-motion').click()
    await expect(page.getByTestId('vp8-motion-panel')).toBeVisible()

    const targets = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const file = app.__vue_app__.config.globalProperties.$pinia._s.get('file')
      const mbs = file.activeVp8SampleModel.mbs as {
        mbRow: number
        mbCol: number
        interMode?: number
        refFrame?: number
        modeStepIndex: number
      }[]
      const split = mbs.find((m) => m.interMode === 9)
      const plain = mbs.find((m) => (m.refFrame ?? 0) !== 0 && m.interMode !== 9)
      return {
        split: split ? { step: split.modeStepIndex, row: split.mbRow, col: split.mbCol } : null,
        plain: plain ? { step: plain.modeStepIndex, row: plain.mbRow, col: plain.mbCol } : null,
      }
    })
    expect(targets.split).not.toBeNull()
    expect(targets.plain).not.toBeNull()

    const measure = async (): Promise<Record<string, number>> =>
      page.evaluate(() => {
        const ids = [
          'vp8-motion-anatomy',
          'vp8-motion-subblocks',
          'vp8-motion-interpolation',
          'vp8-motion-pin-state',
          'vp8-motion-landing-note',
        ]
        const out: Record<string, number> = {}
        for (const id of ids) {
          const el = document.querySelector(`[data-testid="${id}"]`)
          out[id] = el ? el.getBoundingClientRect().height : -1
        }
        return out
      })

    const goToMb = async (step: number): Promise<void> => {
      await page.evaluate((stepIndex) => {
        const app = document.querySelector('#app') as HTMLElement & {
          __vue_app__: { config: { globalProperties: { $pinia: any } } }
        }
        const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
        timeline.goTo(stepIndex)
      }, step)
      await page.waitForTimeout(80)
    }

    await goToMb(targets.split!.step)
    const splitVector = await measure()
    await page.getByTestId('vp8-motion-view-landing').click()
    const splitLanding = await measure()
    await page.getByTestId('vp8-motion-view-vector').click()
    await goToMb(targets.plain!.step)
    const plainVector = await measure()
    await page.getByTestId('vp8-motion-view-landing').click()
    const plainLanding = await measure()

    // The fixed slots do not change height: split↔non-split, vector↔
    // landing. The sub-block grid stays sixteen cells; the landing
    // caption line stays mounted (empty in the vector view).
    for (const id of Object.keys(splitVector)) {
      expect(Math.abs(splitVector[id]! - splitLanding[id]!), `${id} split vector/landing`).toBeLessThan(1)
      expect(Math.abs(plainVector[id]! - plainLanding[id]!), `${id} plain vector/landing`).toBeLessThan(1)
      expect(Math.abs(splitVector[id]! - plainVector[id]!), `${id} split/plain`).toBeLessThan(1)
    }
    await expect(page.getByTestId('vp8-motion-subblock-chip-15')).toBeVisible()
    await expect(page.getByTestId('vp8-motion-subblock-chip-15')).toBeDisabled()
  })

  test('a computing VP8 pipeline view never flashes black', async ({ page }) => {
    // Hold the pipeline's setTimeout open long enough to inspect the
    // pending frame. The old code handed PixelCanvas a zero-length
    // buffer here, which composited as opaque black.
    await page.addInitScript(() => {
      const orig = window.setTimeout
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      window.setTimeout = ((fn: TimerHandler, ms?: number, ...args: any[]) =>
        orig(fn, (ms ?? 0) + 150, ...args)) as typeof window.setTimeout
    })
    await page.goto('/')
    await page.getByTestId('sample-webm-vp8-opus').click()
    await page.getByTestId('mkv-sample-1').click()
    await page.getByTestId('tab-image').click()
    await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const timeline = app.__vue_app__.config.globalProperties.$pinia._s.get('timeline')
      const rows = timeline.steps
        .map((s: { type: string }, i: number) => (s.type === 'vp8:row' ? i : -1))
        .filter((i: number) => i >= 0)
      timeline.goTo(rows[rows.length - 1])
    })
    const dims = await page.evaluate(() => {
      const app = document.querySelector('#app') as HTMLElement & {
        __vue_app__: { config: { globalProperties: { $pinia: any } } }
      }
      const file = app.__vue_app__.config.globalProperties.$pinia._s.get('file')
      return { w: file.activeVp8SampleModel.width, h: file.activeVp8SampleModel.height }
    })
    const imageAverage = async (): Promise<number> =>
      page.getByTestId('image-canvas').evaluate((c, dims) => {
        const canvas = c as HTMLCanvasElement
        const ctx = canvas.getContext('2d')!
        const parent = canvas.parentElement!
        const zoom = Number(parent.getAttribute('data-zoom'))
        const ox = Number(parent.getAttribute('data-offset-x'))
        const oy = Number(parent.getAttribute('data-offset-y'))
        const x0 = Math.max(0, Math.floor(ox))
        const y0 = Math.max(0, Math.floor(oy))
        const x1 = Math.min(canvas.width, Math.ceil(ox + dims.w * zoom))
        const y1 = Math.min(canvas.height, Math.ceil(oy + dims.h * zoom))
        const data = ctx.getImageData(x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0)).data
        let sum = 0
        for (let i = 0; i < data.length; i += 4) sum += data[i]
        return sum / (data.length / 4)
      }, dims)

    await page.getByTestId('vp8-view-prediction').click()
    await page.waitForTimeout(50)
    expect(await imageAverage()).toBeGreaterThan(20)
    await expect(page.getByTestId('vp8-views-computing')).toHaveCount(0, { timeout: 5000 })
    expect(await imageAverage()).toBeGreaterThan(20)
  })

  test('the VP8 Playback tab decodes a window with no sample open, and a thumbnail opens its frame', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-webm-vp8-opus').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // The tab exists from the TRACK alone (no sample scope).
    await expect(page.getByTestId('tab-playback')).toBeVisible()
    await page.getByTestId('tab-playback').click()
    await expect(page.getByTestId('vp8-playback-panel')).toBeVisible()

    await page.getByTestId('vp8-play-range-length').fill('3')
    await page.getByTestId('vp8-play-decode').click()
    await expect(page.getByTestId('vp8-play-thumbs')).toBeVisible()
    await expect(page.getByTestId('vp8-play-thumb-2')).toBeVisible()
    // The silent window never opened a sample scope (the trail has
    // no track/sample crumbs — the playback tab is still the only
    // scope-level surface in play).
    await expect(page.getByTestId('scope-trail')).not.toContainText('sample 2')

    // A thumbnail opens the real step decode in the Image tab.
    await page.getByTestId('vp8-play-thumb-1').click()
    await expect(page.getByTestId('vp8-video-panel')).toBeVisible()
    await expect(page.getByTestId('vp8-video-panel')).toContainText('inter frame')
  })

  test('a FLAC track opens as a native FLAC scope (the CodecPrivate gold)', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mkv-vp8-flac').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // The FLAC chip claims decodable — and the decode path exists.
    await expect(page.getByTestId('mkv-track-1')).toContainText('FLAC')
    await page.getByTestId('mkv-track-1').click()

    // The Audio tab: the native FLAC panel (waveform) + the FLAC
    // sidebar (the segment/frame list).
    await expect(page.getByTestId('audio-panel')).toBeVisible()
    await expect(page.getByTestId('flac-sidebar')).toBeVisible()
    await expect(page.getByTestId('waveform-canvas')).toBeVisible()
    // The trail carries the FLAC track crumb.
    await expect(page.getByTestId('scope-trail-track-1')).toContainText('FLAC')

    // The file crumb pops back to the container: the FLAC track
    // crumb is gone (the VP8 video track's default crumb stays — the
    // file has a decodable video track too).
    await page.getByTestId('scope-trail-file-0').click()
    await expect(page.getByTestId('mkv-sidebar')).toBeVisible()
    await expect(page.getByTestId('scope-trail')).not.toContainText('FLAC')
  })

  test('an AVC track in MKV gets the entropy codes tab and the player plays', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-mkv-avc-opus').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    // The AVC track is decodable; opening its keyframe replaces the
    // container steps.
    await expect(page.getByTestId('mkv-track-0')).toContainText('AVC')
    await page.getByTestId('mkv-sample-0').click()
    await expect(page.getByTestId('mkv-open-error')).toHaveCount(0)

    // THE IMAGE TAB: the same AVC picture the MP4 scope serves, with
    // (for inter samples) reference views and no frame strip — the
    // sidebar is the one sample selector.
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('avc-image-panel')).toBeVisible()
    await expect(page.getByTestId('avc-image-frame-strip')).toHaveCount(0)

    // THE MOTION TAB: open an INTER sample (sample 0 is the IDR — the
    // Motion tab is inter-only) and walk its vectors/partitions/DPB.
    await page.getByTestId('mkv-sample-1').click()
    await expect(page.getByTestId('tab-motion')).toBeVisible()
    await page.getByTestId('tab-motion').click()
    await expect(page.getByTestId('avc-motion-panel')).toBeVisible()

    // THE ENTROPY CODES TAB: it lives in the Blocks & Codes tab —
    // whose gate once hid it for EVERY mkv scope. It shows for the
    // AVC sample scope and carries the CABAC detail (libx264's
    // default entropy mode) with the inline EC view.
    await page.getByTestId('tab-blocks').click()
    await expect(page.getByTestId('blocks-panel')).toBeVisible()

    // THE PLAYBACK TAB: decode a small range and press play — the
    // frame once never moved (an mp4-only guard in the play timer's
    // frame advance).
    await page.getByTestId('tab-playback').click()
    await expect(page.getByTestId('avc-playback-panel')).toBeVisible()
    await page.getByTestId('avc-play-decode').click()
    await expect(page.getByTestId('avc-play-status')).toContainText(/decoded|frames/i, { timeout: 15000 })
    // The position before playing (the decode lands on the window's
    // first frame).
    const first = await page.getByTestId('avc-play-position').textContent()
    await page.getByTestId('avc-play-toggle').click()
    // Playing advances the position (it once froze at frame 0 — an
    // mp4-only guard in the play timer's frame advance).
    await page.waitForTimeout(700)
    const second = await page.getByTestId('avc-play-position').textContent()
    expect(second).not.toBe(first)
  })
})
