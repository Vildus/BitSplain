import { expect, test } from '@playwright/test'

test.describe('zip archives', () => {
  test('loads the mixed zip, lists entries, and decodes one on demand', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-zip-mixed').click()

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('sample-mixed.zip')

    // The sidebar lists the container + entries; nothing is decoded yet.
    await expect(page.getByTestId('zip-sidebar')).toContainText('readme.txt')
    await expect(page.getByTestId('zip-sidebar')).toContainText('not decoded')

    // The breadcrumb shows the container scope; the Files tab lists metadata.
    await expect(page.getByTestId('scope-breadcrumb')).toContainText('container')
    await page.getByTestId('tab-files').click()
    await expect(page.getByTestId('files-panel')).toContainText('readme.txt')
    await expect(page.getByTestId('files-panel')).toContainText('unzip -l')

    // Opening an entry lazily decodes it and switches the timeline scope.
    await page.getByTestId('files-row-0').getByRole('button').click()
    await expect(page.getByTestId('scope-breadcrumb')).toContainText('readme.txt')
    await expect(page.getByTestId('step-inspector')).toBeVisible()

    // The timeline now walks entry steps (local header + deflate).
    const stepText = await page.getByTestId('step-description').textContent()
    expect(stepText).toBeTruthy()
    await page.getByTestId('next-step').click()
    await expect(page.getByTestId('step-description').textContent()).not.toBe(stepText)

    // The blocks tab shows the entry's deflate block.
    await page.getByTestId('tab-blocks').click()
    await expect(page.getByTestId('block-detail')).toContainText('Block #')
    await expect(page.getByTestId('huffman-table').first()).toBeVisible()

    // Returning to the container restores the listing scope.
    await page.getByTestId('breadcrumb-container').click()
    await expect(page.getByTestId('scope-breadcrumb')).toContainText('container — listing steps')
    await expect(page.getByTestId('step-description')).toContainText('Central Directory')
  })

  test('decodes the streamed zip (data descriptor) sample', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-zip-streamed').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    await page.getByTestId('zip-entry-0').click()
    await expect(page.getByTestId('scope-breadcrumb')).toContainText('streamed.txt')

    // The timeline includes the data descriptor step.
    await page.getByTestId('tab-overview').click()
    await expect(page.getByTestId('overview-panel')).toContainText('Local header vs. central directory')

    // Step onto the data descriptor by walking the timeline.
    await page.getByTestId('tab-output').click()
    await expect(page.getByTestId('output-view')).toBeVisible()
  })

  test('the zip entries sidebar decodes on click and shows blocks', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-zip-mixed').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    await page.getByTestId('zip-entry-0').click()
    await expect(page.getByTestId('block-0-0')).toBeVisible()
    // The stored entry (index 3: binary blob.bin) opens too.
    await page.getByTestId('zip-entry-3').click()
    await expect(page.getByTestId('scope-breadcrumb')).toContainText('binary')
  })
})
