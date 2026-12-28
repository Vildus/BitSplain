import { describe, expect, it } from 'vitest'

import { decodeAll } from '@/lib/model'
import { decodeWebp } from '@/lib/webp/webp-model'
import { stepDescription } from '@/lib/step-description'
import { getSampleBytes } from '../helpers/sample-bytes'
import type { DecodeStep } from '@/lib/steps'
import { decodeVorbis } from '@/lib/vorbis/vorbis-model'
import { decodeVorbisSegment } from '@/lib/vorbis/decode-pcm'

/**
 * The step-log memory diet: hot per-symbol steps must not materialize a
 * description (a unique ~60–120-byte string per step dominated the log's
 * size — a 2.5 MB photo PNG cost 1.35 GB). Their description derives
 * lazily via stepDescription(); cold structural steps keep theirs.
 */
const HOT_TYPES = new Set([
  'deflate:token:literal',
  'deflate:token:match',
  'zstd:literal',
  'zstd:sequence',
  'lzma:literal',
  'lzma:match',
  'br:literal',
  'br:distance',
  'br:copy',
  'jpeg:dc',
  'jpeg:ac',
  'jpeg:eob',
  'jpeg:eob-run',
  'jpeg:refine-dc',
  'jpeg:refine-bit',
  'flac:sample',
  'lz4:literals',
  'lz4:match',
  'webp:pixel:literal',
  'webp:pixel:cache',
  'webp:pixel:copy',
  'webp:code-length',
  'webp:code-length-repeat',
  'webp:scanline',
  'xz:filter-branch',
  'xz:filter-delta',
  'bz:run',
  'vorbis:floor-read',
  'vorbis:residue',
])

describe('step-log memory diet', () => {
  it('hot steps carry no materialized description', () => {
    const models: DecodeStep[][] = [
      decodeAll(getSampleBytes('dynamic')!, 's.gz').steps,
      decodeWebp(getSampleBytes('webp-photo')!, 's.webp').steps,
      decodeVorbisSegment(decodeVorbis(getSampleBytes('vorbis-tone')!, 's.ogg'), 0, 20)?.steps ?? [],
    ]
    let hotChecked = 0
    for (const steps of models) {
      for (const step of steps) {
        if (!HOT_TYPES.has(step.type)) continue
        hotChecked++
        expect(step.description, `${step.type} must not materialize a description`).toBeUndefined()
      }
    }
    expect(hotChecked).toBeGreaterThan(100)
  })

  it('every hot step still derives a real description', () => {
    const steps = [
      ...decodeWebp(getSampleBytes('webp-photo')!, 's.webp').steps,
      ...(decodeVorbisSegment(decodeVorbis(getSampleBytes('vorbis-tone')!, 's.ogg'), 0, 20)?.steps ?? []),
    ]
    let derived = 0
    for (const step of steps) {
      if (!HOT_TYPES.has(step.type)) continue
      const text = stepDescription(step)
      expect(text.length, step.type).toBeGreaterThan(10)
      expect(text).not.toBe(step.type) // not the fallback label
      derived++
    }
    expect(derived).toBeGreaterThan(100)
  })
})
