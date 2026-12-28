import { describe, expect, it } from 'vitest'

import { VorbisBitReader } from '@/lib/vorbis/bit-reader'
import {
  codebookDecodeTable,
  codebookValues,
  parseCodebook,
  readCodebookEntry,
  type VorbisCodebook,
} from '@/lib/vorbis/codebook'
import { decodeResidue } from '@/lib/vorbis/residue'
import type { VorbisSetup } from '@/lib/vorbis/setup'
import { decodeVorbisPacket } from '@/lib/vorbis/packet'

class BitWriter {
  private bits: number[] = []
  write(value: number, count: number): void {
    for (let i = 0; i < count; i++) this.bits.push((value >>> i) & 1)
  }
  bytes(): Uint8Array {
    const out = new Uint8Array(Math.ceil(this.bits.length / 8))
    for (let i = 0; i < this.bits.length; i++) out[i >> 3]! |= this.bits[i]! << (i & 7)
    return out
  }
}

function book(lengths: number[], extra: Partial<VorbisCodebook> = {}): VorbisCodebook {
  const used = lengths.filter((l) => l > 0)
  return {
    index: 0,
    dimensions: 1,
    entries: lengths.length,
    ordered: false,
    sparse: false,
    lengths: Uint8Array.from(lengths),
    lookupType: 0,
    minValue: 0,
    deltaValue: 0,
    valueBits: 0,
    sequenceP: false,
    multiplicands: [],
    usedEntries: used.length,
    minLength: used.length ? Math.min(...used) : 0,
    maxLength: used.length ? Math.max(...used) : 0,
    ...extra,
  }
}

describe('Vorbis codebook edge cases', () => {
  it('rejects underpopulated and overpopulated trees', () => {
    expect(() => codebookDecodeTable(book([1, 2]))).toThrow(/underpopulated/)
    expect(() => codebookDecodeTable(book([1, 1, 2]))).toThrow(/overpopulated/)
  })

  it('accepts the single-entry length-1 extension and sinks either bit', () => {
    const cb = book([1])
    expect(() => codebookDecodeTable(cb)).not.toThrow()
    for (const byte of [0, 1]) {
      const reader = new VorbisBitReader(Uint8Array.from([byte]))
      const read = readCodebookEntry(reader, cb)!
      expect(read.entry).toBe(0)
      expect(read.codeLen).toBe(1)
      expect(reader.pos).toBe(1)
    }
  })

  it('accepts a complete tree whose leaves are at depth 32', () => {
    const lengths = [...Array.from({ length: 31 }, (_, i) => i + 1), 32, 32]
    const cb = book(lengths)
    const table = codebookDecodeTable(cb)
    expect(table.get(32)?.size).toBe(2)
  })

  it('parses an ordered codebook whose final run is length 32', () => {
    const w = new BitWriter()
    w.write(0x564342, 24)
    w.write(1, 16) // dimensions
    w.write(33, 24) // entries
    w.write(1, 1) // ordered
    w.write(0, 5) // first length = 1
    for (let length = 1; length <= 31; length++) {
      const remaining = 33 - (length - 1)
      w.write(1, ilogTest(remaining))
    }
    w.write(2, ilogTest(2)) // two entries at length 32
    w.write(0, 4) // lookup type 0
    const { codebook } = parseCodebook(new VorbisBitReader(w.bytes()), 0)
    expect(codebook.maxLength).toBe(32)
    expect(codebook.entries).toBe(33)
    expect(codebook.lengths[32]).toBe(32)
    expect(() => codebookDecodeTable(codebook)).not.toThrow()
  })

  it('rejects zero dimensions and truncated length lists', () => {
    const zero = new BitWriter()
    zero.write(0x564342, 24)
    zero.write(0, 16)
    zero.write(1, 24)
    zero.write(0, 1)
    zero.write(0, 1)
    expect(() => parseCodebook(new VorbisBitReader(zero.bytes()), 0)).toThrow(/zero dimensions/)

    const truncated = new BitWriter()
    truncated.write(0x564342, 24)
    truncated.write(1, 16)
    truncated.write(1000, 24)
    truncated.write(0, 1)
    truncated.write(0, 1)
    expect(() => parseCodebook(new VorbisBitReader(truncated.bytes()), 0)).toThrow(/do not fit/)
  })

  it('type-2 VQ entries index the explicit quantizer table', () => {
    const cb = book([1], {
      dimensions: 2,
      entries: 2,
      lookupType: 2,
      multiplicands: [1, 2, 3, 4],
      minValue: 0,
      deltaValue: 1,
    })
    expect(codebookValues(cb, 0)).toEqual([1, 2])
    expect(codebookValues(cb, 1)).toEqual([3, 4])
  })
})

function ilogTest(n: number): number {
  let bits = 0
  while (n > 0) {
    bits++
    n >>>= 1
  }
  return bits
}

function residueSetup(type: 0 | 1 | 2, partitionSize = 4): VorbisSetup {
  const classbook = book([1], { index: 0, dimensions: 2 })
  const stage = book([1], {
    index: 1,
    dimensions: 2,
    lookupType: 2,
    minValue: 0,
    deltaValue: 1,
    multiplicands: [1, 2],
  })
  return {
    codebooks: [classbook, stage],
    timeDomains: [0],
    floors: [],
    residues: [
      {
        type,
        begin: 0,
        end: partitionSize,
        partitionSize,
        classifications: 1,
        classbook: 0,
        cascade: [1],
        books: [[1]],
      },
    ],
    mappings: [],
    modes: [],
    modeBits: 0,
  }
}

describe('Vorbis residue formats', () => {
  it('type 0 scatters VQ vectors by dimension stride', () => {
    // class word (one bit), then two vectors (one bit each).
    const reader = new VorbisBitReader(Uint8Array.from([0b00000100]))
    const result = decodeResidue(reader, residueSetup(0), 0, [0], [true], 8, 0, 0)
    expect([...result.vectors[0]!]).toEqual([1, 1, 2, 2])
  })

  it('type 1 writes consecutive VQ vectors in the partition', () => {
    const reader = new VorbisBitReader(Uint8Array.from([0b00000100]))
    const result = decodeResidue(reader, residueSetup(1), 0, [0], [true], 8, 0, 0)
    expect([...result.vectors[0]!]).toEqual([1, 2, 1, 2])
  })

  it('a partial final VQ vector does not spill into the next partition', () => {
    // partition size 5, dimension 2 -> three vectors, the last writes
    // only one scalar (libvorbis's decodev_add guard).
    const reader = new VorbisBitReader(Uint8Array.from([0b00000000]))
    const result = decodeResidue(reader, residueSetup(1, 5), 0, [0], [true], 12, 0, 0)
    expect([...result.vectors[0]!]).toEqual([1, 2, 1, 2, 1, 0])
  })
})

describe('Vorbis reserved packets', () => {
  it('ignores a non-audio packet without touching PCM state', () => {
    const setup = residueSetup(0)
    const id = {
      version: 0,
      channels: 1,
      sampleRate: 48000,
      bitrateMaximum: 0,
      bitrateNominal: 0,
      bitrateMinimum: 0,
      blocksize0: 256,
      blocksize1: 2048,
    }
    const decoded = decodeVorbisPacket(setup, id, {
      index: 3,
      data: Uint8Array.from([1]),
      byteStart: 0,
      size: 1,
      complete: true,
      pageSpan: [0, 0],
      bitAt: (bit) => bit,
      bitEndAt: (bit) => bit,
    })
    expect(decoded.ignored).toBe(true)
    expect(decoded.channels).toEqual([])
  })
})
