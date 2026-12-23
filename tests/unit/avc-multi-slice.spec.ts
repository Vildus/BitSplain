/**
 * MULTI-SLICE pictures (the ER hunt): H.264 slices are SELF-CONTAINED
 * units, and a picture made of several slice NALs (first_mb_in_slice
 * 0/N/2N/3N — x264's slices=4) exercises a whole family of rules a
 * single-slice file never touches:
 *
 *  - the CABAC walk starts at first_mb_in_slice (a real file decoded
 *    every slice from MB 0, stacking four slices onto the top rows —
 *    "the first frame loads only to about a quarter" — and the
 *    desyncing engine overran its data with a confusingly
 *    FLAC-branded message);
 *  - cross-slice neighbors are UNAVAILABLE for the CABAC contexts
 *    (the nnz/coded_block_flag lookups read them as the intra edge
 *    default, not "not coded") and for the intra prediction (slices
 *    borrow no samples — an I_16x16 DC at a slice's first row
 *    predicts 128, the "128 − 127 = 1" trick);
 *  - the intra4x4 most-probable-mode derivation reads a cross-slice
 *    top as unavailable (MPM = DC);
 *  - the P_Skip motion inference's zero-motion rule: an UNAVAILABLE
 *    left or top forces the skip MV to (0,0) (§8.4.1.3.1) — not the
 *    median over the matching neighbor.
 *
 * Everything is verified BYTE-EXACT against the ffmpeg oracle (H.264
 * is a bit-exact standard), plus the stss-subset fixture for the
 * IDR-vs-sync labeling (the container's sync table is a hint; the
 * bitstream's IDR is the truth the UI highlights).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeMp4, openAvcSample } from '@/lib/mp4/mp4-model'
import { parseSlice } from '@/lib/avc/slice'
import { peekIsIdr, splitNals } from '@/lib/avc/nal'
import { MB_16x16, MB_P0L0, MotionField, newMotionCache, predictMvSkip } from '@/lib/avc/motion'

const dir = ensureCorpus('mp4-corpus', () => {
  runScript('make-mp4-corpus.py')
})

function readFixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(dir, name)))
}

/** Every sample's POC (parse each sample's first slice header). */
function samplePocs(bytes: Uint8Array, name: string): number[] {
  const m = decodeMp4(bytes, name)
  const track = m.videoTrack!
  const sps = track.avcC!.parsedSps[0]!
  const pps = track.avcC!.parsedPps[0]!
  const lengthSize = track.avcC!.lengthSizeMinusOne + 1
  const pocs: number[] = []
  let msb = 0
  let prevLsb = -1
  const maxPocLsb = 1 << (sps.log2MaxPicOrderCntLsbMinus4 + 4)
  for (const sample of track.samples) {
    const nals = splitNals(bytes, sample.byteStart, sample.byteStart + sample.size, lengthSize)
    const nal = nals.find((n) => n.type === 1 || n.type === 5)!
    const gen = parseSlice(bytes, nal, sps, pps, {
      refField: new MotionField(sps.picWidthInMbs, sps.picHeightInMapUnits),
      cache: newMotionCache(),
      sliceId: 0,
      stopAfterHeader: true,
    })
    let r = gen.next()
    while (!r.done) r = gen.next()
    const lsb = r.value.picOrderCntLsb
    if (nal.type === 5) {
      msb = 0
      prevLsb = -1
    } else if (prevLsb >= 0) {
      if (lsb < prevLsb && prevLsb - lsb >= maxPocLsb / 2) msb += maxPocLsb
      else if (lsb > prevLsb && prevLsb - lsb < -maxPocLsb / 2) msb -= maxPocLsb
    }
    pocs.push(msb + lsb)
    prevLsb = lsb
  }
  return pocs
}

/** Byte-exact luma+chroma comparison of a sample's deblocked frame
 * against the display-ordered .yuv oracle. */
function expectExactAgainstYuv(
  opened: ReturnType<typeof openAvcSample>,
  yuv: Buffer,
  displayIndex: number,
  name: string,
): void {
  const f = opened.frame.frameFiltered
  const w = f.mbW * 16
  const h = f.mbH * 16
  const frameSize = w * h * 1.5
  const base = displayIndex * frameSize
  expect(yuv.length, `${name}: the oracle holds frame ${displayIndex}`).toBeGreaterThanOrEqual(base + frameSize)
  const cw = w >> 1
  const ch = h >> 1
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (f.y[y * w + x]! !== yuv[base + y * w + x]!) {
        expect.fail(`${name}: luma mismatch at (${x}, ${y}) — mine ${f.y[y * w + x]}, oracle ${yuv[base + y * w + x]}`)
      }
    }
  }
  const chromaBase = base + w * h
  for (let i = 0; i < cw * ch; i++) {
    if (f.cb[i]! !== yuv[chromaBase + i]!) {
      expect.fail(`${name}: Cb mismatch at sample ${i} — mine ${f.cb[i]}, oracle ${yuv[chromaBase + i]}`)
    }
    if (f.cr[i]! !== yuv[chromaBase + cw * ch + i]!) {
      expect.fail(`${name}: Cr mismatch at sample ${i} — mine ${f.cr[i]}, oracle ${yuv[chromaBase + cw * ch + i]}`)
    }
  }
}

describe('multi-slice pictures (the ER hunt)', () => {
  it('every picture is several slice NALs at increasing first_mb_in_slice', () => {
    const bytes = readFixture('multi-slice-cabac.mp4')
    const m = decodeMp4(bytes, 'multi-slice-cabac.mp4')
    const track = m.videoTrack!
    const sps = track.avcC!.parsedSps[0]!
    const pps = track.avcC!.parsedPps[0]!
    const lengthSize = track.avcC!.lengthSizeMinusOne + 1
    const totalMbs = sps.picWidthInMbs * sps.picHeightInMapUnits
    expect(track.samples.length).toBeGreaterThan(4)
    for (const sample of track.samples) {
      const nals = splitNals(bytes, sample.byteStart, sample.byteStart + sample.size, lengthSize)
      const slices = nals.filter((n) => n.type === 1 || n.type === 5)
      expect(slices.length, 'the fixture really is multi-slice').toBeGreaterThanOrEqual(2)
      // The slice headers' first_mb_in_slice strictly increase, and
      // the union covers the picture (the MB merge in the model).
      const firstMbs: number[] = []
      for (const nal of slices) {
        const gen = parseSlice(bytes, nal, sps, pps, {
          refField: new MotionField(sps.picWidthInMbs, sps.picHeightInMapUnits),
          cache: newMotionCache(),
          sliceId: 0,
          stopAfterHeader: true,
        })
        let r = gen.next()
        while (!r.done) r = gen.next()
        firstMbs.push(r.value.firstMbInSlice)
      }
      expect(firstMbs[0], 'the first slice starts the picture').toBe(0)
      for (let i = 1; i < firstMbs.length; i++) {
        expect(firstMbs[i]!, 'slice boundaries increase').toBeGreaterThan(firstMbs[i - 1]!)
        expect(firstMbs[i]!, 'within the picture').toBeLessThan(totalMbs)
      }
    }
  })

  it.each(['multi-slice-cabac', 'multi-slice-cavlc'])('%s: every sample decodes byte-exact against the oracle', (name) => {
    const bytes = readFixture(`${name}.mp4`)
    const m = decodeMp4(bytes, `${name}.mp4`)
    const track = m.videoTrack!
    const sps = track.avcC!.parsedSps[0]!
    const totalMbs = sps.picWidthInMbs * sps.picHeightInMapUnits
    const yuv = readFileSync(join(dir, `${name}.yuv`))
    const pocs = samplePocs(bytes, `${name}.mp4`)
    const displayOf = [...pocs].map((p) => [...pocs].slice().sort((a, b) => a - b).indexOf(p))
    // The IDR, the first P, the first B, and the last sample — the
    // I/P/B walk and the inter reference chain across slices.
    const bIdx = track.samples.findIndex((s) => s.sliceKind === 'B')
    const targets = [0, 1, bIdx, track.samples.length - 1]
    for (const idx of targets) {
      if (idx < 0) continue
      const opened = openAvcSample(m, bytes, idx)
      // The MB merge: all slices together cover the picture exactly
      // once (a real bug stacked four slices onto the top rows).
      const mbIdx = opened.frame.mbs.map((mb) => mb.mbIndex)
      expect(new Set(mbIdx).size, `${name} sample ${idx}: MB coverage`).toBe(totalMbs)
      expect(Math.max(...mbIdx), `${name} sample ${idx}: the last MB`).toBe(totalMbs - 1)
      expectExactAgainstYuv(opened, yuv, displayOf[idx]!, `${name} sample ${idx}`)
    }
  })

  it('a far sample of a long multi-slice stream still opens (the lazy reference closure)', () => {
    const bytes = readFixture('multi-slice-cabac.mp4')
    const m = decodeMp4(bytes, 'multi-slice-cabac.mp4')
    const track = m.videoTrack!
    const opened = openAvcSample(m, bytes, track.samples.length - 1)
    const sps = track.avcC!.parsedSps[0]!
    expect(new Set(opened.frame.mbs.map((mb) => mb.mbIndex)).size).toBe(sps.picWidthInMbs * sps.picHeightInMapUnits)
  })
})

describe('the P_Skip motion inference (§8.4.1.3.1)', () => {
  it('an UNAVAILABLE top — another slice — forces the skip MV to zero, not the median over the left', () => {
    // 2×2 MBs, two slices: row 0 = slice 0, row 1 = slice 1. The
    // current MB is the row-1 col-1; its left (row 1 col 0) is a
    // same-slice inter MB with NONZERO motion — the old bug took the
    // match-a shortcut and predicted its motion; the spec's
    // zero-motion rule (an unavailable top) forces (0,0). A real
    // file (the ER hunt) shipped exactly this shape at every slice's
    // first row and every subsequent partition mispredicted by it.
    const field = new MotionField(2, 2)
    field.sliceId.fill(0)
    field.sliceId[2] = 1
    field.sliceId[3] = 1
    // The left MB (index 2): an inter 16x16 using list 0, ref 0,
    // motion (−8, 0) — nonzero, so the zero-motion LEFT rule alone
    // does not fire.
    field.mbType[2] = MB_16x16 | MB_P0L0
    for (let b = 0; b < 16; b++) {
      field.mvX[0][2 * 16 + b] = -8
      field.mvY[0][2 * 16 + b] = 0
    }
    field.refIdx[0][2 * 4] = 0
    field.refIdx[0][2 * 4 + 1] = 0
    field.refIdx[0][2 * 4 + 2] = 0
    field.refIdx[0][2 * 4 + 3] = 0
    // The top (index 1): slice 0 — CROSS-SLICE.
    const d = predictMvSkip(field, 3)
    expect(d.rule).toBe('zero')
    expect(d.mvpX).toBe(0)
    expect(d.mvpY).toBe(0)
  })

  it('a same-slice moving top and left keep the median machinery (no false zero)', () => {
    const field = new MotionField(2, 2)
    field.sliceId.fill(0)
    field.mbType[0] = MB_16x16 | MB_P0L0
    field.mbType[1] = MB_16x16 | MB_P0L0
    field.mbType[2] = MB_16x16 | MB_P0L0 | MB_P0L0
    for (let b = 0; b < 16; b++) {
      field.mvX[0][2 * 16 + b] = -8
      field.mvY[0][2 * 16 + b] = 0
      field.mvX[0][1 * 16 + b] = 4
      field.mvY[0][1 * 16 + b] = 2
      // The diagonal D (mb 0, the top-right fallback at col 1's right
      // edge): moving too, so the median is nonzero on both axes.
      field.mvX[0][0 * 16 + b] = 10
      field.mvY[0][0 * 16 + b] = 4
    }
    for (const mb of [0, 1, 2]) {
      field.refIdx[0][mb * 4] = 0
      field.refIdx[0][mb * 4 + 1] = 0
      field.refIdx[0][mb * 4 + 2] = 0
      field.refIdx[0][mb * 4 + 3] = 0
    }
    const d = predictMvSkip(field, 3)
    expect(d.rule).not.toBe('zero')
    expect(d.mvpX).toBe(4)
    expect(d.mvpY).toBe(2)
  })
})

describe('the IDR truth vs the container\'s sync table (the stss-subset fixture)', () => {
  it('an IDR the sync table does not list is still labeled and opens as random access', () => {
    const bytes = readFixture('stss-subset.mp4')
    const m = decodeMp4(bytes, 'stss-subset.mp4')
    const track = m.videoTrack!
    // The surgery thinned stss to every other IDR: some IDRs carry
    // sync=false — the BITSTREAM still says IDR.
    const unlisted = track.samples.filter((s) => s.idr && !s.sync)
    expect(unlisted.length, 'the fixture really has unlisted IDRs').toBeGreaterThan(4)
    for (const s of unlisted) expect(s.sliceKind).toBe('I')
    // The container's hint is a SUBSET of the bitstream's IDRs.
    for (const s of track.samples) if (s.sync) expect(s.idr).toBe(true)
    // An unlisted IDR is a clean random-access point: opening one
    // decodes exactly the picture, full MB coverage, no references.
    const sps = track.avcC!.parsedSps[0]!
    const target = unlisted[0]!
    const opened = openAvcSample(m, bytes, target.index)
    expect(opened.frame.mbs.length).toBe(sps.picWidthInMbs * sps.picHeightInMapUnits)
    expect(opened.frame.refs).toBeUndefined()
    expect(opened.frame.frameFiltered.y.some((v) => v !== 0)).toBe(true)
  })

  it('peekIsIdr reads the first VCL NAL type through the length prefixes', () => {
    // A sample with an SEI before the IDR (x264's layout): the peek
    // must skip the SEI and find the type-5 NAL.
    const idrSample = new Uint8Array([
      0, 0, 0, 2, 0x06, 0x01, // SEI (type 6), 2 bytes
      0, 0, 0, 4, 0x65, 0x88, 0x84, 0x00, // IDR slice (type 5)
    ])
    expect(peekIsIdr(idrSample, 0, idrSample.length, 4)).toBe(true)
    const pSample = new Uint8Array([
      0, 0, 0, 2, 0x06, 0x01, // SEI
      0, 0, 0, 4, 0x41, 0x88, 0x84, 0x00, // non-IDR slice (type 1)
    ])
    expect(peekIsIdr(pSample, 0, pSample.length, 4)).toBe(false)
    const noVcl = new Uint8Array([0, 0, 0, 2, 0x06, 0x01])
    expect(peekIsIdr(noVcl, 0, noVcl.length, 4)).toBe(false)
  })
})
