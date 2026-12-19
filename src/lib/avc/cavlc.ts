/**
 * CAVLC (H.264 §9.2) — one residual block's parse: coeff_token by
 * neighbor context (nC), the trailing-one signs, the adaptive level
 * codes, total_zeros and run_before. The tables come from
 * cavlc-tables.ts (generated from the spec); the level-code formula
 * is §9.2.2's eleven steps, verbatim.
 */
import { MsbBitReader } from '../msb-bit-reader'
import { TOKEN_01, TOKEN_23, TOKEN_4p, TOKEN_8p, TOTAL_ZEROS, RUN_BEFORE } from './cavlc-tables'

export interface CavlcBlock {
  /** The coefficients in natural (raster) order, [-16..15]. */
  coeff: Int16Array
  totalCoeff: number
  trailingOnes: number
  bitStart: number
  bitEnd: number
}

/** Peek-match a code from a table: [code, bits, ...rest] entries. */
function readFromTable<T extends readonly (readonly unknown[])[]>(
  r: MsbBitReader,
  table: T,
): { entry: T[number] } {
  // Build the longest match: try each entry; the codes are prefix-free
  // so exactly one matches.
  for (const entry of table) {
    const e = entry as readonly [number, number, ...unknown[]]
    const save = r.position
    let ok = true
    for (let i = e[1]! - 1; i >= 0; i--) {
      if (r.readBit() !== ((e[0]! >>> i) & 1)) {
        ok = false
        break
      }
    }
    if (ok) return { entry }
    r.pos = save
  }
  throw new Error('no VLC code matched — corrupt CAVLC stream?')
}

/** Read one residual block (§7.3.5.3.2). nC is the neighbor context;
 *  maxNumCoeff the block's coefficient count (16 for 4×4 luma/chroma
 *  AC, 15 for luma DC inside 16×16, 4 for chroma DC). startIdx gates
 *  total_zeros (0 for the DC blocks inside 16×16 / chroma AC of
 *  Cb/Cr when startIdx==0 — the last block case). */
export function readResidualBlock(
  r: MsbBitReader,
  nC: number,
  maxNumCoeff: number,
  startIdx = 0,
  endIdx = maxNumCoeff,
): CavlcBlock {
  const bitStart = r.position
  const coeff = new Int16Array(maxNumCoeff)

  // ---- coeff_token (§9.2.1). The table by nC.
  const table =
    nC >= 8 ? TOKEN_8p : nC >= 4 ? TOKEN_4p : nC >= 2 ? TOKEN_23 : TOKEN_01
  const token = readFromTable(r, table).entry as readonly [number, number, number, number]
  const trailingOnes = token[2]
  const totalCoeff = token[3]
  if (totalCoeff === 0) return { coeff, totalCoeff, trailingOnes, bitStart, bitEnd: r.position }

  // ---- The levels (§9.2.2).
  let suffixLength = totalCoeff > 10 && trailingOnes < 3 ? 1 : 0
  const levels: number[] = []
  for (let i = 0; i < totalCoeff; i++) {
    if (i < trailingOnes) {
      const sign = r.readBit()
      levels.push(1 - 2 * sign)
    } else {
      // §9.2.2.2, steps 1-11.
      let zeros = 0
      while (r.readBit() === 0) zeros++
      const levelPrefix = zeros
      let levelSuffixSize: number
      if (levelPrefix === 14 && suffixLength === 0) levelSuffixSize = 4
      else if (levelPrefix >= 15) levelSuffixSize = levelPrefix - 3
      else levelSuffixSize = suffixLength
      let levelSuffix = 0
      for (let b = 0; b < levelSuffixSize; b++) levelSuffix = (levelSuffix << 1) | r.readBit()
      let levelCode = (Math.min(15, levelPrefix) << suffixLength) + levelSuffix
      if (levelPrefix >= 15 && suffixLength === 0) levelCode += 15
      if (levelPrefix >= 16) levelCode += (1 << (levelPrefix - 3)) - 4096
      if (i === trailingOnes && trailingOnes < 3) levelCode += 2
      const levelVal = levelCode % 2 === 0 ? (levelCode + 2) >> 1 : (-levelCode - 1) >> 1
      levels.push(levelVal)
      if (suffixLength === 0) suffixLength = 1
      if (Math.abs(levelVal) > (3 << (suffixLength - 1)) && suffixLength < 6) suffixLength++
    }
  }

  // ---- The runs (§9.2.3).
  let zerosLeft = 0
  if (totalCoeff < endIdx - startIdx) {
    // total_zeros by totalCoeff (= tzVlcIndex).
    const tz = readFromTable(r, TOTAL_ZEROS[totalCoeff]!).entry as readonly [number, number, number]
    zerosLeft = tz[2]
  }
  const runs: number[] = new Array(totalCoeff).fill(0)
  for (let i = 0; i < totalCoeff - 1; i++) {
    if (zerosLeft > 0) {
      // run_before by zerosLeft (capped at the >6 column).
      const col = Math.min(zerosLeft, 7)
      const rb = readFromTable(r, RUN_BEFORE[col]!).entry as readonly [number, number, number]
      runs[i] = rb[2]
      zerosLeft -= runs[i]!
    }
  }
  runs[totalCoeff - 1] = zerosLeft

  // ---- Scatter into natural order (§9.2.4).
  let coeffNum = -1
  for (let i = totalCoeff - 1; i >= 0; i--) {
    coeffNum += runs[i]! + 1
    coeff[coeffNum] = levels[i]!
  }
  return { coeff, totalCoeff, trailingOnes, bitStart, bitEnd: r.position }
}
