/**
 * The S5 playback foundations:
 *
 *  - the ctts composition offsets: a B-frame stream's samples decode
 *    in a different order than they display, and presentationOrder
 *    (the track model's display order) must match the container's own
 *    truth — ffprobe's per-frame pts (presentation order) joined
 *    through the decode-order packet list;
 *  - ensureAvcPicture: the SILENT picture the player shows must be
 *    byte-exact the picture a verbose open produces — for reference
 *    pictures AND for non-reference B frames (which never enter the
 *    reference cache; the player fetches their picture directly).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeMp4, ensureAvcPicture, openAvcSample } from '@/lib/mp4/mp4-model'

const dir = ensureCorpus('mp4-corpus', () => {
  runScript('make-mp4-corpus.py')
})

function readFixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(dir, name)))
}

/** The display position of each sample, from ffprobe's own two
 * views of the file: the frame list (PRESENTATION order, with pts)
 * and the packet list (DECODE order, with pts). The pts joins them. */
function oracleDisplayPositions(name: string): number[] {
  const types = readFileSync(join(dir, `${name}.types`), 'utf-8').trim().split('\n')
  const packets = readFileSync(join(dir, `${name}.pkt-order`), 'utf-8').trim().split('\n')
  // ffprobe's csv writer emits the frame's fields in ITS order
  // (pts_time first, pict_type second).
  const framePts = types.map((l) => Math.round(parseFloat(l.split(',')[0]!) * 1000))
  const packetPts = packets.map((l) => Math.round(parseFloat(l) * 1000))
  // The display position of pts p = its rank among the frame pts
  // (first occurrence — duplicate pts keep decode order).
  return packetPts.map((p) => framePts.indexOf(p))
}

describe('the ctts presentation order (the player\'s display order)', () => {
  it.each([
    'high-cabac',
    'multi-slice-cabac',
    'multi-slice-cavlc',
    'main-cavlc-bt',
    'high-cabac-bt',
    'high-cabac-bt-long',
    'stss-subset',
    'ctts-negative',
  ])('%s: presentationOrder matches ffprobe\'s pts ordering', (name) => {
    const bytes = readFixture(`${name}.mp4`)
    const m = decodeMp4(bytes, `${name}.mp4`)
    const track = m.videoTrack!
    const positions = oracleDisplayPositions(`${name}`)
    expect(track.presentationOrder.length, `${name}: every sample placed`).toBe(track.samples.length)
    expect(positions.every((p) => p >= 0), `${name}: every packet's pts is a frame's`).toBe(true)
    // presentationOrder[display] = sampleIndex; the inverse must be
    // the ffprobe join, sample for sample.
    const inverse: number[] = new Array(track.presentationOrder.length).fill(-1)
    track.presentationOrder.forEach((sampleIndex, display) => (inverse[sampleIndex] = display))
    for (let i = 0; i < positions.length; i++) {
      expect(inverse[i], `${name}: sample ${i} (display position ${positions[i]})`).toBe(positions[i])
    }
    // The composition timestamps are monotonic along the display
    // order (they are what the scrubber walks).
    const pts = (i: number) => {
      const s = track.samples[track.presentationOrder[i]!]!
      return s.timeStart + s.compositionOffset
    }
    for (let i = 1; i < track.presentationOrder.length; i++) {
      expect(pts(i), `${name}: display order is monotonic`).toBeGreaterThanOrEqual(pts(i - 1))
    }
  })

  it('a version-0 ctts carrying NEGATIVE offsets still parses signed (the broken-muxer form)', () => {
    // The ctts-negative fixture: high-cabac with every offset
    // shifted by the first entry's value — later entries carry the
    // bit patterns of negatives in a v0 box. The DISPLAY ORDER is
    // unchanged by a constant shift, so it must equal high-cabac's
    // (and match ffprobe, which sign-extends unconditionally).
    const bytes = readFixture('ctts-negative.mp4')
    const m = decodeMp4(bytes, 'n.mp4')
    const track = m.videoTrack!
    const raw = track.samples.map((s) => s.compositionOffset)
    expect(raw.some((o) => o < 0), 'the fixture really carries negative offsets').toBe(true)
    expect(track.presentationOrder).toEqual([0, 2, 3, 1])
    const positions = oracleDisplayPositions('ctts-negative')
    const inverse: number[] = new Array(track.presentationOrder.length).fill(-1)
    track.presentationOrder.forEach((sampleIndex, display) => (inverse[sampleIndex] = display))
    for (let i = 0; i < positions.length; i++) expect(inverse[i]).toBe(positions[i])
  })

  it('a P-only file has no ctts: decode order IS display order', () => {
    const bytes = readFixture('high-cabac-p.mp4')
    const m = decodeMp4(bytes, 'p.mp4')
    const track = m.videoTrack!
    expect(track.samples.every((s) => s.compositionOffset === 0)).toBe(true)
    expect(track.presentationOrder).toEqual(track.samples.map((_, i) => i))
  })

  it('a B-frame file really reorders: the first display frame is not the first sample', () => {
    const bytes = readFixture('high-cabac.mp4')
    const m = decodeMp4(bytes, 'h.mp4')
    const track = m.videoTrack!
    // The decode order is I, P, B… — the B displays BEFORE the P it
    // follows in decode order.
    expect(track.presentationOrder[0]).toBe(0)
    const firstP = track.samples.findIndex((s) => s.sliceKind === 'P')
    const firstB = track.samples.findIndex((s) => s.sliceKind === 'B')
    expect(firstB).toBeGreaterThan(firstP)
    expect(
      track.presentationOrder.indexOf(firstB),
      'the B displays before the P that follows it in decode order',
    ).toBeLessThan(track.presentationOrder.indexOf(firstP))
  })
})

describe('ensureAvcPicture (the silent playback decode)', () => {
  it('every display frame\'s silent picture is byte-exact the verbose open\'s — including non-reference B frames', () => {
    const bytes = readFixture('high-cabac.mp4')
    const m = decodeMp4(bytes, 'h.mp4')
    const track = m.videoTrack!
    expect(track.samples.length).toBeGreaterThan(3)
    for (let i = 0; i < track.samples.length; i++) {
      const opened = openAvcSample(m, bytes, i)
      const silent = ensureAvcPicture(m, bytes, i)
      const verbose = opened.frame.frameFiltered
      expect(silent.mbW).toBe(verbose.mbW)
      expect(silent.mbH).toBe(verbose.mbH)
      expect(silent.y.length).toBe(verbose.y.length)
      let bad = 0
      for (let j = 0; j < verbose.y.length; j++) if (silent.y[j] !== verbose.y[j]) bad++
      for (let j = 0; j < verbose.cb.length; j++) if (silent.cb[j] !== verbose.cb[j]) bad++
      for (let j = 0; j < verbose.cr.length; j++) if (silent.cr[j] !== verbose.cr[j]) bad++
      expect(bad, `sample ${i} (${track.samples[i]!.sliceKind ?? '?'}): the silent picture equals the open's`).toBe(0)
    }
  })

  it('the pictures survive the shared cache\'s eviction cap (the player holds them by reference)', () => {
    const bytes = readFixture('high-cabac-bt-long.mp4')
    const m = decodeMp4(bytes, 'l.mp4')
    const track = m.videoTrack!
    // Decode far past the picture-cache cap (96): the player's own
    // references keep the early pictures alive.
    const count = Math.min(120, track.samples.length - 1)
    const step = Math.max(1, Math.floor(count / 30))
    const held: ReturnType<typeof ensureAvcPicture>[] = []
    for (let i = 0; i < count; i += step) held.push(ensureAvcPicture(m, bytes, i))
    expect(held.length).toBeGreaterThanOrEqual(20)
    const first = held[0]!
    expect(first.y.length).toBeGreaterThan(0)
    expect(first.y[0]).toBeDefined()
  })
})
