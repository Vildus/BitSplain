/**
 * The MP4 container oracle (S1 of the AVC epic): the box tree parses
 * (nested, byte-exact field steps), the sample tables resolve into
 * per-track samples, and the video track's extracted NAL stream
 * matches ffmpeg's annex-B elementary-stream dump NAL for NAL,
 * byte-exact — minus the SPS/PPS the mp4toannexb filter inserts from
 * avcC (they are not part of the samples).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeMp4 } from '@/lib/mp4/mp4-model'
import { appendSampleTable, resolveSampleTable } from '@/lib/mp4/decode-mp4'

const dir = ensureCorpus('mp4-corpus', () => {
  runScript('make-mp4-corpus.py')
})

function readFixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(dir, name)))
}

/** Split an annex-B h264 dump into NALs. Start codes are 00 00 01,
 *  optionally with one leading extra zero (00 00 00 01); the previous
 *  NAL ends where the next code (zeros included) begins; the last NAL
 *  runs to the end of the buffer. */
function annexBNals(buf: Buffer): Uint8Array[] {
  // Every 00 00 01: the NAL payload starts after it; the boundary
  // before it is the code's first zero byte.
  const starts: number[] = []
  const boundaries: number[] = []
  for (let i = 0; i + 3 <= buf.length; i++) {
    if (buf[i] === 0 && buf[i + 1] === 0 && buf[i + 2] === 1) {
      starts.push(i + 3)
      boundaries.push(i - (i >= 3 && buf[i - 1] === 0 ? 1 : 0))
    }
  }
  const nals: Uint8Array[] = []
  for (let k = 0; k < starts.length; k++) {
    const end = k + 1 < boundaries.length ? boundaries[k + 1]! : buf.length
    nals.push(new Uint8Array(buf.subarray(starts[k]!, end)))
  }
  return nals
}

/** Our samples' NALs (length-prefixed per avcC). */
function sampleNals(bytes: Uint8Array, avcC: { lengthSizeMinusOne: number }, samples: { byteStart: number; size: number }[]): Uint8Array[] {
  const lenSize = avcC.lengthSizeMinusOne + 1
  const nals: Uint8Array[] = []
  for (const s of samples) {
    let pos = s.byteStart
    while (pos + lenSize <= s.byteStart + s.size) {
      let len = 0
      for (let i = 0; i < lenSize; i++) len = len * 256 + bytes[pos + i]!
      nals.push(bytes.subarray(pos + lenSize, pos + lenSize + len))
      pos += lenSize + len
    }
  }
  return nals
}

describe('classic sample-table resolution', () => {
  it('walks stsc runs with a forward cursor', () => {
    const samples = resolveSampleTable({
      stsc: [
        { firstChunk: 1, samplesPerChunk: 1 },
        { firstChunk: 3, samplesPerChunk: 2 },
        { firstChunk: 6, samplesPerChunk: 1 },
      ],
      chunkOffsets: [100, 200, 300, 400, 500, 600],
      stsz: [],
      stszUniform: 10,
      stts: [{ count: 9, delta: 2 }],
      stss: [1, 9],
      ctts: [{ count: 9, offset: -1 }],
    })
    expect(samples.map((s) => s.byteStart)).toEqual([100, 200, 300, 310, 400, 410, 500, 510, 600])
    expect(samples.map((s) => s.timeStart)).toEqual([0, 2, 4, 6, 8, 10, 12, 14, 16])
    expect(samples.map((s) => s.compositionOffset)).toEqual(Array(9).fill(-1))
    expect(samples.map((s) => s.sync)).toEqual([
      true, false, false, false, false, false, false, false, true,
    ])
  })

  it('resolves a pathological stsc table in linear time', { timeout: 10_000 }, () => {
    // A real file carried 119,760 stsc entries over 136,868 chunks;
    // the old reverse scan made that ~8 billion iterations. Keep a
    // synthetic version of that shape here so the quadratic scan
    // cannot come back.
    const count = 200_000
    const stsc = Array.from({ length: count }, (_, i) => ({
      firstChunk: i + 1,
      samplesPerChunk: 1,
    }))
    const chunkOffsets = Array.from({ length: count }, (_, i) => i * 16)
    const started = performance.now()
    const samples = resolveSampleTable({
      stsc,
      chunkOffsets,
      stsz: [],
      stszUniform: 16,
      stts: [{ count, delta: 1 }],
      stss: [],
      ctts: [],
    })
    const elapsed = performance.now() - started
    expect(samples.length).toBe(count)
    expect(samples[0]!.byteStart).toBe(0)
    expect(samples[count - 1]!.byteStart).toBe((count - 1) * 16)
    expect(elapsed).toBeLessThan(2_000)
  })

  it('appends a large resolved table without spreading it onto the stack', () => {
    const count = 200_000
    const target = [{
      index: 0,
      byteStart: 0,
      size: 1,
      duration: 1,
      timeStart: 0,
      compositionOffset: 0,
      sync: true,
      idr: true,
      fragmented: false,
    }]
    appendSampleTable(target, {
      stsc: Array.from({ length: count }, (_, i) => ({ firstChunk: i + 1, samplesPerChunk: 1 })),
      chunkOffsets: Array.from({ length: count }, (_, i) => i * 16),
      stsz: [],
      stszUniform: 16,
      stts: [{ count, delta: 1 }],
      stss: [],
      ctts: [],
    })
    expect(target.length).toBe(count + 1)
    expect(target[0]!.byteStart).toBe(0) // the pre-existing sample stays first
    expect(target[1]!.byteStart).toBe(0)
    expect(target[count]!.byteStart).toBe((count - 1) * 16)
  })
})

describe('the MP4 container (S1)', () => {
  it('every fixture parses: tracks, samples, and the avcC', () => {
    for (const name of [
      'baseline-cavlc',
      'main-cavlc',
      'high-cavlc',
      'high-cabac',
      'fragmented',
      'multi-keyframe',
      'with-audio',
    ]) {
      const bytes = readFixture(`${name}.mp4`)
      const m = decodeMp4(bytes, `${name}.mp4`)
      expect(m.error, `${name}: container decode`).toBeUndefined()
      expect(m.brand.length, `${name}: brand`).toBe(4)
      if (name !== 'fragmented') {
        // The fragmented fixture's moov is empty (the duration lives
        // in the fragments); classic files carry it in mvhd.
        expect(m.durationSec, `${name}: duration`).toBeGreaterThan(3)
      }
      const video = m.videoTrack
      expect(video, `${name}: has an AVC video track`).not.toBeNull()
      expect(video!.handler).toBe('vide')
      expect(video!.sampleType).toBe('avc1')
      expect(video!.samples.length, `${name}: samples`).toBe(4)
      expect(video!.avcC!.sps.length).toBe(1)
      expect(video!.avcC!.pps.length).toBe(1)
      expect(video!.avcC!.lengthSizeMinusOne).toBe(3) // 4-byte prefixes
      // At least one sync sample; multi-keyframe has several.
      const sync = video!.samples.filter((s) => s.sync)
      expect(sync.length, `${name}: sync samples`).toBeGreaterThan(0)
      if (name === 'multi-keyframe') expect(sync.length).toBe(2)
      // The samples tile the mdat: no gaps, no overlaps, ascending —
      // video-only files (with audio, the tracks' chunks interleave).
      if (name !== 'with-audio') {
        for (let i = 1; i < video!.samples.length; i++) {
          const prev = video!.samples[i - 1]!
          const s = video!.samples[i]!
          expect(s.byteStart, `${name}: sample ${i} start`).toBe(prev.byteStart + prev.size)
        }
      }
    }
  })

  it('the QuickTime-style meta box parses (the Android-phone variant)', () => {
    // A real phone's moov carries a QuickTime-style meta — children
    // directly, NO version+flags (an mdta handler for the camera
    // metadata). Splice one into a corpus file and verify the walk
    // survives it; also the ISO variant (with version+flags) for both
    // sides of the discrimination.
    const buildMeta = (quickTime: boolean): Uint8Array => {
      // hdlr: size, 'hdlr', version+flags, pre_defined, 'mdta',
      // reserved ×3, name.
      const name = 'x'
      const hdlr = new Uint8Array(8 + 4 + 4 + 4 + 12 + name.length + 1)
      const dv = new DataView(hdlr.buffer)
      dv.setUint32(0, hdlr.length)
      hdlr.set([0x68, 0x64, 0x6c, 0x72], 4) // 'hdlr'
      hdlr.set([0x6d, 0x64, 0x74, 0x61], 8 + 4 + 4) // 'mdta'
      hdlr[8 + 4 + 4 + 4 + 12] = name.charCodeAt(0)
      const body = quickTime ? hdlr : new Uint8Array(4 + hdlr.length) // version+flags first
      if (!quickTime) body.set(hdlr, 4)
      const meta = new Uint8Array(8 + body.length)
      const mdv = new DataView(meta.buffer)
      mdv.setUint32(0, meta.length)
      meta.set([0x6d, 0x65, 0x74, 0x61], 4) // 'meta'
      meta.set(body, 8)
      return meta
    }
    for (const quickTime of [true, false]) {
      const src = readFixture('baseline-cavlc.mp4')
      // Find moov, splice the meta in after its header.
      let at = 0
      let moovAt = -1
      while (at + 8 <= src.length) {
        const size = (src[at]! << 24) | (src[at + 1]! << 16) | (src[at + 2]! << 8) | src[at + 3]!
        const type = String.fromCharCode(src[at + 4]!, src[at + 5]!, src[at + 6]!, src[at + 7]!)
        if (type === 'moov') {
          moovAt = at
          break
        }
        at += size
      }
      expect(moovAt).toBeGreaterThanOrEqual(0)
      const meta = buildMeta(quickTime)
      const out = new Uint8Array(src.length + meta.length)
      out.set(src)
      out.set(src.subarray(moovAt + 8), moovAt + 8 + meta.length) // shift moov's payload
      out.set(meta, moovAt + 8)
      // Grow moov's size (and the file's boxes after it are within it).
      const moovSize = ((src[moovAt]! << 24) | (src[moovAt + 1]! << 16) | (src[moovAt + 2]! << 8) | src[moovAt + 3]!) + meta.length
      out[moovAt] = moovSize >>> 24
      out[moovAt + 1] = (moovSize >>> 16) & 0xff
      out[moovAt + 2] = (moovSize >>> 8) & 0xff
      out[moovAt + 3] = moovSize & 0xff
      const m = decodeMp4(out, 'meta.mp4')
      expect(m.error, `QuickTime=${quickTime}: decode`).toBeUndefined()
      expect(m.videoTrack!.samples.length, `QuickTime=${quickTime}: samples`).toBe(4)
      // The meta's hdlr child parsed as a box.
      expect(m.steps.some((s) => s.type === 'mp4:box' && s.boxType === 'hdlr')).toBe(true)
    }
  })

  it('the audio track rides along: parsed and listed, not decoded', () => {
    const bytes = readFixture('with-audio.mp4')
    const m = decodeMp4(bytes, 'with-audio.mp4')
    expect(m.error).toBeUndefined()
    expect(m.tracks.length).toBe(2)
    const audio = m.tracks.find((t) => t.handler === 'soun')
    expect(audio).toBeDefined()
    expect(audio!.sampleType).toBe('mp4a')
    expect(audio!.samples.length).toBeGreaterThan(0)
    expect(m.videoTrack!.samples.length).toBe(4)
  })

  it('the extracted samples match ffmpeg\'s elementary stream, NAL for NAL (the oracle)', () => {
    for (const name of ['baseline-cavlc', 'main-cavlc', 'high-cavlc', 'high-cabac', 'fragmented', 'multi-keyframe']) {
      const bytes = readFixture(`${name}.mp4`)
      const m = decodeMp4(bytes, `${name}.mp4`)
      const video = m.videoTrack!
      const ours = sampleNals(bytes, video.avcC!, video.samples)
      const theirsAll = annexBNals(readFileSync(join(dir, `${name}.h264`)))
      // The filter inserts the avcC's SPS/PPS before IDR samples.
      const inserted = new Set(
        [...video.avcC!.sps, ...video.avcC!.pps].map((r) =>
          new Uint8Array(bytes.subarray(r.byteStart, r.byteEnd)).toString(),
        ),
      )
      const theirs = theirsAll.filter((n) => !inserted.has(n.toString()))
      expect(ours.length, `${name}: NAL count`).toBe(theirs.length)
      for (let i = 0; i < ours.length; i++) {
        expect(new Uint8Array(ours[i]!).toString(), `${name}: NAL ${i}`).toBe(theirs[i]!.toString())
      }
    }
  })

  it('the box tree mirrors the file: nodes tile it without gaps', () => {
    const bytes = readFixture('baseline-cavlc.mp4')
    const m = decodeMp4(bytes, 'b.mp4')
    expect(m.error).toBeUndefined()
    // Top-level boxes tile the file.
    let at = 0
    for (const box of m.boxes) {
      expect(box.byteStart - 8, `top box at ${at}`).toBe(at)
      at = box.byteStart - 8 + box.size
    }
    expect(at).toBe(bytes.length)
    // The moov was recursed: find it, check its children tile it.
    const moov = m.boxes.find((b) => b.type === 'moov')
    expect(moov).toBeDefined()
    expect(moov!.children!.length).toBeGreaterThan(2)
    const types = new Set(moov!.children!.map((c) => c.type))
    expect(types.has('mvhd')).toBe(true)
    expect(types.has('trak')).toBe(true)
    // Box steps exist in the log, with their step indices wired.
    const boxSteps = m.steps.filter((s) => s.type === 'mp4:box')
    expect(boxSteps.length).toBeGreaterThan(20)
    expect(moov!.stepIndex).toBeGreaterThan(0)
    expect(m.steps[moov!.stepIndex]!.type).toBe('mp4:box')
    // Field steps carry real bit layouts tiling their bytes.
    for (const s of m.steps) {
      if (s.type !== 'mp4:field') continue
      expect(s.bitEnd, `${s.boxType}.${s.field}: non-empty`).toBeGreaterThan(s.bitStart)
      for (const f of s.bitFields ?? []) {
        expect(f.bitStart).toBeGreaterThanOrEqual(s.bitStart)
        expect(f.bitEnd).toBeLessThanOrEqual(s.bitEnd)
      }
    }
  })
})
