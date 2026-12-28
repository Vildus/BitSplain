import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { detectFormat, opusFormat, vorbisFormat } from '@/formats/registry'
import { OGG_HEADER_SIZE, oggCrc32 } from '@/lib/ogg/decode-ogg'
import { decodeVorbis } from '@/lib/vorbis/vorbis-model'
import { getSampleBytes } from '../helpers/sample-bytes'
import { ensureCorpus, runScript } from '../helpers/corpus'

const corpus = ensureCorpus('vorbis-corpus', () => {
  runScript('make-vorbis-corpus.py')
})

function patchGranule(bytes: Uint8Array, pageIndex: number, granule: number): Uint8Array {
  const out = bytes.slice()
  let at = 0
  for (let page = 0; at < out.length; page++) {
    if (out[at] !== 0x4f || out[at + 1] !== 0x67 || out[at + 2] !== 0x67 || out[at + 3] !== 0x53) {
      throw new Error('lost Ogg sync')
    }
    const count = out[at + 26]!
    let payload = 0
    for (let i = 0; i < count; i++) payload += out[at + OGG_HEADER_SIZE + i]!
    const size = OGG_HEADER_SIZE + count + payload
    if (page === pageIndex) {
      const value = BigInt(granule)
      for (let i = 0; i < 8; i++) out[at + 6 + i] = Number((value >> (8n * BigInt(i))) & 0xffn)
      out[at + 22] = 0
      out[at + 23] = 0
      out[at + 24] = 0
      out[at + 25] = 0
      const crc = oggCrc32(out.subarray(at, at + size))
      for (let i = 0; i < 4; i++) out[at + 22 + i] = (crc >>> (8 * i)) & 0xff
      return out
    }
    at += size
  }
  throw new Error('page not found')
}

function load(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(corpus, name)))
}

describe('Ogg Vorbis container', () => {
  it('detects Vorbis, not Opus, from the first packet magic', () => {
    expect(detectFormat(getSampleBytes('vorbis-tone')!)).toBe(vorbisFormat)
    expect(detectFormat(getSampleBytes('opus-tone')!)).toBe(opusFormat)
  })

  it('parses identification, comments, setup and packet timing', () => {
    const model = decodeVorbis(load('tone-44k-mono.ogg'), 'tone.ogg')
    expect(model.error).toBeUndefined()
    expect(model.identification.channels).toBe(1)
    expect(model.identification.sampleRate).toBe(44100)
    expect(model.identification.blocksize0).toBe(256)
    expect(model.identification.blocksize1).toBe(2048)
    expect(model.comments.vendor.length).toBeGreaterThan(0)
    expect(model.setup.codebooks.length).toBeGreaterThan(0)
    expect(model.setup.floors.length).toBeGreaterThan(0)
    expect(model.setup.residues.length).toBeGreaterThan(0)
    expect(model.setup.modes.length).toBeGreaterThan(0)
    expect(model.audioPackets.length).toBeGreaterThan(0)
    expect(model.pages.every((p) => p.crcOk)).toBe(true)
    const meta = JSON.parse(readFileSync(join(corpus, 'tone-44k-mono.json'), 'utf8'))
    expect(model.totalSamples).toBe(meta.samples)
  })

  it('flags a corrupt page CRC', () => {
    const model = decodeVorbis(load('corrupt-crc.ogg'), 'corrupt.ogg')
    expect(model.pages.some((p) => !p.crcOk)).toBe(true)
  })

  it('parses multi-submap mappings and coupling for a 5.1 stream', () => {
    const model = decodeVorbis(load('surround-51-48k.ogg'), 'surround.ogg')
    expect(model.error).toBeUndefined()
    expect(model.identification.channels).toBe(6)
    const mapping = model.setup.mappings[0]!
    expect(mapping.submaps).toBe(2)
    expect(mapping.mux).toEqual([0, 0, 0, 0, 0, 1])
    expect(mapping.coupling).toHaveLength(4)
    expect(model.setup.residues.some((r) => r.type === 1)).toBe(true)
    expect(model.setup.residues.some((r) => r.type === 2)).toBe(true)
  })

  it('reads the initial PCM offset from the first audio page granule', () => {
    const original = new Uint8Array(readFileSync(join(corpus, 'tone-44k-mono.ogg')))
    // Header pages are 0/1; audio starts on page 2. A positive start
    // offset shifts the presentation timeline, not the raw decode.
    const shifted = patchGranule(patchGranule(original, 1, 1000), 2, 45100)
    const model = decodeVorbis(shifted, 'shifted.ogg')
    expect(model.error).toBeUndefined()
    expect(model.initialSampleOffset).toBe(492)
    expect(model.totalSamples).toBe(44608)
    // A first granule below zero is clamped to zero (libvorbisfile).
    const negative = patchGranule(patchGranule(original, 1, -100), 2, 44000)
    const negModel = decodeVorbis(negative, 'negative.ogg')
    expect(negModel.initialSampleOffset).toBe(0)
    expect(negModel.totalSamples).toBe(44000)
  })

  it('fails visibly on a truncated stream', () => {
    const model = decodeVorbis(load('truncated.ogg'), 'truncated.ogg')
    expect(
      model.error !== undefined || model.steps.some((s) => s.type === 'decode:error'),
    ).toBe(true)
  })
})