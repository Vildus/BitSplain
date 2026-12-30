/** AV1 post-filter stages: the deblocking loop filter, delta-Q state
 *  machine and modern CDEF/restoration tools, verified byte-exact
 *  against aomdec. The synthetic SGR case pins libaom's uint32
 *  intermediate arithmetic at a high-variance input. */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { corpusPath, ensureCorpus, runScript } from '../helpers/corpus'
import { decodeAv1TrackSample } from '@/lib/av1/av1-codec-entry'
import { decodeMkv } from '@/lib/mkv/mkv-model'
import { applySgrprojBordered } from '@/lib/av1/restoration'

const dir = ensureCorpus('av1-corpus', () => {
  runScript('make-av1-corpus.py')
})
// The modern fixtures were added after the original corpus; give them
// their own readiness marker so a stale .corpus/av1-corpus cannot hide
// them (the generator writes the whole set into the requested dir).
const modernDir = ensureCorpus('av1-modern-corpus', () => {
  runScript('make-av1-corpus.py', [corpusPath('av1-modern-corpus')])
})

function corpusFrom(base: string, name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(base, name)))
}

function oracleFrom(base: string, name: string): { frames: { sha256: string }[] } {
  return JSON.parse(readFileSync(join(base, `${name}.oracle.json`), 'utf8'))
}

function frameHash(model: { y: Uint8Array; u: Uint8Array; v: Uint8Array }): string {
  const all = new Uint8Array(model.y.length + model.u.length + model.v.length)
  all.set(model.y)
  all.set(model.u, model.y.length)
  all.set(model.v, model.y.length + model.u.length)
  return createHash('sha256').update(all).digest('hex')
}

describe('AV1 post filters and modern tools', () => {
  for (const name of [
    'av1-loopfilter-key',
    'av1-deltaq-key',
    'av1-modern-key',
    'av1-modern-inter',
    'av1-modern-bars',
    'av1-modern-tools',
  ]) {
    it(`${name} decodes byte-exactly`, () => {
      const base = name.startsWith('av1-modern') ? modernDir : dir
      const bytes = corpusFrom(base, `${name}.webm`)
      const model = decodeMkv(bytes, `${name}.webm`)
      const track = model.tracks.find((t) => t.codecId === 'V_AV1')!
      const refs = track.samples.map((sample) => ({
        byteStart: sample.byteStart,
        size: sample.size,
        frameType: sample.av1FrameType,
        showExisting: sample.av1ShowExisting,
        showExistingIndex: sample.av1ShowExistingIndex,
      }))
      const expected = oracleFrom(base, name)
      expect(refs.length).toBe(expected.frames.length)
      for (let i = 0; i < refs.length; i++) {
        const decoded = decodeAv1TrackSample(bytes, refs, track.av1Sequence!, i)
        if (name === 'av1-loopfilter-key' || name === 'av1-deltaq-key') {
          expect(decoded.header.loopFilter.level.some((level) => level !== 0)).toBe(true)
          expect(decoded.header.deltaQPresent).toBe(name === 'av1-deltaq-key')
        }
        expect(frameHash(decoded), `${name} frame ${i}`).toBe(expected.frames[i]!.sha256)
      }
      if (name === 'av1-modern-key') {
        const models = refs.map((_, i) => decodeAv1TrackSample(bytes, refs, track.av1Sequence!, i))
        expect(models.some((m) => m.header.cdef.bits > 0)).toBe(true)
        expect(models.some((m) => m.header.restoration.type.some((type) => type !== 0))).toBe(true)
      }
      if (name === 'av1-modern-inter') {
        const models = refs.map((_, i) => decodeAv1TrackSample(bytes, refs, track.av1Sequence!, i))
        expect(models.some((m) => m.header.cdef.bits > 0)).toBe(true)
        expect(models.some((m) => m.header.gmType.some((type) => type !== 0))).toBe(true)
        expect(models.some((m) => m.blocks.some((b) => b.motionMode === 2))).toBe(true)
        expect(models.some((m) => m.header.useRefFrameMvs)).toBe(true)
      }
      if (name === 'av1-modern-tools') {
        const models = refs.map((_, i) => decodeAv1TrackSample(bytes, refs, track.av1Sequence!, i))
        const blocks = models.flatMap((m) => m.blocks)
        expect(blocks.some((b) => b.interIntra)).toBe(true)
        expect(blocks.some((b) => b.useWedgeInterintra || b.compoundType === 2)).toBe(true)
        expect(blocks.some((b) => b.compoundType === 3)).toBe(true)
        expect(blocks.some((b) => b.motionMode === 1)).toBe(true)
        expect(blocks.some((b) => b.motionMode === 2)).toBe(true)
        expect(blocks.some((b) => b.refFrame1 > 0)).toBe(true)
        expect(blocks.some((b) => b.mode === 15 || b.mode === 23)).toBe(true)
        expect(models.some((m) => m.header.useRefFrameMvs)).toBe(true)
      }
    })
  }
})
describe('SGRPROJ intermediate arithmetic', () => {
  it('uses libaom uint32 wraparound and logical shift for high-variance inputs', () => {
    // A 3x3 patch with four 255s and five 0s has p*s > 2^31 at r=1.
    // libaom computes this as uint32 and shifts logically; a signed
    // 32-bit shift turned the factor negative and corrupted the unit.
    const w = 64, h = 64, border = 3, stride = w + 2 * border
    const dgd = new Int32Array(stride * (h + 2 * border))
    for (let y = 0; y < 3; y++) {
      for (let x = 0; x < 3; x++) dgd[(12 + y) * stride + 32 + x] = (x + y) & 1 ? 255 : 0
    }
    const dst = new Uint8Array(w * h)
    applySgrprojBordered(dgd, w, h, 0, [30, -18], dst, w, 0, 0)
    expect(createHash('sha256').update(dst).digest('hex')).toBe('409208181c2533bc18c5a0704052f6e3f875382a3e0e01d6a0e42bda71fdeb3f')
    expect([dst[10 * w + 30], dst[10 * w + 31], dst[9 * w + 30]]).toEqual([0, 255, 255])
  })
})
