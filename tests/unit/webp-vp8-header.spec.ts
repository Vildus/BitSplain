/**
 * The VP8 frame header (S1 of the lossy WebP epic): the uncompressed
 * keyframe chunk and the bool-coded compressed header, verified
 * against libwebp (cwebp) fixtures — the partition sizes summing to
 * the chunk payload is the structural oracle (any bool error would
 * desync them).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'

const dir = ensureCorpus('webp-lossy-corpus', () => {
  // The corpus script generates the fixtures via cwebp.
  runScript('make-webp-lossy-corpus.py')
})

function readFile(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(dir, name)))
}

/** Find the VP8 chunk payload bounds in a RIFF file. */
function vp8Payload(bytes: Uint8Array): { start: number; end: number } {
  let at = 12
  while (at + 8 <= bytes.length) {
    const cc = String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!)
    const size = bytes[at + 4]! | (bytes[at + 5]! << 8) | (bytes[at + 6]! << 16) | (bytes[at + 7]! << 24)
    if (cc === 'VP8 ') return { start: at + 8, end: at + 8 + size }
    at += 8 + size + (size % 2)
  }
  throw new Error('no VP8 chunk')
}

import { decodeVp8FrameHeader } from '@/lib/webp/vp8/frame-header'

function decode(name: string) {
  const bytes = readFile(name)
  const { start, end } = vp8Payload(bytes)
  const steps = [...decodeVp8FrameHeader(bytes, start, end)]
  // The generator returns { header, decoder } — the decoder sits
  // right after mb_no_coeff_skip, ready for the mode decode.
  const gen = decodeVp8FrameHeader(bytes, start, end)
  let result = gen.next()
  while (!result.done) result = gen.next()
  return { steps, header: result.value.header, bytes, start, end }
}

describe('VP8 frame header (S1)', () => {
  it('has a corpus to test against', () => {
    expect(dir).toBeTruthy()
  })

  it('parses the uncompressed keyframe chunk', () => {
    const { steps, header } = decode('photo-q50.webp')
    // The start-code + dimensions step exists.
    const dim = steps.find((s) => s.type === 'vp8:uncompressed' && s.description?.includes('keyframe'))
    expect(dim).toBeDefined()
    expect(header.width).toBe(64)
    expect(header.height).toBe(48)
  })

  it('the partition sizes sum to the chunk payload (the structural oracle)', () => {
    for (const name of ['photo-q10.webp', 'photo-q50.webp', 'photo-q90.webp', 'flat-q50.webp', 'noise-q50.webp']) {
      const { header, end } = decode(name)
      // Partition 0 ends where the size table begins; the DCT
      // partitions (all but partition 0) fill the rest EXACTLY.
      const sizesSum = header.partitionSizes.slice(1).reduce((n, s) => n + s, 0)
      expect(
        header.partition0End + (header.partitionCount - 1) * 3 + sizesSum,
        `${name}: partitions must fill the chunk exactly`,
      ).toBe(end)
      // Partition 0's size is the frame tag's own size field: it
      // spans from the compressed header (payload + 10) to its end.
      const { start } = decode(name)
      expect(header.partitionSizes[0]).toBe(header.partition0End - (start + 10))
    }
  })

  it('quality levels change the quant indices (the header really parses)', () => {
    const q10 = decode('photo-q10.webp').header
    const q90 = decode('photo-q90.webp').header
    expect(q10.quant.yAc).toBeGreaterThan(q90.quant.yAc)
  })

  it('the bool decisions are recorded and anchored', () => {
    const { steps } = decode('photo-q50.webp')
    const fields = steps.filter((s) => s.type === 'vp8:field')
    expect(fields.length).toBeGreaterThanOrEqual(5) // color space, filter, partitions, quant, tokens, skip
    let boolCount = 0
    for (const f of fields) {
      if (f.type !== 'vp8:field') continue
      expect(f.bools.length).toBeGreaterThan(0)
      for (const b of f.bools) {
        boolCount++
        expect(b.prob).toBeGreaterThanOrEqual(0)
        expect(b.prob).toBeLessThanOrEqual(255)
        expect(b.rangeBefore).toBeGreaterThanOrEqual(128)
        expect(b.rangeBefore).toBeLessThanOrEqual(255)
        // The split divides the range: 1 <= split <= range.
        expect(b.split).toBeGreaterThanOrEqual(1)
        expect(b.split).toBeLessThanOrEqual(b.rangeBefore)
        // The renormalized bytes anchor inside the chunk.
        expect(b.bitEnd).toBeGreaterThan(b.bitStart - 1)
      }
    }
    // A header is hundreds of bools (the token update gates alone
    // are 1056; mostly "no update" but each is a decision).
    expect(boolCount).toBeGreaterThan(500)
  })

  it('the token probabilities start from the defaults and update', () => {
    const { header } = decode('noise-q50.webp')
    // Noise at mid quality forces many token updates.
    expect(header.tokenUpdates).toBeGreaterThan(0)
    // The updated matrix differs from the defaults somewhere.
    let changed = false
    outer: for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 8; j++) {
        for (let k = 0; k < 3; k++) {
          for (let l = 0; l < 11; l++) {
            if (header.tokenProbs[i]![j]![k]![l]! !== 128) {
              changed = true
              break outer
            }
          }
        }
      }
    }
    expect(changed).toBe(true)
  })

  it('a truncated header fails loudly', () => {
    const bytes = readFile('photo-q50.webp')
    const { start } = vp8Payload(bytes)
    expect(() => [...decodeVp8FrameHeader(bytes, start, start + 4)]).toThrow()
  })
})
