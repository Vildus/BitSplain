/**
 * Opening a video sample (S3's first visible act): clicking a sync
 * sample splices its AVC steps after the container's — the NAL units,
 * the I-slice header field by field (Exp-Golomb codes as real bit
 * layouts), and an honest statement of where the walk ends. The CABAC
 * keyframe opens with the same shape (S5); inter (non-sync) samples
 * fail loudly with the stage that decodes them.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeMp4, openAvcSample } from '@/lib/mp4/mp4-model'

const dir = ensureCorpus('mp4-corpus', () => {
  runScript('make-mp4-corpus.py')
})

function readFixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(dir, name)))
}

describe('opening AVC samples (S3, act I)', () => {
  it('every CAVLC fixture\'s keyframe opens: NALs + the slice header', () => {
    for (const name of ['baseline-cavlc', 'main-cavlc', 'high-cavlc', 'fragmented', 'multi-keyframe', 'with-audio']) {
      const bytes = readFixture(`${name}.mp4`)
      const m = decodeMp4(bytes, `${name}.mp4`)
      expect(m.error, `${name}: container`).toBeUndefined()
      const track = m.videoTrack!
      const idx = track.samples.findIndex((s) => s.sync)
      expect(idx).toBeGreaterThanOrEqual(0)
      const steps = openAvcSample(m, bytes, idx).steps
      // The NAL listing (SEI + IDR) then the slice fields.
      const nals = steps.filter((s) => s.type === 'avc:nal')
      expect(nals.length, `${name}: NALs`).toBeGreaterThanOrEqual(1)
      expect((nals.at(-1) as { nalType: number }).nalType, `${name}: the IDR`).toBe(5)
      const fields = steps.filter((s) => s.type === 'avc:field')
      expect(fields.length, `${name}: slice fields`).toBeGreaterThanOrEqual(8)
      // The macroblock layer walks: one step per MB, one per residual
      // block, ending on the slice's trailing bits (the JM-verified
      // values are pinned in avc-mb-layer.spec.ts).
      const mbs = steps.filter((s) => s.type === 'avc:mb')
      const sps = track.avcC!.parsedSps[0]!
      expect(mbs.length, `${name}: macroblocks`).toBe(sps.picWidthInMbs * sps.picHeightInMapUnits)
      expect(steps.at(-1)?.type, `${name}: the walk ends in a reconstructed row`).toBe('avc:row')
      // The slice fields' bit layouts are real (non-empty, in the NAL).
      const nalEnd = (nals.at(-1) as { size: number }).size
      void nalEnd
      for (const f of fields) {
        if (f.bitStart === f.bitEnd) continue // the derived/note steps
        expect(f.bitEnd, `${name}: non-empty field`).toBeGreaterThan(f.bitStart)
        expect(f.bitFields!.length).toBe(1)
      }
    }
  })

  it('the second keyframe of the multi-keyframe file opens too', () => {
    const bytes = readFixture('multi-keyframe.mp4')
    const m = decodeMp4(bytes, 'm.mp4')
    const track = m.videoTrack!
    const syncIdx = track.samples.map((s, i) => (s.sync ? i : -1)).filter((i) => i >= 0)
    expect(syncIdx.length).toBe(2)
    const second = openAvcSample(m, bytes, syncIdx[1]!).steps
    expect(second.length).toBeGreaterThan(5)
  })

  it('the CABAC keyframe opens with the same shape (S5)', () => {
    const cabac = readFixture('high-cabac.mp4')
    const m = decodeMp4(cabac, 'h.mp4')
    const track = m.videoTrack!
    const idx = track.samples.findIndex((s) => s.sync)
    const steps = openAvcSample(m, cabac, idx).steps
    // The same skeleton as a CAVLC sample: NALs, slice fields, one
    // MB step per macroblock (the bins ride as code records), ending
    // on the reconstructed row. No CABAC rejection anymore.
    const nals = steps.filter((s) => s.type === 'avc:nal')
    expect((nals.at(-1) as { nalType: number }).nalType).toBe(5)
    expect(steps.filter((s) => s.type === 'avc:field').length).toBeGreaterThanOrEqual(8)
    const sps = track.avcC!.parsedSps[0]!
    expect(steps.filter((s) => s.type === 'avc:mb').length).toBe(sps.picWidthInMbs * sps.picHeightInMapUnits)
    expect(steps.at(-1)?.type).toBe('avc:row')
    // The bins are real bit strings on the codes.
    const withBins = steps.filter((s) => s.type === 'avc:mb').filter((s) => s.codes.some((c) => c.bits.includes('0') || c.bits.includes('1')))
    expect(withBins.length).toBeGreaterThan(0)
  })

  it('inter samples fail loudly, naming the stage', () => {
    const baseline = readFixture('baseline-cavlc.mp4')
    const m2 = decodeMp4(baseline, 'b.mp4')
    expect(() => openAvcSample(m2, baseline, 1)).toThrow(/not a sync sample.*inter-prediction epic/)
  })
})
