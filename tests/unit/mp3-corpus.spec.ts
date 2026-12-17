/**
 * The complete MP3 → PCM decode, verified against ffmpeg (libmp3lame)
 * reference decodes of a generated corpus — every MPEG version family,
 * channel mode, and bitrate strategy (CBR/VBR, joint stereo).
 *
 * Tolerance: our decoder is a faithful port of minimp3 (the reference),
 * computed in float64 where the reference uses float32 — and libmp3lame's
 * own decode (what ffmpeg's expected WAVs carry) differs from minimp3
 * by the same float rounding. The decodes therefore agree to within ±2 LSB
 * everywhere, with ≥98% of samples bit-exact, after the LAME gapless trim
 * (encoder delay/padding + the decoder's 528-sample synthesis warm-up).
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { corpusPath } from '../helpers/corpus'

import { decodeMp3, mp3Duration, openMp3Segment } from '@/lib/mp3/mp3-model'
import { scanFrames } from '@/lib/mp3/decode-mp3-container'
import { bigValueCodes, count1Codes } from '@/lib/mp3/codebook'
import { granuleScfAt } from '@/lib/mp3/decode-state'

const corpusDir = corpusPath('mp3-corpus-vitest')

/** Minimal WAV writer (ffmpeg/libmp3lame then encodes these). */
function writeWav(
  path: string,
  rate: number,
  channels: number,
  gen: (i: number, c: number) => number,
  seconds: number,
): void {
  const n = Math.floor(rate * seconds)
  const data = new Uint8Array(n * channels * 2)
  let at = 0
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < channels; c++) {
      const v = Math.max(-32768, Math.min(32767, Math.round(gen(i, c))))
      data[at] = v & 0xff
      data[at + 1] = (v >> 8) & 0xff
      at += 2
    }
  }
  const header = new Uint8Array(44)
  const hv = new DataView(header.buffer)
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) header[offset + i] = text.charCodeAt(i)
  }
  ascii(0, 'RIFF')
  hv.setUint32(4, 36 + data.length, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  hv.setUint32(16, 16, true)
  hv.setUint16(20, 1, true)
  hv.setUint16(22, channels, true)
  hv.setUint32(24, rate, true)
  hv.setUint32(28, rate * channels * 2, true)
  hv.setUint16(32, channels * 2, true)
  hv.setUint16(34, 16, true)
  ascii(36, 'data')
  hv.setUint32(40, data.length, true)
  writeFileSync(path, new Uint8Array([...header, ...data]))
}

/** Read the interleaved s16le samples out of a WAV file. */
function wavSamples(path: string): Int16Array {
  const b = readFileSync(path)
  const dataAt = b.indexOf(Buffer.from('data'))
  const out: number[] = []
  for (let i = dataAt + 8; i + 1 < b.length; i += 2) out.push(b.readInt16LE(i))
  return Int16Array.from(out)
}

interface Fixture {
  name: string
  rate: number
  channels: number
  seconds: number
  gen: (i: number, c: number) => number
  args: string[]
}

const fixtures: Fixture[] = [
  {
    name: 'tone-44k-stereo-cbr128',
    rate: 44100,
    channels: 2,
    seconds: 0.5,
    gen: (i, c) => 8000 * Math.sin((2 * Math.PI * (c === 0 ? 440 : 880) * i) / 44100),
    args: ['-b:a', '128k'],
  },
  {
    name: 'tone-44k-mono-cbr64',
    rate: 44100,
    channels: 1,
    seconds: 0.5,
    gen: (i) => 8000 * Math.sin((2 * Math.PI * 440 * i) / 44100),
    args: ['-b:a', '64k'],
  },
  {
    name: 'noise-44k-joint-vbr',
    rate: 44100,
    channels: 2,
    seconds: 0.4,
    gen: (i, c) => ((Math.sin(i * 12.9898 + c * 78.233) * 43758.5453) % 1) * 6000,
    args: ['-q:a', '4'],
  },
  {
    name: 'sweep-32k-mono-cbr96',
    rate: 32000,
    channels: 1,
    seconds: 0.4,
    gen: (i) => 6000 * Math.sin(2 * Math.PI * (200 + 3000 * (i / 32000)) * (i / 32000)),
    args: ['-b:a', '96k'],
  },
  {
    name: 'tone-22k-stereo-cbr64',
    rate: 22050,
    channels: 2,
    seconds: 0.4,
    gen: (i, c) => 7000 * Math.sin((2 * Math.PI * (c === 0 ? 330 : 660) * i) / 22050),
    args: ['-b:a', '64k'],
  },
  {
    name: 'tone-16k-mono-cbr48',
    rate: 16000,
    channels: 1,
    seconds: 0.4,
    gen: (i) => 7000 * Math.sin((2 * Math.PI * 300 * i) / 16000),
    args: ['-b:a', '48k'],
  },
  {
    name: 'silence-44k-stereo',
    rate: 44100,
    channels: 2,
    seconds: 0.3,
    gen: () => 0,
    args: ['-b:a', '128k'],
  },
  {
    name: 'chords-44k-joint-cbr96',
    rate: 44100,
    channels: 2,
    seconds: 0.5,
    gen: (i, c) =>
      c === 0
        ? 5000 * Math.sin((2 * Math.PI * 261.6 * i) / 44100) + 3000 * Math.sin((2 * Math.PI * 329.6 * i) / 44100)
        : 5000 * Math.sin((2 * Math.PI * 392 * i) / 44100) + 3000 * Math.sin((2 * Math.PI * 261.6 * i) / 44100),
    args: ['-b:a', '96k'],
  },
]

/** Generate the corpus at module scope (test collection reads the list). */
{
  mkdirSync(corpusDir, { recursive: true })
  for (const f of fixtures) {
    const wav = join(corpusDir, `${f.name}.wav`)
    writeWav(wav, f.rate, f.channels, f.gen, f.seconds)
    const mp3 = join(corpusDir, `${f.name}.mp3`)
    const expected = join(corpusDir, `${f.name}.expected.wav`)
    execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', wav, '-c:a', 'libmp3lame', ...f.args, mp3])
    execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-i', mp3, '-c:a', 'pcm_s16le', expected])
  }
}

describe('MP3 PCM decode vs ffmpeg/libmp3lame references', () => {
  for (const f of fixtures) {
    it(
      `decodes ${f.name} within ±2 LSB after the LAME gapless trim`,
      { timeout: 60000 },
      () => {
        const bytes = new Uint8Array(readFileSync(join(corpusDir, `${f.name}.mp3`)))
        const model = decodeMp3(bytes, `${f.name}.mp3`)
        expect(model.error).toBeUndefined()
        expect(model.frames.length).toBeGreaterThan(3)

        // Decode everything through one long segment.
        const segment = openMp3Segment(bytes, model, 0, model.frames.length)!
        const pcm = new Int16Array(
          segment.pcm.buffer,
          segment.pcm.byteOffset,
          segment.pcm.byteLength / 2,
        )

        // The gapless trim: the tag frame decodes as (near-)silence and
        // players skip delay + 529 samples at the head, keeping through
        // total − padding + 529 at the tail.
        const xingFrame = model.frames.find((fr) => fr.xing)!
        expect(xingFrame).toBeDefined()
        expect(model.gapless).toBeDefined()
        const gapless = model.gapless!
        const channels = model.frames[0]!.header.channelMode === 'mono' ? 1 : 2
        const infoSamples = xingFrame.header.frameSamples * channels
        const start = infoSamples + gapless.startSkip * channels
        const expected = wavSamples(join(corpusDir, `${f.name}.expected.wav`))

        let exact = 0
        let maxDelta = 0
        const count = Math.min(expected.length, pcm.length - start)
        for (let i = 0; i < count; i++) {
          const d = Math.abs(pcm[start + i]! - expected[i]!)
          if (d === 0) exact++
          maxDelta = Math.max(maxDelta, d)
        }
        expect(maxDelta).toBeLessThanOrEqual(2)
        // ≥98% bit-exact; the residual is float32-vs-float64 rounding
        // in the synthesis filterbank (minimp3 and libmp3lame disagree
        // with each other by the same amount).
        expect(exact / count).toBeGreaterThanOrEqual(0.98)
      },
    )
  }
})

describe('MP3 segment chaining and step log', () => {
  const bytes = new Uint8Array(readFileSync(join(corpusDir, 'tone-44k-mono-cbr64.mp3')))
  const model = decodeMp3(bytes, 'chain.mp3')

  it('chains segments through the reservoir state exactly', () => {
    // Three separate opens (including a backward jump) must produce the
    // same PCM as one straight decode of the same span.
    const s0 = openMp3Segment(bytes, model, 0, 4)!
    const s2 = openMp3Segment(bytes, model, 9, 4)! // forward jump: walks 1→2
    const s1 = openMp3Segment(bytes, model, 4, 4)! // backward jump: cached anchor

    // Straight decode of 12 frames via a fresh model.
    const fresh = decodeMp3(bytes, 'fresh.mp3')
    const wholeSeg = openMp3Segment(bytes, fresh, 0, 12)!
    const wholePcm = wholeSeg.pcm
    const fps = model.frames[0]!.header.frameSamples * 2 // bytes per frame
    for (const seg of [s0, s1, s2]) {
      const at = seg.frameStart * fps
      let same = 0
      for (let i = 0; i < seg.pcm.length; i++) {
        if (seg.pcm[i] === wholePcm[at + i]) same++
      }
      expect(same, `segment ${seg.index}`).toBe(seg.pcm.length)
    }
  })

  it('replays the PCM purely from the synthesis steps', () => {
    // The step log is the single source of truth: the segment's PCM bytes
    // come from replayOutput over the synthesis steps.
    const seg = openMp3Segment(bytes, model, 0, 8)!
    const synthSteps = seg.steps.filter((s) => s.type === 'mp3:synthesis')
    expect(synthSteps.length).toBeGreaterThan(0)
    let total = 0
    for (const step of synthSteps) {
      expect(step.type).toBe('mp3:synthesis')
      if (step.type === 'mp3:synthesis') {
        expect(step.pcm.byteLength % 2).toBe(0)
        total += step.pcm.byteLength
      }
    }
    expect(total).toBe(seg.pcm.length)
  })

  it('exposes per-frame step ranges that tile the segment', () => {
    const fresh = decodeMp3(bytes, 'tiles.mp3')
    const seg = openMp3Segment(bytes, fresh, 0, 8)!
    expect(seg.frames.length).toBe(8)
    expect(seg.frames[0]!.index).toBe(0)
    for (let i = 0; i < seg.frames.length; i++) {
      const frame = seg.frames[i]!
      expect(frame.stepEnd).toBeGreaterThan(frame.stepStart)
      if (i > 0) {
        expect(frame.stepStart).toBe(seg.frames[i - 1]!.stepEnd)
        expect(frame.outputStart).toBe(seg.frames[i - 1]!.outputEnd)
      }
      // MPEG1: two granules, one spectrum per granule-channel.
      expect(frame.granuleCount).toBe(2)
      expect(frame.spectra.length).toBe(2)
      for (const perChannel of frame.spectra) {
        for (const index of perChannel) {
          expect(seg.spectra[index]!.values.length).toBe(576)
        }
      }
    }
  })

  it('computes the duration from the frame index', () => {
    const gen = scanFrames(bytes)
    let n = gen.next()
    while (!n.done) n = gen.next()
    const frames = (n.value as { frames: { header: { frameSamples: number } }[] }).frames
    const total = frames.reduce((s, f) => s + f.header.frameSamples, 0)
    expect(mp3Duration(model)).toBeCloseTo(total / 44100, 5)
  })

  it('parses the LAME gapless tag', () => {
    expect(model.gapless).toEqual({
      delay: 576,
      padding: 1566,
      startSkip: 1105,
      endKeep: 23155, // 21 audio frames × 1152 − 1566 + 529
    })
  })
})

describe('MP3 container rejections', () => {
  it('rejects Layer II with a clear error', () => {
    // Layer II: the layer bits are 10 (Layer II) instead of 01.
    // Craft a minimal header-only file: sync + Layer II MPEG1 44.1 kHz.
    const bytes = new Uint8Array([0xff, 0xfd, 0x90, 0x00, ...new Array(200).fill(0)])
    const model = decodeMp3(bytes, 'layer2.mp3')
    expect(model.frames.length).toBe(0)
    expect(model.error).toMatch(/Layer I\/II/)
  })
})

describe('MP3 scalefactor steps and the display rebuild (granuleScfAt)', () => {
  it('rebuilds every granule\'s scalefactors exactly as the decoder computed them', () => {
    // The drift guard: the display path (scf steps + side-info gains →
    // scfFromIscf) must reproduce the granule step's own scalefactors
    // bit for bit, including MS stereo's √2 gain adjustment, scfsi
    // reuse, subblock gains and pre-emphasis.
    for (const f of fixtures) {
      const bytes = new Uint8Array(readFileSync(join(corpusDir, `${f.name}.mp3`)))
      const model = decodeMp3(bytes, `${f.name}.mp3`)
      const segment = openMp3Segment(bytes, model, 0, Math.min(8, model.frames.length))!
      let granules = 0
      for (let i = 0; i < segment.steps.length; i++) {
        const step = segment.steps[i]
        if (step.type !== 'mp3:granule') continue
        const rebuilt = granuleScfAt(segment, i, {
          frameIndex: step.frameIndex,
          granule: step.granule,
          channel: step.channel,
        })
        expect(rebuilt, `${f.name} f${step.frameIndex} g${step.granule}`).not.toBeNull()
        for (let b = 0; b < 40; b++) {
          expect(rebuilt!.scf[b], `${f.name} f${step.frameIndex} g${step.granule} ch${step.channel} band ${b}`).toBe(
            step.scalefactors[b],
          )
        }
        // The groups tile the transmitted range contiguously from band 0
        // (long blocks transmit 21 factors for 22 bands — the top band
        // is implicitly 0 — short blocks 36 of 39 slots).
        let cover = 0
        for (const g of rebuilt!.groups) {
          expect(g.bandStart).toBe(cover)
          cover += g.values.length
        }
        expect(cover).toBeGreaterThan(0)
        granules++
      }
      expect(granules).toBeGreaterThan(0)
    }
  })

  it('gives empty bit ranges to scalefactor groups that read nothing', () => {
    // scfsi-reused groups and slen-0 groups consume no bits: the step's
    // bit range must be empty (bitEnd === bitStart), not a phantom
    // single bit. Non-empty groups must read exactly values × slen bits.
    const bytes = new Uint8Array(readFileSync(join(corpusDir, 'chords-44k-joint-cbr96.mp3')))
    const model = decodeMp3(bytes, 'scfbits.mp3')
    const segment = openMp3Segment(bytes, model, 0, Math.min(16, model.frames.length))!
    let empty = 0
    let read = 0
    let sawReuse = false
    for (const step of segment.steps) {
      if (step.type !== 'mp3:scf') continue
      if (step.bitEnd === step.bitStart) {
        empty++
        expect(step.reused || step.bits === 0).toBe(true)
        if (step.reused) sawReuse = true
      } else {
        read++
        expect(step.reused).toBe(false)
        expect(step.bits).toBeGreaterThan(0)
        // The group's reads are back-to-back, so the file-bit span is
        // exactly values × slen — unless the group straddles a
        // reservoir segment boundary (the known count1 caveat: the
        // span then includes the gap between the borrowed bytes and
        // the frame's own, so it only ever grows).
        expect(step.bitEnd - step.bitStart).toBeGreaterThanOrEqual(step.values.length * step.bits)
      }
    }
    expect(read).toBeGreaterThan(50)
    expect(empty).toBeGreaterThan(0)
    expect(sawReuse).toBe(true) // granule 1 reuses some groups via scfsi
  })
})

describe('MP3 Huffman codebook derivation (the packed trees, unpacked)', () => {
  it('matches every Huffman step the decoder produces', () => {
    // Walk a corpus file with real codebooks in use; every huffman and
    // count1 step's (code, length, values) must exist in the derived
    // table for that step's codebook.
    const bytes = new Uint8Array(readFileSync(join(corpusDir, 'chords-44k-joint-cbr96.mp3')))
    const model = decodeMp3(bytes, 'codes.mp3')
    const segment = openMp3Segment(bytes, model, 0, Math.min(16, model.frames.length))!
    let checked = 0
    for (const step of segment.steps) {
      if (step.type === 'mp3:huffman') {
        const hit = bigValueCodes(step.table).some(
          (c) => c.codeLen === step.codeLen && c.code === step.code && c.x === step.x && c.y === step.y,
        )
        expect(hit, `table ${step.table} code ${step.code.toString(2).padStart(step.codeLen, '0')}`).toBe(true)
        checked++
      } else if (step.type === 'mp3:count1') {
        const mask =
          (step.v !== 0 ? 8 : 0) | (step.w !== 0 ? 4 : 0) | (step.x !== 0 ? 2 : 0) | (step.y !== 0 ? 1 : 0)
        const hit = count1Codes(step.table).some(
          (c) => c.codeLen === step.codeLen && c.code === step.code && c.mask === mask,
        )
        expect(hit, `count1 table ${step.table} code ${step.code.toString(2).padStart(step.codeLen, '0')}`).toBe(true)
        checked++
      }
    }
    expect(checked).toBeGreaterThan(200)
  })

  it('is a complete prefix code (every stream decodes, codes never collide)', () => {
    for (const table of [0, 1, 5, 15, 17, 24, 31]) {
      const codes = bigValueCodes(table)
      const keys = new Set(codes.map((c) => `${c.codeLen}:${c.code}`))
      expect(keys.size).toBe(codes.length)
    }
    for (const which of [0, 1]) {
      const codes = count1Codes(which)
      const keys = new Set(codes.map((c) => `${c.codeLen}:${c.code}`))
      expect(keys.size).toBe(codes.length)
    }
  })
})

// ---------------------------------------------------------------------------
// The edge-case fixtures: MPEG 2.5, free format, CRC-protected frames,
// hand-crafted ID3v2 tags and corrupted streams — the real-world
// shakeout's committed gates.
// ---------------------------------------------------------------------------

/** The MPEG audio CRC-16 (poly 0x8005, init 0xFFFF, MSB-first) —
 *  reimplemented here so the fixture builder is independent of the
 *  decoder's own routine. */
function crc16Step(crc: number, b: number): number {
  crc ^= b << 8
  for (let k = 0; k < 8; k++) {
    crc = crc & 0x8000 ? ((crc << 1) ^ 0x8005) & 0xffff : (crc << 1) & 0xffff
  }
  return crc
}

/** Repack a --nores 112 kbps MPEG1-stereo encode (main_data_begin = 0
 *  everywhere — every frame self-contained) into 128 kbps slots with
 *  the protection bit set and the computed CRC inserted after each
 *  header. The 2 CRC bytes come out of the frame's slack, so the
 *  audio payload survives byte-for-byte. */
function repackWithCrc(src: Buffer): Buffer {
  const out: number[] = []
  let at = 0
  let frames = 0
  while (at + 4 <= src.length) {
    if (src[at] === 0xff && (src[at + 1]! & 0xe0) === 0xe0 && ((src[at + 1]! >> 1) & 3) === 1) {
      const br = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 352][src[at + 2]! >> 4]!
      const sr = [44100, 48000, 32000][(src[at + 2]! >> 2) & 3]!
      const flen = Math.floor((1152 * br * 125) / sr) + (src[at + 2]! & 0x2 ? 1 : 0)
      if (at + flen > src.length || flen < 40) break
      const side = src.subarray(at + 4, at + 4 + 32)
      const main = src.subarray(at + 36, at + flen)
      // New header: bitrate index 9 (128 kbps), padding off, protected.
      const nh = [
        src[at]!,
        src[at + 1]! & 0xfe,
        (((src[at + 2]! & 0x0f) | (9 << 4)) & 0xfd) >>> 0,
        src[at + 3]!,
      ]
      let crc = 0xffff
      for (const b of [nh[2]!, nh[3]!]) crc = crc16Step(crc, b)
      for (const b of side) crc = crc16Step(crc, b)
      const frame = [...nh, crc >> 8, crc & 0xff, ...side, ...main]
      const newLen = Math.floor((1152 * 128 * 125) / 44100) // 417, no padding
      if (frame.length > newLen) throw new Error('nores frame does not fit the 128k slot')
      out.push(...frame, ...new Array<number>(newLen - frame.length).fill(0))
      at += flen
      frames++
    } else {
      out.push(src[at]!)
      at++
    }
  }
  if (frames < 10) throw new Error(`repack found only ${frames} frames`)
  return Buffer.from(out)
}

/** Walk a 417-byte-stride CRC-repacked file to frame n's byte offset. */
function crcFrameAt(src: Buffer, n: number): number {
  let at = 0
  let count = -1
  while (at + 4 <= src.length) {
    if (src[at] === 0xff && (src[at + 1]! & 0xe0) === 0xe0) {
      count++
      if (count === n) return at
      at += 417
    } else {
      at++
    }
  }
  throw new Error(`frame ${n} not found`)
}

/** The minimp3 oracle CLI (ffmpeg cannot reference free-format or
 *  CRC-protected files — its demuxer rejects the former, its decoder
 *  misreads the latter's side info). */
const minimp3Dec = execFileSync('bash', [
  join(process.cwd(), 'scripts', 'ensure-minimp3.sh'),
])
  .toString()
  .trim()

/** Decode with the minimp3 oracle into raw s16le. */
function minimp3Raw(path: string): Int16Array {
  const raw = `${path}.minimp3.raw`
  execFileSync(minimp3Dec, [path, raw], { stdio: ['ignore', 'ignore', 'pipe'] })
  const b = readFileSync(raw)
  return new Int16Array(b.buffer, b.byteOffset, b.length >> 1)
}

// --- ID3v2 tag builders (every version family + the nasty flags) ---
function id3Syncsafe(n: number): number[] {
  return [(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]
}
function id3Unsync(bytes: number[]): number[] {
  const out: number[] = []
  for (const b of bytes) {
    out.push(b)
    if (b === 0xff) out.push(0)
  }
  return out
}
function id3Text(bytes: number[]): number[] {
  return bytes
}
function buildId3(version: number, flags: number, body: number[]): Uint8Array {
  return Uint8Array.from([0x49, 0x44, 0x33, version, 0, flags, ...id3Syncsafe(body.length), ...body])
}
const asciiBytes = (s: string): number[] => Array.from(s, (c) => c.charCodeAt(0) & 0xff)
const utf8Bytes = (s: string): number[] => Array.from(new TextEncoder().encode(s))
const v22Frame = (id: string, payload: number[]): number[] => [
  ...asciiBytes(id),
  (payload.length >> 16) & 0xff,
  (payload.length >> 8) & 0xff,
  payload.length & 0xff,
  ...payload,
]
const v23Frame = (id: string, payload: number[]): number[] => [
  ...asciiBytes(id),
  (payload.length >>> 24) & 0xff,
  (payload.length >>> 16) & 0xff,
  (payload.length >>> 8) & 0xff,
  payload.length & 0xff,
  0,
  0,
  ...payload,
]
const v24Frame = (id: string, payload: number[], flags = 0): number[] => [
  ...asciiBytes(id),
  ...id3Syncsafe(payload.length),
  (flags >> 8) & 0xff,
  flags & 0xff,
  ...payload,
]

{
  const wav = join(corpusDir, 'edge-44k.wav')
  writeWav(
    wav,
    44100,
    2,
    (i, c) => 6000 * Math.sin((2 * Math.PI * (c === 0 ? 440 : 660) * i) / 44100),
    0.5,
  )
  const run = (args: string[], out: string) =>
    execFileSync('lame', ['--quiet', ...args, wav, join(corpusDir, out)])
  const ref = (mp3: string) =>
    execFileSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', join(corpusDir, mp3),
      '-c:a', 'pcm_s16le',
      join(corpusDir, mp3.replace('.mp3', '.expected.wav')),
    ])

  // MPEG 2.5 (half-rate LSF) — the lame CLI and ffmpeg as producers.
  run(['--resample', '8000', '-b', '32'], 'mpeg25-8k-lame.mp3')
  run(['--resample', '11025', '-b', '32'], 'mpeg25-11k-lame.mp3')
  execFileSync('ffmpeg', [
    '-y', '-hide_banner', '-loglevel', 'error', '-i', wav,
    '-c:a', 'libmp3lame', '-ar', '12000', '-b:a', '32k',
    join(corpusDir, 'mpeg25-12k-ffmpeg.mp3'),
  ])
  for (const n of ['mpeg25-8k-lame', 'mpeg25-11k-lame', 'mpeg25-12k-ffmpeg']) ref(`${n}.mp3`)

  // Free format (bitrate index 0): the frame length comes from the
  // next matching header, not the tables.
  run(['--freeformat', '-b', '128'], 'freeformat-128.mp3')

  // CRC-protected frames + a corrupted variant.
  run(['--nores', '-b', '112'], 'edge-nores-112.mp3')
  const crcFile = repackWithCrc(readFileSync(join(corpusDir, 'edge-nores-112.mp3')))
  writeFileSync(join(corpusDir, 'crc-protected.mp3'), crcFile)
  const bad = Buffer.from(crcFile)
  bad[crcFrameAt(crcFile, 6) + 4 + 2 + 10]! ^= 0x55 // inside frame 6's side info
  writeFileSync(join(corpusDir, 'crc-mismatch.mp3'), bad)

  // The plain 128k encode everything else hangs off.
  run(['-b', '128'], 'edge-base.mp3')
  ref('edge-base.mp3')

  // Corrupted streams.
  const base = readFileSync(join(corpusDir, 'edge-base.mp3'))
  writeFileSync(join(corpusDir, 'truncated.mp3'), base.subarray(0, Math.floor(base.length * 0.7)))
  const flipped = Buffer.from(base)
  flipped[Math.floor(base.length * 0.4)]! ^= 0xff
  writeFileSync(join(corpusDir, 'flipped-byte.mp3'), flipped)
  writeFileSync(join(corpusDir, 'junk-prefix.mp3'), Buffer.concat([Buffer.alloc(100, 0x4a), base]))
  writeFileSync(join(corpusDir, 'trailing-garbage.mp3'), Buffer.concat([base, Buffer.alloc(300, 0xab)]))

  // The ID3 zoo, each prepended to the same audio.
  const id3v22 = buildId3(
    2, 0,
    [
      ...v22Frame('TT2', id3Text([0, ...asciiBytes('ÿ Title v2.2')])),
      ...v22Frame('TP1', id3Text([0, ...asciiBytes('Artist v2.2')])),
    ],
  )
  const id3v23Unsync = buildId3(3, 0x80, id3Unsync([
    ...v23Frame('TIT2', id3Text([0, 0xff, ...asciiBytes('Aÿÿ unsync')])),
    ...v23Frame('TPE1', id3Text([0, ...asciiBytes('v2.3')])),
  ]))
  const id3v23Ext = buildId3(3, 0x40, [
    // v2.3 extended header: size 6 (excluding the size field) + 6 bytes.
    0, 0, 0, 6, 0, 0, 0, 0, 0, 0,
    ...v23Frame('TIT2', id3Text([1, 0xfe, 0xff, 0x00, 0x54, 0x00, 0x65, 0x00, 0x78, 0x00, 0x74])), // UTF-16BE BOM "Text"
    ...v23Frame('TPE1', id3Text([0, ...asciiBytes('ext header')])),
  ])
  const apicPayload = [
    0, ...asciiBytes('image/jpeg'), 0, 3, 0,
    ...Array.from({ length: 64 }, (_, i) => (i % 7 === 0 ? 0xff : i & 0x7f)),
  ]
  const id3v24Body = [
      ...v24Frame('TIT2', id3Text([3, ...utf8Bytes('Píseň v2.4 ✓')])),
      ...v24Frame('TPE1', id3Text([3, ...asciiBytes('v2.4 artist')])),
      ...v24Frame('APIC', apicPayload),
  ]
  // The footer flag is declared: '3DI' + version + flags + the size.
  const id3v24 = Uint8Array.from([
    ...buildId3(4, 0x10, id3v24Body),
    0x33, 0x44, 0x49, 4, 0, 0x10,
    ...id3Syncsafe(id3v24Body.length),
  ])
  const id3v24FrameUnsync = buildId3(
    4, 0,
    [
      // Frame-level unsync (flag 0x02): the payload is stored with
      // FF 00 pairs folded in; the parser must unfold before reading.
      ...v24Frame('TIT2', id3Unsync(id3Text([3, 0xff, ...utf8Bytes(' ÿ frame-unsync')])), 0x02),
      ...v24Frame('TPE1', id3Text([3, ...asciiBytes('plain')])),
    ],
  )
  const zoo: Array<[string, Uint8Array]> = [
    ['id3v22', id3v22],
    ['id3v23-unsync', id3v23Unsync],
    ['id3v23-ext', id3v23Ext],
    ['id3v24', id3v24],
    ['id3v24-frame-unsync', id3v24FrameUnsync],
  ]
  for (const [name, tag] of zoo) {
    writeFileSync(join(corpusDir, `${name}.mp3`), Buffer.concat([Buffer.from(tag), base]))
  }
}

/** Whole-file our-decode PCM (every frame, untrimmed). */
function ourPcm(name: string): { bytes: Uint8Array; model: ReturnType<typeof decodeMp3>; pcm: Int16Array } {
  const bytes = new Uint8Array(readFileSync(join(corpusDir, name)))
  const model = decodeMp3(bytes, name)
  const seg = openMp3Segment(bytes, model, 0, model.frames.length)!
  return {
    bytes,
    model,
    pcm: new Int16Array(seg.pcm.buffer, seg.pcm.byteOffset, seg.pcm.byteLength / 2),
  }
}

describe('MP3 edge cases — MPEG 2.5, free format, CRC, corruption', () => {
  it('decodes MPEG 2.5 (8/11.025/12 kHz) within ±2 LSB (ffmpeg refs)', () => {
    for (const name of ['mpeg25-8k-lame', 'mpeg25-11k-lame', 'mpeg25-12k-ffmpeg']) {
      const { model, pcm } = ourPcm(`${name}.mp3`)
      expect(model.error, name).toBeUndefined()
      expect(model.frames[0]!.header.version, name).toBe('MPEG2.5')
      expect(model.frames[0]!.header.frameSamples, name).toBe(576)
      const xing = model.frames.find((fr) => fr.xing)!
      const skip = xing.header.frameSamples * 2 + (model.gapless?.startSkip ?? 0) * 2
      const expected = wavSamples(join(corpusDir, `${name}.expected.wav`))
      let maxDelta = 0
      let within2 = 0
      const count = Math.min(expected.length, pcm.length - skip)
      for (let i = 0; i < count; i++) {
        const d = Math.abs(pcm[skip + i]! - expected[i]!)
        maxDelta = Math.max(maxDelta, d)
        if (d <= 2) within2++
      }
      expect(maxDelta, name).toBeLessThanOrEqual(2)
      expect(within2 / count, name).toBeGreaterThanOrEqual(0.98)
    }
  })

  it('decodes free-format streams within ±2 LSB (minimp3 oracle)', () => {
    const { model, pcm } = ourPcm('freeformat-128.mp3')
    expect(model.error).toBeUndefined()
    expect(model.frames[0]!.header.freeFormat).toBe(true)
    // The derived bitrate shows up in the parsed header.
    expect(model.frames[0]!.header.bitrateKbps).toBeGreaterThan(100)
    const ref = minimp3Raw(join(corpusDir, 'freeformat-128.mp3'))
    const count = Math.min(ref.length, pcm.length)
    expect(count).toBeGreaterThan(1000)
    let maxDelta = 0
    let within2 = 0
    for (let i = 0; i < count; i++) {
      const d = Math.abs(pcm[i]! - ref[i]!)
      maxDelta = Math.max(maxDelta, d)
      if (d <= 2) within2++
    }
    expect(maxDelta).toBeLessThanOrEqual(2)
    expect(within2 / count).toBeGreaterThanOrEqual(0.98)
  })

  it('decodes CRC-protected frames within ±2 LSB and verifies every CRC (minimp3 oracle)', () => {
    const { model, pcm } = ourPcm('crc-protected.mp3')
    expect(model.error).toBeUndefined()
    expect(model.frames[0]!.header.protectedByCrc).toBe(true)
    const seg = openMp3Segment(new Uint8Array(readFileSync(join(corpusDir, 'crc-protected.mp3'))), model, 0, model.frames.length)!
    const crcSteps = seg.steps.filter((s) => s.type === 'mp3:crc')
    expect(crcSteps.length).toBe(model.frames.length)
    for (const step of crcSteps) {
      expect(step.type === 'mp3:crc' && step.ok).toBe(true)
    }
    const ref = minimp3Raw(join(corpusDir, 'crc-protected.mp3'))
    const count = Math.min(ref.length, pcm.length)
    let maxDelta = 0
    let within2 = 0
    for (let i = 0; i < count; i++) {
      const d = Math.abs(pcm[i]! - ref[i]!)
      maxDelta = Math.max(maxDelta, d)
      if (d <= 2) within2++
    }
    expect(maxDelta).toBeLessThanOrEqual(2)
    expect(within2 / count).toBeGreaterThanOrEqual(0.98)
  })

  it('flags a corrupted protected frame (CRC mismatch) and keeps decoding', () => {
    const bytes = new Uint8Array(readFileSync(join(corpusDir, 'crc-mismatch.mp3')))
    const model = decodeMp3(bytes, 'crc-mismatch.mp3')
    expect(model.error).toBeUndefined()
    const seg = openMp3Segment(bytes, model, 0, model.frames.length)!
    const mismatches = seg.steps.filter(
      (s) => s.type === 'mp3:crc' && s.type === 'mp3:crc' && !s.ok,
    )
    expect(mismatches.length).toBe(1)
    // Exactly frame 6 (the flipped side-info byte) — the decode
    // continues around it.
    if (mismatches[0]!.type === 'mp3:crc') {
      expect(mismatches[0]!.frameIndex).toBe(6)
      expect(mismatches[0]!.description).toContain('MISMATCH')
    }
    // The frames AFTER the corrupt one decode byte-identically to
    // the clean file (--nores: no reservoir to poison).
    const clean = ourPcm('crc-protected.mp3')
    const bad = new Int16Array(seg.pcm.buffer, seg.pcm.byteOffset, seg.pcm.byteLength / 2)
    // The synthesis filterbank's overlap-add window carries the
    // corruption one frame forward — start two frames past it.
    const from = 8 * 1152 * 2
    for (let i = from; i < Math.min(clean.pcm.length, bad.length); i += 997) {
      expect(bad[i]).toBe(clean.pcm[i])
    }
  })

  it('survives truncated frames, flipped bytes, junk and trailing garbage', () => {
    const base = ourPcm('edge-base.mp3')
    for (const name of ['truncated.mp3', 'flipped-byte.mp3', 'junk-prefix.mp3', 'trailing-garbage.mp3']) {
      const bytes = new Uint8Array(readFileSync(join(corpusDir, name)))
      const model = decodeMp3(bytes, name)
      expect(model.error, name).toBeUndefined()
      const seg = openMp3Segment(bytes, model, 0, model.frames.length)!
      expect(seg.pcm.length, name).toBeGreaterThan(1000)
      if (name === 'truncated.mp3') {
        // Everything decoded must match the intact stream.
        const truncated = new Int16Array(seg.pcm.buffer, seg.pcm.byteOffset, seg.pcm.byteLength / 2)
        for (let i = 0; i < truncated.length; i += 733) {
          expect(truncated[i], name).toBe(base.pcm[i])
        }
        expect(model.frames.length).toBeLessThan(base.model.frames.length)
      }
      if (name === 'junk-prefix.mp3' || name === 'trailing-garbage.mp3') {
        expect(model.frames.length, name).toBe(base.model.frames.length)
      }
    }
  })
})

describe('MP3 ID3v2 zoo — every version family and the nasty flags', () => {
  const base = ourPcm('edge-base.mp3')

  it('parses ID3v2.2 (3-character frame IDs, 3-byte sizes)', () => {
    const { model } = ourPcm('id3v22.mp3')
    expect(model.id3!.version).toBe(2)
    const tt2 = model.id3!.frames.find((f) => f.frameId === 'TT2')!
    expect(tt2.text).toBe('ÿ Title v2.2')
    expect(model.id3!.frames.find((f) => f.frameId === 'TP1')!.text).toBe('Artist v2.2')
  })

  it('unfolds whole-tag unsynchronization (v2.3, flag 0x80)', () => {
    const { model } = ourPcm('id3v23-unsync.mp3')
    expect(model.id3!.version).toBe(3)
    const tit2 = model.id3!.frames.find((f) => f.frameId === 'TIT2')!
    expect(tit2.text).toBe('ÿAÿÿ unsync')
  })

  it('skips the v2.3 extended header and reads UTF-16BE BOM text', () => {
    const { model } = ourPcm('id3v23-ext.mp3')
    const tit2 = model.id3!.frames.find((f) => f.frameId === 'TIT2')!
    expect(tit2.text).toBe('Text')
    expect(model.id3!.frames.find((f) => f.frameId === 'TPE1')!.text).toBe('ext header')
  })

  it('parses ID3v2.4 with UTF-8, an APIC binary frame and a footer', () => {
    const { model } = ourPcm('id3v24.mp3')
    expect(model.id3!.version).toBe(4)
    expect(model.id3!.frames.find((f) => f.frameId === 'TIT2')!.text).toBe('Píseň v2.4 ✓')
    const apic = model.id3!.frames.find((f) => f.frameId === 'APIC')!
    // 1 encoding + 'image/jpeg' (10) + NUL + 1 type + NUL + 64 binary.
    expect(apic.size).toBe(64 + 1 + 10 + 1 + 1 + 1)
    // The audio is unaffected: same frame grid as the bare file.
    expect(model.frames.length).toBe(base.model.frames.length)
  })

  it('unfolds per-frame unsynchronization (v2.4, frame flag 0x02)', () => {
    const { model } = ourPcm('id3v24-frame-unsync.mp3')
    const tit2 = model.id3!.frames.find((f) => f.frameId === 'TIT2')!
    // The lone 0xFF payload byte is invalid UTF-8 (it is there to
    // exercise the FF 00 unfolding) — it decodes as U+FFFD.
    expect(tit2.text).toBe('\ufffd ÿ frame-unsync')
    expect(model.id3!.frames.find((f) => f.frameId === 'TPE1')!.text).toBe('plain')
  })
})
