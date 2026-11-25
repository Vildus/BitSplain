import { gzipSync } from 'node:zlib'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { expect, test } from '@playwright/test'

const tempDir = mkdtempSync(join(tmpdir(), 'slop-e2e-'))

function makeGzFile(name: string, text: string): string {
  const path = join(tempDir, name)
  writeFileSync(path, gzipSync(Buffer.from(text, 'utf8')))
  return path
}

test.describe('uploading files', () => {
  test('uploads a user .gz file and decodes it', async ({ page }) => {
    const gzPath = makeGzFile(
      'uploaded.txt.gz',
      'an uploaded file walks through the decoder like any other gz stream. ',
    )

    await page.goto('/')
    await page.setInputFiles('[data-testid="file-input"]', gzPath)

    await expect(page.getByTestId('workbench')).toBeVisible()
    await expect(page.getByTestId('file-name')).toContainText('uploaded.txt.gz')
    await expect(page.getByTestId('member-tree')).toContainText('Member #0')
  })

  test('rejects a non-gzip file with an error', async ({ page }) => {
    const txtPath = join(tempDir, 'not-gzip.txt')
    writeFileSync(txtPath, 'definitely not a gzip file')

    await page.goto('/')
    await page.setInputFiles('[data-testid="file-input"]', txtPath)

    await expect(page.getByTestId('load-error')).toBeVisible()
    await expect(page.getByTestId('load-error')).toContainText('no format matched')
    await expect(page.getByTestId('workbench')).not.toBeVisible()
  })

  test('shows the header fields sample with optional fields', async ({ page }) => {
    await page.goto('/')
    await page.getByTestId('sample-headers').click()
    await expect(page.getByTestId('workbench')).toBeVisible()

    await page.getByTestId('tab-overview').click()
    await expect(page.getByTestId('gzip-header-card')).toContainText('FNAME')
    await expect(page.getByTestId('gzip-header-card')).toContainText('FCOMMENT')
    await expect(page.getByTestId('gzip-header-card')).toContainText('FHCRC')
    await expect(page.getByTestId('trailer-status')).toContainText('verified')
  })

  test('corrupted trailer reports a CRC mismatch', async ({ page }) => {
    const gzPath = makeGzFile('corrupt.txt.gz', 'this member will fail its CRC check')
    // Flip a byte in the CRC (trailer is the last 8 bytes).
    const { readFileSync, writeFileSync } = await import('node:fs')
    const bytes = readFileSync(gzPath)
    bytes[bytes.length - 8] ^= 0xff
    const corruptPath = join(tempDir, 'corrupt-crc.txt.gz')
    writeFileSync(corruptPath, bytes)

    await page.goto('/')
    await page.setInputFiles('[data-testid="file-input"]', corruptPath)

    await expect(page.getByTestId('workbench')).toBeVisible()
    await page.getByTestId('tab-overview').click()
    await expect(page.getByTestId('trailer-status')).toContainText('MISMATCH')
  })
})
