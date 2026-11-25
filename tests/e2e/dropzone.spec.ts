import { expect, test } from '@playwright/test'

test.describe('drop zone drag highlighting', () => {
  test('lights up while a file is dragged over it', async ({ page }) => {
    await page.goto('/')

    const zone = page.getByTestId('dropzone')
    await expect(zone).toBeVisible()

    // Start a drag with a virtual file and hover the drop zone: the
    // active style applies (the border turns sky, the icon lights).
    await zone.evaluate((el) => {
      const target = el as HTMLElement
      const dt = new DataTransfer()
      dt.items.add(new File(['hello'], 'hello.txt', { type: 'text/plain' }))
      target.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true, cancelable: true }))
      target.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }))
    })

    // The class flips to the active style (dataTransfer-backed event
    // keeps dragDepth > 0).
    await expect(zone).toHaveClass(/border-sky-500/)

    // Dropping resets the state and loads the file (a .txt fails the
    // format detection — proving the drop path still works).
    await zone.evaluate((el) => {
      const target = el as HTMLElement
      const dt = new DataTransfer()
      dt.items.add(new File(['hello'], 'hello.txt', { type: 'text/plain' }))
      target.dispatchEvent(new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true }))
    })
    await expect(page.getByTestId('load-error')).toBeVisible()
    await expect
      .poll(async () =>
        (await zone.getAttribute('class'))!.split(/\s+/).includes('border-sky-500'),
      )
      .toBe(false)
  })

  test('dragleave cancels the highlight', async ({ page }) => {
    await page.goto('/')

    const zone = page.getByTestId('dropzone')
    await zone.evaluate((el) => {
      const target = el as HTMLElement
      const dt = new DataTransfer()
      dt.items.add(new File(['x'], 'x.txt', { type: 'text/plain' }))
      target.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true, cancelable: true }))
    })
    await expect(zone).toHaveClass(/border-sky-500/)

    await zone.evaluate((el) => {
      const target = el as HTMLElement
      const dt = new DataTransfer()
      dt.items.add(new File(['x'], 'x.txt', { type: 'text/plain' }))
      target.dispatchEvent(new DragEvent('dragleave', { dataTransfer: dt, bubbles: true, cancelable: true }))
    })
    // Class-token match — the idle class legitimately contains
    // 'hover:border-sky-500'.
    await expect
      .poll(async () =>
        (await zone.getAttribute('class'))!.split(/\s+/).includes('border-sky-500'),
      )
      .toBe(false)
  })
})
