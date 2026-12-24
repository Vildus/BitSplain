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
})
