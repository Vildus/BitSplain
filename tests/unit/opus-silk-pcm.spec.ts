/**
 * The complete SILK → PCM decode, verified against libopus reference
 * decodes of the generated corpus (the SILK refs decode with ffmpeg's
 * -c:a libopus — its native Opus decoder has a different resampler).
 *
 * Tolerance: the SILK decode is all fixed-point integer arithmetic
 * (like the C), so the decodes are expected to be BIT-EXACT — the ±1
 * LSB policy from the CELT corpus applies as the gate, with the exact
 * match as the honest result.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ensureCorpus, runScript } from '../helpers/corpus'

import { decodeOpus } from '@/lib/opus/opus-model'
import { decodeOpusPcm } from '@/lib/opus/decode-pcm'

// Self-generating: the corpus (and its instrumented-libopus oracle)
// builds itself under .corpus/ on the first run — nothing is
// expected to pre-exist, and a missing tool fails loudly.
const corpusDir = ensureCorpus('opus-corpus', () => runScript('make-opus-corpus.py'))

const files = [
  'silk-nb-mono-10.opus',
  'silk-nb-mono-20.opus',
  'silk-nb-mono-40.opus',
  'silk-nb-mono-60.opus',
  'silk-mb-mono-20.opus',
  'silk-wb-mono-20.opus',
  'silk-wb-mono-fec-20.opus',
  'silk-mb-stereo-20.opus',
  'silk-wb-stereo-20.opus',
  'silk-wb-stereo-60.opus',
] as const

describe('SILK PCM decode vs libopus references', () => {
  for (const name of files) {
    it(`decodes ${name} within ±1 LSB (exactly)`, { timeout: 20000 }, () => {
      const bytes = new Uint8Array(readFileSync(join(corpusDir, name)))
      const model = decodeOpus(bytes, name)
      const result = decodeOpusPcm(bytes, model.container)

      const ref = readFileSync(join(corpusDir, name.replace('.opus', '.pcm')))
      const ref16 = new Int16Array(ref.buffer, ref.byteOffset, ref.byteLength >> 1)

      expect(result.pcm.length).toBe(ref16.length)
      let maxDiff = 0
      let exact = 0
      for (let i = 0; i < ref16.length; i++) {
        const d = Math.abs(ref16[i]! - result.pcm[i]!)
        if (d > maxDiff) maxDiff = d
        if (d === 0) exact++
      }
      // The gate: ±1 LSB, ≥99.8% bit-exact (the CELT policy).
      expect(maxDiff).toBeLessThanOrEqual(1)
      expect(exact / ref16.length).toBeGreaterThanOrEqual(0.998)
      // The honest result: bit-exact everywhere.
      expect(maxDiff).toBe(0)
      expect(exact).toBe(ref16.length)
    })
  }
})
