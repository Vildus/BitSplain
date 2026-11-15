import { describe, expect, it } from 'vitest'

import {
  displayChar,
  formatBitPosition,
  formatBytes,
  groupBinary,
  hex,
  hexList,
  literalMeaning,
} from '@/utils/format'

describe('format utils', () => {
  it('formatBytes scales nicely', () => {
    expect(formatBytes(0)).toBe('0 B')
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(2048)).toBe('2.0 KiB')
    expect(formatBytes(3 * 1024 * 1024)).toBe('3.00 MiB')
  })

  it('formatBitPosition locates a bit inside its byte', () => {
    expect(formatBitPosition(0)).toBe('byte 0')
    expect(formatBitPosition(16)).toBe('byte 2')
    expect(formatBitPosition(83)).toBe('byte 10, bit 3')
  })

  it('hex formats bytes', () => {
    expect(hex(0)).toBe('00')
    expect(hex(10)).toBe('0A')
    expect(hex(255)).toBe('FF')
    expect(hexList([0x1f, 0x8b, 0x08])).toBe('1F 8B 08')
    expect(hexList(Uint8Array.from([0xde, 0xad]))).toBe('DE AD')
  })

  it('displayChar renders printable chars and substitutes the rest', () => {
    expect(displayChar(65)).toBe('A')
    expect(displayChar(0x7e)).toBe('~')
    expect(displayChar(0)).toBe('·')
    expect(displayChar(0x0a)).toBe('⏎')
    expect(displayChar(0x09)).toBe('⇥')
  })

  it('literalMeaning renders readable tokens for literals', () => {
    expect(literalMeaning(0x41)).toBe('A')
    expect(literalMeaning(0x20)).toBe('<space>')
    expect(literalMeaning(0x0a)).toBe('newline')
    expect(literalMeaning(0x09)).toBe('tab')
    expect(literalMeaning(0x00)).toBe('0x00')
    expect(literalMeaning(0xff)).toBe('0xff')
    expect(literalMeaning(0x7f)).toBe('0x7f')
    expect(literalMeaning(0x21)).toBe('!')
  })

  it('groupBinary inserts spaces between quartets', () => {
    expect(groupBinary('0000000')).toBe('0000 000')
    expect(groupBinary('110010000')).toBe('1100 1000 0')
    expect(groupBinary('')).toBe('')
  })
})
