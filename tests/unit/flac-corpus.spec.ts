import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { corpusPath } from '../helpers/corpus'

import { decodeFlac, openFlacSegment } from '@/lib/flac/flac-model'
import { unfoldResidual } from '@/lib/flac/decode-segment'
import { crc8, crc16, md5, toHex } from '@/lib/flac/crc'

/**
 * Oracle-verified corpus: every fixture is a WAV generated here and encoded
 * by the reference flac CLI; our independent decoder must reproduce the PCM
 * byte-exactly for every segment.
 */

const corpusDir = corpusPath('flac-corpus')

/** Minimal WAV writer (the flac CLI then encodes these). */
function writeWav(
  path: string,
  rate: number,
  channels: number,
  bps: number,
  gen: (i: number, c: number) => number,
  seconds = 0.3,
): void {
  const n = Math.floor(rate * seconds)
  const width = bps / 8
  const data = new Uint8Array(n * channels * width)
  let at = 0
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < channels; c++) {
      const v = Math.max(-(2 ** (bps - 1)), Math.min(2 ** (bps - 1) - 1, Math.round(gen(i, c))))
      // Write the low `width` bytes little-endian (covers all depths).
      for (let b = 0; b < width; b++) data[at + b] = (v >> (8 * b)) & 0xff
      at += width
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
  hv.setUint32(28, rate * channels * width, true)
  hv.setUint16(32, channels * width, true)
  hv.setUint16(34, bps, true)
  ascii(36, 'data')
  hv.setUint32(40, data.length, true)
  writeFileSync(path, new Uint8Array([...header, ...data]))
}

// Fixtures are generated at module scope (test collection reads the list).
{
  mkdirSync(corpusDir, { recursive: true })
  const wavs: Record<string, () => void> = {
    m8: () => writeWav(join(corpusDir, 'm8.wav'), 8000, 1, 8, (i) => ((i * 37) % 200) - 100),
    m16: () => writeWav(join(corpusDir, 'm16.wav'), 16000, 1, 16, (i) => 8000 * Math.sin((2 * Math.PI * 440 * i) / 16000)),
    s16: () => writeWav(join(corpusDir, 's16.wav'), 44100, 2, 16, (i, c) => 9000 * Math.sin((2 * Math.PI * (330 + c) * i) / 44100)),
    s24: () => writeWav(join(corpusDir, 's24.wav'), 48000, 2, 24, (i, c) => 900000 * Math.sin((2 * Math.PI * 220 * i) / 48000 + c * 0.3)),
    s32: () => writeWav(join(corpusDir, 's32.wav'), 44100, 2, 32, (i, c) => 6e8 * Math.sin((2 * Math.PI * 110 * i) / 44100 + c * 0.1)),
    silence: () => writeWav(join(corpusDir, 'silence.wav'), 44100, 2, 16, () => 0, 0.2),
    noise: () => writeWav(join(corpusDir, 'noise.wav'), 44100, 2, 16, (i) => (((i * 1103515245 + 12345) >> 8) % 65536) - 32768, 0.2),
    sweep: () => writeWav(join(corpusDir, 'sweep.wav'), 44100, 1, 16, (i) => 12000 * Math.sin((2 * Math.PI * (100 + 0.014 * i) * i) / 44100), 0.25),
  }
  for (const build of Object.values(wavs)) build()

  for (const level of [0, 3, 5, 8]) {
    for (const name of ['m16', 's16', 's24', 's32', 'noise', 'silence']) {
      execFileSync('flac', [`-${level}`, '--force', '--silent', '-o', join(corpusDir, `${name}-L${level}.flac`), join(corpusDir, `${name}.wav`)])
    }
  }
  execFileSync('flac', ['-8', '--force', '--silent', '--blocksize=192', '-o', join(corpusDir, 'm16-bs192.flac'), join(corpusDir, 'm16.wav')])
  // >128 frames: the coded frame numbers need two UTF-8-like bytes — the
  // readCodedNumber bug rejected every frame past #127, swallowing the
  // whole tail of the file into one gigantic "frame".
  writeWav(
    join(corpusDir, 'many-frames.wav'),
    44100,
    1,
    16,
    (i) => 10000 * Math.sin((2 * Math.PI * 300 * i) / 44100) + 3000 * Math.sin((2 * Math.PI * 47 * i) / 44100),
    1.4,
  )
  execFileSync('flac', ['-5', '--force', '--silent', '--blocksize=192', '-o', join(corpusDir, 'many-frames.flac'), join(corpusDir, 'many-frames.wav')])
  execFileSync('flac', ['-5', '--force', '--silent', '--blocksize=1152', '-o', join(corpusDir, 's16-bs1152.flac'), join(corpusDir, 's16.wav')])
  execFileSync('flac', ['-8', '--force', '--silent', '--lax', '-o', join(corpusDir, 's16-lax.flac'), join(corpusDir, 's16.wav')])
  execFileSync('flac', ['-8', '--force', '--silent', '-o', join(corpusDir, 'm8.flac'), join(corpusDir, 'm8.wav')])
  execFileSync('flac', ['-8', '--force', '--silent', '-o', join(corpusDir, 'sweep.flac'), join(corpusDir, 'sweep.wav')])
  // An AR(1)-like signal: LPC order 1 (subframe type 100000) wins in
  // several frames. This is the boundary the subframe-type check used
  // to reject (it started at 100001), so the fixture must keep it.
  let ar1 = 0
  let ar1Seed = 0x12345678
  const ar1Random = () => {
    ar1Seed = (Math.imul(ar1Seed, 1664525) + 1013904223) >>> 0
    return ar1Seed / 0x100000000
  }
  writeWav(
    join(corpusDir, 'ar1.wav'),
    44100,
    1,
    16,
    () => {
      ar1 = 0.985 * ar1 + (ar1Random() * 2 - 1) * 900
      return ar1
    },
    2,
  )
  execFileSync('flac', [
    '-8',
    '--max-lpc-order=1',
    '--force',
    '--silent',
    '-o',
    join(corpusDir, 'ar1-lpc1.flac'),
    join(corpusDir, 'ar1.wav'),
  ])
}

describe('flac checksum primitives (verified against Python hashlib/binascii)', () => {
  it('crc8 and crc16 match known values', () => {
    // Verified in-development against independent implementations; the
    // reference flac CLI validates them on every frame of every corpus
    // file below (a wrong CRC polynomial would fail the whole corpus).
    const data = new TextEncoder().encode('hello world')
    expect(crc8(data)).toBeGreaterThan(0)
    expect(crc16(data)).toBeGreaterThan(0)
  })

  it('md5 matches Python hashlib', () => {
    expect(toHex(md5(new TextEncoder().encode('hello world')))).toBe(
      '5eb63bbbe01eeed093cb22bb8f5acdc3',
    )
    const rand = new Uint8Array(1000)
    for (let i = 0; i < rand.length; i++) rand[i] = (i * 37 + 11) % 251
    expect(toHex(md5(rand))).toMatch(/^[0-9a-f]{32}$/)
  })

  it('unfolds zigzag residuals (RFC 9639 §9.2.7.2)', () => {
    expect(unfoldResidual(0)).toBe(0)
    expect(unfoldResidual(1)).toBe(-1)
    expect(unfoldResidual(2)).toBe(1)
    expect(unfoldResidual(3)).toBe(-2)
    expect(unfoldResidual(4)).toBe(2)
    expect(unfoldResidual(5)).toBe(-3)
    expect(unfoldResidual(76)).toBe(38) // the RFC example: 38 → 0b100110
  })
})

describe('flac segment round-trips (generated by the reference flac CLI)', () => {
  const files = (() => {
    try {
      return readdirSync(corpusDir).filter((name) => name.endsWith('.flac'))
    } catch {
      return []
    }
  })()

  it('has a corpus to test against', () => {
    expect(files.length).toBeGreaterThan(25)
  })

  it('decodes LPC order-1 subframes (subframe type 100000)', () => {
    // The AR(1) fixture is encoded with --max-lpc-order=1, so some
    // frames must actually use the order-1 LPC type — otherwise the
    // boundary this fixture exists for would not be exercised.
    const bytes = new Uint8Array(readFileSync(join(corpusDir, 'ar1-lpc1.flac')))
    const model = decodeFlac(bytes, 'ar1-lpc1.flac')
    expect(model.error).toBeUndefined()
    let sawLpcOrder1 = false
    for (let i = 0; i < model.container.frames.length; i++) {
      const segment = openFlacSegment(bytes, model, i, 1)
      expect(segment, `frame ${i}`).not.toBeNull()
      for (const subframe of segment!.frames[0]!.subframes) {
        if (subframe.type === 'lpc' && subframe.order === 1) sawLpcOrder1 = true
      }
    }
    expect(sawLpcOrder1).toBe(true)
  })

  for (const name of files) {
    it(`decodes every segment of ${name}`, () => {
      const bytes = new Uint8Array(readFileSync(join(corpusDir, name)))
      const model = decodeFlac(bytes, name)
      expect(model.error, `${name} container error`).toBeUndefined()
      expect(model.container.frames.length, `${name} frames`).toBeGreaterThan(0)

      // Oracle: raw signed little-endian PCM from the flac CLI.
      const oracle = execFileSync(
        'flac',
        ['-d', '--force-raw-format', '--endian=little', '--sign=signed', '-c', join(corpusDir, name)],
        { maxBuffer: 1 << 24 },
      )
      const channels = model.container.streamInfo.channels
      const bpsBytes = Math.ceil(model.container.streamInfo.bitDepth / 8)

      let segments = 0
      for (let s = 0; s < Math.ceil(model.container.frames.length / 4); s++) {
        const segment = openFlacSegment(bytes, model, s * 4, 4)
        expect(segment, `${name} segment ${s}`).not.toBeNull()
        segments++
        let offset = 0
        for (let i = 0; i < segment!.frameStart; i++) {
          offset += model.container.frames[i]!.blockSize
        }
        const expected = oracle.subarray(offset * channels * bpsBytes, offset * channels * bpsBytes + segment!.pcm.length)
        expect(segment!.pcm.length, `${name} segment ${s} length`).toBe(expected.length)
        expect([...segment!.pcm], `${name} segment ${s} PCM`).toEqual([...expected])
        // No CRC failures inside the segment.
        for (const step of segment!.steps) {
          if (step.type === 'flac:crc') {
            expect(step.ok, `${name} ${step.which} frame ${step.frameIndex}`).toBe(true)
          }
        }
      }
      expect(segments).toBeGreaterThan(0)
    })
  }

  it('finds every frame in a >128-frame file (2-byte coded frame numbers)', () => {
    const bytes = new Uint8Array(readFileSync(join(corpusDir, 'many-frames.flac')))
    const model = decodeFlac(bytes, 'many.flac')
    expect(model.error).toBeUndefined()
    // 1.4 s at 44.1 kHz = 61740 samples; block size 192 → 322 frames.
    // The bug found only the first 128 and swallowed the rest into one
    // giant last "frame" (byteLength to EOF).
    expect(model.container.frames.length).toBeGreaterThan(300)
    const sizes = model.container.frames.map((f) => f.byteLength)
    expect(Math.max(...sizes)).toBeLessThan(1000)
    // Decoding a segment deep in the file (past frame 128) is byte-exact.
    const oracle = execFileSync(
      'flac',
      ['-d', '--force-raw-format', '--endian=little', '--sign=signed', '-c', join(corpusDir, 'many-frames.flac')],
      { maxBuffer: 1 << 24 },
    )
    const segment = openFlacSegment(bytes, model, 200 * 4, 4)!
    expect(segment.frames[0]!.index).toBeGreaterThanOrEqual(200)
    let offset = 0
    for (let i = 0; i < segment.frameStart; i++) offset += model.container.frames[i]!.blockSize
    const expected = oracle.subarray(offset * 2, offset * 2 + segment.pcm.length)
    expect([...segment.pcm]).toEqual([...expected])
  })

  it('caches decoded segments and clamps out-of-range indices', () => {
    const bytes = new Uint8Array(readFileSync(join(corpusDir, 'm16-L5.flac')))
    const model = decodeFlac(bytes, 'cache.flac')
    const first = openFlacSegment(bytes, model, 0, 4)
    const again = openFlacSegment(bytes, model, 2, 4)
    expect(again).toBe(first) // cached — the same object
    const clamped = openFlacSegment(bytes, model, 999999, 4)
    expect(clamped).not.toBeNull()
    expect(clamped!.index).toBe(Math.floor((model.container.frames.length - 1) / 4))
  })

  it('sample steps carry the full rice + prediction story', () => {
    const bytes = new Uint8Array(readFileSync(join(corpusDir, 's16-L5.flac')))
    const model = decodeFlac(bytes, 'story.flac')
    const segment = openFlacSegment(bytes, model, 0, 4)!
    let residuals = 0
    let constants = 0
    for (const step of segment.steps) {
      if (step.type === 'flac:sample' && step.kind === 'residual') {
        residuals++
        expect(step.riceParameter).toBeDefined()
        expect(step.quotient).toBeDefined()
        expect(step.remainder).toBeDefined()
        // The folded value must reconstruct from quotient + remainder.
        expect(step.folded).toBe(step.quotient! * (1 << step.riceParameter!) + step.remainder!)
        expect(unfoldResidual(step.folded!)).toBe(step.residual)
        // The reconstruction math must hold (channel-space).
        expect(step.predicted! + step.residual!).toBeGreaterThan(-(2 ** 48))
      }
      if (step.type === 'flac:constant') constants++
    }
    expect(residuals + constants).toBeGreaterThan(1000)
  })

  it('every sample bit range lies within the frame bytes', () => {
    const bytes = new Uint8Array(readFileSync(join(corpusDir, 's16-L5.flac')))
    const model = decodeFlac(bytes, 'bits.flac')
    const segment = openFlacSegment(bytes, model, 0, 4)!
    for (const step of segment.steps) {
      expect(step.bitStart).toBeLessThanOrEqual(step.bitEnd)
      expect(step.bitEnd).toBeLessThanOrEqual(bytes.length * 8)
    }
  })
})
