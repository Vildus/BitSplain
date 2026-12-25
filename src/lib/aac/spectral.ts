/**
 * AAC spectral tuple decoding and dequantization.
 *
 * Codebooks 1–4 are four-tuples, 5–11 two-tuples. Codebooks 1/2 and
 * 5/6 carry signed values directly; the others carry magnitudes plus
 * side sign bits; 9/10/11 additionally have the escape code for large
 * magnitudes. The packed vector-code layout is FFmpeg's sparse-VLC
 * symbol format (the same values ISO's tables imply).
 */
import { AAC_POW43_VALUES } from './tables'
import type { AacBitReader } from './bit-reader'

export interface AacSpectralTuple {
  quantized: number[]
  /** |q|^(4/3) with the sign applied, before the scalefactor gain. */
  magnitudes: number[]
  signBits: number
  escape: boolean
}

export function pow43(q: number): number {
  if (q < AAC_POW43_VALUES.length) return AAC_POW43_VALUES[q]!
  return Math.pow(q, 4 / 3)
}

export function signedPow43(q: number): number {
  if (q === 0) return 0
  return q < 0 ? -pow43(-q) : pow43(q)
}

/** The source's sign-bit consumption for codebooks 3/4 (VMUL4S). */
function signedQuad(vectorCode: number, signRaw: number, nnz: number): { magnitudes: number[]; quantized: number[] } {
  // VMUL4S receives GET_CACHE (the next bits LEFT-aligned in the
  // 32-bit word), not a right-aligned SHOW_UBITS value. The nz mask
  // then skips sign bits for zero components.
  let sign = nnz ? (signRaw << (32 - nnz)) >>> 0 : 0
  let nz = vectorCode >> 12
  const magnitudes: number[] = []
  const quantized: number[] = []
  for (let i = 0; i < 4; i++) {
    if (i > 0) {
      sign = (sign << (nz & 1)) >>> 0
      nz >>>= 1
    }
    const index = (vectorCode >> (2 * i)) & 3
    const negative = (sign >>> 31) & 1
    const q = negative ? -index : index
    quantized.push(q)
    magnitudes.push(index === 0 ? 0 : negative ? -pow43(index) : pow43(index))
  }
  return { magnitudes, quantized }
}

/** Codebooks 7/8 (VMUL2S): sign bits are in reverse pair order. */
function signedPair(vectorCode: number, signRaw: number): { magnitudes: number[]; quantized: number[] } {
  const sign = (signRaw << (vectorCode >> 12)) >>> 0
  const signs = [(sign >>> 1) & 1, sign & 1]
  const magnitudes: number[] = []
  const quantized: number[] = []
  for (let i = 0; i < 2; i++) {
    const index = (vectorCode >> (4 * i)) & 15
    const negative = signs[i]! === 1
    const q = negative ? -index : index
    quantized.push(q)
    magnitudes.push(index === 0 ? 0 : negative ? -pow43(index) : pow43(index))
  }
  return { magnitudes, quantized }
}

/** Read the AAC escape magnitude (unary prefix of up to 8 ones). */
function readEscape(reader: AacBitReader): number {
  let leading = 0
  while (reader.readBit() === 1) {
    leading++
    if (leading > 8) throw new Error('AAC spectral escape overflows its 8-bit unary prefix')
  }
  const b = leading + 4
  return (1 << b) + reader.readBits(b)
}

export function decodeSpectralTuple(
  reader: AacBitReader,
  codebook: number,
  vectorCode: number,
): AacSpectralTuple {
  if (codebook <= 2) {
    // Four signed values directly from {-1,0,1}.
    const table = [-1, 0, 1]
    const quantized: number[] = []
    const magnitudes: number[] = []
    for (let i = 0; i < 4; i++) {
      const q = table[(vectorCode >> (2 * i)) & 3]!
      quantized.push(q)
      magnitudes.push(q)
    }
    return { quantized, magnitudes, signBits: 0, escape: false }
  }
  if (codebook <= 4) {
    const nnz = (vectorCode >> 8) & 15
    const signRaw = nnz ? reader.readBits(nnz) : 0
    const { magnitudes, quantized } = signedQuad(vectorCode, signRaw, nnz)
    return { quantized, magnitudes, signBits: signRaw, escape: false }
  }
  if (codebook <= 6) {
    // Two signed values directly, index 0..8 → q = index - 4.
    const quantized: number[] = []
    const magnitudes: number[] = []
    for (let i = 0; i < 2; i++) {
      const q = ((vectorCode >> (4 * i)) & 15) - 4
      quantized.push(q)
      magnitudes.push(signedPow43(q))
    }
    return { quantized, magnitudes, signBits: 0, escape: false }
  }
  if (codebook <= 10) {
    // Codebooks 7–10 are unsigned pairs with side sign bits (no escape;
    // only codebook 11 has the escape mechanism).
    const nnz = (vectorCode >> 8) & 15
    const signRaw = nnz ? reader.readBits(nnz) : 0
    const { magnitudes, quantized } = signedPair(vectorCode, signRaw)
    return { quantized, magnitudes, signBits: signRaw, escape: false }
  }

  // Codebook 11: unsigned pairs with the escape code. Sign bits are
  // consumed for nonzero (including escaped) components only.
  const nnz = vectorCode >> 12
  const signRaw = nnz ? reader.readBits(nnz) : 0
  const signLeft = (signRaw << (32 - nnz)) >>> 0
  let bits = signLeft
  const escapeMask = vectorCode >> 8
  let shift = vectorCode
  const quantized: number[] = []
  const magnitudes: number[] = []
  let escape = false
  for (let j = 0; j < 2; j++) {
    const low = shift & 15
    let q: number
    if (escapeMask & (1 << j)) {
      q = readEscape(reader)
      escape = true
    } else {
      q = low
    }
    const negative = (bits >>> 31) & 1
    if (q !== 0) bits = (bits << 1) >>> 0
    quantized.push(negative ? -q : q)
    magnitudes.push(q === 0 ? 0 : negative ? -pow43(q) : pow43(q))
    shift >>= 4
  }
  return { quantized, magnitudes, signBits: signRaw, escape }
}