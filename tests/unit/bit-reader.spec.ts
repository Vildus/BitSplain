import { describe, expect, it } from 'vitest'

import { BitReader, BitReaderError } from '@/lib/bit-reader'

describe('BitReader', () => {
  it('reads bits LSB-first within each byte', () => {
    // 0xB5 = 10110101b; first bit read is the least significant one.
    const reader = new BitReader(Uint8Array.from([0xb5]))
    expect([...Array(8)].map(() => reader.readBit())).toEqual([1, 0, 1, 0, 1, 1, 0, 1])
  })

  it('continues across byte boundaries', () => {
    // 0x01 = 00000001b, 0x81 = 10000001b
    const reader = new BitReader(Uint8Array.from([0x01, 0x81]))
    reader.readBits(7) // bits 0..6 of byte 0
    expect(reader.readBit()).toBe(0) // bit 7 of byte 0
    expect(reader.readBit()).toBe(1) // bit 0 of byte 1
  })

  it('readBits packs LSB-first', () => {
    // Bits (LSB first): 1,0,1,1 → value 0b1101 = 13
    const reader = new BitReader(Uint8Array.from([0b00001101]))
    expect(reader.readBits(4)).toBe(13)
  })

  it('reads a 16-bit value spanning three bytes', () => {
    const bytes = Uint8Array.from([0b11111111, 0b10000000, 0b00000001])
    const reader = new BitReader(bytes)
    reader.readBit() // consume 1 bit (byte0 bit0)
    // Remaining 9 bits in stream order: byte0 bits 1-7 (all 1), byte1 bit0 (0), byte1 bit1 (0)
    // value = 0b1111111 = 127
    expect(reader.readBits(9)).toBe(127)
  })

  it('peekBits does not consume', () => {
    const reader = new BitReader(Uint8Array.from([0xff, 0x00]))
    expect(reader.peekBits(8)).toBe(0xff)
    expect(reader.peekBits(8)).toBe(0xff)
    expect(reader.readBits(8)).toBe(0xff)
    expect(reader.readBits(8)).toBe(0x00)
  })

  it('alignToByte pads to the next byte boundary', () => {
    const reader = new BitReader(Uint8Array.from([0xff, 0xff, 0xff]))
    reader.readBits(3)
    const skipped = reader.alignToByte()
    expect(skipped).toBe(5)
    expect(reader.bitPosition).toBe(8)
    reader.readBits(1)
    expect(reader.alignToByte()).toBe(7)
    expect(reader.bitPosition).toBe(16)
  })

  it('readAlignedBytes requires byte alignment and returns a view', () => {
    const bytes = Uint8Array.from([1, 2, 3, 4, 5])
    const reader = new BitReader(bytes)
    const first = reader.readAlignedBytes(2)
    expect([...first]).toEqual([1, 2])
    expect(reader.bitPosition).toBe(16)
    expect(() => {
      const r = new BitReader(bytes, 4)
      r.readAlignedBytes(1)
    }).toThrow(/alignment/)
  })

  it('throws with the bit position when input is exhausted', () => {
    const reader = new BitReader(Uint8Array.from([0xff]))
    reader.readBits(8)
    try {
      reader.readBit()
      expect.unreachable()
    } catch (error) {
      expect(error).toBeInstanceOf(BitReaderError)
      expect((error as BitReaderError).bitPosition).toBe(8)
      expect((error as BitReaderError).message).toContain('bit 8')
    }
  })

  it('supports a start offset into a larger stream', () => {
    const bytes = Uint8Array.from([0x00, 0x00, 0b101])
    const reader = new BitReader(bytes, 16)
    expect(reader.readBits(3)).toBe(5)
  })

  it('honours a restricted readable window', () => {
    const reader = new BitReader(Uint8Array.from([0xff, 0xff]), 0, 8)
    expect(reader.bitsRemaining).toBe(8)
    reader.readBits(8)
    expect(reader.exhausted).toBe(true)
    expect(() => reader.readBit()).toThrow(BitReaderError)
  })
})
