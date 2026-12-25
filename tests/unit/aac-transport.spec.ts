/** AAC transport/config tests: ADTS framing (including the protected
 *  multi-block forms), ADIF/LATM named rejections, and the
 *  AudioSpecificConfig object-type / channel-layout rejections. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { decodeAac, openAacSegment } from '@/lib/aac/aac-model'
import {
  id3v2PrefixLength,
  probeAdif,
  probeAdtsHeader,
  probeLatm,
  scanAdts,
} from '@/lib/aac/adts'
import { parseAudioSpecificConfig } from '@/lib/aac/config'
import { aacFormat } from '@/formats/registry'
import { ensureCorpus, runScript } from '../helpers/corpus'

const dir = ensureCorpus('aac-corpus', () => runScript('make-aac-corpus.py'))

function load(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(dir, name)))
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

/** A 7-byte ADTS header (plus optional position words / header CRC).
 *  Positions are relative to the first raw_data_block. */
function adtsHeader(opts: {
  profile?: number
  sampleRateIndex?: number
  channelConfig?: number
  payloadBytes: number
  rawBlocks?: number
  protected?: boolean
  positionWords?: number[]
}): Uint8Array {
  const profile = opts.profile ?? 1 // AAC-LC
  const sr = opts.sampleRateIndex ?? 4 // 44100
  const ch = opts.channelConfig ?? 2 // stereo
  const rawBlocks = opts.rawBlocks ?? 1
  const protectedFrame = opts.protected ?? false
  const positions = opts.positionWords ?? []
  const headerBytes = 7 + (protectedFrame ? (rawBlocks > 1 ? (rawBlocks - 1) * 2 + 2 : 2) : 0)
  const frameLength = headerBytes + opts.payloadBytes
  const out = new Uint8Array(headerBytes)
  out[0] = 0xff
  out[1] = 0xf0 | (protectedFrame ? 0 : 1)
  out[2] = (profile << 6) | (sr << 2) | ((ch >> 2) & 1)
  out[3] = ((ch & 3) << 6) | ((frameLength >> 11) & 3)
  out[4] = (frameLength >> 3) & 0xff
  out[5] = ((frameLength & 7) << 5) | 0x1f
  out[6] = 0xfc | ((rawBlocks - 1) & 3)
  for (let i = 0; i < positions.length; i++) {
    out[7 + i * 2] = (positions[i]! >> 8) & 0xff
    out[8 + i * 2] = positions[i]! & 0xff
  }
  return out
}

function adtsFrame(payload: Uint8Array, protectedFrame = false): Uint8Array {
  return concat(adtsHeader({ payloadBytes: payload.length, protected: protectedFrame }), payload)
}

function firstPayloads(count: number): Uint8Array[] {
  const bytes = load('tone-stereo.aac')
  const model = decodeAac(bytes, 'tone-stereo.aac')
  return model.accessUnits.slice(0, count).map((u) => bytes.slice(u.byteStart, u.byteEnd))
}

function decodedPcm(bytes: Uint8Array): Int16Array {
  const model = decodeAac(bytes, 'test.aac')
  expect(model.error).toBeUndefined()
  const segment = openAacSegment(bytes, model, 0, 100000)!
  return new Int16Array(segment.pcm.buffer, segment.pcm.byteOffset, segment.pcm.byteLength / 2)
}

class BitWriter {
  bits: number[] = []
  write(value: number, width: number): void {
    for (let i = width - 1; i >= 0; i--) this.bits.push((value >> i) & 1)
  }
  bytes(): Uint8Array {
    while (this.bits.length % 8) this.bits.push(0)
    const out = new Uint8Array(this.bits.length / 8)
    for (let i = 0; i < this.bits.length; i++) out[i >> 3] |= this.bits[i]! << (7 - (i & 7))
    return out
  }
}

function asc(objectType: number, srIndex: number, channelConfig: number, extra?: (w: BitWriter) => void): Uint8Array {
  const w = new BitWriter()
  w.write(objectType, 5)
  w.write(srIndex, 4)
  w.write(channelConfig, 4)
  extra?.(w)
  return w.bytes()
}

describe('AudioSpecificConfig', () => {
  it('parses AAC-LC and records its bit fields', () => {
    const parsed = parseAudioSpecificConfig(Uint8Array.from([0x12, 0x10]), 0, 2)
    expect(parsed.unsupported).toBeUndefined()
    expect(parsed.config).toMatchObject({
      audioObjectType: 2,
      sampleRateHz: 44100,
      channelConfiguration: 2,
      channels: 2,
      frameLength: 1024,
    })
    expect(parsed.bitFields.length).toBeGreaterThanOrEqual(3)
  })

  it('names AAC Main, SSR, LTP, PCE-defined layouts and core-coder dependencies', () => {
    expect(parseAudioSpecificConfig(asc(1, 4, 2), 0, 2).unsupported).toMatch(/AAC Main/)
    expect(parseAudioSpecificConfig(asc(3, 4, 2), 0, 2).unsupported).toMatch(/AAC SSR/)
    expect(parseAudioSpecificConfig(asc(4, 4, 2), 0, 2).unsupported).toMatch(/AAC LTP/)
    expect(parseAudioSpecificConfig(asc(2, 4, 0), 0, 2).unsupported).toMatch(/PCE-defined/)
    const core = parseAudioSpecificConfig(
      asc(2, 4, 2, (w) => {
        w.write(0, 1) // frameLengthFlag
        w.write(1, 1) // dependsOnCoreCoder
        w.write(0, 14)
        w.write(0, 1) // extensionFlag
      }),
      0,
      4,
    )
    expect(core.unsupported).toMatch(/core coder/)
  })

  it('recognizes explicit SBR/PS and a 960-sample frame length', () => {
    const sbr = parseAudioSpecificConfig(
      asc(5, 4, 2, (w) => {
        w.write(7, 4) // extension sampling index (22050)
        w.write(2, 5) // the AAC-LC core object type
      }),
      0,
      4,
    )
    expect(sbr.config.sbr).toBe(true)
    expect(sbr.unsupported).toMatch(/HE-AAC/)
    const ps = parseAudioSpecificConfig(
      asc(29, 4, 2, (w) => {
        w.write(7, 4)
        w.write(2, 5)
      }),
      0,
      4,
    )
    expect(ps.config.ps).toBe(true)
    expect(ps.unsupported).toMatch(/Parametric Stereo/)

    const short = parseAudioSpecificConfig(
      asc(2, 4, 2, (w) => {
        w.write(1, 1) // frameLengthFlag = 960
        w.write(0, 1)
        w.write(0, 1)
      }),
      0,
      4,
    )
    expect(short.config.frameLength).toBe(960)
    expect(short.unsupported).toBeUndefined()
  })
})


  it('finds an unaligned explicit SBR sync extension (one-bit scan)', () => {
    const w = new BitWriter()
    w.write(2, 5) // AAC-LC
    w.write(4, 4) // 44100
    w.write(2, 4) // stereo
    w.write(0, 1) // frameLengthFlag
    w.write(0, 1) // dependsOnCoreCoder
    w.write(0, 1) // extensionFlag — the SBR scan starts here (bit 16)
    w.write(0, 1) // one filler bit: the sync starts at bit 17, so an
                  // 11-bit-chunk scan would step over it
    w.write(0x2b7, 11)
    w.write(5, 5) // extensionAudioObjectType = SBR
    w.write(1, 1) // sbrPresent
    w.write(4, 4) // extension sample rate index
    w.write(0, 16)
    const parsed = parseAudioSpecificConfig(w.bytes(), 0, w.bytes().length)
    expect(parsed.config.sbr).toBe(true)
    expect(parsed.unsupported).toMatch(/HE-AAC/)
  })

  it('does not scan a PCE-defined config for a false SBR signature', () => {
    const w = new BitWriter()
    w.write(2, 5)
    w.write(4, 4)
    w.write(0, 4) // channelConfiguration 0: PCE-defined
    w.write(0, 1)
    w.write(0, 1)
    w.write(0, 1)
    w.write(0x2b7, 11) // would look like an SBR sync extension
    w.write(0, 16)
    const parsed = parseAudioSpecificConfig(w.bytes(), 0, w.bytes().length)
    expect(parsed.config.sbr).toBe(false)
    expect(parsed.unsupported).toMatch(/PCE-defined/)
  })

  it('rejects explicit/reserved sampling-frequency indices and layouts without tables', () => {
    const explicit = new BitWriter()
    explicit.write(2, 5)
    explicit.write(15, 4)
    explicit.write(44100, 24)
    explicit.write(2, 4)
    explicit.write(0, 1)
    explicit.write(0, 1)
    explicit.write(0, 1)
    const explicitParsed = parseAudioSpecificConfig(explicit.bytes(), 0, explicit.bytes().length)
    expect(explicitParsed.unsupported).toMatch(/sampling-frequency-index 15/)

    const reserved = parseAudioSpecificConfig(asc(2, 13, 2), 0, 2)
    expect(reserved.unsupported).toMatch(/sampling-frequency-index 13/)

    const config13 = parseAudioSpecificConfig(
      asc(2, 4, 13, (w) => {
        w.write(0, 1)
        w.write(0, 1)
        w.write(0, 1)
      }),
      0,
      4,
    )
    expect(config13.config.channels).toBe(24)
    expect(config13.unsupported).toMatch(/no decodable default layout/)
  })

describe('ADTS framing', () => {
  it('parses the header fields and skips an ID3v2 prefix', () => {
    const id3 = new Uint8Array(20)
    id3.set([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 10]) // "ID3", v2.4, 10-byte payload
    const frame = adtsFrame(firstPayloads(1)[0]!)
    const bytes = concat(id3, frame)
    expect(id3v2PrefixLength(bytes)).toBe(20)
    expect(probeAdtsHeader(bytes, id3v2PrefixLength(bytes))).not.toBeNull()
    const model = decodeAac(bytes, 'tagged.aac')
    expect(model.error).toBeUndefined()
    expect(model.accessUnits[0]!.byteStart).toBe(20 + 7)
  })

  it('protected single-block frames keep the whole raw_data_block', () => {
    const payload = firstPayloads(1)[0]!
    const unprotected = adtsFrame(payload, false)
    const protectedFrame = adtsFrame(payload, true)
    const parsed = scanAdts(protectedFrame)
    expect(parsed.error).toBeUndefined()
    expect(parsed.frames[0]!.blocks[0]).toMatchObject({
      byteStart: 9,
      byteEnd: protectedFrame.length,
    })
    expect(decodedPcm(protectedFrame)).toEqual(decodedPcm(unprotected))
  })

  it('protected multi-block frames use positions from the first block and skip each block CRC', () => {
    const [a, b] = firstPayloads(2)
    const payload = concat(a!, new Uint8Array([0, 0]), b!, new Uint8Array([0, 0]))
    const positions = [a!.length + 2]
    const header = adtsHeader({
      payloadBytes: payload.length,
      rawBlocks: 2,
      protected: true,
      positionWords: positions,
    })
    const frame = concat(header, payload)
    const parsed = scanAdts(frame)
    expect(parsed.error).toBeUndefined()
    expect(parsed.frames[0]!.blocks).toEqual([
      { byteStart: 11, byteEnd: 11 + a!.length, blockIndex: 0 },
      { byteStart: 11 + a!.length + 2, byteEnd: frame.length - 2, blockIndex: 1 },
    ])
    // Same raw blocks in separate one-block frames are the reference.
    const separate = concat(adtsFrame(a!), adtsFrame(b!))
    expect(decodedPcm(frame)).toEqual(decodedPcm(separate))
  })

  it('unprotected multi-block frames self-delimit by raw_data_block syntax', () => {
    const [a, b] = firstPayloads(2)
    const header = adtsHeader({ payloadBytes: a!.length + b!.length, rawBlocks: 2 })
    const frame = concat(header, a!, b!)
    const parsed = scanAdts(frame)
    expect(parsed.error).toBeUndefined()
    expect(parsed.frames[0]!.blocks.map((x) => x.byteEnd - x.byteStart)).toEqual([a!.length, b!.length])
    const separate = concat(adtsFrame(a!), adtsFrame(b!))
    expect(decodedPcm(frame)).toEqual(decodedPcm(separate))
  })
})


  it('detects a single ADTS frame followed by ID3v1 or zero padding', () => {
    const frame = adtsFrame(firstPayloads(1)[0]!)
    const id3v1 = new Uint8Array(128)
    id3v1.set([0x54, 0x41, 0x47]) // "TAG"
    expect(aacFormat.detect(concat(frame, id3v1))).toBe(true)
    expect(aacFormat.detect(concat(frame, new Uint8Array(64)))).toBe(true)
    const model = decodeAac(concat(frame, id3v1), 'one.aac')
    expect(model.error).toBeUndefined()
    expect(model.accessUnits).toHaveLength(1)
  })

  it('rejects unprotected multi-block frames with trailing bytes', () => {
    const [a, b] = firstPayloads(2)
    const header = adtsHeader({ payloadBytes: a!.length + b!.length + 1, rawBlocks: 2 })
    const frame = concat(header, a!, b!, new Uint8Array([0x55]))
    const parsed = scanAdts(frame)
    expect(parsed.error).toMatch(/trailing byte/)
  })

  it('an ID3v2.3 footer-looking reserved bit is not a footer', () => {
    const id3 = new Uint8Array(20)
    id3.set([0x49, 0x44, 0x33, 3, 0, 0x10, 0, 0, 0, 10])
    expect(id3v2PrefixLength(id3)).toBe(20)
  })

  it('empty/tag-only input is a named error, not a silent zero-frame model', () => {
    expect(decodeAac(new Uint8Array(0), 'empty.aac').error).toMatch(/no AAC frames/)
    const id3 = new Uint8Array(20)
    id3.set([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 10])
    expect(decodeAac(id3, 'tag-only.aac').error).toMatch(/no AAC frames/)
  })


  it('detects a valid frame followed by junk and reports the dropped tail', () => {
    const frame = adtsFrame(firstPayloads(1)[0]!)
    const bytes = concat(frame, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]))
    expect(aacFormat.detect(bytes)).toBe(true)
    const model = decodeAac(bytes, 'junk-tail.aac')
    expect(model.error).toBeUndefined()
    expect(model.warning).toMatch(/trailing 10 bytes/)
    expect(model.accessUnits).toHaveLength(1)
  })

  it('keeps the valid prefix when a later frame is truncated', () => {
    const frames = concat(adtsFrame(firstPayloads(1)[0]!), adtsFrame(firstPayloads(1)[0]!))
    const truncated = frames.slice(0, frames.length - 5)
    const model = decodeAac(truncated, 'truncated.aac')
    expect(model.error).toBeUndefined()
    expect(model.accessUnits).toHaveLength(1)
    expect(model.warning).toMatch(/truncated|resynchronized/)
  })

describe('AAC transport rejections', () => {
  it('ADIF is detected and named, not reported as an unknown file', () => {
    const bytes = new Uint8Array(32)
    bytes.set([0x41, 0x44, 0x49, 0x46]) // "ADIF"
    expect(probeAdif(bytes)).toBe(true)
    expect(aacFormat.detect(bytes)).toBe(true)
    const model = decodeAac(bytes, 'x.adif')
    expect(model.error).toMatch(/ADIF/)
    expect(model.accessUnits).toHaveLength(0)
  })

  it('LATM/LOAS is detected and named, not treated as ADTS', () => {
    const w = new BitWriter()
    w.write(0x2b7, 11)
    w.write(1, 13) // one byte follows the 3-byte sync/length prefix
    w.write(1, 1) // useSameStreamMux
    w.write(0, 8)
    const bytes = w.bytes()
    expect(probeLatm(bytes)).not.toBeNull()
    expect(aacFormat.detect(bytes)).toBe(true)
    const model = decodeAac(bytes, 'x.latm')
    expect(model.error).toMatch(/LATM\/LOAS/)
  })
})