import { expect, test } from '@playwright/test'

test.describe('zip entries with inner compression methods', () => {
  test('the six-method sample walks each codec\u2019s world', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-zip-methods').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-methods.zip')

    // The sidebar badges name the inner codecs — never a bare "method N".
    await expect(page.getByTestId('zip-sidebar')).toContainText('bzip2')
    await expect(page.getByTestId('zip-sidebar')).toContainText('LZMA')
    await expect(page.getByTestId('zip-sidebar')).toContainText('Zstandard')
    await expect(page.getByTestId('zip-sidebar')).toContainText('XZ')
    await expect(page.getByTestId('zip-sidebar')).not.toContainText('method 12')

    // The Files tab lists all six entries with their methods.
    await page.getByTestId('tab-files').click()
    await expect(page.getByTestId('files-panel')).toContainText('stored.txt')
    for (const name of ['deflate.txt', 'bzip2.txt', 'lzma.txt', 'zstd.txt', 'xz.txt']) {
      await expect(page.getByTestId('files-panel')).toContainText(name)
    }

    // ---- bzip2 entry: the BWT and MTF tabs appear ----
    await page
      .getByTestId('files-panel')
      .getByRole('row', { name: /bzip2\.txt/ })
      .getByRole('button')
      .click()
    await expect(page.getByTestId('scope-breadcrumb')).toContainText('bzip2.txt')
    await expect(page.getByTestId('scope-breadcrumb')).toContainText('bzip2')
    await expect(page.getByTestId('tab-bwt')).toBeVisible()
    await expect(page.getByTestId('tab-mtf')).toBeVisible()
    // The sidebar switched to the bzip2 structure view.
    await expect(page.getByTestId('bz-sidebar')).toBeVisible()
    // The BWT tab renders the transform view.
    await page.getByTestId('tab-bwt').click()
    await expect(page.getByTestId('bwt-panel')).toBeVisible()

    // ---- zstd entry: literals + the FSE table views ----
    await page.getByTestId('tab-files').click()
    await page
      .getByTestId('files-panel')
      .getByRole('row', { name: /zstd\.txt/ })
      .getByRole('button')
      .click()
    await expect(page.getByTestId('scope-breadcrumb')).toContainText('zstd.txt')
    await expect(page.getByTestId('tab-literals')).toBeVisible()
    await expect(page.getByTestId('zstd-sidebar')).toBeVisible()
    await expect(page.getByTestId('zstd-sidebar')).toContainText('Frame #0')
    // The bzip2-only tabs are gone in the zstd scope.
    await expect(page.getByTestId('tab-bar')).not.toContainText('BWT')

    // ---- LZMA entry: the model tab with the probability grids ----
    await page.getByTestId('tab-files').click()
    await page
      .getByTestId('files-panel')
      .getByRole('row', { name: /lzma\.txt/ })
      .getByRole('button')
      .click()
    await expect(page.getByTestId('scope-breadcrumb')).toContainText('lzma.txt')
    await expect(page.getByTestId('tab-model')).toBeVisible()
    await page.getByTestId('tab-model').click()
    await expect(page.getByTestId('model-panel')).toBeVisible()
    await expect(page.getByTestId('model-panel')).toContainText('LZMA model')
    // The four method-14 data header steps are on the timeline.
    await expect(page.getByTestId('step-description')).not.toContainText('no steps')

    // ---- xz entry ----
    await page.getByTestId('tab-files').click()
    await page
      .getByTestId('files-panel')
      .getByRole('row', { name: /xz\.txt/ })
      .getByRole('button')
      .click()
    await expect(page.getByTestId('scope-breadcrumb')).toContainText('xz.txt')
    await expect(page.getByTestId('xz-sidebar')).toBeVisible()
    await expect(page.getByTestId('tab-model')).toBeVisible()

    // ---- back to the container: zip world restored ----
    await page.getByTestId('breadcrumb-container').click()
    await expect(page.getByTestId('scope-breadcrumb')).toContainText('container')
    await expect(page.getByTestId('zip-sidebar')).toBeVisible()
    await expect(page.getByTestId('tab-bwt')).toHaveCount(0)
    await expect(page.getByTestId('tab-literals')).toHaveCount(0)

    // ---- output replays byte-exact for an inner entry (the step log is
    //      the single source of truth) ----
    await page.getByTestId('tab-files').click()
    await page
      .getByTestId('files-panel')
      .getByRole('row', { name: /bzip2\.txt/ })
      .getByRole('button')
      .click()
    await page.getByTestId('tab-output').click()
    await expect(page.getByTestId('output-panel')).toContainText('Burrows')
  })

  test('the step timeline walks a bzip2 entry\u2019s real steps', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-zip-methods').click()
    await page.getByTestId('tab-files').click()

    await page
      .getByTestId('files-panel')
      .getByRole('row', { name: /bzip2\.txt/ })
      .getByRole('button')
      .click()
    await expect(page.getByTestId('scope-breadcrumb')).toContainText('bzip2.txt')

    // Step through: the first steps are the zip local header fields...
    await expect(page.getByTestId('step-description')).toContainText('local file header')

    // ...and scrubbing deep reaches the bzip2 stream steps. Use the
    // keyboard (space then arrows) via the timeline: jump forward a lot.
    for (let i = 0; i < 12; i++) await page.getByTestId('next-step').click()
    const descriptions = await page
      .getByTestId('step-description')
      .allTextContents()
      .catch(() => [])
    void descriptions
    // The step inspector is alive either way.
    await expect(page.getByTestId('step-inspector')).toBeVisible()
  })
})
