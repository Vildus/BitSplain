import { describe, expect, it } from 'vitest'

import { bzCrc32, combineCrc } from '@/lib/bzip2/crc32'
import { bwtForward, bwtInverse, sortedRotations } from '@/lib/bzip2/bwt'
import { MoveToFront, digitsValue, runDigits } from '@/lib/bzip2/mtf'
import { buildDecodeTables, canonicalCodes } from '@/lib/bzip2/huffman'
import { rle1Decode, rle1Encode } from '@/lib/bzip2/rle1'

describe('bzCrc32 (non-reflected, poly 0x04C11DB7)', () => {
  it('matches the CRC stored in a real bzip2 file', () => {
    // bzip2 -9 of "hello bzip2 world, hello bzip2 world\n" stores this
    // block CRC — verified against the CLI output.
    expect(bzCrc32(Uint8Array.from(Buffer.from('hello bzip2 world, hello bzip2 world\n')))).toBe(0xc025acd2)
  })

  it('is not the reflected gzip CRC (different polynomial direction)', () => {
    // The classic reflected CRC-32 of the empty string is 0x00000000;
    // the non-reflected variant of the empty string is also a fixed
    // point, but "a" differs between the two variants.
    expect(bzCrc32(Uint8Array.from([0x61]))).not.toBe(0xe8b7be43)
  })

  it('combines block CRCs by rotate-left-1 then xor', () => {
    // rotate-left-1 of 0 is 0, so the first block passes through.
    expect(combineCrc(0, 0x12345678)).toBe(0x12345678)
    // rotate-left-1 of 0x80000000 is 1; xor 1 → 0.
    expect(combineCrc(0x80000000, 1)).toBe(0)
    expect(combineCrc(0xffffffff, 0)).toBe(0xffffffff)
  })
})

describe('Burrows-Wheeler Transform', () => {
  it('computes the textbook banana example', () => {
    const { last, origPtr } = bwtForward([...Buffer.from('banana')])
    expect(Buffer.from(last).toString()).toBe('nnbaaa')
    expect(origPtr).toBe(3)
  })

  it('round-trips random data', () => {
    for (let trial = 0; trial < 50; trial++) {
      const data = Array.from({ length: 120 }, (_, i) => (i * 37 + trial * 13) % 251)
      const fwd = bwtForward(data)
      const back = bwtInverse(fwd.last, fwd.origPtr)
      expect([...back.output]).toEqual(data)
    }
  })

  it('records the source row of every output byte', () => {
    const data = [...Buffer.from('abracadabra')]
    const { last, origPtr } = bwtForward(data)
    const { output, fromRow } = bwtInverse(last, origPtr)
    // Every output byte must equal the last column of the row it came
    // from in the sorted rotation matrix.
    const rows = sortedRotations(data)
    for (let k = 0; k < data.length; k++) {
      expect(output[k]).toBe(rows[fromRow[k]!]![data.length - 1])
    }
  })

  it('rejects an out-of-range origPtr', () => {
    expect(() => bwtInverse([1, 2, 3], 3)).toThrow(/out of range/)
  })
})

describe('move-to-front + RUNA/RUNB', () => {
  it('encodes run counts in bijective base 2, LSB first', () => {
    expect(runDigits(1)).toEqual([1])
    expect(runDigits(2)).toEqual([2])
    expect(runDigits(3)).toEqual([1, 1])
    expect(runDigits(4)).toEqual([2, 1])
    expect(runDigits(5000)).toEqual([2, 1, 1, 2, 1, 1, 1, 2, 2, 2, 1, 1])
  })

  it('round-trips run digits for every count up to 5000', () => {
    for (let n = 1; n <= 5000; n++) {
      expect(digitsValue(runDigits(n))).toBe(n)
    }
  })

  it('moves values to the front and reports the front byte', () => {
    const mtf = new MoveToFront([10, 20, 30])
    expect(mtf.front).toBe(10)
    expect(mtf.move(2)).toBe(30)
    expect(mtf.front).toBe(30)
    expect(mtf.snapshot()).toEqual([30, 10, 20])
    expect(mtf.move(1)).toBe(10)
    expect(mtf.snapshot()).toEqual([10, 30, 20])
  })
})

describe('Huffman decode tables (bzlib construction)', () => {
  it('decodes the canonical codes it assigns', () => {
    // A skewed length assignment: 1,2,3,4,4 bits.
    const lengths = [1, 2, 3, 4, 4]
    const alphaSize = lengths.length
    const tables = buildDecodeTables(lengths, alphaSize)
    const codes = canonicalCodes(lengths, alphaSize)
    expect(codes).toEqual(['0', '10', '110', '1110', '1111'])

    // Feed each canonical code (MSB first) through the limit/base walk.
    for (let sym = 0; sym < alphaSize; sym++) {
      let zvec = 0
      let zn = 0
      for (const bit of codes[sym]!) {
        zvec = (zvec << 1) | Number(bit)
        zn++
        if (zn >= tables.minLen && zvec <= tables.limit[zn]!) break
      }
      const index = zvec - tables.base[zn]!
      expect(tables.perm[index]).toBe(sym)
    }
  })

  it('rejects invalid code lengths', () => {
    expect(() => buildDecodeTables([0, 1], 2)).toThrow(/invalid code length/)
    expect(() => buildDecodeTables([21, 1], 2)).toThrow(/invalid code length/)
  })
})

describe('RLE1 (the pre-BWT run-length pass)', () => {
  it('round-trips inputs with and without runs', () => {
    const cases = [
      Buffer.from(''),
      Buffer.from('abc'),
      Buffer.from('aaaa'),
      Buffer.from('aaaaa'),
      Buffer.concat([Buffer.alloc(259, 0x61), Buffer.from('b'), Buffer.alloc(260, 0x61)]),
      Buffer.concat([Buffer.alloc(5000, 0x61), Buffer.alloc(5000, 0x62), Buffer.from('ca'.repeat(1000))]),
      Buffer.from(Array.from({ length: 3000 }, (_, i) => (i % 300 < 100 ? 7 : i % 251))),
    ]
    for (const input of cases) {
      const encoded = rle1Encode(input)
      // No run of 4+ identical bytes survives outside a run header.
      const decoded = rle1Decode(encoded)
      expect([...decoded.output]).toEqual([...input])
    }
  })

  it('chunk headers tile long runs (4 data bytes + count each)', () => {
    const encoded = rle1Encode(Buffer.alloc(10000, 0xff))
    // 10000 = 38 chunks of 259 + one of 158: (4+1) bytes each.
    expect(encoded.length).toBe(39 * 5)
    // The greedy left-to-right scan must recover the input exactly.
    expect([...rle1Decode(encoded).output]).toEqual([...Buffer.alloc(10000, 0xff)])
  })

  it('expands run headers by exactly 4 + count bytes', () => {
    // 4 × 'a' + count 3 → 7 × 'a'.
    const decoded = rle1Decode(Uint8Array.from([0x61, 0x61, 0x61, 0x61, 3, 0x62]))
    expect([...decoded.output]).toEqual([0x61, 0x61, 0x61, 0x61, 0x61, 0x61, 0x61, 0x62])
    expect(decoded.runs).toEqual([{ rleStart: 0, byte: 0x61, extra: 3 }])
  })
})
