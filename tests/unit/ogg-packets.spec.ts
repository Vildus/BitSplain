import { describe, expect, it } from 'vitest'

import { OGG_HEADER_SIZE, oggCrc32 } from '@/lib/ogg/decode-ogg'
import {
  oggPacketBitToFileBit,
  oggPacketBitToFileBitEnd,
  readOggPacketBytes,
  walkOggPackets,
} from '@/lib/ogg/packets'

function page(opts: {
  serial: number
  sequence: number
  flags: number
  lacing: number[]
  payload: Uint8Array
  granule?: number
}): Uint8Array {
  const headerLen = OGG_HEADER_SIZE + opts.lacing.length
  const out = new Uint8Array(headerLen + opts.payload.length)
  out.set([0x4f, 0x67, 0x67, 0x53], 0) // OggS
  out[4] = 0
  out[5] = opts.flags
  const granule = opts.granule ?? 0
  for (let i = 0; i < 8; i++) out[6 + i] = Math.floor(granule / 2 ** (8 * i)) & 0xff
  for (let i = 0; i < 4; i++) out[14 + i] = (opts.serial >>> (8 * i)) & 0xff
  for (let i = 0; i < 4; i++) out[18 + i] = (opts.sequence >>> (8 * i)) & 0xff
  out[26] = opts.lacing.length
  out.set(opts.lacing, OGG_HEADER_SIZE)
  out.set(opts.payload, headerLen)
  const crc = oggCrc32(out)
  for (let i = 0; i < 4; i++) out[22 + i] = (crc >>> (8 * i)) & 0xff
  return out
}

describe('shared Ogg packet framing', () => {
  it('assembles a packet split across pages without the page headers', () => {
    const packet = Uint8Array.from({ length: 300 }, (_, i) => (i * 7 + 3) & 0xff)
    const first = packet.subarray(0, 255)
    const second = packet.subarray(255)
    const p0 = page({ serial: 42, sequence: 0, flags: 0x02, lacing: [255], payload: first })
    const p1 = page({ serial: 42, sequence: 1, flags: 0x01, lacing: [45], payload: second, granule: 300 })
    const bytes = new Uint8Array(p0.length + p1.length)
    bytes.set(p0, 0)
    bytes.set(p1, p0.length)

    const gen = walkOggPackets(bytes)
    let next = gen.next()
    while (!next.done) next = gen.next()
    const result = next.value
    expect(result.packets).toHaveLength(1)
    const info = result.packets[0]!
    expect(info.size).toBe(300)
    expect(info.complete).toBe(true)
    expect(info.parts).toHaveLength(2)
    expect([...readOggPacketBytes(bytes, info)]).toEqual([...packet])
    // Local bit 255*8 is the first bit of the second fragment.
    expect(oggPacketBitToFileBit(info, 255 * 8)).toBe((p0.length + OGG_HEADER_SIZE + 1) * 8)
    // The exclusive end at that boundary belongs to the first fragment,
    // not to the second page's header.
    expect(oggPacketBitToFileBitEnd(info, 255 * 8)).toBe(p0.length * 8)
  })

  it('a zero lacing value on a fresh page ends the packet at the previous data end', () => {
    const payload = Uint8Array.from({ length: 255 }, (_, i) => i & 0xff)
    const p0 = page({ serial: 7, sequence: 0, flags: 0x02, lacing: [255], payload })
    const p1 = page({ serial: 7, sequence: 1, flags: 0x01, lacing: [0], payload: new Uint8Array(0) })
    const bytes = new Uint8Array(p0.length + p1.length)
    bytes.set(p0, 0)
    bytes.set(p1, p0.length)
    const gen = walkOggPackets(bytes)
    let next = gen.next()
    while (!next.done) next = gen.next()
    const packet = next.value.packets[0]!
    expect(packet.complete).toBe(true)
    expect(packet.size).toBe(255)
    expect(packet.end).toBe(p0.length)
    expect([...readOggPacketBytes(bytes, packet)]).toEqual([...payload])
  })

  it('reports sequence gaps and continuation mismatches instead of hiding them', () => {
    const payload = Uint8Array.from([1, 2, 3])
    const p0 = page({ serial: 9, sequence: 0, flags: 0x02, lacing: [3], payload })
    const p1 = page({ serial: 9, sequence: 2, flags: 0x00, lacing: [3], payload })
    const bytes = new Uint8Array(p0.length + p1.length)
    bytes.set(p0, 0)
    bytes.set(p1, p0.length)
    const gen = walkOggPackets(bytes)
    const steps = []
    let next = gen.next()
    while (!next.done) {
      steps.push(next.value)
      next = gen.next()
    }
    expect(steps.some((s) => s.type === 'decode:error' && s.message.includes('sequence'))).toBe(true)
  })

  it('keeps the partial packet when a page fails to continue it', () => {
    const p0 = page({ serial: 3, sequence: 0, flags: 0x02, lacing: [255], payload: new Uint8Array(255) })
    const p1 = page({ serial: 3, sequence: 1, flags: 0x00, lacing: [1], payload: Uint8Array.from([7]) })
    const bytes = new Uint8Array(p0.length + p1.length)
    bytes.set(p0, 0)
    bytes.set(p1, p0.length)
    const gen = walkOggPackets(bytes)
    let next = gen.next()
    while (!next.done) next = gen.next()
    const result = next.value
    expect(result.packets).toHaveLength(2)
    expect(result.packets[0]!.complete).toBe(false)
    expect(result.packets[0]!.size).toBe(255)
    expect(result.packets[1]!.complete).toBe(true)
    expect(result.packets[1]!.size).toBe(1)
  })

  it('reads a negative granule position as signed', () => {
    const p0 = page({ serial: 1, sequence: 0, flags: 0x02, lacing: [1], payload: Uint8Array.from([0]), granule: -100 })
    const gen = walkOggPackets(p0)
    let next = gen.next()
    while (!next.done) next = gen.next()
    expect(next.value.pages[0]!.granulepos).toBe(-100)
  })
})