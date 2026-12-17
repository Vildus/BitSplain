/**
 * The complete Opus → PCM decode, verified against ffmpeg (libopus) reference
 * decodes of the generated corpus — pure CELT samples and SILK/hybrid ones.
 *
 * Tolerance: our decoder is a float re-implementation of RFC 6716's CELT
 * layer, while libopus uses fast approximations (celt_exp2/celt_cos_norm/
 * celt_rsqrt_norm32) and float32 intermediates where we use doubles. The
 * decodes therefore agree to within ±1 LSB everywhere, with ≥99.8% of
 * samples bit-exact — verified against libopus 1.6.1 (the same version the
 * corpus was encoded with).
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
  'tone-mono.opus',
  'tones-stereo.opus',
  'noise-mono.opus',
  'silence-mono.opus',
  'clicks-mono.opus',
  'long-mono.opus',
  'hifi-stereo.opus',
  'frame20-mono.opus',
  'music-stereo.opus',
  // SILK/hybrid mode samples: the CELT layer decodes only the high band
  // (start = 17) and accumulates onto SILK's resampled output.
  'silk-nb-mono-20.opus',
  'silk-wb-stereo-20.opus',
  // Mono packets inside a stereo stream: the SILK decode outputs both
  // channels from one internal channel (dec_API's mono→stereo block).
  'silk-mono-in-stereo-20.opus',
  'hybrid-swb-mono-10.opus',
  'hybrid-swb-mono-20.opus',
  'hybrid-fb-mono-20.opus',
  'hybrid-swb-stereo-20.opus',
  'hybrid-fb-stereo-20.opus',
  // Mode switches (hybrid → silk → celt) with in-band redundancy frames
  // and state resets — all inside a stereo stream of mono packets.
  'mode-switch-mono-in-stereo-16.opus',
] as const

describe('Opus PCM decode vs ffmpeg/libopus references', () => {
  for (const name of files) {
    it(`decodes ${name} within ±1 LSB`, { timeout: 20000 }, () => {
      const bytes = new Uint8Array(readFileSync(join(corpusDir, name)))
      const model = decodeOpus(bytes, name)
      expect(model.error, name).toBeUndefined()

      const result = decodeOpusPcm(bytes, model.container)
      const raw = readFileSync(join(corpusDir, name.replace('.opus', '.pcm')))
      const ref = new Int16Array(raw.buffer, raw.byteOffset, Math.floor(raw.length / 2))

      expect(result.pcm.length, `${name}: interleaved sample count`).toBe(ref.length)
      expect(result.samples * result.channels, `${name}: per-channel sample count`).toBe(ref.length)
      let exact = 0
      let maxDiff = 0
      for (let i = 0; i < ref.length; i++) {
        const d = Math.abs(result.pcm[i]! - ref[i]!)
        if (d === 0) exact++
        if (d > maxDiff) maxDiff = d
      }
      // Every sample within one least-significant bit…
      expect(maxDiff, `${name}: max difference from the reference decode`).toBeLessThanOrEqual(1)
      // …and all but a rounding fringe bit-exact.
      const exactPct = (100 * exact) / ref.length
      expect(exactPct, `${name}: bit-exact percentage`).toBeGreaterThanOrEqual(99.8)
    })
  }
})
