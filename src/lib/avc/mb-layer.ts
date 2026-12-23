/**
 * The macroblock layer of an I-slice (H.264 §7.3.4) — one step per
 * macroblock, one per residual block. The entropy coding is behind
 * the EntropyReader interface: CAVLC implements it today (the VLC
 * reader + the residual-block parser); CABAC plugs into the SAME
 * macroblock walk later (stage S5) — that is why the walk takes a
 * reader, never touches bits itself.
 *
 * The nC neighbor context is tracked for real: a wrong nC selects the
 * wrong VLC table and misparses the stream. Block totalCoeffs are
 * recorded per MB as they are read.
 */
import type { AvcRead } from './exp-golomb'
import type { AvcSps, AvcPps } from './param-sets'
import { intraCbp, type CavlcElement } from './cavlc'

/** One of the macroblock's own code reads (mb_type, mode signals,
 *  chroma mode, CBP, qp delta) — the codes tab scrubs these; they
 *  ride on the avc:mb step. */
export interface AvcMbCodeRead {
  field: string
  /** Copy-space bit range. */
  bitStart: number
  bitEnd: number
  value: number
  meaning: string
  /** How the read was coded (the anatomy's mechanics). */
  kind?: 'ue' | 'se' | 'me' | 'u' | 'cabac'
  /** ue/se/me: the Exp-Golomb codeNum. */
  codeNum?: number
  /** The intra-mode derivations, merged at reconstruction time
   *  (mp4-model rewrites the meaning to the honest derivation). */
  derivation?: import('../steps').AvcModeDerivation
  /** The motion-vector prediction derivation (mvd codes): the A/B/C
   *  candidates and the rule that produced the MVP. */
  mvp?: import('./motion').AvcMvpDerivation
  /** CABAC: this element's bins (the EC strip's payload). */
  bins?: import('../steps').AvcCodeBin[]
  /** CABAC: the engine state after the element's last bin. */
  rangeAfter?: number
  offsetAfter?: number
}

/** The coefficient parse of one residual block. */
export interface ResidualBlockResult {
  coeff: Int16Array
  totalCoeff: number
  /** The block's bit range (RBSP-copy space). */
  bitStart: number
  bitEnd: number
  /** The block's VLC reads in bit order (the avc:cavlc steps' data). */
  elements: CavlcElement[]
}

/** The entropy decoder of the macroblock layer. CAVLC now; CABAC
 *  (stage S5) implements the same interface over the arithmetic
 *  engine — the macroblock walk never changes. */
export interface EntropyReader {
  /** Where the reader sits now (bits into the RBSP copy) — the walk
   *  reports each macroblock's end from it. */
  readonly position: number
  readBit(): AvcRead
  readBits(n: number): AvcRead
  readUe(): AvcRead
  readSe(): AvcRead
  /** Byte-align (I_PCM's alignment zeros). */
  byteAlign(): void
  /** §7.3.4's more_rbsp_data(): false once only the RBSP trailing
   *  bits remain — this slice's macroblocks are done. (CABAC's stop
   *  condition at S5 additionally weighs the cabac_zero_words.) */
  moreData(): boolean
  /** One residual block. `nC` is the neighbor context (−1/−2 for
   *  the chroma DC blocks, carried by the kind); `nCLeft`/`nCTop`
   *  carry the neighbor totalCoeffs it was averaged from (the codes
   *  tab's nC derivation — null when a neighbor is unavailable). The
   *  kind carries the spec's (startIdx, endIdx, maxNumCoeff) — the
   *  endIdx gates total_zeros. */
  residualBlock(nC: number, kind: ResidualKind, nCLeft?: number | null, nCTop?: number | null): ResidualBlockResult
}

/** The residual block kinds (spec §7.3.5.3's call sites). */
export type ResidualKind = 'luma4' | 'lumaDc16' | 'lumaAc16' | 'chromaDc' | 'chromaAc'

/** (startIdx, endIdx, maxNumCoeff) per kind. */
export const RESIDUAL_PARAMS: Record<ResidualKind, readonly [number, number, number]> = {
  luma4: [0, 15, 16],
  lumaDc16: [0, 15, 16],
  lumaAc16: [0, 14, 15],
  chromaDc: [0, 3, 4],
  chromaAc: [0, 14, 15],
}

/** One parsed macroblock. */
export interface AvcMb {
  mbIndex: number
  mbRow: number
  mbCol: number
  mbType: number
  predMode: number
  /** The 16 luma 4x4 modes: −1 where the prev-flag said "use the
   *  predicted mode"; the real values derive in reconstruction. */
  subModes?: number[]
  chromaMode: number
  cbpLuma: number
  cbpChroma: number
  qpDelta: number
  /** The residual blocks in read order. */
  blocks: { plane: 0 | 1 | 2; block: number; isDc?: boolean; result: ResidualBlockResult }[]
  isI16x16: boolean
  transform8x8: boolean
  pcm?: Uint8Array
  /** The inter payload (P-slices' inter macroblocks): the
   *  partitions, references and motion vectors. */
  inter?: import('./motion').AvcMbInter
  /** The MB's own code reads (the codes tab's scrub). */
  codes: AvcMbCodeRead[]
}

export const INTRA_16x16_MODES = ['DC', 'vertical', 'horizontal', 'plane'] as const
export const INTRA_4x4_MODES = [
  'vertical', 'horizontal', 'DC', 'diagonal down-left',
  'diagonal down-right', 'vertical right', 'horizontal down',
  'vertical left', 'horizontal up',
] as const
export const INTRA_CHROMA_MODES = ['DC', 'horizontal', 'vertical', 'plane'] as const

/** The luma block read order (§7.3.5.3.1): residuals come per 8x8 block
 *  (i8x8*4 + i4x4), but that index is 8x8-GROUPED, not raster — 8x8
 *  block 0 covers raster blocks {0,1,4,5}, block 1 {2,3,6,7}, … The
 *  table maps the read order to the raster index the nC neighbor
 *  derivation needs. */
export const LUMA_BLOCK_ORDER: readonly number[] = [
  0, 1, 4, 5, // 8x8 block 0 (top-left)
  2, 3, 6, 7, // 8x8 block 1 (top-right)
  8, 9, 12, 13, // 8x8 block 2 (bottom-left)
  10, 11, 14, 15, // 8x8 block 3 (bottom-right)
]

/** The per-MB residual bookkeeping the nC derivation reads. */
export interface MbResiduals {
  /** Luma: the 4x4-block totalCoeffs in raster order (for I_16x16 the
   *  AC arrays; the DC's own count never feeds neighbor nC). */
  luma4: number[]
  /** Chroma AC totalCoeffs per plane, 4 blocks each. */
  chromaAc: number[][]
}

/** Read ONE macroblock's residual blocks (§7.3.5.3, the CAVLC form —
 *  identical for 4×4 and 8×8 luma transforms: §7.3.5.3.1's single
 *  64-coefficient read is CABAC-only). The shared body of the
 *  I-slice intra parse and the inter walk: `mb.cbpLuma/cbpChroma/
 *  isI16x16/transform8x8` must already be set. `decoded` carries the
 *  previous macroblocks' block totals (the nC neighbor context — a
 *  wrong nC selects the wrong VLC table and misparses the stream). */
export function readMbResiduals(
  reader: EntropyReader,
  mb: AvcMb,
  decoded: Map<number, MbResiduals>,
  mbW: number,
  firstMb: number,
): void {
  const mbIndex = mb.mbIndex
  const mbRow = mb.mbRow
  const mbCol = mb.mbCol
  const hasLeft = mbCol > 0
  const hasTop = mbRow > 0
  // Same-slice membership (raster slices are contiguous, so
  // `mbIndex − 1 >= firstMb` is the test): a CROSS-SLICE neighbour
  // is unavailable for the nC derivation (§9.2.1.1) — excluded from
  // the average, not read as zero coefficients (ffmpeg's nnz-cache
  // 64 sentinel encodes exactly this: one side alone stands, none
  // → 0). The map itself is slice-local, but a same-slice skip
  // macroblock can be missing from it while still being AVAILABLE
  // with zero coefficients — hence the explicit membership test.
  const leftSame = hasLeft && mbIndex - 1 >= firstMb
  const topSame = hasTop && mbIndex - mbW >= firstMb
  const leftRes = leftSame ? decoded.get(mbIndex - 1) : undefined
  const topRes = topSame ? decoded.get(mbIndex - mbW) : undefined
  const res: MbResiduals = { luma4: new Array(16).fill(0), chromaAc: [[0, 0, 0, 0], [0, 0, 0, 0]] }

  /** nC from the left/top values (§9.2.1.1): available neighbors
   *  average; one alone stands; none → 0. */
  const nC = (left: number | null, top: number | null): number =>
    left !== null && top !== null ? (left + top + 1) >> 1 : (left ?? top ?? 0)

  if (mb.isI16x16) {
    // The DC block's nC (§9.2.1.1: luma4x4BlkIdx = 0) reads the
    // left MB's raster-3 and top MB's raster-12 BLOCK totals — the
    // same neighbors as block 0 — NOT the neighbors' DC totals (the
    // DC's own count never feeds neighbor nC: it is overwritten by
    // AC block 0, or zeroed when no AC is coded).
    const dcLeft = leftSame ? leftRes?.luma4[3]! ?? 0 : null
    const dcTop = topSame ? topRes?.luma4[12]! ?? 0 : null
    const dc = reader.residualBlock(nC(dcLeft, dcTop), 'lumaDc16', dcLeft, dcTop)
    mb.blocks.push({ plane: 0, block: 0, isDc: true, result: dc })
    if (mb.cbpLuma > 0) {
      for (const raster of LUMA_BLOCK_ORDER) {
        const leftVal = raster % 4 > 0 ? res.luma4[raster - 1]! : leftSame ? leftRes?.luma4[raster + 3]! ?? 0 : null
        const topVal = raster >= 4 ? res.luma4[raster - 4]! : topSame ? topRes?.luma4[raster + 12]! ?? 0 : null
        const r = reader.residualBlock(nC(leftVal, topVal), 'lumaAc16', leftVal, topVal)
        res.luma4[raster] = r.totalCoeff
        mb.blocks.push({ plane: 0, block: raster + 1, result: r })
      }
    }
  } else if (!mb.pcm) {
    // I_NxN / inter luma: 4 CPM bits, each covering 4 4x4 blocks. With
    // CAVLC the residual parse is IDENTICAL for 4x4 and 8x8 transforms
    // (§7.3.5.3.1: "if( !transform_size_8x8_flag ||
    // !entropy_coding_mode_flag )" → the 4x4 loop — the single
    // 64-coefficient read is CABAC-only); transform_size_8x8_flag
    // changes only the reconstruction (stage S4).
    for (let i8 = 0; i8 < 4; i8++) {
      if ((mb.cbpLuma & (1 << i8)) === 0) continue
      for (let sub = 0; sub < 4; sub++) {
        const raster = LUMA_BLOCK_ORDER[i8 * 4 + sub]!
        const leftVal = raster % 4 > 0 ? res.luma4[raster - 1]! : leftSame ? leftRes?.luma4[raster + 3]! ?? 0 : null
        const topVal = raster >= 4 ? res.luma4[raster - 4]! : topSame ? topRes?.luma4[raster + 12]! ?? 0 : null
        const r = reader.residualBlock(nC(leftVal, topVal), 'luma4', leftVal, topVal)
        res.luma4[raster] = r.totalCoeff
        mb.blocks.push({ plane: 0, block: raster, result: r })
      }
    }
  }
  // Chroma: the 2x2 DC blocks (nC = −1 Cb / −2 Cr — no neighbors);
  // the 4 AC blocks per plane when cbpChroma == 2.
  if (mb.cbpChroma > 0) {
    for (const plane of [1, 2] as const) {
      const dc = reader.residualBlock(-1, 'chromaDc')
      mb.blocks.push({ plane, block: 0, isDc: true, result: dc })
    }
  }
  if (mb.cbpChroma === 2) {
    for (const plane of [1, 2] as const) {
      for (let b = 0; b < 4; b++) {
        // The chroma AC blocks form a 2x2 grid.
        const leftVal = b % 2 === 1 ? res.chromaAc[plane - 1]![b - 1]! : leftSame ? leftRes?.chromaAc[plane - 1]![b + 1]! ?? 0 : null
        const topVal = b >= 2 ? res.chromaAc[plane - 1]![b - 2]! : topSame ? topRes?.chromaAc[plane - 1]![b + 2]! ?? 0 : null
        const r = reader.residualBlock(nC(leftVal, topVal), 'chromaAc', leftVal, topVal)
        res.chromaAc[plane - 1]![b] = r.totalCoeff
        mb.blocks.push({ plane, block: b + 1, result: r })
      }
    }
  }
  decoded.set(mbIndex, res)
}

/** Parse ONE intra macroblock's prediction signals + CBP + qp +
 *  residual — the shared body of the I-slice loop and the INTRA
 *  macroblocks inside P/B slices (the entropy reads are identical;
 *  only the mb_type mapping into the I numbering differs).
 *  `mbType` is the I-slice numbering (0..25); the mb_type code
 *  record must already be on `mb.codes`. */
export function parseIntraMb(
  reader: EntropyReader,
  mb: AvcMb,
  mbType: number,
  decoded: Map<number, MbResiduals>,
  mbW: number,
  transform8x8Allowed: boolean,
  firstMb: number,
): void {
  const res: MbResiduals = { luma4: new Array(16).fill(0), chromaAc: [[0, 0, 0, 0], [0, 0, 0, 0]] }
  if (mbType === 25) {
    reader.byteAlign()
    const pcm = new Uint8Array(384)
    for (let i = 0; i < 384; i++) {
      let v = 0
      for (let b = 0; b < 8; b++) v = (v << 1) | reader.readBit().value
      pcm[i] = v
    }
    mb.pcm = pcm
    decoded.set(mb.mbIndex, res)
    return
  }

  if (mbType === 0) {
    // I_NxN: per-block luma modes + chroma mode + an explicit CPM.
    if (transform8x8Allowed) {
      const flag = reader.readBit()
      mb.transform8x8 = flag.value === 1
      mb.codes.push({ field: 'transform_size_8x8_flag', bitStart: flag.bitStart, bitEnd: flag.bitEnd, value: flag.value, kind: 'u', meaning: mb.transform8x8 ? '8×8 transforms this macroblock' : '4×4 transforms this macroblock' })
    }
    if (mb.transform8x8) {
      // One mode signal per 8x8 block (34 candidates — the value
      // maps to mode index rem+1 in the reconstruction).
      mb.subModes = new Array(4).fill(-1)
      for (let i8x8 = 0; i8x8 < 4; i8x8++) {
        const prev = reader.readBit()
        if (prev.value === 0) {
          const rem = reader.readBits(3) // rem_intra8x8_pred_mode, u(3)
          mb.subModes[i8x8] = rem.value
          mb.codes.push({ field: `intra8x8_pred_mode[${i8x8}]`, bitStart: prev.bitStart, bitEnd: rem.bitEnd, value: rem.value, kind: 'u', meaning: `rem ${rem.value} — one of the 33 modes that aren't the predicted (see the derivation below)` })
        } else {
          mb.codes.push({ field: `intra8x8_pred_mode[${i8x8}]`, bitStart: prev.bitStart, bitEnd: prev.bitEnd, value: -1, kind: 'u', meaning: 'the flag alone — uses the predicted mode, no rem bits' })
        }
      }
    } else {
      mb.subModes = new Array(16).fill(-1)
      for (let i4x4 = 0; i4x4 < 16; i4x4++) {
        const prev = reader.readBit()
        if (prev.value === 0) {
          // rem_intra4x4_pred_mode is u(3) — a FIXED 3-bit value
          // (§7.3.5.1), not an Exp-Golomb code.
          const rem = reader.readBits(3)
          mb.subModes[i4x4] = rem.value
          mb.codes.push({ field: `intra4x4_pred_mode[${i4x4}]`, bitStart: prev.bitStart, bitEnd: rem.bitEnd, value: rem.value, kind: 'u', meaning: `rem ${rem.value} — one of the 8 modes that aren't the predicted (see the derivation below)` })
        } else {
          mb.codes.push({ field: `intra4x4_pred_mode[${i4x4}]`, bitStart: prev.bitStart, bitEnd: prev.bitEnd, value: -1, kind: 'u', meaning: 'the flag alone — uses the predicted mode, no rem bits' })
        }
      }
    }
    const chroma = reader.readUe()
    if (chroma.value > 3) throw new Error(`intra_chroma_pred_mode ${chroma.value} out of range`)
    mb.chromaMode = chroma.value
    mb.codes.push({ field: 'intra_chroma_pred_mode', bitStart: chroma.bitStart, bitEnd: chroma.bitEnd, value: chroma.value, kind: 'ue', codeNum: chroma.value, meaning: `${INTRA_CHROMA_MODES[chroma.value]} chroma prediction` })
    // coded_block_pattern: me(v) — a ue codeNum that maps through
    // Table 9-4 to the CBP (luma bits 0-3, chroma bits 4-5).
    const cbpCodeNum = reader.readUe()
    const cbp = intraCbp(cbpCodeNum.value)
    if (cbp < 0) throw new Error(`coded_block_pattern codeNum ${cbpCodeNum.value} out of Table 9-4's range`)
    mb.cbpLuma = cbp & 0x0f
    mb.cbpChroma = cbp >> 4
    mb.codes.push({
      field: 'coded_block_pattern',
      bitStart: cbpCodeNum.bitStart, bitEnd: cbpCodeNum.bitEnd,
      value: cbp,
      kind: 'me',
      codeNum: cbpCodeNum.value,
      meaning: `codeNum ${cbpCodeNum.value} → Table 9-4 → CBP ${cbp} (luma AC 0x${(cbp & 0x0f).toString(16)}, chroma ${cbp >> 4})`,
    })
  } else {
    // I_16x16 (Table 7-11): the mode and CPM live in mb_type.
    mb.isI16x16 = true
    mb.predMode = (mbType - 1) % 4
    mb.cbpChroma = ((mbType - 1) >> 2) % 3
    mb.cbpLuma = mbType >= 13 ? 15 : 0 // luma DC always; AC from mb_type ≥ 13
    const chroma = reader.readUe()
    if (chroma.value > 3) throw new Error(`intra_chroma_pred_mode ${chroma.value} out of range`)
    mb.chromaMode = chroma.value
    mb.codes.push({ field: 'intra_chroma_pred_mode', bitStart: chroma.bitStart, bitEnd: chroma.bitEnd, value: chroma.value, kind: 'ue', codeNum: chroma.value, meaning: `${INTRA_CHROMA_MODES[chroma.value]} chroma prediction` })
  }

  if (mb.cbpLuma > 0 || mb.cbpChroma > 0 || mb.isI16x16) {
    const qpRead = reader.readSe()
    mb.qpDelta = qpRead.value
    mb.codes.push({ field: 'mb_qp_delta', bitStart: qpRead.bitStart, bitEnd: qpRead.bitEnd, value: qpRead.value, kind: 'se', codeNum: qpRead.value > 0 ? 2 * qpRead.value - 1 : -2 * qpRead.value, meaning: `${qpRead.value >= 0 ? '+' : '−'}${Math.abs(qpRead.value)} from the slice's quantizer` })
  }
  readMbResiduals(reader, mb, decoded, mbW, firstMb)
}

/** Parse the slice data's macroblocks (§7.3.4, I-slices). */
export function parseMbLayer(
  reader: EntropyReader,
  firstMb: number,
  mbW: number,
  mbH: number,
  pps: AvcPps,
  sps: AvcSps,
  onMb: (mb: AvcMb, mbTypeRead: AvcRead, mbEndBit: number) => void,
): void {
  void sps
  const totalMbs = mbW * mbH
  const decoded = new Map<number, MbResiduals>()

  for (let mbIndex = firstMb; mbIndex < totalMbs && reader.moreData(); mbIndex++) {
    const mbRow = Math.floor(mbIndex / mbW)
    const mbCol = mbIndex % mbW
    const mbTypeRead = reader.readUe()
    const mbType = mbTypeRead.value
    if (mbType > 25) throw new Error(`invalid I-slice mb_type ${mbType} (> 25) at macroblock ${mbIndex}`)

    const mb: AvcMb = {
      mbIndex, mbRow, mbCol, mbType,
      predMode: 0, chromaMode: 0,
      cbpLuma: 0, cbpChroma: 0, qpDelta: 0,
      blocks: [], isI16x16: false, transform8x8: false,
      codes: [
        {
          field: 'mb_type',
          bitStart: mbTypeRead.bitStart, bitEnd: mbTypeRead.bitEnd,
          value: mbType,
          kind: 'ue',
          codeNum: mbType,
          meaning:
            mbType === 25 ? 'I_PCM — the samples follow raw'
              : mbType === 0 ? 'I_NxN — 4×4 (or 8×8) intra prediction'
                : `I_16x16 — ${INTRA_16x16_MODES[(mbType - 1) % 4]} prediction (Table 7-11 entry ${mbType})`,
        },
      ],
    }

    parseIntraMb(reader, mb, mbType, decoded, mbW, pps.transform8x8Mode, firstMb)
    onMb(mb, mbTypeRead, reader.position)
  }
}
