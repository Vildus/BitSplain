import { describe, expect, it } from 'vitest'

import { BitReader } from '@/lib/bit-reader'
import { HuffmanError, HuffmanTable } from '@/lib/huffman'
import { fixedDistLengths, fixedLitLenLengths } from '@/lib/deflate/constants'

import { BitWriter } from '../helpers/gz'

describe('HuffmanTable', () => {
  it('assigns canonical codes to the fixed literal/length alphabet (RFC 1951 3.2.6)', () => {
    const table = HuffmanTable.fromLengths(fixedLitLenLengths())
    const info = table.toInfo('fixed literal/length')
    const bySymbol = new Map(info.entries.map((e) => [e.symbol, e]))

    // 7-bit codes 0000000..0010111 go to symbols 256..279
    expect(bySymbol.get(256)!.codeBinary).toBe('0000000')
    expect(bySymbol.get(279)!.codeBinary).toBe('0010111')
    // 8-bit codes start at 00110000 for symbols 0..143
    expect(bySymbol.get(0)!.codeBinary).toBe('00110000')
    expect(bySymbol.get(143)!.codeBinary).toBe('10111111')
    // symbols 280..287 continue the 8-bit range
    expect(bySymbol.get(280)!.codeBinary).toBe('11000000')
    expect(bySymbol.get(287)!.codeBinary).toBe('11000111')
    // 9-bit codes for 144..255
    expect(bySymbol.get(144)!.codeBinary).toBe('110010000')
    expect(bySymbol.get(255)!.codeBinary).toBe('111111111')
    expect(table.complete).toBe(true)
  })

  it('assigns 5-bit codes to the fixed distance alphabet', () => {
    const table = HuffmanTable.fromLengths(fixedDistLengths())
    const info = table.toInfo('fixed distance')
    expect(info.entries[0]!.symbol).toBe(0)
    expect(info.entries[0]!.codeBinary).toBe('00000')
    expect(info.entries[31]!.codeBinary).toBe('11111')
    expect(table.complete).toBe(true)
  })

  it('lists entries sorted by (length, symbol) with canonical codes', () => {
    // lengths: symbol0=2, symbol1=1, symbol2=2 → complete code (1/2 + 2/4 = 1)
    const table = HuffmanTable.fromLengths([2, 1, 2])
    const info = table.toInfo('test')
    expect(info.entries.map((e) => [e.symbol, e.codeBinary, e.codeLength])).toEqual([
      [1, '0', 1],
      [0, '10', 2],
      [2, '11', 2],
    ])
    expect(table.complete).toBe(true)
  })

  it('decodes codes written MSB-first', () => {
    // Kraft sum: 1/2 + 1/4 + 1/8 + 2/16 = 1 (complete)
    // codes: sym1='0', sym2='10', sym0='110', sym3='1110', sym4='1111'
    const table = HuffmanTable.fromLengths([3, 1, 2, 4, 4])
    const writer = new BitWriter()
    writer.writeCode('110') // symbol 0
    writer.writeCode('0') // symbol 1
    writer.writeCode('1111') // symbol 4
    writer.writeCode('10') // symbol 2
    const reader = new BitReader(writer.toUint8Array())
    expect(table.decode(reader)).toBe(0)
    expect(table.decode(reader)).toBe(1)
    expect(table.decode(reader)).toBe(4)
    expect(table.decode(reader)).toBe(2)
  })

  it('builds a complete code from arbitrary lengths', () => {
    // Kraft sum: 1/2 + 1/4 + 1/8 + 1/8 = 1
    const table = HuffmanTable.fromLengths([1, 2, 3, 3])
    expect(table.complete).toBe(true)
    expect(table.empty).toBe(false)
    expect(table.symbolCount).toBe(4)
  })

  it('rejects over-subscribed code sets (Kraft sum > 1)', () => {
    // count[1]=2, count[2]=1 → 2/2 + 1/4 > 1
    expect(() => HuffmanTable.fromLengths([1, 1, 2])).toThrow(HuffmanError)
    expect(() => HuffmanTable.fromLengths([1, 2, 3, 4, 5, 5, 5])).toThrow(/over-subscribed/)
    // [1,2,3,4,5,5] is exactly complete (Kraft sum = 1) and must NOT throw.
    expect(() => HuffmanTable.fromLengths([1, 2, 3, 4, 5, 5])).not.toThrow()
  })

  it('allows incomplete code sets (common for distance tables)', () => {
    // A single 1-bit code: Kraft sum 1/2, incomplete but legal.
    const table = HuffmanTable.fromLengths([1])
    expect(table.complete).toBe(false)
    expect(table.symbolCount).toBe(1)
    const writer = new BitWriter()
    writer.writeCode('0')
    const reader = new BitReader(writer.toUint8Array())
    expect(table.decode(reader)).toBe(0)
  })

  it('allows fully empty tables (unused distance alphabets)', () => {
    const table = HuffmanTable.fromLengths([0, 0, 0])
    expect(table.empty).toBe(true)
    expect(table.symbolCount).toBe(0)
    expect(table.complete).toBe(false)
  })

  it('throws when decoding against an empty table', () => {
    const table = HuffmanTable.fromLengths([0, 0, 0])
    // Enough zero bits to exhaust the 15-length walk.
    expect(() => table.decode(new BitReader(Uint8Array.from([0, 0, 0, 0])))).toThrow(HuffmanError)
  })

  it('throws on an invalid code from an incomplete table', () => {
    // Single-symbol table with code '0'; the stream starts with bit 1.
    const table = HuffmanTable.fromLengths([1])
    const reader = new BitReader(Uint8Array.from([0x01, 0x00, 0x00]))
    expect(() => table.decode(reader)).toThrow(HuffmanError)
  })

  it('rejects invalid lengths', () => {
    expect(() => HuffmanTable.fromLengths([16])).toThrow(/invalid code length/)
    expect(() => HuffmanTable.fromLengths([-1])).toThrow(/invalid code length/)
  })

  it('handles a maximum-depth table (15-bit codes)', () => {
    // The deepest complete canonical code: lengths 1..14 once, then two 15s.
    // Kraft: 1/2 + 1/4 + ... + 1/2^14 + 2/2^15 = 1
    const lengths = [...Array(14)].map((_, i) => i + 1)
    lengths.push(15, 15)
    const table = HuffmanTable.fromLengths(lengths)
    expect(table.maxCodeLength).toBe(15)
    expect(table.complete).toBe(true)
    expect(table.symbolCount).toBe(16)
    // Decode the deepest codes.
    const writer = new BitWriter()
    writer.writeCode('111111111111110') // symbol 14
    writer.writeCode('111111111111111') // symbol 15
    const reader = new BitReader(writer.toUint8Array())
    expect(table.decode(reader)).toBe(14)
    expect(table.decode(reader)).toBe(15)
  })
})
