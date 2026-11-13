import { describe, expect, it } from 'vitest'

import {
  CODE_LENGTH_ALPHABET_ORDER,
  DIST_BASE,
  DIST_EXTRA,
  LENGTH_BASE,
  LENGTH_EXTRA,
  fixedDistLengths,
  fixedLitLenLengths,
} from '@/lib/deflate/constants'

describe('RFC 1951 constant tables', () => {
  it('LENGTH_BASE matches the spec (symbols 257..285)', () => {
    expect(LENGTH_BASE).toEqual([
      3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115,
      131, 163, 195, 227, 258,
    ])
  })

  it('LENGTH_EXTRA matches the spec', () => {
    expect(LENGTH_EXTRA).toEqual([
      0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
    ])
    expect(LENGTH_EXTRA.length).toBe(LENGTH_BASE.length)
  })

  it('DIST_BASE matches the spec (symbols 0..29)', () => {
    expect(DIST_BASE).toEqual([
      1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537,
      2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577,
    ])
  })

  it('DIST_EXTRA matches the spec', () => {
    expect(DIST_EXTRA).toEqual([
      0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12,
      13, 13,
    ])
    expect(DIST_EXTRA.length).toBe(DIST_BASE.length)
  })

  it('length/distance symbol ranges cover all codes', () => {
    expect(LENGTH_BASE.length).toBe(285 - 257 + 1)
    expect(DIST_BASE.length).toBe(30)
  })

  it('CODE_LENGTH_ALPHABET_ORDER is the RFC 1951 3.2.7 permutation', () => {
    expect(CODE_LENGTH_ALPHABET_ORDER).toEqual([
      16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15,
    ])
    // It must be a permutation of 0..18.
    expect([...CODE_LENGTH_ALPHABET_ORDER].sort((a, b) => a - b)).toEqual([...Array(19)].map((_, i) => i))
  })

  it('fixedLitLenLengths matches RFC 1951 3.2.6', () => {
    const lengths = fixedLitLenLengths()
    expect(lengths.length).toBe(288)
    for (let i = 0; i < 144; i++) expect(lengths[i]).toBe(8)
    for (let i = 144; i < 256; i++) expect(lengths[i]).toBe(9)
    for (let i = 256; i < 280; i++) expect(lengths[i]).toBe(7)
    for (let i = 280; i < 288; i++) expect(lengths[i]).toBe(8)
  })

  it('fixedDistLengths assigns 5-bit codes to all 32 slots', () => {
    const lengths = fixedDistLengths()
    expect(lengths.length).toBe(32)
    expect(lengths.every((l) => l === 5)).toBe(true)
  })
})
