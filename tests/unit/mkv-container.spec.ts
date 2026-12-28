/**
 * The Matroska/WebM container decode, pinned against ffmpeg's demuxer.
 *
 * The corpus (scripts/make-mkv-corpus.py) carries ffprobe's
 * `-show_packets` dump beside every fixture: every demuxed frame with
 * its position, size, timestamps and keyframe flag. The sample tables
 * the EBML walk builds must match that packet list packet for packet —
 * the byte-exactness of the container's extraction is the oracle,
 * exactly like the MP4 corpus's annex-B dump.
 *
 * Synthetic fixtures (hand-built EBML) cover the forms real files
 * rarely show: the three lacing shapes, the unknown-size Segment, and
 * the 8-byte size vint whose nonzero value once read as "unknown" and
 * swallowed the whole Segment.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeMkv } from '@/lib/mkv/mkv-model'
import { mkvOpusModel } from '@/lib/opus/opus-codec-entry'
import { mkvFormat } from '@/formats/registry'
import { startOpusStreamDecode, decodeOpusSegment } from '@/lib/opus/decode-pcm'
import { avcReferenceClosure, ensureAvcPicture, openAvcSample } from '@/lib/mp4/mp4-model'
import { decodeVp8VideoFrame } from '@/lib/webp/vp8/video-frame'
import { flacStreamFromTrack, mkvFlacModel } from '@/lib/mkv/mkv-model'
import { decodeMp4 } from '@/lib/mp4/mp4-model'
import { openFlacSegment } from '@/lib/flac/flac-model'

const dir = ensureCorpus('mkv-corpus', () => {
  runScript('make-mkv-corpus.py')
})

function readFixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(dir, name)))
}

interface OraclePacket {
  stream: number
  pos: number
  size: number
  pts: string | null
  flags: string
}

function readOracle(name: string): OraclePacket[] {
  return JSON.parse(readFileSync(join(dir, `${name}.packets.json`), 'utf-8')) as OraclePacket[]
}

/** The block-header size between ffprobe's packet pos (the BLOCK
 *  payload start) and the frame's own start: a 1-byte track vint +
 *  the int16 timecode + the flags byte = 4. Every fixture's tracks
 *  are numbered 1..3, so the vint is always one byte. */
const BLOCK_HEADER = 4

describe('mkv detection', () => {
  it('detects the EBML magic on every corpus fixture', () => {
    for (const name of ['mkv-avc-opus.mkv', 'webm-vp9-opus.webm', 'mkv-two-video.mkv']) {
      expect(mkvFormat.detect(readFixture(name)), name).toBe(true)
    }
    expect(mkvFormat.detect(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3]))).toBe(true)
    expect(mkvFormat.detect(new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]))).toBe(false)
  })

  it('rejects a foreign DocType with a named error', () => {
    // An EBML header whose DocType claims an exotic doctype; there is
    // no Segment — the DocType check fires first, naming it.
    const doctype = [...'foobar'].map((c) => c.charCodeAt(0))
    const buf = new Uint8Array([
      ...idVint(0x1a45dfa3),
      ...sizeVint(idVint(0x4282).length + sizeVint(doctype.length).length + doctype.length),
      ...idVint(0x4282),
      ...sizeVint(doctype.length),
      ...doctype,
    ])
    expect(() => decodeMkv(new Uint8Array(buf), 'x.mkv')).toThrow(/DocType.*foobar/)
  })
})

describe('mkv sample tables vs the ffprobe packet list', () => {
  const CASES = [
    { file: 'mkv-avc-opus.mkv', name: 'mkv-avc-opus', videoStreams: 1, audioStream: 1 },
    { file: 'webm-vp9-opus.webm', name: 'webm-vp9-opus', videoStreams: 1, audioStream: 1 },
    { file: 'webm-vp8-opus.webm', name: 'webm-vp8-opus', videoStreams: 1, audioStream: 1 },
    { file: 'mkv-vp8-flac.mkv', name: 'mkv-vp8-flac', videoStreams: 1, audioStream: 1 },
    { file: 'mkv-two-video.mkv', name: 'mkv-two-video', videoStreams: 2, audioStream: 2 },
  ]

  for (const { file, name, videoStreams, audioStream } of CASES) {
    it(`${name}: every track's frames match the packet list`, () => {
      const bytes = readFixture(file)
      const model = decodeMkv(bytes, file)
      const oracle = readOracle(name)

      const byStream = new Map<number, OraclePacket[]>()
      for (const p of oracle) {
        const list = byStream.get(p.stream) ?? []
        list.push(p)
        byStream.set(p.stream, list)
      }

      // The stream layout: the tracks and their codecs in ffprobe's order.
      const streamsCsv = readFileSync(join(dir, `${name}.streams.csv`), 'utf-8').trim()
      const streamKinds = streamsCsv.split('\n').map((line) => {
        const [, codec, kind] = line.split(',')
        return { codec, kind }
      })
      expect(model.tracks.length).toBe(streamKinds.length)

      const videoTracks = model.tracks.filter((t) => t.trackType === 'video')
      expect(videoTracks.length).toBe(videoStreams)

      // Every VIDEO track: one sample per packet, byte ranges and
      // keyframe flags and presentation timestamps exact.
      videoTracks.forEach((track, vi) => {
        const packets = byStream.get(vi)!
        expect(track.samples.length, `${name} video track ${vi} count`).toBe(packets.length)
        let ptsOffset: number | null = null
        for (let i = 0; i < packets.length; i++) {
          const s = track.samples[i]!
          const p = packets[i]!
          expect(s.byteStart, `${name} sample ${i} pos`).toBe(p.pos + BLOCK_HEADER)
          expect(s.size, `${name} sample ${i} size`).toBe(p.size)
          expect(s.sync, `${name} sample ${i} keyframe`).toBe(p.flags.startsWith('K'))
          if (ptsOffset === null) ptsOffset = s.timeStart - Number(p.pts)
          // The block timecodes are the PRESENTATION timestamps (a
          // B frame carries its own display timecode) — one constant
          // offset, no drift.
          expect(s.timeStart - Number(p.pts), `${name} sample ${i} time`).toBe(ptsOffset)
        }
        // The keyframe count matches too (flags can repeat K on
        // non-first streams).
        expect(track.samples.filter((s) => s.sync).length).toBe(
          packets.filter((p) => p.flags.startsWith('K')).length,
        )
      })

      // The AUDIO track: the opus packets likewise, with the demuxer's
      // CodecDelay shift (pts starts NEGATIVE by the pre-skip; our
      // clock starts at the first block's own timestamp).
      const audioTrack = model.tracks.find((t) => t.trackType === 'audio')!
      expect(audioTrack).toBeDefined()
      const audioPackets = byStream.get(audioStream)!
      expect(audioTrack.samples.length).toBe(audioPackets.length)
      let audioOffset: number | null = null
      for (let i = 0; i < audioPackets.length; i++) {
        const s = audioTrack.samples[i]!
        const p = audioPackets[i]!
        expect(s.byteStart, `${name} audio ${i} pos`).toBe(p.pos + BLOCK_HEADER)
        expect(s.size, `${name} audio ${i} size`).toBe(p.size)
        if (audioOffset === null) audioOffset = s.timeStart - Number(p.pts)
        expect(s.timeStart - Number(p.pts), `${name} audio ${i} time`).toBe(audioOffset)
      }
      // The CodecDelay shift: the demuxer shifts the Opus timestamps
      // back by the pre-skip (rounded to the stream's 1 ms timebase),
      // our clock does not — the constant offset IS that shift.
      const firstPts = Number(audioPackets[0]!.pts)
      if (firstPts < 0) {
        expect(audioOffset!).toBeGreaterThan(4)
        expect(audioOffset!).toBeLessThan(9)
      }
    })
  }

  it('mkv-avc-opus: the CodecPrivate parses as avcC and the sample opens', () => {
    const bytes = readFixture('mkv-avc-opus.mkv')
    const model = decodeMkv(bytes, 'mkv-avc-opus.mkv')
    const track = model.tracks.find((t) => t.codecId === 'V_MPEG4/ISO/AVC')!
    expect(track.codec.supported).toBe(true)
    expect(track.avcC).toBeDefined()
    // The SPS the avcC carries describes the lavfi source.
    expect(track.avcC!.parsedSps.length).toBeGreaterThan(0)
    expect(track.avcC!.parsedSps[0]!.width).toBe(96)
    expect(track.avcC!.parsedSps[0]!.height).toBe(64)
    // The frame peeks name the picture kinds (B frames from the
    // keyint=10:bframes=2 encode).
    expect(track.samples.some((s) => s.sliceKind === 'I')).toBe(true)
    expect(track.samples.some((s) => s.sliceKind === 'B')).toBe(true)

    // The mp4 model's AVC machinery serves the mkv track unchanged.
    const opened = openAvcSample(model, bytes, 0, track)
    expect(opened.frame.width).toBe(96)
    expect(opened.frame.height).toBe(64)
    expect(opened.steps.length).toBeGreaterThan(100)
  })

  it('mkv-avc-opus: NON-IDR samples open through every decode path (the dropped-track regression)', () => {
    const bytes = readFixture('mkv-avc-opus.mkv')
    const model = decodeMkv(bytes, 'mkv-avc-opus.mkv')
    const track = model.tracks.find((t) => t.codecId === 'V_MPEG4/ISO/AVC')!
    // The first non-IDR sample: opening it must decode its reference
    // chain SILENTLY — a chain call once dropped the track argument,
    // avcTrackOf fell back to `container.videoTrack` (an mp4-only
    // field an MKV model lacks) and threw "no AVC video track to
    // decode samples of". I-frames opened fine (an IDR decodes no
    // chain), which is exactly why only they worked.
    const pFrame = track.samples.findIndex((s) => !s.idr)
    expect(pFrame).toBeGreaterThan(0)

    // 3 (first — the open below CACHES the dependencies, and the
    // closure's walk skips cached entries). The chunked pre-decode
    // path's dependency set: the DEPENDENCIES only, never the target.
    // A deep sample (its ancestry crosses the mid-GOP P frames — an
    // IDR alone would give an empty closure, correctly: an IDR needs
    // nothing).
    const deepSample = track.samples.length - 1
    const closure = avcReferenceClosure(model, bytes, deepSample, track)
    expect(closure.length).toBeGreaterThan(0)
    expect(closure).not.toContain(deepSample)

    // 1. The open path (the sidebar's click).
    const opened = openAvcSample(model, bytes, pFrame, track)
    expect(opened.frame.width).toBe(96)
    expect(opened.frame.height).toBe(64)
    expect(opened.steps.length).toBeGreaterThan(100)

    // 2. The playback path (one display picture, silent).
    const picture = ensureAvcPicture(model, bytes, pFrame, track)
    expect(picture.mbW * 16).toBe(96)
    expect(picture.y.length).toBe(96 * 64)
  })

  it('webm-vp9-opus: the VP9 video chip is decodable and the Opus track decodes', () => {
    const bytes = readFixture('webm-vp9-opus.webm')
    const model = decodeMkv(bytes, 'webm-vp9-opus.webm')
    const vp9 = model.tracks.find((t) => t.codecId === 'V_VP9')!
    expect(vp9.codec.supported).toBe(true)
    expect(vp9.codec.label).toBe('VP9')
    const opus = model.tracks.find((t) => t.codecId === 'A_OPUS')!
    expect(opus.codec.supported).toBe(true)

    // The opus adapter: the CodecPrivate IS an OpusHead; the packets
    // are the track's blocks at their file byte ranges; the decode
    // produces real PCM through the same machinery as a direct .opus.
    const om = mkvOpusModel(model, opus, bytes)
    expect(om.container.head.channels).toBe(1)
    expect(om.container.head.preSkip).toBe(312)
    expect(om.container.audioPackets.length).toBe(opus.samples.length)
    // The TOC estimate: 201 packets × 960 samples − 312 pre-skip ≈ 4.01 s.
    expect(Math.abs(om.container.totalSamples / 48000 - 4.007)).toBeLessThan(0.02)
    const decode = startOpusStreamDecode(om.container)
    const segment = decodeOpusSegment(decode, bytes, om.container, 0, 20)
    expect(segment).not.toBeNull()
    expect(segment!.perPacket.length).toBe(20)
    expect(segment!.pcm.filter((v) => v !== 0).length).toBeGreaterThan(1000)
  })

  it('mkv-two-video: both video tracks carry distinct sample tables', () => {
    const bytes = readFixture('mkv-two-video.mkv')
    const model = decodeMkv(bytes, 'mkv-two-video.mkv')
    const videos = model.tracks.filter((t) => t.trackType === 'video')
    expect(videos.length).toBe(2)
    // Distinct tracks: the tables must not be the same list (a
    // track-shared table would be the classic container bug).
    expect(videos[0]!.samples[0]!.byteStart).not.toBe(videos[1]!.samples[0]!.byteStart)
    expect(videos[0]!.codecId).toBe('V_MPEG4/ISO/AVC')
    expect(videos[1]!.codecId).toBe('V_VP9')
    // The AVC track's avcC parses; the VP9 track carries none.
    expect(videos[0]!.avcC).toBeDefined()
    expect(videos[1]!.avcC).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// The VP8 video scope: keyframes and INTER frames decode byte-exactly
// against the reference decoder's own I420 output through the threaded
// stream state (three reference buffers, persistent probabilities).
// ---------------------------------------------------------------------------

describe('mkv VP8 video (stages A+B: keyframes and inter frames)', () => {
  it('the frame peeks name the picture kinds from the frame tag (a one-byte read)', () => {
    const bytes = readFixture('webm-vp8-opus.webm')
    const model = decodeMkv(bytes, 'webm-vp8-opus.webm')
    const track = model.tracks.find((t) => t.codecId === 'V_VP8')!
    expect(track.codec.supported).toBe(true)
    expect(track.samples.some((s) => s.sliceKind === 'I' && s.idr)).toBe(true)
    expect(track.samples.some((s) => s.sliceKind === 'P' && !s.idr)).toBe(true)
    // The muxer's keyframe bit agrees with the frame tag on this file.
    for (const s of track.samples) expect(s.sync).toBe(s.idr)
  })

  it('every keyframe decodes BYTE-EXACT against the reference I420 dump', () => {
    const bytes = readFixture('webm-vp8-opus.webm')
    const model = decodeMkv(bytes, 'webm-vp8-opus.webm')
    const track = model.tracks.find((t) => t.codecId === 'V_VP8')!
    const oracle = JSON.parse(readFileSync(join(dir, 'webm-vp8-opus.i420.json'), 'utf-8')) as {
      width: number
      height: number
      frameSha256: string[]
    }
    const w = oracle.width
    const h = oracle.height
    let keyframes = 0
    for (const s of track.samples) {
      if (!s.idr) continue
      const { steps, sample } = decodeVp8VideoFrame(bytes, s.byteStart, s.byteStart + s.size)
      expect(steps.length).toBeGreaterThan(100)
      // Tight-packed I420: Y then U then V, from the MB-strided planes.
      const planes = sample.planes
      const i420 = new Uint8Array(w * h + 2 * (w / 2) * (h / 2))
      for (let r = 0; r < h; r++) {
        for (let c = 0; c < w; c++) i420[r * w + c] = planes.y[r * planes.yStride + c]!
      }
      const uvW = w / 2
      const uvH = h / 2
      for (let r = 0; r < uvH; r++) {
        for (let c = 0; c < uvW; c++) i420[w * h + r * uvW + c] = planes.u[r * planes.uvStride + c]!
      }
      for (let r = 0; r < uvH; r++) {
        for (let c = 0; c < uvW; c++) {
          i420[w * h + uvW * uvH + r * uvW + c] = planes.v[r * planes.uvStride + c]!
        }
      }
      // VP8 never reorders frames: the decode-order sample i IS the
      // reference dump's frame i.
      const hash = createHash('sha256').update(i420).digest('hex')
      expect(hash, `keyframe at sample index ${s.index}`).toBe(oracle.frameSha256[s.index])
      keyframes++
    }
    expect(keyframes).toBeGreaterThan(0)
  })

  it('the hidden alt-ref is reference-only: show_frame=0, absent from display order', () => {
    const bytes = readFixture('webm-vp8-altref.webm')
    const model = decodeMkv(bytes, 'webm-vp8-altref.webm')
    const track = model.tracks.find((t) => t.codecId === 'V_VP8')!
    expect(track.samples.length).toBe(21)
    expect(track.samples[1]!.vp8ShowFrame).toBe(false)
    expect(track.samples.filter((s) => s.vp8ShowFrame === false).length).toBe(1)
    // VP8 never reorders, and the player's order is the SHOWN samples.
    expect(track.presentationOrder.length).toBe(20)
    expect(track.presentationOrder).not.toContain(1)
    expect(track.presentationOrder.slice(0, 3)).toEqual([0, 2, 3])
    // Version bits ride the same one-byte peek.
    expect(track.samples[0]!.vp8Version).toBe(0)
  })

  it('every INTER frame decodes byte-exact through the threaded stream state', () => {
    // The three inter fixture classes: the ordinary P-frame stream,
    // the 4-DCT-partition stream (segmentation, persistent probs,
    // tree-prob resets), and the 2-pass alt-ref stream (an invisible
    // show_frame=0 reference whose dependent frames prove it decoded
    // correctly). The oracle is the reference decoder's I420 output;
    // VP8 never reorders, and ffmpeg emits only SHOWN frames, so the
    // shown frames map in order onto the hash list.
    for (const name of [
      'webm-vp8-opus',
      'webm-vp8-parts',
      'webm-vp8-altref',
      'webm-vp8-bilinear',
      'webm-vp8-fullpel',
    ]) {
      const bytes = readFixture(`${name}.webm`)
      const model = decodeMkv(bytes, `${name}.webm`)
      const track = model.tracks.find((t) => t.codecId === 'V_VP8')!
      const oracle = JSON.parse(readFileSync(join(dir, `${name}.i420.json`), 'utf-8')) as {
        width: number
        height: number
        frameSha256: string[]
      }
      const w = oracle.width
      const h = oracle.height
      const frameBytes = w * h + 2 * (w / 2) * (h / 2)
      expect(oracle.frameSha256.length).toBeGreaterThan(0)

      let state
      let shown = 0
      let hidden = 0
      let splitMv = 0
      let goldenUses = 0
      let altRefUses = 0
      const splitConfigs = new Set<number>()
      for (const s of track.samples) {
        const decoded = decodeVp8VideoFrame(bytes, s.byteStart, s.byteStart + s.size, state)
        state = decoded.state
        for (const mb of decoded.sample.mbs) {
          if (mb.interMode === 9) {
            splitMv++
            expect(mb.splitConfig, `${name} sample ${s.index}`).toBeGreaterThanOrEqual(0)
            splitConfigs.add(mb.splitConfig!)
          }
          if (mb.refFrame === 2) goldenUses++
          if (mb.refFrame === 3) altRefUses++
        }
        if (!decoded.sample.header.showFrame) {
          hidden++
          continue
        }
        const planes = decoded.sample.planes
        const i420 = new Uint8Array(frameBytes)
        for (let r = 0; r < h; r++) {
          for (let c = 0; c < w; c++) i420[r * w + c] = planes.y[r * planes.yStride + c]!
        }
        const uvW = w / 2
        const uvH = h / 2
        for (let r = 0; r < uvH; r++) {
          for (let c = 0; c < uvW; c++) i420[w * h + r * uvW + c] = planes.u[r * planes.uvStride + c]!
        }
        for (let r = 0; r < uvH; r++) {
          for (let c = 0; c < uvW; c++) {
            i420[w * h + uvW * uvH + r * uvW + c] = planes.v[r * planes.uvStride + c]!
          }
        }
        const hash = createHash('sha256').update(i420).digest('hex')
        expect(hash, `${name} sample ${s.index} (shown frame ${shown})`).toBe(
          oracle.frameSha256[shown],
        )
        shown++
      }
      expect(shown, name).toBe(oracle.frameSha256.length)
      // The inter machinery actually runs: SPLITMV in every inter
      // fixture, and the alt-ref fixture's invisible frame.
      expect(splitMv, name).toBeGreaterThan(0)
      // Every split shape (16×8, 8×16, 8×8, 4×4) is exercised — the
      // per-subset decode fills and the chroma 2×2 grouping all run.
      expect([...splitConfigs].sort(), name).toEqual([0, 1, 2, 3])
      if (name === 'webm-vp8-opus' || name === 'webm-vp8-altref') {
        expect(goldenUses, name).toBeGreaterThan(0)
        expect(altRefUses, name).toBeGreaterThan(0)
      }
      if (name === 'webm-vp8-bilinear') {
        expect(track.samples.every((s) => s.vp8Version === 1)).toBe(true)
      }
      if (name === 'webm-vp8-fullpel') {
        expect(track.samples.every((s) => s.vp8Version === 3)).toBe(true)
      }
      if (name === 'webm-vp8-altref') {
        expect(hidden).toBe(1)
        expect(altRefUses).toBeGreaterThan(0)
      }
    }
  })

  it('the final RGBA is the PICTURE-size buffer (the macroblock-dims regression)', () => {
    // A first cut re-ran planesToRgba with MACROBLOCK dimensions —
    // the buffer came out mbW×mbH (16× too small in each axis), the
    // final view read straight past it (all black), and the hover's
    // RGBA read undefined ("final RGBA , , "). The iDCT view looked
    // fine because computeVp8PipelineViews got the right dims.
    const bytes = readFixture('webm-vp8-opus.webm')
    const model = decodeMkv(bytes, 'webm-vp8-opus.webm')
    const track = model.tracks.find((t) => t.codecId === 'V_VP8')!
    const { sample } = decodeVp8VideoFrame(
      bytes,
      track.samples[0]!.byteStart,
      track.samples[0]!.byteStart + track.samples[0]!.size,
    )
    expect(sample.pixels.length).toBe(sample.width * sample.height * 4)
    // Populated: the fixture's keyframe is a testsrc2 frame — the
    // buffer carries real color content, not just the alpha channel.
    let nonzero = 0
    for (const v of sample.pixels) if (v !== 0) nonzero++
    expect(nonzero).toBeGreaterThan(sample.pixels.length / 4)
  })
})

// ---------------------------------------------------------------------------
// The FLAC track scope: the CodecPrivate is the metadata blocks; the
// native stream reconstructs ('fLaC' + metadata + frames) and decodes
// BYTE-EXACT against the reference decoder's PCM.
// ---------------------------------------------------------------------------

describe('mkv FLAC audio (stage 3)', () => {
  it('the track chip decodes and the reconstructed stream is a real FLAC', () => {
    const bytes = readFixture('mkv-vp8-flac.mkv')
    const model = decodeMkv(bytes, 'mkv-vp8-flac.mkv')
    const track = model.tracks.find((t) => t.codecId === 'A_FLAC')!
    expect(track.codec.supported).toBe(true)
    expect(track.codec.label).toBe('FLAC')
    const built = mkvFlacModel(model, track, bytes)
    expect(built.model.error).toBeUndefined()
    expect(built.model.container.frames.length).toBe(track.samples.length)
    // The reconstructed stream starts with the native magic.
    expect([...built.bytes.slice(0, 4)]).toEqual([0x66, 0x4c, 0x61, 0x43])
  })

  it('every segment decodes to PCM BYTE-EXACT with the reference decoder', () => {
    const bytes = readFixture('mkv-vp8-flac.mkv')
    const model = decodeMkv(bytes, 'mkv-vp8-flac.mkv')
    const track = model.tracks.find((t) => t.codecId === 'A_FLAC')!
    const built = mkvFlacModel(model, track, bytes)
    const ref = new Uint8Array(readFileSync(join(dir, 'mkv-vp8-flac.pcm')))
    // The segments cover the frame list; concatenate their PCM.
    let pcm = new Uint8Array(0)
    const size = 4
    for (let frame = 0; frame < built.model.container.frames.length; frame += size) {
      const seg = openFlacSegment(built.bytes, built.model, frame, size)
      expect(seg, `segment at frame ${frame}`).not.toBeNull()
      const merged = new Uint8Array(pcm.length + seg!.pcm.length)
      merged.set(pcm)
      merged.set(seg!.pcm, pcm.length)
      pcm = merged
    }
    expect(pcm.length).toBe(ref.length)
    let equal = true
    for (let i = 0; i < pcm.length; i++) {
      if (pcm[i] !== ref[i]) {
        equal = false
        break
      }
    }
    expect(equal, 'the reconstructed FLAC decodes to the reference PCM').toBe(true)
  })

  it('an MKV FLAC track without a CodecPrivate names the error', () => {
    const bytes = readFixture('mkv-vp8-flac.mkv')
    const model = decodeMkv(bytes, 'mkv-vp8-flac.mkv')
    const track = model.tracks.find((t) => t.codecId === 'A_FLAC')!
    expect(() => mkvFlacModel(model, { ...track, codecPrivate: undefined }, bytes)).toThrow(
      /no CodecPrivate/,
    )
  })

  it('MP4: the fLaC sample entry carries dfLa metadata and the PCM matches', () => {
    const bytes = readFixture('mp4-avc-flac.mp4')
    const model = decodeMp4(bytes, 'mp4-avc-flac.mp4')
    const track = model.tracks.find((t) => t.sampleType === 'fLaC')
    expect(track).toBeDefined()
    expect(track!.flacC).toBeDefined()
    expect(track!.flacC!.length).toBeGreaterThan(34)
    const built = flacStreamFromTrack(track!.flacC, track!.samples, bytes, 'mp4-flac')
    expect(built.model.error).toBeUndefined()
    expect(built.model.container.frames.length).toBe(track!.samples.length)
    const ref = new Uint8Array(readFileSync(join(dir, 'mp4-avc-flac.pcm')))
    let pcm = new Uint8Array(0)
    const size = 4
    for (let frame = 0; frame < built.model.container.frames.length; frame += size) {
      const seg = openFlacSegment(built.bytes, built.model, frame, size)
      expect(seg, `segment at frame ${frame}`).not.toBeNull()
      const merged = new Uint8Array(pcm.length + seg!.pcm.length)
      merged.set(pcm)
      merged.set(seg!.pcm, pcm.length)
      pcm = merged
    }
    expect(pcm.length).toBe(ref.length)
    let equal = true
    for (let i = 0; i < pcm.length; i++) {
      if (pcm[i] !== ref[i]) {
        equal = false
        break
      }
    }
    expect(equal, 'the MP4 FLAC reconstruction decodes to the reference PCM').toBe(true)
  })
})

// ---------------------------------------------------------------------------
// Synthetic EBML: the forms real files rarely show.
// ---------------------------------------------------------------------------

/** An EBML vint (ID form — marker kept). The length class comes from
 *  the ID's magnitude; the marker bits are set the way real EBML IDs
 *  carry them. */
function idVint(id: number): number[] {
  const len = id >= 0x10000000 ? 4 : id >= 0x200000 ? 3 : id >= 0x4000 ? 2 : 1
  const marker = [0x80, 0x40, 0x20, 0x10][len - 1]!
  const out = new Array<number>(len).fill(0)
  let x = id
  for (let i = len - 1; i >= 0; i--) {
    out[i] = x & 0xff
    x >>= 8
  }
  out[0] = (out[0]! & (marker - 1)) | marker
  return out
}

/** An EBML vint (size form — marker dropped). */
function sizeVint(v: number, forcedLength = 0): number[] {
  for (let len = forcedLength > 0 ? forcedLength : 1; len <= 8; len++) {
    const capacity = (1 << (7 * len)) - 2
    if (v <= capacity || len === forcedLength) {
      const out = new Array<number>(len).fill(0)
      let x = v
      for (let i = len - 1; i >= 0; i--) {
        out[i] = x & 0xff
        x >>= 8
      }
      out[0]! |= 1 << (8 - len)
      return out
    }
  }
  throw new Error('size too large')
}

function element(id: number, payload: number[]): number[] {
  return [...idVint(id), ...sizeVint(payload.length), ...payload]
}

/** A SimpleBlock: track vint, int16 rel timecode, flags, laced frames. */
function simpleBlock(track: number, relTc: number, flags: number, frameData: number[][]): number[] {
  const out = [...idVint(track), (relTc >> 8) & 0xff, relTc & 0xff, flags]
  if (flags & 0x06) {
    // Laced: the count byte first.
    out.push(frameData.length - 1)
    const laceType = (flags >> 1) & 3
    if (laceType === 1) {
      // Xiph: N−1 one-byte sizes.
      for (let i = 0; i < frameData.length - 1; i++) out.push(frameData[i]!.length)
    } else if (laceType === 2) {
      // Fixed: frames divide the remainder evenly (sizes implicit).
    } else {
      // EBML lacing: the first size as a vint, then deltas (all zero
      // deltas here — equal sizes).
      out.push(...sizeVint(frameData[0]!.length))
      for (let i = 1; i < frameData.length - 1; i++) out.push(...sizeVint(0))
    }
  }
  for (const f of frameData) out.push(...f)
  return out
}

const CLUSTER = 0x1f43b675
const CLUSTER_TIMECODE = 0xe7
const SIMPLE_BLOCK = 0xa3
const SEGMENT = 0x18538067
const INFO = 0x1549a966
const TRACKS = 0x1654ae6b
const TRACK_ENTRY = 0xae
const TRACK_NUMBER = 0xd7
const TRACK_TYPE = 0x83
const TRACK_CODEC_ID = 0x86

function makeFile(segmentPayload: number[], segmentSizeOverride?: number[]): Uint8Array {
  const ebml = element(0x1a45dfa3, [...idVint(0x4282), ...sizeVint(8), ...'matroska'.split('').map((c) => c.charCodeAt(0))])
  const segmentHeader = [...idVint(SEGMENT), ...(segmentSizeOverride ?? sizeVint(segmentPayload.length))]
  return new Uint8Array([...ebml, ...segmentHeader, ...segmentPayload])
}

function makeTracksAndCluster(blocks: number[]): Uint8Array {
  const track = element(TRACK_ENTRY, [
    ...element(TRACK_NUMBER, [0x01]),
    ...element(TRACK_TYPE, [0x01]),
    ...element(TRACK_CODEC_ID, [0x83, 0x56, 0x5f, 0x56, 0x50]), // "V_VP"
  ])
  const tracks = element(TRACKS, track)
  const info = element(INFO, [])
  const cluster = element(CLUSTER, [...element(CLUSTER_TIMECODE, [0x00]), ...blocks])
  return makeFile([...info, ...tracks, ...cluster])
}

describe('mkv synthetic EBML: lacing and exotic forms', () => {
  it('Xiph lacing splits one block into per-frame samples', () => {
    const frames = [
      [1, 2, 3],
      [4, 5],
      [6, 7, 8, 9],
    ]
    // flags: bit1..2 = lacing 1 (Xiph); keyframe bit clear.
    const block = simpleBlock(0x81, 0, 0x02, frames)
    const bytes = makeTracksAndCluster([...element(SIMPLE_BLOCK, block)])
    const model = decodeMkv(bytes, 'laced.mkv')
    const track = model.tracks[0]!
    expect(track.samples.length).toBe(3)
    // The payload starts after header(4)+count(1)+sizes(2) = the
    // frames lie packed in file order.
    const base = track.samples[0]!.byteStart
    expect(track.samples[0]!.size).toBe(3)
    expect(track.samples[1]!.byteStart).toBe(base + 3)
    expect(track.samples[1]!.size).toBe(2)
    expect(track.samples[2]!.byteStart).toBe(base + 5)
    expect(track.samples[2]!.size).toBe(4)
  })

  it('fixed-size lacing divides the payload evenly', () => {
    const frames = [
      [1, 2],
      [3, 4],
      [5, 6],
      [7, 8],
    ]
    // flags: lacing 2 (fixed) = (2 << 1) = 0x04.
    const block = simpleBlock(0x81, 0, 0x04, frames)
    const bytes = makeTracksAndCluster([...element(SIMPLE_BLOCK, block)])
    const model = decodeMkv(bytes, 'fixed.mkv')
    const track = model.tracks[0]!
    expect(track.samples.length).toBe(4)
    for (const s of track.samples) expect(s.size).toBe(2)
    for (let i = 1; i < 4; i++) {
      expect(track.samples[i]!.byteStart).toBe(track.samples[i - 1]!.byteStart + 2)
    }
  })

  it('EBML lacing splits on the vint sizes (zero deltas)', () => {
    const frames = [
      [1, 2, 3],
      [4, 5, 6],
      [7, 8, 9],
    ]
    // flags: lacing 3 (EBML) = (3 << 1) = 0x06.
    const block = simpleBlock(0x81, 0, 0x06, frames)
    const bytes = makeTracksAndCluster([...element(SIMPLE_BLOCK, block)])
    const model = decodeMkv(bytes, 'ebml-laced.mkv')
    const track = model.tracks[0]!
    expect(track.samples.length).toBe(3)
    for (const s of track.samples) expect(s.size).toBe(3)
    for (let i = 1; i < 3; i++) {
      expect(track.samples[i]!.byteStart).toBe(track.samples[i - 1]!.byteStart + 3)
    }
  })

  it('a NEGATIVE relative block timecode reads signed (B frames before the cluster)', () => {
    // rel timecode −5 = 0xfffb.
    const block = simpleBlock(0x81, 0xfffb, 0, [[1, 2, 3]])
    const bytes = makeTracksAndCluster([...element(SIMPLE_BLOCK, block)])
    const model = decodeMkv(bytes, 'neg.mkv')
    expect(model.tracks[0]!.samples[0]!.timeStart).toBe(-5)
  })

  it('an unknown-size Segment (all-ones size vint) parses to the end', () => {
    const frames = [[1, 2, 3]]
    const block = simpleBlock(0x81, 0, 0x80, frames) // keyframe set
    const track = element(TRACK_ENTRY, [
      ...element(TRACK_NUMBER, [0x01]),
      ...element(TRACK_TYPE, [0x01]),
      ...element(TRACK_CODEC_ID, [0x83, 0x56, 0x5f, 0x56, 0x50]),
    ])
    const payload = [
      ...element(INFO, []),
      ...element(TRACKS, track),
      ...element(CLUSTER, [...element(CLUSTER_TIMECODE, [0x00]), ...element(SIMPLE_BLOCK, block)]),
    ]
    // The segment's size vint: the 8-byte UNKNOWN form — first byte
    // 0x01 (the length class), the rest all ones.
    const bytes = makeFile(payload, [0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])
    const model = decodeMkv(bytes, 'unknown.mkv')
    expect(model.tracks.length).toBe(1)
    expect(model.tracks[0]!.samples.length).toBe(1)
    expect(model.tracks[0]!.samples[0]!.sync).toBe(true)
  })

  it('an 8-byte size vint with a REAL value parses (the unknown-size misread regression)', () => {
    const frames = [[1, 2, 3]]
    const block = simpleBlock(0x81, 0, 0, frames)
    const track = element(TRACK_ENTRY, [
      ...element(TRACK_NUMBER, [0x01]),
      ...element(TRACK_TYPE, [0x01]),
      ...element(TRACK_CODEC_ID, [0x83, 0x56, 0x5f, 0x56, 0x50]),
    ])
    const payload = [
      ...element(INFO, []),
      ...element(TRACKS, track),
      ...element(CLUSTER, [...element(CLUSTER_TIMECODE, [0x00]), ...element(SIMPLE_BLOCK, block)]),
    ]
    // Force the segment's size vint to its 8-byte form with the real
    // value — the form an 8-byte vint misread as "unknown" once.
    const bytes = makeFile(payload, sizeVint(payload.length, 8))
    const model = decodeMkv(bytes, 'eight.mkv')
    expect(model.tracks.length).toBe(1)
    expect(model.tracks[0]!.samples.length).toBe(1)
  })

  it('an unknown track number in a block is skipped, not crashed on', () => {
    const block = simpleBlock(0x89, 0, 0, [[1, 2, 3]]) // track 9: absent
    const bytes = makeTracksAndCluster([...element(SIMPLE_BLOCK, block)])
    const model = decodeMkv(bytes, 'ghost.mkv')
    expect(model.tracks.length).toBe(1)
    expect(model.tracks[0]!.samples.length).toBe(0)
  })

  it('mkvOpusModel names a missing or foreign CodecPrivate', () => {
    const bytes = readFixture('webm-vp9-opus.webm')
    const model = decodeMkv(bytes, 'webm-vp9-opus.webm')
    const opus = model.tracks.find((t) => t.codecId === 'A_OPUS')!
    const noPriv = { ...opus, codecPrivate: undefined }
    expect(() => mkvOpusModel(model, noPriv, bytes)).toThrow(/no CodecPrivate/)
    const badPriv = { ...opus, codecPrivate: new Uint8Array(19) }
    expect(() => mkvOpusModel(model, badPriv, bytes)).toThrow(/not an OpusHead/)
  })
})
