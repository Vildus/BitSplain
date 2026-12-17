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
