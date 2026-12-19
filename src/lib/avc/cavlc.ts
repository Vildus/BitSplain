/**
 * CAVLC (H.264 §9.2) — one residual block's parse: coeff_token by
 * neighbor context (nC), the trailing-one signs, the adaptive level
 * codes, total_zeros and run_before. The tables come from
 * cavlc-tables.ts (generated from the spec); the level-code formula
 * is §9.2.2's eleven steps, verbatim.
 */
import { MsbBitReader } from '../msb-bit-reader'
import { TOKEN_01, TOKEN_23, TOKEN_4p, TOKEN_8p, TOKEN_m1, TOTAL_ZEROS, RUN_BEFORE, TOTAL_ZEROS_CHROMA_DC, CBP_INTRA } from './cavlc-tables'
import type { AvcRead } from './exp-golomb'
import { RESIDUAL_PARAMS, type ResidualKind } from './mb-layer'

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
  chromaDc = false,
): CavlcBlock {
  const bitStart = r.position
  const coeff = new Int16Array(maxNumCoeff)

  // ---- coeff_token (§9.2.1). The table by nC.
  // Chroma DC (4:2:0): nC = −1 for BOTH Cb and Cr (Table 9-5's
  // −1/−2 columns split by CHROMA FORMAT — 4:2:0 vs 4:2:2 — not by
  // component; we support 4:2:0).
  const table =
    chromaDc ? TOKEN_m1
      : nC >= 8 ? TOKEN_8p
        : nC >= 4 ? TOKEN_4p
          : nC >= 2 ? TOKEN_23
            : TOKEN_01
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
  // §7.3.5.3.4: total_zeros is present iff TotalCoeff < endIdx −
  // startIdx + 1 (a fully-packed block leaves no room for zeros).
  if (totalCoeff < endIdx - startIdx + 1) {
    // total_zeros by totalCoeff (= tzVlcIndex); the chroma DC blocks
    // have their own table.
    const tz = chromaDc
      ? (readFromTable(r, TOTAL_ZEROS_CHROMA_DC[totalCoeff]!).entry as readonly [number, number, number])
      : (readFromTable(r, TOTAL_ZEROS[totalCoeff]!).entry as readonly [number, number, number])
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


/** The CAVLC EntropyReader: Exp-Golomb codes + the residual block
 *  parser + byte alignment, all over ONE shared bit reader (the
 *  macroblock layer's entropy seam — CABAC implements the same
 *  interface in stage S5). `startBit` is where the macroblock data
 *  begins (after the slice header). */
export class CavlcReader {
  private readonly r: MsbBitReader
  /** The rbsp's last 1 bit — the trailing stop bit. */
  private readonly stopBit: number

  constructor(private readonly rbsp: Uint8Array, startBit: number) {
    this.r = new MsbBitReader(rbsp, 0, rbsp.length)
    this.r.pos = startBit
    // §7.3.2: the RBSP ends with a stop bit (a 1) + zeros; find it.
    let last = rbsp.length * 8 - 1
    while (last >= 0 && ((rbsp[last >> 3]! >>> (7 - (last & 7))) & 1) === 0) last--
    this.stopBit = Math.max(last, 0)
  }

  get position(): number {
    return this.r.position
  }

  readBit(): AvcRead {
    const bitStart = this.r.position
    const value = this.r.readBit()
    return { value, bitStart, bitEnd: this.r.position }
  }

  readBits(n: number): AvcRead {
    const bitStart = this.r.position
    let value = 0
    for (let i = 0; i < n; i++) value = (value << 1) | this.r.readBit()
    return { value, bitStart, bitEnd: this.r.position }
  }

  readUe(): AvcRead {
    const bitStart = this.r.position
    let zeros = 0
    while (this.r.readBit() === 0) {
      zeros++
      if (zeros > 31) throw new Error('Exp-Golomb code longer than 32 bits — corrupt stream?')
    }
    let info = 0
    for (let i = 0; i < zeros; i++) info = (info << 1) | this.r.readBit()
    return { value: (1 << zeros) - 1 + info, bitStart, bitEnd: this.r.position }
  }

  readSe(): AvcRead {
    const ue = this.readUe()
    const k = ue.value
    // (0 - k/2) avoids the -0 of -(0/2) — se(0) must be +0.
    return { value: k % 2 === 0 ? 0 - k / 2 : (k + 1) / 2, bitStart: ue.bitStart, bitEnd: ue.bitEnd }
  }

  byteAlign(): void {
    while (this.r.position % 8 !== 0) this.r.readBit()
  }

  moreData(): boolean {
    // more_rbsp_data(): data remains iff any 1 bit sits between the
    // reader and the stop bit (the trailing zeros are not data).
    for (let b = this.r.position; b < this.stopBit; b++) {
      if ((this.rbsp[b >> 3]! >>> (7 - (b & 7))) & 1) return true
    }
    return false
  }

  residualBlock(nC: number, kind: ResidualKind): CavlcBlock {
    const [start, end, max] = RESIDUAL_PARAMS[kind]
    return readResidualBlock(this.r, nC, max, start, end, kind === 'chromaDc')
  }
}

/** Table 9-4(a): the me(v) codeNum → CBP for Intra_4x4/8x8 (luma
 *  bits 0-3, chroma bits 4-5). */
export function intraCbp(codeNum: number): number {
  return CBP_INTRA[codeNum] ?? -1
}
