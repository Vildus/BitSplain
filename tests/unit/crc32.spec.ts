import { describe, expect, it } from 'vitest'

import { Crc32, crc32 } from '@/lib/crc32'

const enc = new TextEncoder()

describe('crc32', () => {
  it('computes the CRC-32 of the empty string', () => {
    expect(crc32(enc.encode(''))).toBe(0x00000000)
  })

  it('matches the canonical test vector "123456789"', () => {
    expect(crc32(enc.encode('123456789'))).toBe(0xcbf43926)
  })

  it('matches known digests', () => {
    expect(crc32(enc.encode('hello'))).toBe(0x3610a686)
    expect(crc32(enc.encode('The quick brown fox jumps over the lazy dog'))).toBe(0x414fa339)
  })

  it('incremental updates equal a single-shot computation', () => {
    const data = enc.encode('a much longer string, split into several pieces')
    const mid = 10
    const incremental = new Crc32()
      .update(data.subarray(0, mid))
      .update(data.subarray(mid, 20))
      .update(data.subarray(20))
      .finish()
    expect(incremental).toBe(crc32(data))
  })

  it('is order- and content-sensitive', () => {
    expect(crc32(enc.encode('ab'))).not.toBe(crc32(enc.encode('ba')))
  })

  it('gives FHCRC as the low 16 bits (RFC 1952)', () => {
    // FHCRC is defined as the lowest two bytes of the CRC-32.
    const full = crc32(enc.encode('some header bytes'))
    expect(full & 0xffff).toBe(new Crc32().update(enc.encode('some header bytes')).finish() & 0xffff)
  })
})
