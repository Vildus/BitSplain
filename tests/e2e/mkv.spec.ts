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
    // The honest capability: the VP9 video track is DISABLED (an
    // unsupported codec is a badge with a note, never a silent skip),
    // the Opus audio track claims decodable.
    await expect(page.getByTestId('mkv-track-0')).toBeDisabled()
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
    // The opus sidebar presents the track (no Ogg pages — named honestly).
    await expect(page.getByTestId('opus-sidebar')).toContainText('Matroska track packets')
    // The audio tab decodes the track's packets: the wave view renders.
    await expect(page.getByTestId('opus-audio-panel')).toContainText('48 kHz')

    // The global breadcrumb bar now shows file › track (the scope's
    // own crumb). Clicking the file crumb pops back to the container.
    await page.getByTestId('scope-trail-file-0').click()
    await expect(page.getByTestId('mkv-sidebar')).toBeVisible()
    await expect(page.getByTestId('scope-trail')).not.toBeVisible()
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
    await expect(page.getByTestId('scope-trail')).not.toBeVisible()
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
    // tab becomes available and shows the VP8 panel with the strip
    // and the canvas.
    await page.getByTestId('mkv-sample-0').click()
    await page.getByTestId('tab-image').click()
    await expect(page.getByTestId('vp8-video-panel')).toBeVisible()
    await expect(page.getByTestId('vp8-canvas')).toBeVisible()
    // The strip marks the open frame with the full sky fill (the
    // AVC strip's language).
    await expect(page.getByTestId('vp8-frame-0')).toHaveClass(/bg-sky-600/)

    // The pipeline views switch.
    await page.getByTestId('vp8-view-prediction').click()
    await expect(page.getByTestId('vp8-video-panel')).toContainText('prediction')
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
    await expect(page.getByTestId('vp8-ref-last')).toHaveClass(/bg-sky-600/)
    await expect(page.getByTestId('vp8-video-panel')).toContainText('reference picture')
    await page.getByTestId('vp8-ref-frame').click()

    await page.getByTestId('tab-motion').click()
    await expect(page.getByTestId('vp8-motion-panel')).toBeVisible()
    await expect(page.getByTestId('vp8-motion-anatomy')).toBeVisible()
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
