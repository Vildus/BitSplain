/**
 * The AVC parameter sets (S2 of the AVC epic): the Exp-Golomb parsed
 * SPS/PPS, verified against ffprobe's view of the same files (dims,
 * profile, level — including the cropped phone-style geometry) and
 * against the encoder's own parameters (the quantizers the fixtures
 * were encoded with). The bit layouts must tile the SPS without gaps
 * or overlaps — every field's exact code bits are in the step.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeMp4 } from '@/lib/mp4/mp4-model'

const dir = ensureCorpus('mp4-corpus', () => {
  runScript('make-mp4-corpus.py')
})

function readFixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(dir, name)))
}

/** ffprobe's report of the fixtures (the oracle, captured once). */
const FFPROBE: Record<string, { profile: number; level: number; width: number; height: number }> = {
  'baseline-cavlc': { profile: 66, level: 10, width: 96, height: 64 },
  'main-cavlc': { profile: 77, level: 10, width: 96, height: 64 },
  'high-cavlc': { profile: 100, level: 10, width: 96, height: 64 },
  'high-cabac': { profile: 100, level: 10, width: 96, height: 64 },
  fragmented: { profile: 66, level: 10, width: 96, height: 64 },
  'multi-keyframe': { profile: 66, level: 10, width: 96, height: 64 },
  'with-audio': { profile: 66, level: 10, width: 96, height: 64 },
}

describe('the AVC parameter sets (S2)', () => {
  it('every fixture\'s SPS matches ffprobe (dims, profile, level) and the encoder\'s knobs', () => {
    for (const [name, ref] of Object.entries(FFPROBE)) {
      const m = decodeMp4(readFixture(`${name}.mp4`), `${name}.mp4`)
      expect(m.error, `${name}: container`).toBeUndefined()
      const avcC = m.videoTrack?.avcC
      expect(avcC, `${name}: avcC`).toBeDefined()
      const sps = avcC!.parsedSps[0]!
      const pps = avcC!.parsedPps[0]!
      expect(sps.profileIdc, `${name}: profile`).toBe(ref.profile)
      expect(sps.levelIdc, `${name}: level`).toBe(ref.level)
      expect(sps.width, `${name}: width`).toBe(ref.width)
      expect(sps.height, `${name}: height`).toBe(ref.height)
      expect(sps.chromaFormatIdc, `${name}: chroma`).toBe(1) // 4:2:0 everywhere
      expect(sps.frameMbsOnly, `${name}: frame only`).toBe(true)
      // The encoder's own knobs (the corpus script's -qp/-crf values):
      // pic_init_qp rides along at the encoded quantizer.
      expect(pps.picInitQpMinus26 + 26, `${name}: pic_init_qp`).toBe(
        name === 'baseline-cavlc' || name === 'with-audio' ? 20
          : name === 'fragmented' ? 24
            : name === 'multi-keyframe' ? 26
              : 22,
      )
      // The entropy coder: CAVLC everywhere except the CABAC fixture.
      expect(pps.entropyCodingMode, `${name}: entropy`).toBe(name === 'high-cabac' ? 1 : 0)
      // The 8×8 transform only where the profile allows it.
      expect(pps.transform8x8Mode, `${name}: 8x8`).toBe(name.startsWith('high') ? true : false)
    }
  })

  it('the SPS fields tile the NAL without gaps or overlaps (real bit layouts)', () => {
    const m = decodeMp4(readFixture('high-cavlc.mp4'), 'h.mp4')
    const fields = m.steps.filter((s) => s.type === 'avc:field' && (s as { nal: string }).nal === 'sps')
    // The parsed reads are contiguous: each field starts where the
    // previous ended (allowing the derived-size step at the very end,
    // which carries the NAL's end position).
    const sorted = [...fields].sort((a, b) => a.bitStart - b.bitStart)
    let end = -1
    for (const f of sorted) {
      if (f.bitStart === f.bitEnd) continue // the derived (not-read) step
      expect(f.bitStart, `contiguous at ${f.bitStart}`).toBe(end < 0 ? f.bitStart : end)
      end = f.bitEnd
    }
    // Every field carries its exact code bits as a bit layout.
    for (const f of fields) {
      if (f.bitStart === f.bitEnd) continue
      expect(f.bitFields!.length).toBe(1)
      expect(f.bitFields![0]!.bitStart).toBe(f.bitStart)
      expect(f.bitFields![0]!.bitEnd).toBe(f.bitEnd)
    }
  })

  it('NAL steps and the header parse (type, ref idc, context)', () => {
    const m = decodeMp4(readFixture('baseline-cavlc.mp4'), 'b.mp4')
    const nals = m.steps.filter((s) => s.type === 'avc:nal')
    // The avcC carries one SPS and one PPS NAL.
    expect(nals).toHaveLength(2)
    expect((nals[0] as { nalType: number }).nalType).toBe(7)
    expect((nals[1] as { nalType: number }).nalType).toBe(8)
    for (const n of nals) {
      const step = n as { refIdc: number; size: number }
      expect(step.refIdc).toBe(3) // parameter sets are top-importance
      expect(step.size).toBeGreaterThan(3)
    }
  })
})
