import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { codebookDecodeTable, codebookValues, type VorbisCodebook } from '@/lib/vorbis/codebook'
import { FLOOR1_INVERSE_DB } from '@/lib/vorbis/floor'
import { readXiphLacedSizes, writeXiphLacedSizes } from '@/lib/ogg/xiph-lacing'
import { decodeVorbis } from '@/lib/vorbis/vorbis-model'
import { ensureCorpus, runScript } from '../helpers/corpus'

const corpus = ensureCorpus('vorbis-corpus', () => {
  runScript('make-vorbis-corpus.py')
})

function codebookWith(lengths: number[]): VorbisCodebook {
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
    usedEntries: lengths.filter((l) => l > 0).length,
    minLength: Math.min(...lengths.filter((l) => l > 0)),
    maxLength: Math.max(...lengths),
  }
}

describe('Vorbis codebooks', () => {
  it('assigns codewords in entry order, not length-sorted order', () => {
    // The spec's worked example (section 3.2.1).
    const table = codebookDecodeTable(codebookWith([2, 4, 4, 4, 4, 2, 3, 3]))
    const code = (entry: number) => {
      for (const [length, byLength] of table) {
        for (const [value, symbol] of byLength) {
          if (symbol === entry) return value.toString(2).padStart(length, '0')
        }
      }
      return null
    }
    expect(code(0)).toBe('00')
    expect(code(1)).toBe('0100')
    expect(code(2)).toBe('0101')
    expect(code(3)).toBe('0110')
    expect(code(4)).toBe('0111')
    expect(code(5)).toBe('10')
    expect(code(6)).toBe('110')
    expect(code(7)).toBe('111')
  })

  it('uses the type-1 quantizer table for VQ vectors', () => {
    const model = decodeVorbis(
      new Uint8Array(readFileSync(join(corpus, 'tone-44k-mono.ogg'))),
      'tone.ogg',
    )
    const cb = model.setup.codebooks[34]!
    expect(cb.lookupType).toBe(1)
    // libvorbis's _book_unquantize indexes the quantizer table with the
    // entry's base-`lookupValues` digits; these two entries differ only
    // in the first digit.
    expect(codebookValues(cb, 73)).toEqual([-11, 0, 11, 11])
    expect(codebookValues(cb, 69)).toEqual([0, 11, -11, 11])
  })

  it('generates the inverse-dB table from its formula', () => {
    expect(FLOOR1_INVERSE_DB[255]).toBe(1)
    expect(FLOOR1_INVERSE_DB[0]).toBeCloseTo(1.0649863e-7, 12)
    expect(FLOOR1_INVERSE_DB[1]).toBeCloseTo(1.1341951e-7, 12)
    for (let i = 1; i < 256; i++) {
      expect(FLOOR1_INVERSE_DB[i]!).toBeGreaterThan(FLOOR1_INVERSE_DB[i - 1]!)
    }
  })
})

describe('Xiph lacing sizes', () => {
  it('round-trips 255-byte runs', () => {
    const sizes = [0, 1, 254, 255, 256, 510, 511, 65025]
    const bytes = Uint8Array.from(writeXiphLacedSizes(sizes))
    const parsed = readXiphLacedSizes(bytes, 0, sizes.length, bytes.length)
    expect(parsed).not.toBeNull()
    expect(parsed!.sizes).toEqual(sizes)
    expect(parsed!.at).toBe(bytes.length)
  })

  it('rejects a truncated run', () => {
    expect(readXiphLacedSizes(Uint8Array.from([255, 255]), 0, 1, 2)).toBeNull()
  })
})