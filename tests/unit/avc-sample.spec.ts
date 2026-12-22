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
import { parseSlice } from '@/lib/avc/slice'
import { splitNals } from '@/lib/avc/nal'
import { MotionField, newMotionCache } from '@/lib/avc/motion'

const dir = ensureCorpus('mp4-corpus', () => {
  runScript('make-mp4-corpus.py')
})

function readFixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(dir, name)))
}


/** Collect a sample's slice-header field steps by parsing its slice
 * NAL directly — the header yields its field steps BEFORE the walk's
 * named rejection (the B walk is S2's next stage). */
function headerFields(bytes: Uint8Array, idx: number): string[] {
  const m = decodeMp4(bytes, 'h.mp4')
  const track = m.videoTrack!
  const sample = track.samples[idx]!
  const sps = track.avcC!.parsedSps[0]!
  const pps = track.avcC!.parsedPps[0]!
  const nals = splitNals(bytes, sample.byteStart, sample.byteStart + sample.size, track.avcC!.lengthSizeMinusOne + 1)
  const nal = nals.find((n) => n.type === 1 || n.type === 5)!
  const gen = parseSlice(bytes, nal, sps, pps, { refField: new MotionField(sps.picWidthInMbs, sps.picHeightInMapUnits), cache: newMotionCache(), sliceId: 0 })
  const fields: string[] = []
  try {
    let r = gen.next()
    while (!r.done) {
      if (r.value.type === 'avc:field') fields.push(`${(r.value as unknown as { field: string }).field}=${(r.value as unknown as { value: number }).value}`)
      r = gen.next()
    }
  } catch {
    // The walk's named rejection — expected; the header parsed.
  }
  return fields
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

  it('the second keyframe opens without its GOP: an IDR is a random-access point', () => {
    const bytes = readFixture('multi-keyframe.mp4')
    const m = decodeMp4(bytes, 'm.mp4')
    const track = m.videoTrack!
    const syncIdx = track.samples.map((s, i) => (s.sync ? i : -1)).filter((i) => i >= 0)
    expect(syncIdx.length).toBe(2)
    // The frames between the two keyframes are CAVLC P slices — the
    // IDR does not reference them, so opening it must NOT decode
    // them (a real bug: the silent chain decoded the whole prior
    // GOP and died on a "CAVLC P slices" error about frames the
    // keyframe never depends on).
    const second = openAvcSample(m, bytes, syncIdx[1]!).steps
    const sps = track.avcC!.parsedSps[0]!
    expect(second.filter((s) => s.type === 'avc:mb').length).toBe(sps.picWidthInMbs * sps.picHeightInMapUnits)
    expect(second.at(-1)?.type).toBe('avc:row')
    // And byte-exact against the full-decode oracle (an IDR decodes
    // standalone — same output as within the stream).
    const oracle = readFileSync(join(dir, 'multi-keyframe.yuv'))
    const f = openAvcSample(m, bytes, syncIdx[1]!).frame.frameFiltered
    const w = f.mbW * 16
    const frameSize = w * (f.mbH * 16) * 3 / 2
    const base = syncIdx[1]! * frameSize
    let bad = 0
    for (let y = 0; y < f.mbH * 16; y++) for (let x = 0; x < w; x++) {
      if (f.y[y * w + x]! !== oracle[base + y * w + x]!) bad++
    }
    expect(bad, 'the standalone IDR is byte-exact').toBe(0)
    // The P frame BETWEEN the keyframes now DECODES (CAVLC inter,
    // S3.5) — its reference chain (the first IDR) resolves through
    // the shared picture cache, byte-exact too.
    const p = openAvcSample(m, bytes, 1).frame.frameFiltered
    const pbase = 1 * frameSize
    let pbad = 0
    for (let y = 0; y < p.mbH * 16; y++) for (let x = 0; x < w; x++) {
      if (p.y[y * w + x]! !== oracle[pbase + y * w + x]!) pbad++
    }
    expect(pbad, 'the in-between CAVLC P frame is byte-exact').toBe(0)
  })

  it('a CABAC P sample decodes byte-exact against the ffmpeg oracle (S1)', () => {
    const cabac = readFixture('high-cabac-p.mp4')
    const m = decodeMp4(cabac, 'h.mp4')
    const track = m.videoTrack!
    // Every sample after the IDR is a CABAC P frame; opening the LAST
    // silently decodes the whole reference chain first.
    const opened = openAvcSample(m, cabac, 3)
    const sps = track.avcC!.parsedSps[0]!
    expect(opened.steps.filter((s) => s.type === 'avc:mb').length).toBe(sps.picWidthInMbs * sps.picHeightInMapUnits)
    expect(opened.steps.at(-1)?.type).toBe('avc:row')
    // The inter codes are real: ref_idx and mvd fields on the MBs.
    const interFields = opened.steps.flatMap((s) => (s.type === 'avc:mb' ? s.codes : [])).map((c) => c.field)
    expect(interFields.some((f) => f.startsWith('ref_idx_l0['))).toBe(true)
    expect(interFields.some((f) => f.startsWith('mvd_l0['))).toBe(true)
    // Byte-exact output: the full-decode ffmpeg oracle (the
    // -skip_loop_filter variant is INVALID for P frames — it also
    // un-deblocks the references they predict from).
    const oracle = readFileSync(join(dir, 'high-cabac-p.yuv'))
    const f = opened.frame.frameFiltered
    const w = f.mbW * 16
    const frameSize = w * (f.mbH * 16) * 3 / 2
    const base = 3 * frameSize
    let bad = 0
    for (let y = 0; y < f.mbH * 16; y++) for (let x = 0; x < w; x++) {
      if (f.y[y * w + x]! !== oracle[base + y * w + x]!) bad++
    }
    const cw = w >> 1
    for (let j = 0; j < (f.mbH * 16 >> 1) * cw; j++) {
      if (f.cb[j]! !== oracle[base + w * (f.mbH * 16) + j]!) bad++
      if (f.cr[j]! !== oracle[base + w * (f.mbH * 16) + cw * (f.mbH * 8) + j]!) bad++
    }
    expect(bad, 'byte-exact vs the ffmpeg oracle').toBe(0)
  })

  it('a B frame decodes byte-exact against the ffmpeg oracle (S2)', () => {
    const cabac = readFixture('high-cabac.mp4')
    const m = decodeMp4(cabac, 'h.mp4')
    // The first three samples are the IDR, a P and a B — the B's
    // walk covers skip/direct, both lists' ref_idx and mvd, and the
    // B mb_type table; the reconstruction now predicts from either
    // list (or the weighted average of both) and deblocks with the
    // per-list bS rules.
    const opened = openAvcSample(m, cabac, 2)
    const interFields = opened.steps.flatMap((s) => (s.type === 'avc:mb' ? s.codes : [])).map((c) => c.field)
    expect(interFields.some((f) => f.startsWith('ref_idx_l1[')) || interFields.some((f) => f.startsWith('mvd_l1['))).toBe(true)
    // Byte-exact against the display-ordered oracle: the B's display
    // index is the rank of its POC among every sample's POC.
    const oracle = readFileSync(join(dir, 'high-cabac.yuv'))
    const track = m.videoTrack!
    const sps = track.avcC!.parsedSps[0]!
    const w = sps.picWidthInMbs * 16
    const frameSize = w * (sps.picHeightInMapUnits * 16) * 3 / 2
    const pocs: number[] = []
    let msb = 0, prevLsb = -1
    const maxPocLsb = 1 << (sps.log2MaxPicOrderCntLsbMinus4 + 4)
    for (let i = 0; i < track.samples.length; i++) {
      const sample = track.samples[i]!
      const nals = splitNals(cabac, sample.byteStart, sample.byteStart + sample.size, track.avcC!.lengthSizeMinusOne + 1)
      const gen = parseSlice(cabac, nals.find(n => n.type === 1 || n.type === 5)!, sps, track.avcC!.parsedPps[0]!,
        { refField: new MotionField(sps.picWidthInMbs, sps.picHeightInMapUnits), cache: newMotionCache(), sliceId: 0, stopAfterHeader: true })
      let r = gen.next()
      while (!r.done) r = gen.next()
      const lsb = r.value.picOrderCntLsb
      if (nals.some(n => n.type === 5)) { msb = 0; prevLsb = -1 }
      else if (prevLsb >= 0) {
        if (lsb < prevLsb && prevLsb - lsb >= maxPocLsb / 2) msb += maxPocLsb
        else if (lsb > prevLsb && prevLsb - lsb < -maxPocLsb / 2) msb -= maxPocLsb
      }
      pocs.push(msb + lsb)
      prevLsb = lsb
    }
    const sorted = [...pocs].sort((a, b) => a - b)
    for (let i = 0; i < 3; i++) {
      const f = openAvcSample(m, cabac, i).frame.frameFiltered
      const base = sorted.indexOf(pocs[i]!) * frameSize
      let bad = 0
      for (let y = 0; y < f.mbH * 16; y++) for (let x = 0; x < w; x++) {
        if (f.y[y * w + x]! !== oracle[base + y * w + x]!) bad++
      }
      const cw = w >> 1
      for (let j = 0; j < (f.mbH * 16 >> 1) * cw; j++) {
        if (f.cb[j]! !== oracle[base + w * (f.mbH * 16) + j]!) bad++
        if (f.cr[j]! !== oracle[base + w * (f.mbH * 16) + cw * (f.mbH * 8) + j]!) bad++
      }
      expect(bad, `sample ${i} byte-exact vs the ffmpeg oracle`).toBe(0)
    }
    // The B header still parses completely (both lists).
    const fields = headerFields(cabac, 2)
    expect(fields.some((f) => f.startsWith('direct_spatial_mv_pred_flag='))).toBe(true)
    expect(fields.some((f) => f.startsWith('num_ref_idx_l1_active_minus1='))).toBe(true)
    expect(fields.some((f) => f.startsWith('ref_pic_list_reordering_flag_l1='))).toBe(true)
  })

  it('a TEMPORAL-direct B frame decodes byte-exact against the ffmpeg oracle (S2 act IV)', () => {
    const bytes = readFixture('high-cabac-bt.mp4')
    const m = decodeMp4(bytes, 'bt.mp4')
    // The fixture's B samples: sample 2 is TEMPORAL direct
    // (direct_spatial_mv_pred_flag 0), sample 3 spatial — x264's
    // direct=temporal still leaves spatial on the odd frame.
    const fields = headerFields(bytes, 2)
    const spatial = fields.find((f) => f.startsWith('direct_spatial_mv_pred_flag='))
    expect(spatial).toBe('direct_spatial_mv_pred_flag=0')
    // Byte-exact against the display-ordered oracle: the fixture's 4
    // samples decode as POC 0,2,1,3 — display index = POC (2-bit lsb
    // wrap; the IDR resets).
    const oracle = readFileSync(join(dir, 'high-cabac-bt.yuv'))
    const track = m.videoTrack!
    const sps = track.avcC!.parsedSps[0]!
    const w = sps.picWidthInMbs * 16
    const frameSize = w * (sps.picHeightInMapUnits * 16) * 3 / 2
    let msb = 0, prevLsb = -1
    const maxPocLsb = 1 << (sps.log2MaxPicOrderCntLsbMinus4 + 4)
    const pocs: number[] = []
    for (let i = 0; i < track.samples.length; i++) {
      const sample = track.samples[i]!
      const nals = splitNals(bytes, sample.byteStart, sample.byteStart + sample.size, track.avcC!.lengthSizeMinusOne + 1)
      const gen = parseSlice(bytes, nals.find(n => n.type === 1 || n.type === 5)!, sps, track.avcC!.parsedPps[0]!,
        { refField: new MotionField(sps.picWidthInMbs, sps.picHeightInMapUnits), cache: newMotionCache(), sliceId: 0, stopAfterHeader: true })
      let r = gen.next()
      while (!r.done) r = gen.next()
      const lsb = r.value.picOrderCntLsb
      if (nals.some(n => n.type === 5)) { msb = 0; prevLsb = -1 }
      else if (prevLsb >= 0) {
        if (lsb < prevLsb && prevLsb - lsb >= maxPocLsb / 2) msb += maxPocLsb
        else if (lsb > prevLsb && prevLsb - lsb < -maxPocLsb / 2) msb -= maxPocLsb
      }
      pocs.push(msb + lsb)
      prevLsb = lsb
    }
    const sorted = [...pocs].sort((a, b) => a - b)
    for (let i = 0; i < track.samples.length; i++) {
      const f = openAvcSample(m, bytes, i).frame.frameFiltered
      const base = sorted.indexOf(pocs[i]!) * frameSize
      let bad = 0
      for (let y = 0; y < f.mbH * 16; y++) for (let x = 0; x < w; x++) {
        if (f.y[y * w + x]! !== oracle[base + y * w + x]!) bad++
      }
      expect(bad, `sample ${i} byte-exact vs the ffmpeg oracle`).toBe(0)
    }
  })

  it('a CAVLC P sample decodes byte-exact against the ffmpeg oracle (S3.5)', () => {
    const bytes = readFixture('baseline-cavlc.mp4')
    const m = decodeMp4(bytes, 'b.mp4')
    const track = m.videoTrack!
    const sps = track.avcC!.parsedSps[0]!
    // Opening the LAST P frame silently decodes the reference chain
    // first (the IDR — a CAVLC inter closure, the lazy open's path).
    const opened = openAvcSample(m, bytes, 3)
    expect(opened.steps.filter((s) => s.type === 'avc:mb').length).toBe(sps.picWidthInMbs * sps.picHeightInMapUnits)
    expect(opened.steps.at(-1)?.type).toBe('avc:row')
    // The inter codes are real: the CAVLC slice-data framing
    // (mb_skip_run) and the mvd reads ride the MB steps.
    const interFields = opened.steps.flatMap((s) => (s.type === 'avc:mb' ? s.codes : [])).map((c) => c.field)
    expect(interFields.some((f) => f === 'mb_skip_run')).toBe(true)
    expect(interFields.some((f) => f.startsWith('mvd_l0['))).toBe(true)
    // The inter payload rides the MBs (the Motion tab's data).
    expect(opened.frame.mbs.some((mb) => mb.inter && !mb.inter.skip)).toBe(true)
    // Byte-exact output: the full-decode ffmpeg oracle.
    const oracle = readFileSync(join(dir, 'baseline-cavlc.yuv'))
    const f = opened.frame.frameFiltered
    const w = f.mbW * 16
    const frameSize = w * (f.mbH * 16) * 3 / 2
    const base = 3 * frameSize
    let bad = 0
    for (let y = 0; y < f.mbH * 16; y++) for (let x = 0; x < w; x++) {
      if (f.y[y * w + x]! !== oracle[base + y * w + x]!) bad++
    }
    const cw = w >> 1
    for (let j = 0; j < (f.mbH * 16 >> 1) * cw; j++) {
      if (f.cb[j]! !== oracle[base + w * (f.mbH * 16) + j]!) bad++
      if (f.cr[j]! !== oracle[base + w * (f.mbH * 16) + cw * (f.mbH * 8) + j]!) bad++
    }
    expect(bad, 'byte-exact vs the ffmpeg oracle').toBe(0)
  })

  it('a CAVLC B sample decodes byte-exact against the ffmpeg oracle (spatial AND temporal direct)', () => {
    for (const name of ['main-cavlc', 'main-cavlc-bt'] as const) {
      const bytes = readFixture(`${name}.mp4`)
      const m = decodeMp4(bytes, `${name}.mp4`)
      const track = m.videoTrack!
      const sps = track.avcC!.parsedSps[0]!
      const oracle = readFileSync(join(dir, `${name}.yuv`))
      const w = sps.picWidthInMbs * 16
      const frameSize = w * (sps.picHeightInMapUnits * 16) * 3 / 2
      // Display-ordered oracle: the POC map via the header pre-pass.
      let msb = 0, prevLsb = -1
      const maxPocLsb = 1 << (sps.log2MaxPicOrderCntLsbMinus4 + 4)
      const pocs: number[] = []
      for (let i = 0; i < track.samples.length; i++) {
        const sample = track.samples[i]!
        const nals = splitNals(bytes, sample.byteStart, sample.byteStart + sample.size, track.avcC!.lengthSizeMinusOne + 1)
        const gen = parseSlice(bytes, nals.find(n => n.type === 1 || n.type === 5)!, sps, track.avcC!.parsedPps[0]!,
          { refField: new MotionField(sps.picWidthInMbs, sps.picHeightInMapUnits), cache: newMotionCache(), sliceId: 0, stopAfterHeader: true })
        let r = gen.next()
        while (!r.done) r = gen.next()
        const lsb = r.value.picOrderCntLsb
        if (nals.some(n => n.type === 5)) { msb = 0; prevLsb = -1 }
        else if (prevLsb >= 0) {
          if (lsb < prevLsb && prevLsb - lsb >= maxPocLsb / 2) msb += maxPocLsb
          else if (lsb > prevLsb && prevLsb - lsb < -maxPocLsb / 2) msb -= maxPocLsb
        }
        pocs.push(msb + lsb)
        prevLsb = lsb
      }
      const sorted = [...pocs].sort((a, b) => a - b)
      for (let i = 0; i < track.samples.length; i++) {
        const f = openAvcSample(m, bytes, i).frame.frameFiltered
        const base = sorted.indexOf(pocs[i]!) * frameSize
        let bad = 0
        for (let y = 0; y < f.mbH * 16; y++) for (let x = 0; x < w; x++) {
          if (f.y[y * w + x]! !== oracle[base + y * w + x]!) bad++
        }
        const cw = w >> 1
        for (let j = 0; j < (f.mbH * 16 >> 1) * cw; j++) {
          if (f.cb[j]! !== oracle[base + w * (f.mbH * 16) + j]!) bad++
          if (f.cr[j]! !== oracle[base + w * (f.mbH * 16) + cw * (f.mbH * 8) + j]!) bad++
        }
        expect(bad, `${name} sample ${i} byte-exact vs the ffmpeg oracle`).toBe(0)
      }
    }
  })

  it('a CAVLC inter sample with 8×8 transforms decodes byte-exact (High profile)', () => {
    const bytes = readFixture('high-cavlc.mp4')
    const m = decodeMp4(bytes, 'h.mp4')
    const opened = openAvcSample(m, bytes, 1)
    // The 8×8-transform flag read on inter MBs (High profile + CAVLC:
    // the flag sizes the residual's transform — sample 1 carries the
    // fixture's transform-8x8 inter MBs).
    expect(opened.frame.mbs.some((mb) => mb.transform8x8 && mb.inter)).toBe(true)
    const oracle = readFileSync(join(dir, 'high-cavlc.yuv'))
    const f = opened.frame.frameFiltered
    const w = f.mbW * 16
    const frameSize = w * (f.mbH * 16) * 3 / 2
    // The fixture decodes as POC 0,6,2,4 — sample 1 (POC 6) is
    // display frame 3.
    const base = 3 * frameSize
    let bad = 0
    for (let y = 0; y < f.mbH * 16; y++) for (let x = 0; x < w; x++) {
      if (f.y[y * w + x]! !== oracle[base + y * w + x]!) bad++
    }
    const cw = w >> 1
    for (let j = 0; j < (f.mbH * 16 >> 1) * cw; j++) {
      if (f.cb[j]! !== oracle[base + w * (f.mbH * 16) + j]!) bad++
      if (f.cr[j]! !== oracle[base + w * (f.mbH * 16) + cw * (f.mbH * 8) + j]!) bad++
    }
    expect(bad, 'byte-exact vs the ffmpeg oracle').toBe(0)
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

})
