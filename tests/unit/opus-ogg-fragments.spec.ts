import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { OGG_HEADER_SIZE, oggCrc32 } from '@/lib/ogg/decode-ogg'
import { readOggPacketBytes, walkOggPackets } from '@/lib/ogg/packets'
import { decodeOpus } from '@/lib/opus/opus-model'
import {
  decodeOpusPacketSteps,
  decodeOpusPcm,
  decodeOpusSegment,
  startOpusStreamDecode,
} from '@/lib/opus/decode-pcm'
import { ensureCorpus, runScript } from '../helpers/corpus'

const corpus = ensureCorpus('opus-corpus', () => runScript('make-opus-corpus.py'))

function lacingFor(size: number): number[] {
  const out: number[] = []
  while (size >= 255) {
    out.push(255)
    size -= 255
  }
  out.push(size)
  return out
}

function page(opts: {
  serial: number
  sequence: number
  flags: number
  granule: number
  lacing: number[]
  payload: Uint8Array
}): Uint8Array {
  const headerLen = OGG_HEADER_SIZE + opts.lacing.length
  const out = new Uint8Array(headerLen + opts.payload.length)
  out.set([0x4f, 0x67, 0x67, 0x53], 0)
  out[4] = 0
  out[5] = opts.flags
  const granule = BigInt(opts.granule)
  for (let i = 0; i < 8; i++) out[6 + i] = Number((granule >> (8n * BigInt(i))) & 0xffn)
  for (let i = 0; i < 4; i++) out[14 + i] = (opts.serial >>> (8 * i)) & 0xff
  for (let i = 0; i < 4; i++) out[18 + i] = (opts.sequence >>> (8 * i)) & 0xff
  out[26] = opts.lacing.length
  out.set(opts.lacing, OGG_HEADER_SIZE)
  out.set(opts.payload, headerLen)
  const crc = oggCrc32(out)
  for (let i = 0; i < 4; i++) out[22 + i] = (crc >>> (8 * i)) & 0xff
  return out
}

/** Re-page an Ogg Opus file so one audio packet is split across two
 *  pages (the page header sits in the middle of the packet). */
function splitOneAudioPacket(bytes: Uint8Array): { bytes: Uint8Array; packetIndex: number } {
  const gen = walkOggPackets(bytes)
  let next = gen.next()
  while (!next.done) next = gen.next()
  const walked = next.value
  const packets = walked.packets
  const target = packets.findIndex((p, i) => i >= 2 && p.size > 300 && p.size % 255 !== 0)
  if (target < 0) throw new Error('no splittable Opus packet in fixture')
  const serial = walked.selectedSerial
  const lastGranule =
    [...walked.pages].reverse().find((p) => p.granulepos !== -1)?.granulepos ?? 0
  const pages: Uint8Array[] = []
  let sequence = 0
  const push = (flags: number, granule: number, lacing: number[], payload: Uint8Array) => {
    pages.push(page({ serial, sequence: sequence++, flags, granule, lacing, payload }))
  }
  push(0x02, 0, lacingFor(packets[0]!.size), readOggPacketBytes(bytes, packets[0]!))
  push(0x00, 0, lacingFor(packets[1]!.size), readOggPacketBytes(bytes, packets[1]!))
  for (let i = 2; i < packets.length; i++) {
    const packet = packets[i]!
    const data = readOggPacketBytes(bytes, packet)
    const last = i === packets.length - 1
    if (i === target) {
      const split = 255 * Math.max(1, Math.floor(packet.size / 510))
      const first = data.subarray(0, split)
      const second = data.subarray(split)
      push(0x00, -1, new Array(split / 255).fill(255), first)
      push(0x01, last ? lastGranule : -1, lacingFor(second.length), second)
    } else {
      push(0x00, last ? lastGranule : -1, lacingFor(data.length), data)
    }
  }
  const length = pages.reduce((n, p) => n + p.length, 0)
  const out = new Uint8Array(length)
  let at = 0
  for (const p of pages) {
    out.set(p, at)
    at += p.length
  }
  return { bytes: out, packetIndex: target - 2 }
}

describe('Opus packets spanning Ogg pages', () => {
  it('decodes the logical packet bytes, not the intervening page header', () => {
    const original = new Uint8Array(readFileSync(join(corpus, 'hifi-stereo.opus')))
    const split = splitOneAudioPacket(original)
    const originalModel = decodeOpus(original, 'original.opus')
    const splitModel = decodeOpus(split.bytes, 'split.opus')
    expect(splitModel.error).toBeUndefined()
    const packet = splitModel.container.audioPackets[split.packetIndex]!
    expect(packet.parts!.length).toBeGreaterThan(1)
    expect(packet.data).toBeDefined()

    const expected = decodeOpusPcm(original, originalModel.container).pcm
    const actual = decodeOpusPcm(split.bytes, splitModel.container).pcm
    expect(actual.length).toBe(expected.length)
    expect([...actual]).toEqual([...expected])

    // The step anchors must be real file fragments, not packet-local
    // offsets (which would point into the file header or page headers).
    const decode = startOpusStreamDecode(splitModel.container)
    decodeOpusSegment(decode, split.bytes, splitModel.container, 0, 20)
    const decoded = decodeOpusPacketSteps(split.bytes, splitModel.container, decode, split.packetIndex)
    const inFragment = (bit: number) =>
      packet.parts!.some((part) => bit >= part.start * 8 && bit <= part.end * 8)
    expect(decoded.steps.length).toBeGreaterThan(0)
    for (const step of decoded.steps) {
      expect(inFragment(step.bitStart), `${step.type} start ${step.bitStart}`).toBe(true)
      expect(inFragment(step.bitEnd), `${step.type} end ${step.bitEnd}`).toBe(true)
    }
  })
})
