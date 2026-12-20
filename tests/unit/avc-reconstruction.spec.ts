/**
 * The AVC I-frame reconstruction (S4): pre-deblocking picture
 * construction, verified BYTE-EXACT against ffmpeg's decode of the
 * same frames with the loop filter skipped (`-skip_loop_filter all` —
 * the corpus carries the yuv). H.264 is a bit-exact standard, so any
 * conformant decoder's construction must match to the last sample.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeMp4 } from '@/lib/mp4/mp4-model'
import { splitNals } from '@/lib/avc/nal'
import { parseSlice } from '@/lib/avc/slice'
import { reconstructIFrame, type AvcSliceMbs } from '@/lib/avc/reconstruct'

const dir = ensureCorpus('mp4-corpus', () => {
  runScript('make-mp4-corpus.py')
})

const CAVLC_FIXTURES = ['baseline-cavlc', 'main-cavlc', 'high-cavlc', 'fragmented', 'multi-keyframe', 'with-audio', 'high-cabac'] as const

/** Reconstruct a sample's frame from its slice NALs. */
function reconstructSample(bytes: Uint8Array, name: string, sampleIndex: number) {
  const m = decodeMp4(bytes, name)
  const track = m.videoTrack!
  const sample = track.samples[sampleIndex]!
  const sps = track.avcC!.parsedSps[0]!
  const pps = track.avcC!.parsedPps[0]!
  const nals = splitNals(bytes, sample.byteStart, sample.byteStart + sample.size, track.avcC!.lengthSizeMinusOne + 1)
  const slices: AvcSliceMbs[] = []
  for (const nal of nals) {
    if (nal.type !== 5 && nal.type !== 1) continue
    const gen = parseSlice(bytes, nal, sps, pps)
    let r = gen.next()
    while (!r.done) r = gen.next()
    slices.push({ qpDelta: r.value.qpDelta, mbs: r.value.mbs })
  }
  return {
    ...reconstructIFrame(slices, sps.picWidthInMbs, sps.picHeightInMapUnits, pps, sps),
    mbW: sps.picWidthInMbs,
    mbH: sps.picHeightInMapUnits,
  }
}

describe('the pre-deblocking reconstruction (ffmpeg-verified, byte-exact)', () => {
  it.each(CAVLC_FIXTURES)('%s: the I-frame reconstructs exactly', (name) => {
    const bytes = new Uint8Array(readFileSync(join(dir, `${name}.mp4`)))
    const track = decodeMp4(bytes, `${name}.mp4`).videoTrack!
    const idx = track.samples.findIndex((s) => s.sync)
    const { frame, frameFiltered, prediction, residual, mbW, mbH } = reconstructSample(bytes, `${name}.mp4`, idx)

    // The oracle: ffmpeg's decode with the loop filter skipped. The
    // frame's ordinal = its sample index (all samples, sync or not).
    const yuv = readFileSync(join(dir, `${name}.nofilter-yuv`))
    const w = mbW * 16
    const h = mbH * 16
    const frameBytes = w * h * 1.5
    expect(yuv.length, `${name}: the oracle holds the frames`).toBeGreaterThan(frameBytes * idx)
    const oracle = yuv.subarray(Math.round(frameBytes * idx), Math.round(frameBytes * (idx + 1)))

    // Luma, then chroma — with the first mismatch located for the
    // failure message.
    const firstBad = (mine: Uint8Array, oracleAt: (i: number) => number, count: number): number => {
      for (let i = 0; i < count; i++) if (mine[i] !== oracleAt(i)) return i
      return -1
    }
    const cw = mbW * 8
    const ch = mbH * 8
    const lumaFirst = firstBad(frame.y, (i) => oracle[i]!, w * h)
    expect(
      lumaFirst,
      `${name}: luma first mismatch (x ${lumaFirst % w}, y ${Math.floor(lumaFirst / w)})`,
    ).toBe(-1)
    const cbFirst = firstBad(frame.cb, (i) => oracle[w * h + i]!, cw * ch)
    expect(cbFirst, `${name}: Cb first mismatch (sample ${cbFirst})`).toBe(-1)
    const crFirst = firstBad(frame.cr, (i) => oracle[w * h + cw * ch + i]!, cw * ch)
    expect(crFirst, `${name}: Cr first mismatch (sample ${crFirst})`).toBe(-1)

    // ---- The deblocking filter (§8.7): the FINAL picture against
    //  ffmpeg's full decode (the plain .yuv oracle).
    const full = readFileSync(join(dir, `${name}.yuv`))
    const fullOracle = full.subarray(Math.round(frameBytes * idx), Math.round(frameBytes * (idx + 1)))
    const lumaF = firstBad(frameFiltered.y, (i) => fullOracle[i]!, w * h)
    expect(lumaF, `${name}: filtered luma first mismatch`).toBe(-1)
    const cbF = firstBad(frameFiltered.cb, (i) => fullOracle[w * h + i]!, cw * ch)
    expect(cbF, `${name}: filtered Cb first mismatch`).toBe(-1)
    const crF = firstBad(frameFiltered.cr, (i) => fullOracle[w * h + cw * ch + i]!, cw * ch)
    expect(crF, `${name}: filtered Cr first mismatch`).toBe(-1)

    // ---- The pipeline-view identity: the reconstruction is exactly
    //  clip255(prediction + residual), per sample, luma and chroma —
    //  the prediction and residual views the Image tab shows can
    //  never disagree with the oracle-verified picture above.
    const clip255 = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v)
    let identityBad = -1
    for (let i = 0; i < w * h; i++) {
      if (clip255(prediction.y[i]! + residual.y[i]!) !== frame.y[i]!) {
        identityBad = i
        break
      }
    }
    expect(identityBad, `${name}: prediction+residual luma identity first mismatch`).toBe(-1)
    for (let i = 0; i < cw * ch; i++) {
      expect(clip255(prediction.cb[i]! + residual.cb[i]!), `${name}: Cb identity at ${i}`).toBe(frame.cb[i]!)
      expect(clip255(prediction.cr[i]! + residual.cr[i]!), `${name}: Cr identity at ${i}`).toBe(frame.cr[i]!)
    }
  })

  it('the second keyframe of multi-keyframe reconstructs exactly too', () => {
    const bytes = new Uint8Array(readFileSync(join(dir, 'multi-keyframe.mp4')))
    const track = decodeMp4(bytes, 'm.mp4').videoTrack!
    const syncs = track.samples.map((s, i) => ({ s, i })).filter(({ s }) => s.sync)
    const second = syncs[1]!.i
    const { frame, mbW, mbH } = reconstructSample(bytes, 'm.mp4', second)
    const yuv = readFileSync(join(dir, 'multi-keyframe.nofilter-yuv'))
    const w = mbW * 16
    const h = mbH * 16
    const frameBytes = w * h * 1.5
    const oracle = yuv.subarray(Math.round(frameBytes * second), Math.round(frameBytes * (second + 1)))
    let mismatches = 0
    for (let i = 0; i < w * h; i++) if (frame.y[i] !== oracle[i]) mismatches++
    expect(mismatches, 'multi-keyframe frame 2 luma').toBe(0)
  })
})
