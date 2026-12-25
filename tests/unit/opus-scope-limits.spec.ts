/**
 * Opus output gain + multistream honesty. A nonzero OpusHead gain is
 * applied by the decoder (it was previously only displayed), and
 * mapping families 1/2 must fail with a named error rather than
 * decoding multistream packets as independent channels.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeOpus } from '@/lib/opus/opus-model'
import { opusMappingSupportError, type OpusContainer } from '@/lib/opus/decode-opus'
import {
  applyOpusOutputGain,
  decodeOpusPcm,
  startOpusStreamDecode,
} from '@/lib/opus/decode-pcm'

const dir = ensureCorpus('opus-corpus', () => runScript('make-opus-corpus.py'))

describe('Opus output gain', () => {
  it('applies the Q7.8 dB gain with rounding and saturation', () => {
    const pcm = Int16Array.from([1000, -1000, 30000, -30000, 0])
    const gained = applyOpusOutputGain(pcm, 256) // +1 dB
    expect([...gained]).toEqual([1122, -1122, 32767, -32768, 0])
    // Zero is the identity (and does not copy).
    expect(applyOpusOutputGain(pcm, 0)).toBe(pcm)
  })

  it('the whole-file decode applies it to every sample', () => {
    const bytes = new Uint8Array(readFileSync(join(dir, 'tone-mono.opus')))
    const model = decodeOpus(bytes, 'tone-mono.opus')
    const base = decodeOpusPcm(bytes, model.container)
    const gained = decodeOpusPcm(bytes, {
      ...model.container,
      head: { ...model.container.head, outputGain: 256 },
    })
    const factor = Math.pow(10, 256 / (20 * 256))
    expect(gained.pcm.length).toBe(base.pcm.length)
    for (let i = 0; i < base.pcm.length; i++) {
      const v = Math.floor(base.pcm[i]! * factor + 0.5)
      expect(gained.pcm[i]).toBe(v > 32767 ? 32767 : v < -32768 ? -32768 : v)
    }
  })
})

describe('Opus multistream rejection', () => {
  const head = {
    version: 1,
    channels: 6,
    preSkip: 312,
    inputSampleRate: 48000,
    outputGain: 0,
    mappingFamily: 1,
    streamCount: 4,
    coupledCount: 2,
    channelMapping: [0, 1, 2, 3, 4, 5],
  }
  const container: OpusContainer = {
    pages: [],
    head,
    vendor: 'test',
    comments: [],
    packets: [],
    audioPackets: [],
    totalSamples: 0,
    headPacketSize: 0,
    tagsPacketSize: 0,
  }

  it('names the unsupported mapping family', () => {
    expect(opusMappingSupportError(head)).toContain('mapping family 1')
    expect(opusMappingSupportError(head)).toContain('4 coded streams, 2 coupled')
    expect(opusMappingSupportError({ ...head, mappingFamily: 0 })).toBeNull()
  })

  it('refuses to decode it instead of producing wrong audio', () => {
    expect(() => startOpusStreamDecode(container)).toThrow(/multistream/)
    expect(() => decodeOpusPcm(new Uint8Array(0), container)).toThrow(/multistream/)
  })

  it('the container decode surfaces the named error', () => {
    const bytes = new Uint8Array(readFileSync(join(dir, 'tone-mono.opus')))
    const parsed = decodeOpus(bytes, 'tone-mono.opus')
    const head = parsed.container.packets[0]!
    // Flip only the mapping-family byte: the packet is now family 1
    // (the missing stream-count bytes are not needed for the guard).
    bytes[head.start + 18] = 1
    const model = decodeOpus(bytes, 'tone-mono.opus')
    expect(model.error).toContain('mapping family 1')
    expect(model.steps.some((s) => s.type === 'decode:error' && s.stage === 'opus mapping')).toBe(true)
  })
})