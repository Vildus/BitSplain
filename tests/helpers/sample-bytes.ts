/**
 * Test-side sample loader: the same bytes the app fetches over HTTP from
 * public/samples/, read synchronously from disk (vitest runs in Node;
 * Playwright specs too). Keeps the app's bundle free of embedded data.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { getSample } from '../../src/samples'

export function getSampleBytes(id: string): Uint8Array | null {
  const sample = getSample(id)
  if (!sample) return null
  return new Uint8Array(
    readFileSync(join(process.cwd(), 'public', 'samples', sample.fileName)),
  )
}
