/**
 * The Opus packet layer (TOC byte + frame packing, RFC 6716 §3).
 * Corpus packets are simple (ffmpeg's libopus emits code-0 packets);
 * the packing codes 1-3, padding, and two-byte lengths are exercised
 * with hand-crafted packets — the byte rules are simple and fully
 * determined by the spec.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ensureCorpus, runScript } from '../helpers/corpus'

import { decodeOpus, openOpusPacket } from '@/lib/opus/opus-model'
import { parseOpusPacket } from '@/lib/opus/decode-packet'
import type { OpusPacketInfo } from '@/lib/opus/decode-opus'

// Self-generating: the corpus (and its instrumented-libopus oracle)
// builds itself under .corpus/ on the first run — nothing is
// expected to pre-exist, and a missing tool fails loudly.
const corpusDir = ensureCorpus('opus-corpus', () => runScript('make-opus-corpus.py'))

function read(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(corpusDir, name)))
}

/** Build a synthetic packet at a scratch "file" offset. */
function craft(toc: number, payload: number[], packetIndex = 0): { bytes: Uint8Array; packet: OpusPacketInfo } {
  const bytes = new Uint8Array(64 + 1 + payload.length)
  bytes[64] = toc
  bytes.set(payload, 65)
  const packet: OpusPacketInfo = {
    index: packetIndex + 2, // headers are 0-1
    start: 64,
    end: 65 + payload.length,
    size: 1 + payload.length,
    pageSpan: [0, 0],
    complete: true,
  }
  return { bytes, packet }
}

describe('opus packet layer (corpus)', () => {
  it('parses ffmpeg/libopus TOC bytes: CELT FB 20 ms, code 0', () => {
    const bytes = read('tone-mono.opus')
    const model = decodeOpus(bytes, 't.opus')
    for (const packet of model.container.audioPackets) {
      void packet
      const gen = parseOpusPacket(bytes, packet)
      let next = gen.next()
      while (!next.done) next = gen.next()
      const toc = next.value.toc!
      expect(toc.config, `packet ${packet.index}`).toBe(31)
      expect(toc.mode).toBe('celt')
      expect(toc.bandwidth).toBe('FB')
      expect(toc.frameDurationMs).toBe(20)
      expect(toc.stereo).toBe(false)
      expect(toc.code).toBe(0)
      // One frame: everything after the TOC byte, tiling the packet.
      expect(toc.frameCount).toBe(1)
      expect(toc.frames[0]!.start).toBe(packet.start + 1)
      expect(toc.frames[0]!.end).toBe(packet.end)
      expect(toc.durationMs).toBe(20)
    }
  })

  it('stereo files set the stereo flag', () => {
    const bytes = read('hifi-stereo.opus')
    const model = decodeOpus(bytes, 't.opus')
    const packet0 = openOpusPacket(bytes, model, 0)!
    expect(packet0.toc!.stereo).toBe(true)
    expect(packet0.steps.some((s) => s.type === 'opus:toc')).toBe(true)
  })

  it('lazy packet decode is cached and scoped', () => {
    const bytes = read('tone-mono.opus')
    const model = decodeOpus(bytes, 't.opus')
    const first = openOpusPacket(bytes, model, 0)!
    const again = openOpusPacket(bytes, model, 0)!
    expect(again).toBe(first) // cached
    expect(first.steps.length).toBeGreaterThan(0)
    const second = openOpusPacket(bytes, model, 1)!
    expect(second.index).toBe(1)
  })
})

describe('opus frame packing (hand-crafted packets, RFC 6716 §3.2)', () => {
  function tocOf(craft: { bytes: Uint8Array; packet: OpusPacketInfo }) {
    const gen = parseOpusPacket(craft.bytes, craft.packet)
    let next = gen.next()
    const steps = []
    while (!next.done) {
      steps.push(next.value)
      next = gen.next()
    }
    return { toc: next.value.toc, steps }
  }

  it('code 1: two equal frames; the TOC carries the config', () => {
    // config 31 (CELT FB 20ms) stereo, code 1 → TOC = 31<<3 | 1<<2 | 1
    const { toc, steps } = tocOf(craft((31 << 3) | (1 << 2) | 1, [1, 2, 3, 4, 5, 6, 7, 8]))
    expect(toc!.code).toBe(1)
    expect(toc!.stereo).toBe(true)
    expect(toc!.frameCount).toBe(2)
    expect(toc!.frames.map((f) => f.size)).toEqual([4, 4])
    expect(steps.some((s) => s.type === 'opus:toc')).toBe(true)
    // TOC bit fields: config / stereo / code, locally colored.
    const tocStep = steps.find((s) => s.type === 'opus:toc')!
    expect(tocStep.type === 'opus:toc' && tocStep.localFieldColors).toBe(true)
    expect(tocStep.type === 'opus:toc' && tocStep.bitFields!.map((f) => f.group)).toEqual([
      'opus-config', 'opus-stereo', 'opus-code',
    ])
  })

  it('code 1 with an odd payload is rejected', () => {
    const { toc, steps } = tocOf(craft((31 << 3) | 1, [1, 2, 3]))
    expect(toc).toBeNull()
    expect(steps.some((s) => s.type === 'decode:error')).toBe(true)
  })

  it('code 2: an explicit frame length splits the packet', () => {
    // config 28 (CELT FB 2.5ms), mono, code 2 → TOC = 28<<3 | 2
    const { toc, steps } = tocOf(craft((28 << 3) | 2, [3, 0xaa, 0xbb, 0xcc, 0xdd]))
    expect(toc!.code).toBe(2)
    expect(toc!.frameDurationMs).toBe(2.5)
    expect(toc!.frames.map((f) => f.size)).toEqual([3, 1])
    const sizeStep = steps.find((s) => s.type === 'opus:frame-size')!
    expect(sizeStep.type === 'opus:frame-size' && sizeStep.length).toBe(3)
    expect(sizeStep.type === 'opus:frame-size' && sizeStep.twoByte).toBe(false)
  })

  it('code 2: the two-byte length form (first byte 252-255)', () => {
    // length = 252 + 4×1 = 256 bytes, two-byte form.
    const payload = [252, 1, ...new Array(256).fill(0x77), 0x88]
    const { toc, steps } = tocOf(craft((28 << 3) | 2, payload))
    expect(toc!.frames[0]!.size).toBe(256)
    const sizeStep = steps.find((s) => s.type === 'opus:frame-size')!
    expect(sizeStep.type === 'opus:frame-size' && sizeStep.twoByte).toBe(true)
  })

  it('code 2: a frame that overruns the packet is rejected', () => {
    const { toc } = tocOf(craft((28 << 3) | 2, [200, 1, 2, 3]))
    expect(toc).toBeNull()
  })

  it('code 3 CBR: M equal frames from the signaled count', () => {
    // count byte: v=0, p=0, M=3 → 0x03
    const { toc } = tocOf(craft((31 << 3) | 3, [3, 1, 2, 3, 4, 5, 6]))
    expect(toc!.code).toBe(3)
    expect(toc!.vbr).toBe(false)
    expect(toc!.frameCount).toBe(3)
    expect(toc!.frames.map((f) => f.size)).toEqual([2, 2, 2])
  })

  it('code 3 VBR: M-1 explicit lengths, the last frame takes the rest', () => {
    // count byte: v=1, M=3 → 0x83; lengths 2 and 1; the last frame
    // consumes the remaining byte.
    const { toc, steps } = tocOf(craft((31 << 3) | 3, [0x83, 2, 1, 0xaa, 0xbb, 0xcc, 0xdd]))
    expect(toc!.vbr).toBe(true)
    expect(toc!.frames.map((f) => f.size)).toEqual([2, 1, 1])
    expect(steps.filter((s) => s.type === 'opus:frame-size').length).toBe(2)
  })

  it('code 3 with Opus padding: frames stop before the padding bytes', () => {
    // count byte: v=0, p=1, M=2 → 0x42; padding length 3; 3 zero bytes.
    const payload = [0x42, 3, 0x11, 0x22, 0x33, 0x44, 0x00, 0x00, 0x00]
    const { toc, steps } = tocOf(craft((31 << 3) | 3, payload))
    expect(toc!.frameCount).toBe(2)
    expect(toc!.frames.map((f) => f.size)).toEqual([2, 2])
    expect(toc!.paddingBytes).toBe(3)
    const paddingStep = steps.find((s) => s.type === 'opus:padding')!
    expect(paddingStep.type === 'opus:padding' && paddingStep.zeroOk).toBe(true)
  })

  it('code 3 with chained padding-length bytes (255 chains)', () => {
    // p=1, M=1 → 0x41; lengths 255, 2 → 254 + 2 = 256 bytes of padding.
    const payload = [0x41, 255, 2, 0xaa, ...new Array(256).fill(0)]
    const { toc } = tocOf(craft((31 << 3) | 3, payload))
    expect(toc!.paddingBytes).toBe(256)
    expect(toc!.frames.map((f) => f.size)).toEqual([1])
  })

  it('padding overrun and non-zero padding bytes are caught', () => {
    // p=1, M=1, padding length 10 — but only a few bytes available.
    const { toc } = tocOf(craft((31 << 3) | 3, [0x41, 10, 0xaa, 0xbb]))
    expect(toc).toBeNull()
    // Non-zero padding bytes: flagged in the padding step.
    const nonZero = tocOf(craft((31 << 3) | 3, [0x41, 2, 0xaa, 0xbb, 0xcc, 0x01]))
    expect(nonZero.toc!.paddingBytes).toBe(2)
    const paddingStep = nonZero.steps.find((s) => s.type === 'opus:padding')!
    expect(paddingStep.type === 'opus:padding' && paddingStep.zeroOk).toBe(false)
  })

  it('DTX: a zero frame length means no frame', () => {
    const { toc, steps } = tocOf(craft((28 << 3) | 2, [0, 0xaa]))
    expect(toc!.frames[0]!.present).toBe(false)
    expect(toc!.frames[0]!.size).toBe(0)
    const sizeStep = steps.find((s) => s.type === 'opus:frame-size')!
    expect(sizeStep.type === 'opus:frame-size' && sizeStep.length).toBe(0)
  })
})
