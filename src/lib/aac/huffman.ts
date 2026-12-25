/**
 * AAC Huffman decoding. The VLCs are sparse tables from ISO/IEC
 * 14496-3 (generated in tables.ts): scalefactor deltas use one
 * 121-symbol codebook, spectral tuples use codebooks 1–11.
 *
 * Codes are read MSB-first, one bit at a time, so every decision can
 * report the exact bit range that produced it.
 */
import {
  AAC_SCALEFACTOR_BITS,
  AAC_SCALEFACTOR_CODES,
  AAC_SPECTRAL_BITS,
  AAC_SPECTRAL_CODES,
  AAC_SPECTRAL_VECTOR_CODES,
} from './tables'
import type { AacBitReader } from './bit-reader'

interface ScalefactorEntry {
  symbol: number
  code: number
  codeLen: number
}

interface SpectralEntry {
  /** Index into AAC_SPECTRAL_VECTOR_CODES[cb]. */
  symbol: number
  vectorCode: number
  code: number
  codeLen: number
}

const keyOf = (code: number, len: number): number => (len << 20) | code

function buildScalefactorMap(): Map<number, ScalefactorEntry> {
  const map = new Map<number, ScalefactorEntry>()
  for (let symbol = 0; symbol < AAC_SCALEFACTOR_CODES.length; symbol++) {
    const code = AAC_SCALEFACTOR_CODES[symbol]!
    const codeLen = AAC_SCALEFACTOR_BITS[symbol]!
    map.set(keyOf(code, codeLen), { symbol, code, codeLen })
  }
  return map
}

function buildSpectralMaps(): Map<number, SpectralEntry>[] {
  const maps: Map<number, SpectralEntry>[] = []
  for (let cb = 0; cb < AAC_SPECTRAL_CODES.length; cb++) {
    const map = new Map<number, SpectralEntry>()
    const codes = AAC_SPECTRAL_CODES[cb]!
    const bits = AAC_SPECTRAL_BITS[cb]!
    const vectors = AAC_SPECTRAL_VECTOR_CODES[cb]!
    for (let symbol = 0; symbol < codes.length; symbol++) {
      const code = codes[symbol]!
      const codeLen = bits[symbol]!
      map.set(keyOf(code, codeLen), { symbol, vectorCode: vectors[symbol]!, code, codeLen })
    }
    maps.push(map)
  }
  return maps
}

export const AAC_SCALEFACTOR_MAP = buildScalefactorMap()
export const AAC_SPECTRAL_MAPS = buildSpectralMaps()

/** One scalefactor Huffman symbol; symbol 60 is the zero delta. */
export function readScalefactorCode(reader: AacBitReader): ScalefactorEntry {
  const start = reader.pos
  let code = 0
  for (let len = 1; len <= 19; len++) {
    code = code * 2 + reader.readBit()
    const hit = AAC_SCALEFACTOR_MAP.get(keyOf(code, len))
    if (hit) return { ...hit, code, codeLen: len }
  }
  throw new Error(`AAC scalefactor Huffman code not found at bit ${start}`)
}

/** One spectral Huffman tuple code (codebooks 1–11, 1-based). */
export function readSpectralCode(reader: AacBitReader, codebook: number): SpectralEntry {
  if (codebook < 1 || codebook > 11) {
    throw new Error(`AAC spectral codebook ${codebook} is reserved`)
  }
  const map = AAC_SPECTRAL_MAPS[codebook - 1]!
  const start = reader.pos
  let code = 0
  for (let len = 1; len <= 19; len++) {
    code = code * 2 + reader.readBit()
    const hit = map.get(keyOf(code, len))
    if (hit) return { ...hit, code, codeLen: len }
  }
  throw new Error(`AAC spectral codebook ${codebook} code not found at bit ${start}`)
}