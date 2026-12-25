/**
 * The Motion tab's interpolation trace must be the decoder's own
 * math: for every sampled inter block, the trace's final result is
 * the sample predictInterBlock produces for the same block. Versions
 * 0 (6-tap), 1 (bilinear) and 3 (bilinear + full-pel chroma) are
 * covered; SPLITMV traces the selected 4×4 sub-block's own MV.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeMkv } from '@/lib/mkv/mkv-model'
import { decodeVp8VideoFrame, vp8ReferenceFrames, type Vp8VideoSampleModel } from '@/lib/webp/vp8/video-frame'
import {
  interChromaMv,
  predictInterBlock,
  traceInterLumaSample,
  type Vp8InterMbInfo,
} from '@/lib/webp/vp8/inter-predict'

const dir = ensureCorpus('mkv-corpus', () => {
  runScript('make-mkv-corpus.py')
})

function decodeThrough(name: string, target: number): Vp8VideoSampleModel {
  const bytes = new Uint8Array(readFileSync(join(dir, `${name}.webm`)))
  const model = decodeMkv(bytes, `${name}.webm`)
  const track = model.tracks.find((t) => t.codecId === 'V_VP8')!
  let state
  let sample: Vp8VideoSampleModel | null = null
  for (let i = 0; i <= target; i++) {
    const s = track.samples[i]!
    const decoded = decodeVp8VideoFrame(bytes, s.byteStart, s.byteStart + s.size, state, i)
    state = decoded.state
    sample = decoded.sample
  }
  return sample!
}

function checkFrame(frame: Vp8VideoSampleModel): number {
  const refs = vp8ReferenceFrames(frame)!
  expect(refs).not.toBeNull()
  let checked = 0
  for (const mb of frame.mbs) {
    const refFrame = mb.refFrame ?? 0
    if (refFrame === 0) continue
    const mv = mb.mv ?? { row: 0, col: 0 }
    const mvs =
      mb.interMode === 9 && mb.mv4?.length === 16
        ? mb.mv4
        : new Array(16).fill(null).map(() => ({ row: mv.row, col: mv.col }))
    const uvMvs = mb.uvMvs?.length ? mb.uvMvs : [interChromaMv(mv)]
    const info: Vp8InterMbInfo = { isInter: true, refFrame, mvs, uvMvs, needClamp: false }
    const blocks = mb.interMode === 9 ? [0, 3, 5, 10, 15] : [0]
    for (const block of blocks) {
      const trace = traceInterLumaSample(info, refs, mb.mbCol, mb.mbRow, block, frame.header.version)
      const expected = predictInterBlock(
        info,
        refs,
        mb.mbCol,
        mb.mbRow,
        0,
        block,
        frame.header.version,
        frame.header.version === 3,
      )[0]
      expect(trace.result, `MB (${mb.mbRow},${mb.mbCol}) block ${block}`).toBe(expected)
      if (trace.fx === 0 && trace.fy === 0) {
        expect(trace.kind).toBe('copy')
      } else if ((frame.header.version & 1) === 1) {
        expect(trace.kind).toBe('bilinear')
        expect(trace.rows.length).toBe(2)
      } else {
        expect(trace.kind).toBe('sixtap')
        expect(trace.rows.length).toBe(6)
        for (const row of trace.rows) expect(row.taps.length).toBe(6)
      }
      checked++
    }
  }
  return checked
}

describe('VP8 interpolation traces', () => {
  it('version 0 (6-tap) traces equal the real prediction', () => {
    expect(checkFrame(decodeThrough('webm-vp8-opus', 1))).toBeGreaterThan(0)
  })

  it('versions 1 and 3 (bilinear, full-pel chroma) traces equal the real prediction', () => {
    expect(checkFrame(decodeThrough('webm-vp8-bilinear', 1))).toBeGreaterThan(0)
    expect(checkFrame(decodeThrough('webm-vp8-fullpel', 1))).toBeGreaterThan(0)
  })

  it('the 4-partition and alt-ref frames trace exactly, SPLITMV sub-blocks included', () => {
    expect(checkFrame(decodeThrough('webm-vp8-parts', 18))).toBeGreaterThan(0)
    expect(checkFrame(decodeThrough('webm-vp8-altref', 13))).toBeGreaterThan(0)
  })
})