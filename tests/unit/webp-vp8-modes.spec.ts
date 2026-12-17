/**
 * The VP8 macroblock mode decoding (S2 of the lossy WebP epic),
 * verified against libwebp (cwebp) fixtures. The oracle is
 * STRUCTURAL: header + mode decoding consumes (essentially) all of
 * partition 0 — any wrong probability, tree, or context shifts the
 * bool decoder and shows up as a byte-count mismatch.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeVp8Keyframe } from '@/lib/webp/vp8/mb-modes'
import { B_PRED } from '@/lib/webp/vp8/tables'

const dir = ensureCorpus('webp-lossy-corpus', () => {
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

function decode(name: string) {
  const bytes = readFile(name)
  const { start, end } = vp8Payload(bytes)
  const steps = [...decodeVp8Keyframe(bytes, start, end)]
  const gen = decodeVp8Keyframe(bytes, start, end)
  let result = gen.next()
  while (!result.done) result = gen.next()
  return { steps, keyframe: result.value, bytes, start, end }
}

const FIXTURES = [
  'photo-q10.webp',
  'photo-q50.webp',
  'photo-q90.webp',
  'flat-q10.webp',
  'flat-q50.webp',
  'flat-q90.webp',
  'noise-q10.webp',
  'noise-q50.webp',
  'noise-q90.webp',
  // The mode-decode exercise fixtures: 4 segments (all images) and
  // 4 DCT partitions (the photo — from vpxenc, wrapped as WebP).
  'photo-parts4.webp',
  'photo-seg4.webp',
  'flat-seg4.webp',
  'noise-seg4.webp',
]

describe('VP8 macroblock modes (S2)', () => {
  it('decodes every macroblock of the frame', () => {
    const { keyframe, steps } = decode('photo-q50.webp')
    // 64×48 → 4×3 macroblocks.
    expect(keyframe.mbs).toHaveLength(12)
    const mbSteps = steps.filter((s) => s.type === 'vp8:mb')
    expect(mbSteps).toHaveLength(12)
    // Raster order: first MB (0,0), last (2,3).
    expect(keyframe.mbs[0]).toMatchObject({ mbRow: 0, mbCol: 0 })
    expect(keyframe.mbs[11]).toMatchObject({ mbRow: 2, mbCol: 3 })
    // Flat 32×32 → 2×2.
    expect(decode('flat-q50.webp').keyframe.mbs).toHaveLength(4)
  })

  it('header + mode decoding consumes partition 0 exactly (the structural oracle)', () => {
    for (const name of FIXTURES) {
      const { keyframe, bytes } = decode(name)
      const part0 = keyframe.header.partitionSizes[0]!
      const consumed = keyframe.partition0BytesConsumed
      // The bool decoder reads ahead at most 2 bytes into its 16-bit
      // value buffer: a well-formed stream leaves 0–2 unconsumed.
      expect(
        { part0, consumed },
        `${name}: partition 0 must be consumed (mode desync shows here)`,
      ).toSatisfy(
        (v: { part0: number; consumed: number }) =>
          v.consumed <= v.part0 && v.part0 - v.consumed <= 2,
      )
      void bytes
    }
  })

  it('the flat image takes the big modes, the noise goes 4×4', () => {
    const flat = decode('flat-q50.webp').keyframe
    const noise = decode('noise-q50.webp').keyframe
    // A flat image predicts perfectly — no 4×4 anywhere.
    expect(flat.mbs.some((m) => m.ymode === B_PRED)).toBe(false)
    // Noise defeats the 16×16 predictors: some MB splits to 4×4.
    expect(noise.mbs.some((m) => m.ymode === B_PRED)).toBe(true)
    // B_PRED macroblocks carry exactly 16 sub-block modes.
    const bmb = noise.mbs.find((m) => m.ymode === B_PRED)!
    expect(bmb.bmodes).toHaveLength(16)
    for (const m of noise.mbs) {
      if (m.ymode !== B_PRED) expect(m.bmodes).toHaveLength(0)
    }
  })

  it('quality moves the dequant factors', () => {
    const q10 = decode('photo-q10.webp').keyframe
    const q90 = decode('photo-q90.webp').keyframe
    expect(q10.mbs[0]!.yac).toBeGreaterThan(q90.mbs[0]!.yac)
    // The factors follow libvpx's formulas: uvdc capped at 132,
    // y2ac floored at 8 and scaled ~155%.
    for (const m of [...q10.mbs, ...q90.mbs]) {
      expect(m.uvdc).toBeLessThanOrEqual(132)
      expect(m.y2ac).toBeGreaterThanOrEqual(8)
      expect(m.y2dc).toBeGreaterThan(0)
    }
  })

  it('segmented fixtures map macroblocks to segments with their own quant', () => {
    const { keyframe } = decode('photo-seg4.webp')
    // (seg1 = no segmentation at all — the flag never turns on.)
    expect(keyframe.header.segmentation.enabled).toBe(true)
    expect(keyframe.header.segmentation.updateMap).toBe(true)
    // The map actually varies (that is the point of segments).
    const ids = new Set(keyframe.mbs.map((m) => m.segmentId))
    expect(ids.size).toBeGreaterThan(1)
    // Segment features shift the quant factors: same base header,
    // different per-MB results by segment.
    const bySeg = new Map<number, number>()
    for (const m of keyframe.mbs) bySeg.set(m.segmentId, m.yac)
    expect(new Set(bySeg.values()).size).toBeGreaterThan(1)
    // Every MB carries the dequant factors it will dequantize with.
    expect(keyframe.mbs[0]).toHaveProperty('uvac')
  })

  it('multi-partition fixtures read the size table', () => {
    const { keyframe, end } = decode('photo-parts4.webp')
    expect(keyframe.header.partitionCount).toBe(4)
    // Partition 0 + 3 sized + 1 implicit = 5 entries.
    expect(keyframe.header.partitionSizes).toHaveLength(5)
    const dctSum = keyframe.header.partitionSizes.slice(1).reduce((n, s) => n + s, 0)
    expect(
      keyframe.header.partition0End + 3 * (keyframe.header.partitionCount - 1) + dctSum,
    ).toBe(end)
  })

  it('the MB steps carry their bool decisions anchored in partition 0', () => {
    const { steps, keyframe } = decode('noise-q50.webp')
    const mbSteps = steps.filter((s) => s.type === 'vp8:mb')
    for (const s of mbSteps) {
      if (s.type !== 'vp8:mb') continue
      expect(s.bools.length).toBeGreaterThan(0)
      // Every decision anchors inside partition 0.
      for (const b of s.bools) {
        expect(b.bitStart).toBeGreaterThanOrEqual(0)
        expect(b.bitEnd).toBeLessThanOrEqual(keyframe.header.partition0End * 8 + 7)
        expect(b.prob).toBeGreaterThanOrEqual(1)
        expect(b.prob).toBeLessThanOrEqual(255)
      }
    }
    // A B_PRED macroblock's step carries its 16 sub-block modes...
    const fourByFour = mbSteps.find((s) => s.type === 'vp8:mb' && s.ymode === B_PRED)
    if (fourByFour && fourByFour.type === 'vp8:mb') {
      expect(fourByFour.bmodes).toHaveLength(16)
      // ...and many more bool decisions than a 16×16 one.
      const simple = mbSteps.find((s) => s.type === 'vp8:mb' && s.ymode !== B_PRED)
      if (simple && simple.type === 'vp8:mb') {
        expect(fourByFour.bools.length).toBeGreaterThan(simple.bools.length)
      }
    }
  })
})
