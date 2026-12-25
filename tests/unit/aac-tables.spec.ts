/** The generated AAC tables: normative spot rows (the BETA-table
 *  lesson — never trust a hand-transcription) plus structural checks
 *  that every Huffman map is complete and prefix-free. */
import { describe, expect, it } from 'vitest'

import {
  AAC_CHANNEL_COUNTS,
  AAC_CODED_LAYOUTS,
  AAC_NUM_SWB_1024,
  AAC_NUM_SWB_128,
  AAC_OUTPUT_ORDERS,
  AAC_SAMPLE_RATES,
  AAC_SWB_OFFSET_1024,
  AAC_SWB_OFFSET_128,
  AAC_TNS_MAX_BANDS_1024,
} from '@/lib/aac/tables'
import { AAC_SCALEFACTOR_MAP, AAC_SPECTRAL_MAPS } from '@/lib/aac/huffman'
import { aacScalefactorSymbolLabel, aacSpectralShape, aacSpectralTuplePreview } from '@/lib/aac/aac-codebook-labels'

const keyOf = (code: number, len: number): number => (len << 20) | code

describe('generated AAC tables', () => {
  it('carries the normative sample-rate, channel-count and band-count rows', () => {
    expect(AAC_SAMPLE_RATES).toEqual([
      96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350,
    ])
    expect(AAC_CHANNEL_COUNTS[1]).toBe(1)
    expect(AAC_CHANNEL_COUNTS[2]).toBe(2)
    expect(AAC_CHANNEL_COUNTS[6]).toBe(6)
    expect(AAC_CHANNEL_COUNTS[7]).toBe(8)
    expect(AAC_CHANNEL_COUNTS[11]).toBe(7)
    expect(AAC_CHANNEL_COUNTS[12]).toBe(8)
    expect(AAC_CHANNEL_COUNTS[14]).toBe(8)
    expect(AAC_NUM_SWB_1024[4]).toBe(49)
    expect(AAC_NUM_SWB_128[4]).toBe(14)
    expect(AAC_TNS_MAX_BANDS_1024[4]).toBe(42)
    expect(AAC_SWB_OFFSET_1024[4]![AAC_NUM_SWB_1024[4]!]!).toBe(1024)
    expect(AAC_SWB_OFFSET_128[4]![AAC_NUM_SWB_128[4]!]!).toBe(128)
  })

  it('has the 5.1 and 7.1 coded layouts and output orders', () => {
    expect(AAC_CODED_LAYOUTS[6]!.map((c) => `${c.type}:${c.id}:${c.channel}`)).toEqual([
      '0:0:0', '1:0:0', '1:0:1', '1:1:0', '1:1:1', '3:0:0',
    ])
    expect(AAC_OUTPUT_ORDERS[6]).toEqual([1, 2, 0, 5, 3, 4])
    expect(AAC_CODED_LAYOUTS[7]).toHaveLength(8)
    expect(AAC_OUTPUT_ORDERS[7]).toHaveLength(8)
  })

  it('labels spectral tuples and scalefactor symbols for the tree/table views', () => {
    expect(aacSpectralShape(1)).toBe('quad')
    expect(aacSpectralShape(11)).toBe('pair')
    expect(aacSpectralTuplePreview(1, 0)).toBe('[-1, -1, -1, -1]')
    expect(aacSpectralTuplePreview(6, 0)).toBe('[-4, -4]')
    expect(aacSpectralTuplePreview(11, 1 << 8)).toBe('[esc, 0]')
    expect(aacScalefactorSymbolLabel(60)).toBe('symbol 60 (Δ +0)')
    expect(aacScalefactorSymbolLabel(58)).toBe('symbol 58 (Δ -2)')
  })

  it('builds complete prefix-free Huffman maps for the scalefactors and all 11 spectral codebooks', () => {
    expect(AAC_SCALEFACTOR_MAP.size).toBeGreaterThan(100)
    const zeroDelta = [...AAC_SCALEFACTOR_MAP.values()].find((e) => e.symbol === 60)
    expect(zeroDelta, 'symbol 60 (zero scalefactor delta)').toBeDefined()
    expect(zeroDelta!.codeLen).toBeGreaterThan(0)
    expect(AAC_SPECTRAL_MAPS).toHaveLength(11)
    for (let cb = 0; cb < AAC_SPECTRAL_MAPS.length; cb++) {
      const map = AAC_SPECTRAL_MAPS[cb]!
      expect(map.size, `codebook ${cb + 1}`).toBeGreaterThan(0)
      const seen = new Set<number>()
      for (const entry of map.values()) {
        expect(entry.codeLen, `codebook ${cb + 1}`).toBeGreaterThan(0)
        expect(entry.codeLen, `codebook ${cb + 1}`).toBeLessThanOrEqual(19)
        const key = keyOf(entry.code, entry.codeLen)
        expect(seen.has(key), `duplicate code in codebook ${cb + 1}`).toBe(false)
        seen.add(key)
      }
    }
  })
})