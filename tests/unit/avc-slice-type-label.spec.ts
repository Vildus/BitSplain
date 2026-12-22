/**
 * The slice-kind labels (I/P/B — nal.ts's peekSliceType): every
 * sample of every MP4 corpus fixture must carry the picture kind
 * ffprobe reports for its presentation time (the .types sidecar the
 * corpus generator dumps with ffprobe's frame list: pict_type +
 * pts_time — frames come in DECODE order, the pts maps them onto our
 * presentation-ordered sample table).
 *
 * This pins the CHEAP path specifically: the sidebar and the Image
 * tab's frame strip label a whole track from a 24-byte peek per
 * sample (two ue(v) fields of the slice header, no parameter sets),
 * not from a full header parse — a regression here means the labels
 * lie about which frames are P and which are B.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeMp4 } from '@/lib/mp4/mp4-model'
import { peekSliceType, sliceKindOf } from '@/lib/avc/nal'

const dir = ensureCorpus('mp4-corpus', () => {
  runScript('make-mp4-corpus.py')
})

function readFixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(dir, name)))
}

/** ffprobe's pict_type by presentation time (the decoder outputs
 *  frames in PRESENTATION order; the pts maps them onto the sample
 *  table's DECODE order — which is what our samples, sorted by their
 *  stts timeStart, are in). */
function pictTypeByPts(name: string): Map<string, string> {
  const byPts = new Map<string, string>()
  for (const line of readFileSync(join(dir, `${name}.types`), 'utf8').trim().split('\n')) {
    const [pts, type] = line.split(',')
    byPts.set(pts!, type!)
  }
  return byPts
}

/** The decode-order presentation times (ffprobe's packet list —
 *  packets are in decode order, our samples' order). */
function decodeOrderPts(name: string): string[] {
  return readFileSync(join(dir, `${name}.pkt-order`), 'utf8').trim().split('\n')
}

/** The fixtures with a real I/P/B mix (CAVLC and CABAC, temporal and
 *  spatial direct, fragmented, multi-keyframe). */
const FIXTURES = [
  'baseline-cavlc',
  'main-cavlc',
  'main-cavlc-bt',
  'high-cavlc',
  'high-cabac',
  'high-cabac-p',
  'high-cabac-bt',
  'fragmented',
  'multi-keyframe',
  'with-audio',
]

describe('the slice-kind labels (I/P/B)', () => {
  for (const name of FIXTURES) {
    it(`labels every sample of ${name} to ffprobe's pict_type`, () => {
      const m = decodeMp4(readFixture(`${name}.mp4`), `${name}.mp4`)
      const track = m.videoTrack
      expect(track).not.toBeNull()
      const byPts = pictTypeByPts(name)
      const ptsList = decodeOrderPts(name)
      // The packet list and our sample table are both the decode
      // order, one entry per picture.
      expect(track!.samples.length).toBe(ptsList.length)
      for (const s of track!.samples) {
        // The peek must have labelled it (a missing label on a
        // normal H.264 track means the header walk broke).
        expect(s.sliceKind, `sample ${s.index} (${name})`).toBeDefined()
        // And the label must be ffprobe's picture type for that
        // decode position's picture.
        const oracle = byPts.get(ptsList[s.index]!)
        expect(oracle, `sample ${s.index} (${name}) at pts ${ptsList[s.index]}`).toBeDefined()
        expect(s.sliceKind).toBe(oracle)
      }
    })
  }

  it('peekSliceType walks past a leading parameter-set NAL to the slice', () => {
    // x264 may put SPS/PPS in-band before an IDR; the peek must skip
    // them (type 7/8), not choke. Build a tiny stream by hand: an SPS
    // NAL (garbage payload — never read) then an IDR slice whose
    // header encodes first_mb_in_slice=0, slice_type=7 (I, "all
    // slices" variant). Length size 4.
    const sps = [0x67, 0x00, 0x00, 0x03, 0x00, 0x00] // forbidden 00 00 03 00 sequence exercises nothing — just bytes
    // slice_type=7 → ue: leadingZeroBits=3 (value 8..15 → 7+1=8? see
    // below), encoded as 0 0 0 1 0 0 0.
    // ue(7) = 8+0 → 4-bit prefix '0001' then 3 info bits '000' → bits 0001000.
    // first_mb_in_slice=0 → ue(0) = '1'.
    const sliceBits = '1' + '0001000' // first_mb=0, slice_type=7
    const slicePayload: number[] = []
    for (let i = 0; i < sliceBits.length; i += 8) {
      let b = 0
      for (let j = 0; j < 8; j++) b = b * 2 + (sliceBits[i + j] === '1' ? 1 : 0)
      slicePayload.push(b)
    }
    while (slicePayload.length < 2) slicePayload.push(0)
    const nal = [0x65, ...slicePayload] // type 5 (IDR): ref idc 3
    const bytes = new Uint8Array([
      0, 0, 0, sps.length, ...sps,
      0, 0, 0, nal.length, ...nal,
    ])
    const st = peekSliceType(bytes, 0, bytes.length, 4)
    expect(st).toBe(7)
    expect(sliceKindOf(st, false)).toBe('I')
  })

  it('a sample with no VCL NAL and sliceKindOf fall back to the sync flag', () => {
    // Only an SEI NAL — no slice: the peek yields undefined.
    const bytes = new Uint8Array([0, 0, 0, 2, 0x06, 0x80])
    expect(peekSliceType(bytes, 0, bytes.length, 4)).toBeUndefined()
    // sliceKindOf maps the raw table including the "all slices"
    // variants (slice_type 5..9).
    expect(sliceKindOf(0, false)).toBe('P')
    expect(sliceKindOf(5, false)).toBe('P')
    expect(sliceKindOf(1, false)).toBe('B')
    expect(sliceKindOf(6, false)).toBe('B')
    expect(sliceKindOf(2, false)).toBe('I')
    expect(sliceKindOf(7, false)).toBe('I')
    expect(sliceKindOf(3, false)).toBe('SP')
    expect(sliceKindOf(4, false)).toBe('SI')
    // The fallbacks: a sync sample without a peek is an I; a non-sync
    // without one has no label at all.
    expect(sliceKindOf(undefined, true)).toBe('I')
    expect(sliceKindOf(undefined, false)).toBeUndefined()
  })
})
