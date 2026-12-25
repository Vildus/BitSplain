/**
 * The CABAC slice-data walk (§7.3.4 + §9.3) for I-slices — the S5
 * entropy layer. Produces the SAME AvcMb[] shape as the CAVLC path
 * (mb_type, modes, CBP, qp deltas, residual coefficient blocks), so
 * the reconstruction (S4) and every tab work unchanged. The syntax
 * and the context selection follow the spec via ffmpeg's reference
 * implementation (the corpus's oracle version); the tables are
 * generated from ffmpeg's sources by gen-avc-cabac-tables.py.
 *
 * The timeline shape mirrors the CAVLC walk exactly: one avc:mb step
 * per macroblock carrying its header elements as code records (each
 * with its bins — the engine trace), then one HOT avc:cabac step per
 * residual read (a coded_block_flag, one significant_coeff_flag, one
 * last_significant_coeff_flag, or one coefficient's whole level
 * magnitude+sign group), exactly where CAVLC had its avc:cavlc reads.
 */
import type { DecodeStep, AvcCodeBin } from '../steps'
import type { AvcMb, AvcMbCodeRead } from './mb-layer'
import type { AvcPps } from './param-sets'
import type { AvcRefListReorder } from './slice'
import { LUMA_BLOCK_ORDER, INTRA_16x16_MODES, INTRA_CHROMA_MODES } from './mb-layer'
import { MsbBitReader } from '../msb-bit-reader'
import { CabacDecoder, type CabacBinRecord } from './cabac'
import { initCabacContexts } from './cabac-views'
import {
  SIG_FLAG_OFFSET,
  LAST_FLAG_OFFSET,
  ABS_LEVEL_OFFSET,
  SIG_OFFSET_8X8,
  LAST_OFFSET_8X8,
  ABS_LEVEL1_CTX,
  ABS_LEVELGT1_CTX,
  ABS_LEVEL_TRANSITION,
} from './cabac-tables'
import {
  MotionField,
  fillMotionCaches,
  predictMv,
  predictMv16x8,
  predictMv8x16,
  predictMvSkip,
  SCAN8,
  GROUPED_TO_RASTER,
  PART_NOT_AVAILABLE,
  LIST_NOT_USED,
  MB_16x16,
  MB_16x8,
  MB_8x16,
  MB_8x8,
  MB_SKIP,
  MB_INTRA4x4,
  MB_INTRA16x16,
  MB_INTRA_PCM,
  MB_P0L0,
  MB_P1L0,
  MB_P0L1,
  MB_P1L1,
  MB_DIRECT2,
  MB_L0,
  MB_L1,
  isSkip,
  isDirect,
  deriveDirectCandidates,
  applyDirectSub,
  applyDirect16,
  applyDirectSub4,
  applyTemporalDirectSub,
  applyTemporalDirect16,
  applyTemporalDirectSub4,
  clearMotionField4,
  type AvcDirectSub,
  type AvcTemporalDirectInputs,
  type AvcMbInter,
  type AvcMbPartition,
  type AvcMvpDerivation,
  type MotionCache,
} from './motion'

/** The B mb_type table (spec Table 7-11, types 1..21 — 0 is direct,
 *  22 is B_8x8, intra is 23+): per type, the partition shape and
 *  each partition's list usage (bit 1 = list 0, bit 2 = list 1 —
 *  both = bipred). Shared by the CABAC and CAVLC walks — the mb_type
 *  NUMBERING is the spec's, entropy-independent. */
export const B_MB_TYPES: { shape: '16x16' | '16x8' | '8x16'; lists: number[] }[] = [
  { shape: '16x16', lists: [1] },      // 1 B_L0_16x16
  { shape: '16x16', lists: [2] },      // 2 B_L1_16x16
  { shape: '16x16', lists: [3] },      // 3 B_Bi_16x16
  { shape: '16x8', lists: [1, 1] },    // 4 B_L0_L0_16x8
  { shape: '8x16', lists: [1, 1] },    // 5 B_L0_L0_8x16
  { shape: '16x8', lists: [2, 2] },    // 6 B_L1_L1_16x8
  { shape: '8x16', lists: [2, 2] },    // 7 B_L1_L1_8x16
  { shape: '16x8', lists: [1, 2] },    // 8 B_L0_L1_16x8
  { shape: '8x16', lists: [1, 2] },    // 9 B_L0_L1_8x16
  { shape: '16x8', lists: [2, 1] },    // 10 B_L1_L0_16x8
  { shape: '8x16', lists: [2, 1] },    // 11 B_L1_L0_8x16
  { shape: '16x8', lists: [1, 3] },    // 12 B_L0_Bi_16x8
  { shape: '8x16', lists: [1, 3] },    // 13 B_L0_Bi_8x16
  { shape: '16x8', lists: [2, 3] },    // 14 B_L1_Bi_16x8
  { shape: '8x16', lists: [2, 3] },    // 15 B_L1_Bi_8x16
  { shape: '16x8', lists: [3, 1] },    // 16 B_Bi_L0_16x8
  { shape: '8x16', lists: [3, 1] },    // 17 B_Bi_L0_8x16
  { shape: '16x8', lists: [3, 2] },    // 18 B_Bi_L1_16x8
  { shape: '8x16', lists: [3, 2] },    // 19 B_Bi_L1_8x16
  { shape: '16x8', lists: [3, 3] },    // 20 B_Bi_Bi_16x8
  { shape: '8x16', lists: [3, 3] },    // 21 B_Bi_Bi_8x16
]

/** The P-slice walk context (the slice header's inter fields + the
 *  picture-wide motion state). */
export interface CabacInterContext {
  numRefIdxL0: number
  cabacInitIdc: number
  refField: MotionField
  cache: MotionCache
  sliceId: number
  /** B-slice context: both lists, the list-1 reordering, and the
   *  direct-mode flavor (§8.4.1.2). */
  isBSlice: boolean
  numRefIdxL1: number
  refListReorderingL1: AvcRefListReorder[]
  directSpatialMvPred: boolean
  /** The SPS's direct_8x8_inference_flag (the temporal form's
   *  colocated granularity — per 8×8 is the only one implemented). */
  direct8x8Inference: boolean
  /** The colocated picture's finished motion field (list 1 slot 0)
   *  — the direct modes' data source. */
  colocatedField?: MotionField
  colocatedPoc?: number
  /** The current picture's list-0 POCs (temporal direct remaps the
   *  colocated block's reference into this list). */
  list0Poc?: number[]
  /** The current picture's POC (temporal direct's iTRb). */
  currentPoc?: number
  /** The colocated picture's list-0 POCs at ITS decode time. */
  colocatedList0Poc?: number[]
  /** The colocated picture's list-1 POCs at ITS decode time. */
  colocatedList1Poc?: number[]
}

/** The per-category residual context bases (ffmpeg's frame-picture
 *  offset tables): 0 luma DC16, 1 luma AC16, 2 luma 4x4, 3 chroma
 *  DC, 4 chroma AC, 5 luma 8x8. */
const SIG_BASE: readonly number[] = [0, 1, 2, 3, 4, 5].map((c) => SIG_FLAG_OFFSET[c]!)
const LAST_BASE: readonly number[] = [0, 1, 2, 3, 4, 5].map((c) => LAST_FLAG_OFFSET[c]!)
const ABS_BASE: readonly number[] = [0, 1, 2, 3, 4, 5].map((c) => ABS_LEVEL_OFFSET[c]!)

/** The scans as natural-index tables: scan[s] = the coefficient
 *  array position of scan index s (from the reconstruction's
 *  canonical [x, y] tables — ONE source for CAVLC and CABAC). */
/** The CABAC macroblock-layer walk. `map` translates copy-space bits
 *  to file bits (the emulation-prevention origin table); `startBit`
 *  is slice_data's first bit in copy space (the engine's 9-bit init
 *  reads from there). */
export function walkCabacMbLayer(
  rbsp: Uint8Array,
  startBit: number,
  firstMb: number,
  mbW: number,
  mbH: number,
  pps: AvcPps,
  sliceQpY: number,
  map: (copyBit: number) => number,
  inter?: CabacInterContext,
): { mbs: AvcMb[]; steps: DecodeStep[] } {
  const reader = new MsbBitReader(rbsp, 0, rbsp.length, 'AVC')
  reader.pos = startBit
  // §7.3.4: slice_data's CABAC form byte-aligns first (the
  // cabac_alignment_one_bit padding) — the engine's 9-bit init reads
  // from the next byte boundary.
  if (reader.position & 7) reader.pos = (reader.position & ~7) + 8
  let engine = new CabacDecoder(reader)
  const ctx = initCabacContexts(sliceQpY, inter ? inter.cabacInitIdc : null)

  const mbs: AvcMb[] = []
  const steps: DecodeStep[] = []
  /** The MB-index-keyed neighbor records (left/top context lookups). */
  const neighborOf = new Map<number, { is16: boolean; cbpLuma: number; cbpChroma: number; chromaMode: number; transform8x8: boolean }>()
  /** The per-block totalCoeff records (the coded_block_flag and
   *  significance contexts of NEIGHBORING blocks read them — the
   *  same picture-wide luma4/chromaAc bookkeeping as CAVLC's nC). */
  const lumaNnz = new Map<number, number[]>()
  const chromaNnz = new Map<number, [number[], number[]]>()
  /** Whether the MBs' DC blocks were coded (the DC cats' cbf
   *  contexts read the neighbors' flags). */
  const dcCoded = new Map<number, { luma: boolean; chroma: [boolean, boolean] }>()
  let lastQscaleDiff = 0
  let qpY = sliceQpY
  /** The current syntax element's bin records + anchor (the
   *  copy-space reader position where it began). The records ARE the
   *  steps' payload: the engine fills them in place (ONE allocation
   *  per bin — a real frame carries half a million, and the old
   *  record-then-copy double allocation was a fifth of the walk). */
  let elStart = reader.position
  let elBins: AvcCodeBin[] = []

  /** Replicate a value over a partition's cache slots
   *  (fill_rectangle: w×h in 4×4 slots, stride 8). */
  const fillSlots = (block: number, w: number, h: number, fn: (slot: number) => void): void => {
    const base = SCAN8[block]!
    for (let r = 0; r < h; r++) {
      for (let c2 = 0; c2 < w; c2++) fn(base + r * 8 + c2)
    }
  }

  /** Decision with logging. */
  const bin = (ctxIdx: number): 0 | 1 => {
    const rec = { ctxIdx } as AvcCodeBin & CabacBinRecord
    const b = engine.decodeDecision(ctx[ctxIdx]!, rec)
    elBins.push(rec)
    return b
  }
  const bypass = (): 0 | 1 => {
    const rec = { ctxIdx: null } as AvcCodeBin & CabacBinRecord
    const b = engine.decodeBypass(rec)
    elBins.push(rec)
    return b
  }
  /** The terminating bin (mb_type's I_PCM branch) — no context. */
  const term = (): 0 | 1 => {
    const rec = { ctxIdx: null } as AvcCodeBin & CabacBinRecord
    const b = engine.decodeTerminate(rec)
    elBins.push(rec)
    return b
  }

  /** The direct derivation (§8.4.1.2) for all four quadrants — SPATIAL
   *  from the neighbor candidates + the colocated colZero, TEMPORAL
   *  from the colocated picture's motion remapped into this
   *  picture's list 0 and scaled by the POC distance (§8.4.1.2.3).
   *  `writeMask` (the B_8x8 form) keeps the NON-direct quadrants
   *  from writing the field — their records own their slots (the
   *  cache fills still run: they feed the other subs' ref
   *  contexts). */
  const directSubsFor = (
    mbIndex: number,
    useCache: MotionCache,
    writeMask?: boolean[],
    wholeMb = false,
    force8x8 = false,
  ): AvcDirectSub[] => {
    const fld = inter!.refField
    const wq = (q: number): boolean => (writeMask ? writeMask[q]! : true)
    if (!inter!.directSpatialMvPred) {
      if (!inter!.colocatedField || !inter!.list0Poc || inter!.currentPoc === undefined || inter!.colocatedPoc === undefined) {
        throw new Error('temporal direct: the colocated picture and the current list-0 POCs must be threaded into the walk (the mp4 model pre-parse provides them)')
      }
      const t: AvcTemporalDirectInputs = {
        colocated: inter!.colocatedField,
        colocatedList0Poc: inter!.colocatedList0Poc ?? [],
        colocatedList1Poc: inter!.colocatedList1Poc ?? [],
        list0Poc: inter!.list0Poc,
        currentPoc: inter!.currentPoc,
        colocatedPoc: inter!.colocatedPoc,
        numRefsL0: inter!.numRefIdxL0,
      }
      if (!inter!.direct8x8Inference) {
        if (wholeMb) return [applyTemporalDirect16(useCache, fld, mbIndex, t)]
        if (force8x8) {
          return [0, 1, 2, 3].map((q) => applyTemporalDirectSub(useCache, fld, mbIndex, q, t, wq(q)))
        }
        return Array.from({ length: 16 }, (_, g) =>
          applyTemporalDirectSub4(useCache, fld, mbIndex, g, t, wq(g >> 2)),
        )
      }
      return [0, 1, 2, 3].map((q) => applyTemporalDirectSub(useCache, fld, mbIndex, q, t, wq(q)))
    }
    const cand = deriveDirectCandidates(useCache)
    if (!inter!.direct8x8Inference) {
      if (wholeMb) return [applyDirect16(useCache, fld, mbIndex, cand, inter!.colocatedField)]
      if (force8x8) {
        return [0, 1, 2, 3].map((q) => applyDirectSub(useCache, fld, mbIndex, q, cand, inter!.colocatedField, wq(q)))
      }
      return Array.from({ length: 16 }, (_, g) =>
        applyDirectSub4(useCache, fld, mbIndex, g, cand, inter!.colocatedField, wq(g >> 2)),
      )
    }
    return [0, 1, 2, 3].map((q) => applyDirectSub(useCache, fld, mbIndex, q, cand, inter!.colocatedField, wq(q)))
  }

  /** B_Skip/B_Direct_16x16: the direct partition SHAPE follows the
   *  colocated MB's type (ffmpeg's pred_*_direct_motion). Only a
   *  colocated 8×8-or-smaller MB uses the per-4×4 form when
   *  direct_8x8_inference = 0; a 16×8/8×16 colocated MB uses per-8×8
   *  representatives, and a 16×16/intra one uses a single whole-MB
   *  vector. */
  const directSubsForWhole = (mbIndex: number, useCache: MotionCache): AvcDirectSub[] => {
    if (inter!.direct8x8Inference) return directSubsFor(mbIndex, useCache)
    const colType = inter!.colocatedField?.mbType[mbIndex] ?? 0
    const col16 =
      (colType & (MB_INTRA4x4 | MB_INTRA16x16 | MB_INTRA_PCM | MB_16x16)) !== 0
    const colSplit = (colType & (MB_16x8 | MB_8x16)) !== 0
    if (col16) return directSubsFor(mbIndex, useCache, undefined, true)
    if (colSplit) return directSubsFor(mbIndex, useCache, undefined, false, true)
    return directSubsFor(mbIndex, useCache)
  }

  /** Close the current syntax element into a code record (the bins as
   *  the bit string, the range mapped to file space, the bin records
   *  and the engine state riding along). */
  const code = (field: string, value: number, meaning: string): void => {
    codes.push({
      field,
      bitStart: map(elStart),
      bitEnd: map(reader.position - 1) + 1,
      value,
      meaning,
      kind: 'cabac',
      bins: elBins,
      rangeAfter: engine.codIRange,
      offsetAfter: engine.codIOffset,
    })
    codeBits.push(elBins.map((b) => b.bin).join(''))
    elBins = []
    elStart = reader.position
  }
  /** The bin strings per code record (parallel to `codes` — the
   *  step's AvcMbCode.bits). */
  let codeBits: string[] = []
  let codes: AvcMbCodeRead[] = []
  /** This MB's residual read steps (pushed right after the avc:mb
   *  step, in decode order — exactly where CAVLC's avc:cavlc reads
   *  go). */
  let readSteps: DecodeStep[] = []
  /** Begin a residual read: the returned closer turns everything the
   *  engine decoded since into one avc:cabac step. The bit span is
   *  the reader's position drift — the arithmetic coder consumed
   *  these bytes; individual bins map to no fixed bits. The extra
   *  fields ride as PLAIN parameters — the sig/last flags fire
   *  hundreds of thousands of times per real frame, and object
   *  spread + per-call option objects were half the walk's cost. */
  const beginRead = (mbIndex: number, mbRow: number, mbCol: number) => {
    const startBit = reader.position
    const binsFrom = elBins.length
    return (
      kind: 'cbf' | 'sig' | 'last' | 'level',
      plane: 0 | 1 | 2,
      block: number,
      isDc: boolean,
      cat: number,
      value: number,
      position?: number,
      leftCoded?: boolean,
      topCoded?: boolean,
      nodeCtx?: number,
    ): void => {
      readSteps.push({
        type: 'avc:cabac',
        category: 'avc',
        bitStart: map(startBit),
        bitEnd: Math.max(map(startBit) + 1, map(reader.position - 1) + 1),
        kind,
        mbIndex, mbRow, mbCol,
        plane,
        block,
        isDc: isDc || undefined,
        cat,
        position,
        leftCoded,
        topCoded,
        nodeCtx,
        value,
        bins: elBins.slice(binsFrom),
        rangeAfter: engine.codIRange,
        offsetAfter: engine.codIOffset,
      } as DecodeStep)
    }
  }

  for (let mbIndex = firstMb; mbIndex < mbW * mbH; mbIndex++) {
    const mbRow = Math.floor(mbIndex / mbW)
    const mbCol = mbIndex % mbW
    const left = mbCol > 0 ? neighborOf.get(mbIndex - 1) : undefined
    const top = mbRow > 0 ? neighborOf.get(mbIndex - mbW) : undefined
    codes = []
    codeBits = []
    readSteps = []
    // The residual reads' bins accumulate in elBins — a new MB's first
    // code must not inherit the previous MB's leftovers.
    elBins = []
    const mbStart = reader.position
    const mb: AvcMb = {
      mbIndex, mbRow, mbCol,
      mbType: 0, predMode: 0,
      chromaMode: 0, cbpLuma: 0, cbpChroma: 0, qpDelta: 0,
      blocks: [], isI16x16: false, transform8x8: false,
      codes,
    }

    // ---- mb_skip_flag (P/B slices): P — 1 = P_Skip (the whole
    //      macroblock is the prediction, no codes, no residual);
    //      B — 1 = B_Skip (a DIRECT 16×16 prediction, cbp 0). ----
    if (inter) {
      const field = inter.refField
      field.sliceId[mbIndex] = inter.sliceId
      clearMotionField4(field, mbIndex)
      const nbType = (mb: number): number =>
        mb >= 0 && field.sliceId[mb] === inter.sliceId ? field.mbType[mb]! : 0
      // ffmpeg's slice_table guard column: the left neighbor exists only
      // when the column is > 0 — mb_xy−1 at col 0 reads the sentinel.
      const leftType = mbCol > 0 ? nbType(mbIndex - 1) : 0
      const topType = mbRow > 0 ? nbType(mbIndex - mbW) : 0
      // ffmpeg's ctx inc: only an AVAILABLE, NOT-skipped neighbor
      // contributes 1 (unavailable neighbors contribute nothing).
      const skipCtx =
        (leftType !== 0 && !isSkip(leftType) ? 1 : 0) + (topType !== 0 && !isSkip(topType) ? 1 : 0)
      const isB = inter.isBSlice
      // The bin's polarity: 1 = SKIPPED (JM's read_skip_flag:
      // value1 = bin != 1, and value1 = 0 means "read no mb_type" —
      // the skipped macroblock; ffmpeg branches the same way).
      const skipped = bin((isB ? 24 : 11) + skipCtx) === 1
      code('mb_skip_flag', skipped ? 1 : 0,
        skipped
          ? isB
            ? 'B_Skip — a DIRECT 16×16 prediction: the motion is derived from the neighbors and the colocated picture, no codes, no residual'
            : 'P_Skip — the macroblock copies its reference at the PREDICTED position: no codes, no residual, no quantizer change'
          : 'not skipped — the macroblock codes its own prediction')
      if (skipped) {
        if (isB) {
          // ---- B_Skip = B_Direct_16x16 with cbp 0 (§8.4.1.2.1):
          //      ffmpeg's decode_mb_skip — the placeholder type
          //      (both lists, DIRECT2) fills the caches, then the
          //      direct derivation per 8×8 quadrant. ----
          const bcache = inter.cache
          fillMotionCaches(field, bcache, mbIndex, MB_DIRECT2 | MB_L0 | MB_L1 | MB_SKIP)
          const subs = directSubsForWhole(mbIndex, bcache)
          const useL0 = subs.some((s) => s.l0RefIdx >= 0)
          const useL1 = subs.some((s) => s.l1RefIdx >= 0)
          mb.inter = {
            skip: true,
            partition: '16x16',
            partitions: subs.map((s) => ({
              raster: s.raster,
              w4: s.size4, h4: s.size4,
              // The record's PRIMARY list: list 0 when it is used,
              // list 1 otherwise (the L1 ref rides as the primary —
              // NOT "list 0 with refIdx −1": the deblock flatten
              // maps refIdx through the identity array, and −1 read
              // as an index coerced to 0 in the Int8Array — flipping
              // every crossed-list comparison at L0-off skips).
              list: s.l0RefIdx >= 0 ? 0 as const : 1 as const,
              refIdx: s.l0RefIdx >= 0 ? s.l0RefIdx : s.l1RefIdx,
              mvdX: 0, mvdY: 0,
              mvp: { a: { available: false, ref: 0, mvX: 0, mvY: 0 }, b: { available: false, ref: 0, mvX: 0, mvY: 0 }, c: { available: false, ref: 0, mvX: 0, mvY: 0 }, rule: 'direct', mvpX: 0, mvpY: 0 },
              mvX: s.l0RefIdx >= 0 ? s.mvL0X : s.mvL1X,
              mvY: s.l0RefIdx >= 0 ? s.mvL0Y : s.mvL1Y,
              direct: true,
              l1: s.l0RefIdx >= 0 && s.l1RefIdx >= 0 ? { refIdx: s.l1RefIdx, mvX: s.mvL1X, mvY: s.mvL1Y, mvdX: 0, mvdY: 0 } : undefined,
            })),
          }
          mb.mbType = 0
          mb.predMode = 0
          field.mbType[mbIndex] = MB_DIRECT2 | (useL0 ? MB_L0 : 0) | (useL1 ? MB_L1 : 0) | MB_SKIP
          field.cbp[mbIndex] = 0
          neighborOf.set(mbIndex, { is16: false, cbpLuma: 0, cbpChroma: 0, chromaMode: 0, transform8x8: false })
          mbs.push(mb)
          steps.push(mbStep(mb, map, mbStart, reader.position - 1, codeBits))
          steps.push(...readSteps)
          lastQscaleDiff = 0
          if (engine.decodeTerminate() === 1) break
          continue
        }
        // pred_pskip_motion: the picture-wide neighbor read with the
        // zero shortcut.
        const mvp = predictMvSkip(field, mbIndex)
        const interPayload: AvcMbInter = {
          skip: true,
          partition: '16x16',
          partitions: [{ raster: 0, w4: 4, h4: 4, list: 0, refIdx: 0, mvdX: 0, mvdY: 0, mvp, mvX: mvp.mvpX, mvY: mvp.mvpY }],
        }
        mb.inter = interPayload
        mb.mbType = 0
        mb.predMode = 0
        // The field: a 16×16 P_Skip with reference 0 and zero mvd.
        field.mbType[mbIndex] = MB_16x16 | MB_P0L0 | MB_P1L0 | MB_SKIP
        field.cbp[mbIndex] = 0
        for (let b = 0; b < 16; b++) {
          field.mvX[0]![mbIndex * 16 + b] = mvp.mvpX
          field.mvY[0]![mbIndex * 16 + b] = mvp.mvpY
        }
        field.refIdx[0]![mbIndex * 4] = 0
        field.refIdx[0]![mbIndex * 4 + 1] = 0
        field.refIdx[0]![mbIndex * 4 + 2] = 0
        field.refIdx[0]![mbIndex * 4 + 3] = 0
        field.refIdx[1]![mbIndex * 4] = -1
        field.refIdx[1]![mbIndex * 4 + 1] = -1
        field.refIdx[1]![mbIndex * 4 + 2] = -1
        field.refIdx[1]![mbIndex * 4 + 3] = -1
        neighborOf.set(mbIndex, { is16: false, cbpLuma: 0, cbpChroma: 0, chromaMode: 0, transform8x8: false })
        mbs.push(mb)
        steps.push(mbStep(mb, map, mbStart, reader.position - 1, codeBits))
        steps.push(...readSteps)
        lastQscaleDiff = 0
        if (engine.decodeTerminate() === 1) break
        continue
      }
    }

    // ---- mb_type: the I-slice FL/TR binarization, the P-slice
    //      forms, or the B-slice table (ffmpeg's
    //      decode_cabac_mb_type). ----
    let mbType: number
    let pRawType = 0
    let interMb = false
    if (!inter) {
      const nctx = (left?.is16 ? 1 : 0) + (top?.is16 ? 1 : 0)
      if (bin(3 + nctx) === 0) {
        mbType = 0
      } else if (term() === 1) {
        mbType = 25
      } else {
        mbType = 1
        if (bin(6) === 1) mbType += 12
        if (bin(7) === 1) {
          mbType += 4
          if (bin(8) === 1) mbType += 4
        }
        mbType += 2 * bin(9)
        mbType += bin(10)
      }
    } else if (inter.isBSlice) {
      // The B table (Table 7-11): 0 B_Direct_16x16 … 22 B_8x8, intra
      // from 23. The first bin's context counts NON-direct neighbors
      // (ffmpeg: !IS_DIRECT(left_type − 1) — an unavailable neighbor
      // reads as all-ones and does not count).
      const field = inter.refField
      const nbType = (mb: number): number =>
        mb >= 0 && field.sliceId[mb] === inter.sliceId ? field.mbType[mb]! : 0
      const leftType = mbCol > 0 ? nbType(mbIndex - 1) : 0
      const topType = mbRow > 0 ? nbType(mbIndex - mbW) : 0
      const nctx =
        (leftType !== 0 && !isDirect(leftType) ? 1 : 0) + (topType !== 0 && !isDirect(topType) ? 1 : 0)
      if (bin(27 + nctx) === 0) {
        pRawType = 0
        interMb = true
        mbType = 0
      } else if (bin(27 + 3) === 0) {
        pRawType = 1 + bin(27 + 5)
        interMb = true
        mbType = 0
      } else {
        let bits = bin(27 + 4) << 3
        bits += bin(27 + 5) << 2
        bits += bin(27 + 5) << 1
        bits += bin(27 + 5)
        if (bits < 8) {
          pRawType = bits + 3
          interMb = true
          mbType = 0
        } else if (bits === 13) {
          // Intra in a B slice: the I-style binarization at the
          // 32-base contexts (no neighbor inc, no +2 offset), the
          // value normalized to the I numbering (raw = value + 23).
          if (bin(32) === 0) mbType = 0
          else if (term() === 1) mbType = 25
          else {
            mbType = 1
            if (bin(33) === 1) mbType += 12
            if (bin(34) === 1) {
              mbType += 4
              if (bin(34) === 1) mbType += 4
            }
            mbType += 2 * bin(35)
            mbType += bin(35)
          }
          pRawType = mbType + 23
        } else if (bits === 14) {
          pRawType = 11
          interMb = true
          mbType = 0
        } else if (bits === 15) {
          pRawType = 22
          interMb = true
          mbType = 0
        } else {
          bits = (bits << 1) + bin(27 + 5)
          pRawType = bits - 4
          interMb = true
          mbType = 0
        }
      }
    } else {
      if (bin(14) === 0) {
        if (bin(15) === 0) {
          // 0: P_L0_16x16, 3: P_8x8.
          pRawType = 3 * bin(16)
        } else {
          // 2: P_L0_8x16, 1: P_L0_L0_16x8.
          pRawType = 2 - bin(17)
        }
        interMb = true
        mbType = 0
      } else {
        // Intra in a P slice: the I-style binarization at the
        // 17-base contexts (no neighbor inc, no +2 offset), the
        // value normalized to the I numbering (raw = value + 5).
        if (bin(17) === 0) mbType = 0
        else if (term() === 1) mbType = 25
        else {
          mbType = 1
          if (bin(18) === 1) mbType += 12
          if (bin(19) === 1) {
            mbType += 4
            if (bin(19) === 1) mbType += 4
          }
          mbType += 2 * bin(20)
          mbType += bin(20)
        }
        pRawType = mbType + 5
      }
    }
    mb.mbType = mbType
    code('mb_type', pRawType !== 0 || interMb ? pRawType : mbType,
      interMb
        ? pRawType === 0 ? 'P_L0_16x16 — one partition covering the macroblock, predicted from list 0'
          : pRawType === 1 ? 'P_L0_L0_16x8 — two 16×8 partitions'
            : pRawType === 2 ? 'P_L0_8x16 — two 8×16 partitions'
              : 'P_8x8 — four 8×8 partitions, each with its own sub-shape'
        : pRawType !== 0
          ? `intra in a P slice — ${mbType === 25 ? 'I_PCM — the samples follow raw' : mbType === 0 ? 'I_NxN — 4×4 (or 8×8) intra prediction' : `I_16x16 — ${INTRA_16x16_MODES[(mbType - 1) % 4]} prediction`}`
          : mbType === 25 ? 'I_PCM — the samples follow raw'
            : mbType === 0 ? 'I_NxN — 4×4 (or 8×8) intra prediction'
              : `I_16x16 — ${INTRA_16x16_MODES[(mbType - 1) % 4]} prediction (Table 7-11 entry ${mbType})`)

    // ---- I_PCM: byte-align, 384 raw samples, the engine re-inits. ----
    if (mbType === 25) {
      if (reader.position & 7) reader.pos = (reader.position & ~7) + 8
      const pcm = new Uint8Array(384)
      for (let i = 0; i < 384; i++) pcm[i] = reader.readBits(8)
      mb.pcm = pcm
      codes.push({
        field: 'pcm_samples',
        bitStart: map(elStart), bitEnd: map(reader.position - 1) + 1,
        value: 384, meaning: '384 raw sample bytes (256 luma + 128 chroma), byte-aligned — the arithmetic decoder re-initializes after them', kind: 'u',
      })
      engine = new CabacDecoder(reader)
      elStart = reader.position
      elBins = []
      mbs.push(mb)
      steps.push(mbStep(mb, map, mbStart, reader.position - 1, codeBits))
      steps.push(...readSteps)
      if (engine.decodeTerminate() === 1) break
      continue
    }

    // ---- The inter partition reads (§7.3.4, ffmpeg's
    //      decode_cabac_mb flow): ref_idx per partition, mvd per
    //      axis per partition, the MVP derivation filling the
    //      caches as each partition lands. ----
    if (interMb && inter!.isBSlice) {
      // ================= The B-slice partition machinery =================
      const field = inter!.refField
      const cache = inter!.cache
      const numRefsL0 = inter!.numRefIdxL0
      const numRefsL1 = inter!.numRefIdxL1

      /** ref_idx for B (§9.3.3.6): the context's neighbor rule
       *  EXCLUDES direct-predicted slots (ffmpeg's direct_cache —
       *  a direct neighbor's ref does not count). */
      const readRefIdxB = (block: number, list: 0 | 1): number => {
        const i = SCAN8[block]!
        const refa = cache.ref[list]![i - 1]!
        const refb = cache.ref[list]![i - 8]!
        let c = (refa > 0 && cache.direct[i - 1] === 0 ? 1 : 0) + (refb > 0 && cache.direct[i - 8] === 0 ? 2 : 0)
        let ref = 0
        while (bin(54 + c) === 1) {
          ref++
          c = (c >> 2) + 4
          if (ref >= 32) throw new Error('ref_idx overflow')
        }
        return ref
      }
      /** One mvd axis for B — per LIST (the amvd comes from that
       *  list's mvd cache; the contexts stay 40/47 for both lists). */
      const readMvdB = (axis: 0 | 1, block: number, list: 0 | 1): number => {
        const i = SCAN8[block]!
        const amvd =
          (axis === 0 ? cache.mvdAbsX[list] : cache.mvdAbsY[list])![i - 1]! +
          (axis === 0 ? cache.mvdAbsX[list] : cache.mvdAbsY[list])![i - 8]!
        const ctxbase = axis === 0 ? 40 : 47
        let magnitude = 0
        const firstCtx = ctxbase + (amvd < 3 ? 0 : amvd < 33 ? 1 : 2)
        if (bin(firstCtx) === 0) {
          return 0
        }
        magnitude = 1
        let ctx = ctxbase + 3
        while (magnitude < 9 && bin(ctx) === 1) {
          if (magnitude < 4) ctx++
          magnitude++
        }
        if (magnitude >= 9) {
          let k = 3
          while (bypass() === 1 && k <= 24) {
            magnitude += 1 << k
            k++
          }
          while (k-- > 0) magnitude += bypass() << k
        }
        const sign = bypass()
        return sign === 1 ? -magnitude : magnitude
      }

      const parts: AvcMbPartition[] = []
      let subMbTypes: number[] | undefined
      const bType = pRawType

      /** One direct quadrant's partition record. */
      const directRecord = (_quadrant: number, s: AvcDirectSub): AvcMbPartition => {
        const l0On = s.l0RefIdx >= 0
        return {
          raster: s.raster, w4: s.size4, h4: s.size4,
          list: l0On ? 0 : 1,
          refIdx: l0On ? s.l0RefIdx : s.l1RefIdx,
          mvdX: 0, mvdY: 0,
          mvp: { a: { available: false, ref: 0, mvX: 0, mvY: 0 }, b: { available: false, ref: 0, mvX: 0, mvY: 0 }, c: { available: false, ref: 0, mvX: 0, mvY: 0 }, rule: 'direct', mvpX: 0, mvpY: 0 },
          mvX: l0On ? s.mvL0X : s.mvL1X,
          mvY: l0On ? s.mvL0Y : s.mvL1Y,
          direct: true,
          l1: l0On && s.l1RefIdx >= 0 ? { refIdx: s.l1RefIdx, mvX: s.mvL1X, mvY: s.mvL1Y, mvdX: 0, mvdY: 0 } : undefined,
        }
      }

      let shape: '16x16' | '16x8' | '8x16' | '8x8'
      let flags = 0
      if (bType === 0) {
        // ---- B_Direct_16x16: the placeholder fill, the direct
        //      derivation, then the shared CBP/qp/residual reads. ----
        shape = '16x16'
        fillMotionCaches(field, cache, mbIndex, MB_DIRECT2 | MB_L0 | MB_L1)
        const subs = directSubsForWhole(mbIndex, cache)
        for (const s of subs) parts.push(directRecord(0, s))
        const useL0 = subs.some((s) => s.l0RefIdx >= 0)
        const useL1 = subs.some((s) => s.l1RefIdx >= 0)
        flags = MB_DIRECT2 | (useL0 ? MB_L0 : 0) | (useL1 ? MB_L1 : 0)
      } else if (bType === 22) {
        // ---- B_8x8: the four sub-mb types (B_Direct_8x8 first),
        //      the direct fills for the direct subs (BEFORE the
        //      refs — their cache markers feed the ref contexts),
        //      then the refs and mvds per list per sub-partition. ----
        shape = '8x8'
        subMbTypes = []
        for (let i = 0; i < 4; i++) {
          let sub: number
          if (bin(36) === 0) sub = 0
          else if (bin(37) === 0) sub = 1 + bin(39)
          else if (bin(38) === 1) {
            if (bin(39) === 1) sub = 11 + bin(39)
            else sub = 7 + 2 * bin(39) + bin(39)
          } else {
            sub = 3 + 2 * bin(39) + bin(39)
          }
          subMbTypes.push(sub)
          code(`sub_mb_type[${i}]`, sub,
            sub === 0 ? 'B_Direct_8x8 — the sub-macroblock takes the direct prediction'
              : sub === 1 ? 'B_L0_8x8'
                : sub === 2 ? 'B_L1_8x8'
                  : sub === 3 ? 'B_Bi_8x8'
                    : sub === 4 ? 'B_L0_8x4'
                      : sub === 5 ? 'B_L0_4x8'
                        : sub === 6 ? 'B_L1_8x4'
                          : sub === 7 ? 'B_L1_4x8'
                            : sub === 8 ? 'B_Bi_8x4'
                              : sub === 9 ? 'B_Bi_4x8'
                                : sub === 10 ? 'B_L0_4x4'
                                  : sub === 11 ? 'B_L1_4x4'
                                    : 'B_Bi_4x4')
        }
        // The placeholder fill: both lists, the DIRECT2 marker, the
        // 8×8 shape (four left pairs).
        fillMotionCaches(field, cache, mbIndex, MB_8x8 | MB_DIRECT2 | MB_L0 | MB_L1)
        // The not-yet-decoded right 8×8s' top pairs read as
        // unavailable (§6.4.9) — the left-half subs' C candidates.
        for (const n of [4, 5, 12, 13]) {
          const slot = SCAN8[n]!
          cache.ref[0]![slot] = PART_NOT_AVAILABLE
          cache.ref[1]![slot] = PART_NOT_AVAILABLE
          // NOT the motion: ffmpeg's mv_cache keeps the PREVIOUS
          // macroblock's stale values in the not-yet-decoded slots
          // (fill_decode_caches touches only the neighbor rows), and
          // a later sub-partition's C candidate reads exactly that
          // stale value — zeroing it diverged from both oracles (the
          // 2060-frame sample's frame 36, MB 275: C read (0,0) where
          // the stale/JM-diagonal value was (−8,−123)).
        }
        // The direct subs' fills (before the refs). The derivation
        // runs for ALL four quadrants (the cache fills feed the
        // other subs' ref contexts), but only the DIRECT quadrants
        // write the field — the non-direct subs' partition records
        // own their field slots.
        const writeMask = subMbTypes.map((s) => s === 0)
        const directSubs: AvcDirectSub[] = directSubsFor(mbIndex, cache, writeMask)
        // The current MB's OWN direct markers, per sub type (ffmpeg's
        // fill_rectangle of direct_cache after the direct fills — a
        // stale marker from the previous MB would wrongly exclude a
        // just-read neighbor ref from the context).
        for (let i = 0; i < 4; i++) {
          for (let r = 0; r < 2; r++) {
            for (let c = 0; c < 2; c++) {
              cache.direct[SCAN8[4 * i]! + r * 8 + c] = subMbTypes[i] === 0 ? 1 : 0
            }
          }
        }
        // ---- Stage 1: the refs per list (skipping the direct subs). ----
        const subRefs: (number | undefined)[][] = [[], [], [], []]
        for (const list of [0, 1] as const) {
          for (let i = 0; i < 4; i++) {
            const sub = subMbTypes[i]!
            if (sub === 0) continue
            const listMask = sub === 1 || sub === 4 || sub === 5 || sub === 10 ? 1 : sub === 3 || sub === 8 || sub === 9 || sub === 12 ? 3 : 2
            if ((listMask & (list + 1)) === 0) {
              // This sub-mb does not use the list: unused cache fill
              // (ffmpeg's else branch — a stale slot would poison the
              // next sub's amvd context).
              fillSlots(4 * i, 2, 2, (slot) => {
                cache.ref[list]![slot] = LIST_NOT_USED
                cache.mvX[list]![slot] = 0
                cache.mvY[list]![slot] = 0
                cache.mvdAbsX[list]![slot] = 0
                cache.mvdAbsY[list]![slot] = 0
              })
              continue
            }
            const numRefs = list === 0 ? numRefsL0 : numRefsL1
            let refIdx = 0
            if (numRefs > 1) {
              refIdx = readRefIdxB(4 * i, list)
              code(`ref_idx_l${list}[${4 * i}]`, refIdx, `this 8×8 sub-macroblock reads list-${list} reference picture ${refIdx}`)
            }
            subRefs[i]![list] = refIdx
            // ffmpeg's B_8x8 ref stage: only the three non-corner
            // slots (scan8[4i]+1/+8/+9) — the corner keeps its stale
            // value until the sub's own mvd turn (stage 2 writes it).
            fillSlots(4 * i, 2, 2, (slot) => {
              if (slot !== SCAN8[4 * i]) cache.ref[list]![slot] = refIdx
            })
          }
        }
        // ---- Stage 2: the mvds per list per sub-partition. ----
        for (const list of [0, 1] as const) {
          for (let i = 0; i < 4; i++) {
            const sub = subMbTypes[i]!
            if (sub === 0) continue
            const listMask = sub === 1 || sub === 4 || sub === 5 || sub === 10 ? 1 : sub === 3 || sub === 8 || sub === 9 || sub === 12 ? 3 : 2
            if ((listMask & (list + 1)) === 0) continue
            const blockWidth = sub === 1 || sub === 2 || sub === 3 || sub === 4 || sub === 6 || sub === 8 ? 2 : 1
            const subH = sub === 1 || sub === 2 || sub === 3 || sub === 5 || sub === 7 || sub === 9 ? 2 : 1
            const subCount = sub <= 3 ? 1 : sub <= 9 ? 2 : 4
            const refIdx = subRefs[i]![list] ?? 0
            // ffmpeg's mvd loop writes the quadrant's corner ref at
            // the sub's own turn (the ref stage deferred it).
            cache.ref[list]![SCAN8[4 * i]!] = refIdx
            for (let j = 0; j < subCount; j++) {
              const block = 4 * i + blockWidth * j
              const mvp = predictMv(cache, list, block, blockWidth, refIdx)
              const mvdX = readMvdB(0, block, list)
              const mvdY = readMvdB(1, block, list)
              const mvX = mvp.mvpX + mvdX
              const mvY = mvp.mvpY + mvdY
              fillSlots(block, blockWidth, subH, (slot) => {
                cache.mvX[list]![slot] = mvX
                cache.mvY[list]![slot] = mvY
                cache.mvdAbsX[list]![slot] = Math.min(70, Math.abs(mvdX))
                cache.mvdAbsY[list]![slot] = Math.min(70, Math.abs(mvdY))
              })
              code(`mvd_l${list}[${block}]`, mvdX * 0x10000 + (mvdY & 0xffff),
                `the list-${list} motion vector difference (${mvdX}, ${mvdY}) quarter-pels — the prediction was (${mvp.mvpX}, ${mvp.mvpY}), so the motion is (${mvX}, ${mvY})`)
              codes[codes.length - 1]!.mvp = mvp
              codeBits[codeBits.length - 1] = codeBits[codeBits.length - 1] ?? ''
              // A BIPRED sub-partition (both lists, listMask 3) gets
              // ONE record: the list-0 read is the primary, the
              // list-1 read rides as the l1 twin — two separate
              // records would paint the same area twice and the
              // second would REPLACE the first instead of the two
              // predictions combining (the weighted average).
              if (list === 1 && listMask === 3) {
                const raster0 = GROUPED_TO_RASTER[block]!
                const twin = parts.find((p) => p.list === 0 && p.raster === raster0 && p.w4 === (blockWidth === 2 ? 2 : 1) && p.h4 === subH)
                if (twin) {
                  twin.l1 = { refIdx, mvX, mvY, mvdX, mvdY }
                  continue
                }
              }
              parts.push({
                raster: GROUPED_TO_RASTER[block]!,
                w4: blockWidth === 2 ? 2 : 1,
                h4: subH,
                list,
                refIdx, mvdX, mvdY, mvp, mvX, mvY,
              })
            }
          }
        }
        // The direct subs' partition records: one per direct 8×8
        // quadrant, or four per direct quadrant when
        // direct_8x8_inference = 0 (each 4×4 carries its own motion).
        for (let i = 0; i < 4; i++) {
          if (subMbTypes[i] !== 0) continue
          const quad = new Set([0, 1, 2, 3].map((s) => GROUPED_TO_RASTER[i * 4 + s]!))
          for (const s of directSubs) {
            if (quad.has(s.raster)) parts.push(directRecord(i, s))
          }
        }
        flags = MB_8x8 |
          (parts.some((p) => p.list === 0 || p.l1) ? MB_L0 : 0) |
          (parts.some((p) => p.list === 1 || p.l1) ? MB_L1 : 0)
        // The per-quadrant direct markers (ffmpeg's direct_table —
        // NOT a whole-MB flag: only the direct sub-macroblocks mark).
        for (let i = 0; i < 4; i++) field.direct[mbIndex * 4 + i] = subMbTypes[i] === 0 ? 1 : 0
      } else {
        // ---- The explicit B types 1..21: refs for both lists first,
        //      then the mvds for both lists (ffmpeg's per-list
        //      loops). ----
        const t = B_MB_TYPES[bType - 1]!
        shape = t.shape
        flags = shape === '16x16' ? MB_16x16 : shape === '16x8' ? MB_16x8 : MB_8x16
        for (let p = 0; p < t.lists.length; p++) {
          if ((t.lists[p]! & 1) !== 0) flags |= p === 0 ? MB_P0L0 : MB_P1L0
          if ((t.lists[p]! & 2) !== 0) flags |= p === 0 ? MB_P0L1 : MB_P1L1
        }
        fillMotionCaches(field, cache, mbIndex, flags)
        // None of the explicit types is direct — clear the quadrant
        // markers and the current MB's own cache slots.
        for (let i = 0; i < 4; i++) field.direct[mbIndex * 4 + i] = 0
        for (let slot = SCAN8[0]!; slot < SCAN8[15]! + 1; slot++) {
          if (slot % 8 >= 4 && slot % 8 <= 7 && Math.floor(slot / 8) >= 1) cache.direct[slot] = 0
        }
        // The partition geometry: 16×16 block 0; 16×8 blocks 0, 8;
        // 8×16 blocks 0, 4.
        const blocks = shape === '16x16' ? [0] : shape === '16x8' ? [0, 8] : [0, 4]
        const w4 = shape === '8x16' ? 2 : 4
        const h4 = shape === '16x8' ? 2 : 4
        const partRefs: (number | undefined)[][] = t.lists.map(() => [])
        // Stage 1: refs per list.
        for (const list of [0, 1] as const) {
          for (let p = 0; p < t.lists.length; p++) {
            const blockP = blocks[p]!
            if ((t.lists[p]! & (list + 1)) === 0) {
              // The partition does not use this list: its cache area
              // reads as unused (ref −1, zero mv/mvd) — ffmpeg's
              // else-branch fill. A stale slot would poison the NEXT
              // partition's amvd context.
              fillSlots(blockP, w4, h4, (slot) => {
                cache.ref[list]![slot] = LIST_NOT_USED
                cache.mvX[list]![slot] = 0
                cache.mvY[list]![slot] = 0
                cache.mvdAbsX[list]![slot] = 0
                cache.mvdAbsY[list]![slot] = 0
              })
              continue
            }
            const numRefs = list === 0 ? numRefsL0 : numRefsL1
            let refIdx = 0
            if (numRefs > 1) {
              refIdx = readRefIdxB(blocks[p]!, list)
              code(`ref_idx_l${list}[${blocks[p]!}]`, refIdx, `this partition reads list-${list} reference picture ${refIdx}`)
            }
            partRefs[p]![list] = refIdx
            fillSlots(blocks[p]!, w4, h4, (slot) => {
              cache.ref[list]![slot] = refIdx
            })
          }
        }
        // Stage 2: mvds per list per partition. The 16×8 and 8×16
        // shapes use the DIRECTIONAL predictors (§8.4.1.2/.3, JM's
        // GetMotionVectorPredictorNormal: for 16×8, the TOP partition
        // takes B on a ref match and the BOTTOM takes A; for 8×16,
        // the LEFT takes A and the RIGHT takes the diagonal C) — the
        // plain median is only the fallback when that neighbor does
        // not match. Using the general median for these shapes
        // mispredicted every differing-halves B MB (the B test
        // video's frame 44, MB 122: mvp (0,0) vs the true A match
        // at (−3,0)).
        for (const list of [0, 1] as const) {
          for (let p = 0; p < t.lists.length; p++) {
            if ((t.lists[p]! & (list + 1)) === 0) continue
            const block = blocks[p]!
            const refIdx = partRefs[p]![list] ?? 0
            const mvp = shape === '16x8'
              ? predictMv16x8(cache, list, p as 0 | 1, refIdx)
              : shape === '8x16'
                ? predictMv8x16(cache, list, p as 0 | 1, refIdx)
                : predictMv(cache, list, block, w4, refIdx)
            const mvdX = readMvdB(0, block, list)
            const mvdY = readMvdB(1, block, list)
            const mvX = mvp.mvpX + mvdX
            const mvY = mvp.mvpY + mvdY
            fillSlots(block, w4, h4, (slot) => {
              cache.mvX[list]![slot] = mvX
              cache.mvY[list]![slot] = mvY
              cache.mvdAbsX[list]![slot] = Math.min(70, Math.abs(mvdX))
              cache.mvdAbsY[list]![slot] = Math.min(70, Math.abs(mvdY))
            })
            code(`mvd_l${list}[${block}]`, mvdX * 0x10000 + (mvdY & 0xffff),
              `the list-${list} motion vector difference (${mvdX}, ${mvdY}) quarter-pels — the prediction was (${mvp.mvpX}, ${mvp.mvpY}), so the motion is (${mvX}, ${mvY})`)
            codes[codes.length - 1]!.mvp = mvp
            codeBits[codeBits.length - 1] = codeBits[codeBits.length - 1] ?? ''
            // The partition record: the list-0 read is the primary,
            // the list-1 read rides as the l1 twin (bipred).
            const rec: AvcMbPartition = {
              raster: GROUPED_TO_RASTER[block]!, w4, h4, list,
              refIdx, mvdX, mvdY, mvp, mvX, mvY,
            }
            if (list === 1) {
              const existing = parts.find((q) => q.raster === GROUPED_TO_RASTER[block]!)
              if (existing && existing.list === 0) {
                existing.l1 = { refIdx, mvX, mvY, mvdX, mvdY, mvp }
              } else {
                parts.push(rec)
              }
            } else {
              parts.push(rec)
            }
          }
        }
      }

      // ---- The picture-wide field: the mv/mvd replication, the
      //      per-quadrant refs (the containment rule, per list —
      //      an unused list reads −1). ----
      field.mbType[mbIndex] = flags
      for (const p of parts) {
        for (let r = 0; r < p.h4; r++) {
          for (let c2 = 0; c2 < p.w4; c2++) {
            const raster = p.raster + r * 4 + c2
            const b = mbIndex * 16 + raster
            field.mvX[p.list]![b] = p.mvX
            field.mvY[p.list]![b] = p.mvY
            field.mvdAbsX[p.list]![b] = Math.min(70, Math.abs(p.mvdX))
            field.mvdAbsY[p.list]![b] = Math.min(70, Math.abs(p.mvdY))
            field.refIdx4[p.list]![b] = p.refIdx
            if (p.l1) {
              field.refIdx4[1]![b] = p.l1.refIdx
              field.mvX[1]![b] = p.l1.mvX
              field.mvY[1]![b] = p.l1.mvY
              field.mvdAbsX[1]![b] = Math.min(70, Math.abs(p.l1.mvdX))
              field.mvdAbsY[1]![b] = Math.min(70, Math.abs(p.l1.mvdY))
            }
          }
        }
      }
      for (let q = 0; q < 4; q++) {
        const r = [0, 2, 8, 10][q]!
        const row = r >> 2
        const col = r & 3
        for (const list of [0, 1] as const) {
          const part = parts.find((p) =>
            row >= (p.raster >> 2) && row < (p.raster >> 2) + p.h4 &&
            col >= (p.raster & 3) && col < (p.raster & 3) + p.w4 &&
            (list === 0 ? p.list === 0 || p.l1 : p.list === 1 || (p.l1 && p.list === 0)))
          if (part) {
            field.refIdx[list]![mbIndex * 4 + q] = list === 0
              ? (part.list === 0 ? part.refIdx : part.l1!.refIdx)
              : (part.list === 1 ? part.refIdx : part.l1!.refIdx)
          } else {
            field.refIdx[list]![mbIndex * 4 + q] = -1
          }
        }
      }

      mb.inter = { skip: false, partition: shape, subMbTypes, partitions: parts }
      // (The shared CBP / 8×8-flag / qp / residual reads follow.)
    } else if (interMb) {
      const field = inter!.refField
      const cache = inter!.cache
      const numRefs = inter!.numRefIdxL0
      const shape = pRawType === 0 ? '16x16' : pRawType === 1 ? '16x8' : pRawType === 2 ? '8x16' : '8x8'
      const flags =
        (pRawType === 0 ? MB_16x16 : pRawType === 1 ? MB_16x8 : pRawType === 2 ? MB_8x16 : MB_8x8) |
        MB_P0L0 | MB_P1L0
      // The neighbor caches for THIS macroblock's shape (fill before
      // the partition reads; the pre-marked not-yet-decoded right-8x8
      // C slots ride inside).
      fillMotionCaches(field, cache, mbIndex, flags)
      // The not-yet-decoded right 8×8s' top pairs: their slots read
      // as unavailable with zero MV/mvd — the LEFT-half sub-partitions'
      // C candidates (§6.4.9's "not yet decoded" rule). The MOTION
      // is NOT zeroed — ffmpeg's mv_cache keeps the previous
      // macroblock's stale values in the not-yet-decoded slots, and
      // a later sub-partition's C candidate reads exactly that value.
      for (const n of [4, 5, 12, 13]) {
        const slot = SCAN8[n]!
        cache.ref[0]![slot] = PART_NOT_AVAILABLE
        cache.mvdAbsX[0]![slot] = 0
        cache.mvdAbsY[0]![slot] = 0
      }
      const parts: AvcMbPartition[] = []
      let subMbTypes: number[] | undefined
      /** Read one partition's ref_idx (unary at 54+, the escalation
       *  after the first bin) — only when more than one reference. */
      const readRefIdx = (block: number): number => {
        const i = SCAN8[block]!
        const refa = cache.ref[0]![i - 1]!
        const refb = cache.ref[0]![i - 8]!
        let c = (refa > 0 ? 1 : 0) + (refb > 0 ? 2 : 0)
        let ref = 0
        while (bin(54 + c) === 1) {
          ref++
          c = (c >> 2) + 4
          if (ref >= 32) throw new Error('ref_idx overflow')
        }
        return ref
      }
      /** One partition's mvd read (§9.3.3.2 UEGk): the axis contexts
       *  at 40 (x) / 47 (y), the amvd context from the left/top
       *  neighbors' |mvd|, bypass beyond 9. */
      const readMvd = (axis: 0 | 1, block: number): number => {
        const i = SCAN8[block]!
        const amvd =
          (axis === 0 ? cache.mvdAbsX[0] : cache.mvdAbsY[0])![i - 1]! +
          (axis === 0 ? cache.mvdAbsX[0] : cache.mvdAbsY[0])![i - 8]!
        const ctxbase = axis === 0 ? 40 : 47
        let magnitude = 0
        // ffmpeg's ctx inc: (amvd<3 ? −1 : 0) + (amvd<33 ? −1 : 0) + 2 —
        // small amvd reads at the BASE context, large at base+2.
        const firstCtx = ctxbase + (amvd < 3 ? 0 : amvd < 33 ? 1 : 2)
        if (bin(firstCtx) === 0) {
          // Magnitude 0 — NO sign bin follows (ffmpeg's early return;
          // JM reads the sign only inside the magnitude ≠ 0 branch).
          return 0
        }
        magnitude = 1
        let ctx = ctxbase + 3
        while (magnitude < 9 && bin(ctx) === 1) {
          if (magnitude < 4) ctx++
          magnitude++
        }
        if (magnitude >= 9) {
          let k = 3
          while (bypass() === 1 && k <= 24) {
            magnitude += 1 << k
            k++
          }
          while (k-- > 0) magnitude += bypass() << k
        }
        const sign = bypass()
        return sign === 1 ? -magnitude : magnitude
      }
      /** The partition template (shape + prediction + cache slot
       *  geometry). The READ ORDER follows ffmpeg exactly: ALL the
       * ref_idx reads first (in partition order), THEN all the mvd
       * pairs — interleaving them desyncs the arithmetic coder (a
       * real bug: frame 2's 16x8s read ref,mvd,ref,mvd). */
      interface PartSpec {
        block: number
        w4: number
        h4: number
        cacheW: number
        cacheH: number
        predict: (refIdx: number) => AvcMvpDerivation
        /** A P_8x8's 8×8 sub-mb ref (ffmpeg defers the quadrant's
         *  corner slot to the sub's mvd turn — see readRef). */
        sub8x8?: boolean
      }
      /** Read ONE partition's ref_idx (filling its cache slots). */
      const readRef = (spec: PartSpec): number => {
        const refIdx = numRefs > 1 ? readRefIdx(spec.block) : 0
        if (numRefs > 1) {
          code(`ref_idx_l0[${spec.block}]`, refIdx, `this partition reads reference picture ${refIdx} of list 0`)
        }
        // ffmpeg's P_8x8 ref stage writes only the THREE non-corner
        // slots of each 8×8 (scan8[4i]+1/+8/+9) — the quadrant's
        // top-left corner keeps its stale value until the sub's own
        // mvd turn (the corner write rides in the mvd loop). A later
        // sub-partition's C candidate lands exactly on that corner;
        // seeing the already-read ref there flipped the match count
        // and the median rule. The non-sub shapes (16x16/16x8/8x16)
        // write their whole area immediately, exactly as ffmpeg.
        fillSlots(spec.block, spec.cacheW, spec.cacheH, (slot) => {
          if (!(spec.sub8x8 && slot === SCAN8[spec.block])) cache.ref[0]![slot] = refIdx
        })
        return refIdx
      }
      /** Read ONE partition's mvd pair + MVP (after its ref was read). */
      const readMvdPart = (spec: PartSpec, refIdx: number): AvcMbPartition => {
        const { block, w4, h4, cacheW, cacheH, predict } = spec
        const mvp = predict(refIdx)
        const mvdX = readMvd(0, block)
        const mvdY = readMvd(1, block)
        const mvX = mvp.mvpX + mvdX
        const mvY = mvp.mvpY + mvdY
        const absX = Math.min(70, Math.abs(mvdX))
        const absY = Math.min(70, Math.abs(mvdY))
        fillSlots(block, cacheW, cacheH, (slot) => {
          cache.mvX[0]![slot] = mvX
          cache.mvY[0]![slot] = mvY
          cache.mvdAbsX[0]![slot] = absX
          cache.mvdAbsY[0]![slot] = absY
        })
        code(`mvd_l0[${block}]`, mvdX * 0x10000 + (mvdY & 0xffff),
          `the motion vector difference (${mvdX}, ${mvdY}) quarter-pels — the prediction (mvp) was (${mvp.mvpX}, ${mvp.mvpY}), so the motion is (${mvX}, ${mvY}) = (${(mvX / 4).toFixed(2)}, ${(mvY / 4).toFixed(2)}) pixels`)
        codes[codes.length - 1]!.mvp = mvp
        codeBits[codeBits.length - 1] = codeBits[codeBits.length - 1] ?? ''
        return {
          raster: GROUPED_TO_RASTER[block]!,
          w4,
          h4,
          list: 0,
          refIdx,
          mvdX,
          mvdY,
          mvp,
          mvX,
          mvY,
        }
      }
      /** Read a shape's partitions: refs first, then mvd pairs. */
      const readShape = (specs: PartSpec[]): AvcMbPartition[] => {
        const refs = specs.map(readRef)
        return specs.map((spec, i) => readMvdPart(spec, refs[i]!))
      }
      if (shape === '16x16') {
        parts.push(...readShape([{ block: 0, w4: 4, h4: 4, cacheW: 4, cacheH: 4, predict: (refIdx) => predictMv(cache, 0, 0, 4, refIdx) }]))
      } else if (shape === '16x8') {
        parts.push(...readShape([
          { block: 0, w4: 4, h4: 2, cacheW: 4, cacheH: 2, predict: (refIdx) => predictMv16x8(cache, 0, 0, refIdx) },
          { block: 8, w4: 4, h4: 2, cacheW: 4, cacheH: 2, predict: (refIdx) => predictMv16x8(cache, 0, 1, refIdx) },
        ]))
      } else if (shape === '8x16') {
        parts.push(...readShape([
          { block: 0, w4: 2, h4: 4, cacheW: 2, cacheH: 4, predict: (refIdx) => predictMv8x16(cache, 0, 0, refIdx) },
          { block: 4, w4: 2, h4: 4, cacheW: 2, cacheH: 4, predict: (refIdx) => predictMv8x16(cache, 0, 1, refIdx) },
        ]))
      } else {
        // P_8x8: four sub-macroblocks, each with its own sub-mb type
        // (21/22/23 binarization) and its own sub-partitions.
        subMbTypes = []
        for (let i = 0; i < 4; i++) {
          let sub: number
          // ffmpeg's decode_cabac_p_mb_sub_type: bin 21 = 1 → P_L0_8x8
          // (one partition); else bin 22 = 0 → 8x4; else bin 23 = 1 →
          // 4x8; else 4x4.
          if (bin(21) === 1) sub = 0
          else if (bin(22) === 0) sub = 1
          else if (bin(23) === 1) sub = 2
          else sub = 3
          subMbTypes.push(sub)
          code(`sub_mb_type[${i}]`, sub,
            sub === 0 ? 'P_L0_8x8 — the 8×8 block is one partition'
              : sub === 1 ? 'P_L0_8x4 — two 8×4 partitions'
                : sub === 2 ? 'P_L0_4x8 — two 4×8 partitions'
                  : 'P_L0_4x4 — four 4×4 partitions')
        }
        // ffmpeg's P_8x8 order (h264_cabac.c): ALL FOUR sub-mb
        // ref_idx reads first — one per 8×8 sub-mb, at block 4·i,
        // each filling its whole 2×2 slot area — THEN the
        // sub-partition mvd pairs, sub-mb by sub-mb. Interleaving
        // ref/mvd per sub-mb desyncs the arithmetic coder (a real
        // bug: a dev sample's frame 2 died at MB 251, whose 8×4
        // sub-mbs read
        // r0 m0 m1 r1 … instead of r0 r1 r2 r3 m0 m1 …).
        const dummyMvp: AvcMvpDerivation = { a: { available: false, ref: 0, mvX: 0, mvY: 0 }, b: { available: false, ref: 0, mvX: 0, mvY: 0 }, c: { available: false, ref: 0, mvX: 0, mvY: 0 }, rule: 'median', mvpX: 0, mvpY: 0 }
        const subRefs: number[] = []
        for (let i = 0; i < 4; i++) {
          subRefs.push(readRef({ block: 4 * i, w4: 2, h4: 2, cacheW: 2, cacheH: 2, predict: () => dummyMvp, sub8x8: true }))
        }
        for (let i = 0; i < 4; i++) {
          const sub = subMbTypes[i]!
          const blockWidth = sub === 0 || sub === 1 ? 2 : 1
          const cacheH = sub === 0 || sub === 2 ? 2 : 1
          // P_L0_8x8 is one partition; 8x4/4x8 are two; P_L0_4x4 is
          // FOUR (the old `sub === 0 ? 1 : 2` under-read 4x4s).
          const subCount = sub === 0 ? 1 : sub === 3 ? 4 : 2
          // ffmpeg's mvd loop writes the quadrant's corner ref at the
          // sub's own turn (the ref stage deferred it — see readRef).
          cache.ref[0]![SCAN8[4 * i]!] = subRefs[i]!
          for (let j = 0; j < subCount; j++) {
            const block = 4 * i + blockWidth * j
            parts.push(readMvdPart({
              block,
              w4: blockWidth === 2 ? 2 : 1,
              h4: cacheH,
              cacheW: blockWidth,
              cacheH,
              predict: (refIdx) => predictMv(cache, 0, block, blockWidth, refIdx),
            }, subRefs[i]!))
          }
        }
      }
      // The 8×8-transform flag for P_8x8 (after the CBP — read
      // below; ffmpeg reads it there): placeholder, handled after CBP.
      mb.inter = { skip: false, partition: shape as '16x16' | '16x8' | '8x16' | '8x8', subMbTypes, partitions: parts }
      // The picture-wide fields: the mv/mvd replication and the
      // per-quadrant refs.
      field.mbType[mbIndex] = flags
      for (const p of parts) {
        for (let r = 0; r < p.h4; r++) {
          for (let c2 = 0; c2 < p.w4; c2++) {
            const raster = p.raster + r * 4 + c2
            const b = mbIndex * 16 + raster
            field.mvX[0]![b] = p.mvX
            field.mvY[0]![b] = p.mvY
            field.mvdAbsX[0]![b] = Math.min(70, Math.abs(p.mvdX))
            field.mvdAbsY[0]![b] = Math.min(70, Math.abs(p.mvdY))
            field.refIdx4[0]![b] = p.refIdx
          }
        }
      }
      // The per-quadrant refs for the picture-wide field: the
      // partition COVERING each quadrant's top-left 4×4 (a plain
      // corner match misses unaligned quadrants — e.g. an 8×16's
      // bottom-right quadrant — and the old parts[0] fallback then
      // stored the WRONG partition's ref, desyncing the next MB's
      // ref_idx context through the left-neighbor cache).
      for (let q = 0; q < 4; q++) {
        const r = [0, 2, 8, 10][q]!
        const row = r >> 2
        const col = r & 3
        const part = parts.find((p) =>
          row >= (p.raster >> 2) && row < (p.raster >> 2) + p.h4 &&
          col >= (p.raster & 3) && col < (p.raster & 3) + p.w4)
        field.refIdx[0]![mbIndex * 4 + q] = part ? part.refIdx : parts[0]!.refIdx
      }
    }


    const isI16x16 = !interMb && mbType !== 0
    mb.isI16x16 = isI16x16
    if (interMb) {
      // ---- The per-MB cbp field for the neighbor caches (the flag
      //      itself is read below, AFTER the CBP — the spec's order:
      //      coded_block_pattern, transform_size_8x8_flag, then
      //      mb_qp_delta; a real bug had it before the CBP read,
      //      where its CodedBlockPatternLuma > 0 guard saw a stale
      //      value and the flag was never read — desyncing every
      //      High-profile inter MB with luma coefficients). ----
      const field = inter!.refField
      field.cbp[mbIndex] = (mb.cbpLuma & 15) | (mb.cbpChroma << 4)
    } else if (isI16x16) {
      mb.predMode = (mbType - 1) % 4
      mb.cbpChroma = ((mbType - 1) >> 2) % 3
      mb.cbpLuma = mbType >= 13 ? 15 : 0
    } else {
      // ---- transform_size_8x8_flag (I_NxN when 8x8 is allowed). ----
      if (pps.transform8x8Mode) {
        const nctx = (left?.transform8x8 ? 1 : 0) + (top?.transform8x8 ? 1 : 0)
        mb.transform8x8 = bin(399 + nctx) === 1
        code('transform_size_8x8_flag', mb.transform8x8 ? 1 : 0, mb.transform8x8 ? '8×8 transforms this macroblock' : '4×4 transforms this macroblock')
      }
      // ---- The luma prediction modes (flag + 3 rem bins each). ----
      const count = mb.transform8x8 ? 4 : 16
      mb.subModes = new Array(count).fill(-1)
      for (let i = 0; i < count; i++) {
        const name = `intra${mb.transform8x8 ? '8x8' : '4x4'}_pred_mode[${i}]`
        if (bin(68) === 1) {
          mb.subModes[i] = -1
          code(name, -1, 'the flag alone — uses the predicted mode, no rem bits')
        } else {
          const rem = bin(69) + 2 * bin(69) + 4 * bin(69)
          mb.subModes[i] = rem
          code(name, rem, `rem ${rem} — one of the ${mb.transform8x8 ? 33 : 8} modes that aren't the predicted (see the derivation below)`)
        }
      }
    }

    // ---- intra_chroma_pred_mode (TR cMax 3) — INTRA macroblocks
    //      only: an inter MB never predicts its chroma. The ctx
    //      inc: BOTH neighbors contribute 1 (the corpus oracle's
    //      form — each side's chroma-mode-nonzero flag adds one). ----
    if (!interMb) {
      const nctx = (left && left.chromaMode !== 0 ? 1 : 0) + (top && top.chromaMode !== 0 ? 1 : 0)
      let chroma: number
      if (bin(64 + nctx) === 0) chroma = 0
      else if (bin(67) === 0) chroma = 1
      else if (bin(67) === 0) chroma = 2
      else chroma = 3
      mb.chromaMode = chroma
      code('intra_chroma_pred_mode', chroma, `${INTRA_CHROMA_MODES[chroma]} chroma prediction`)
    }

    // ---- coded_block_pattern (I_NxN only — I_16x16 carries it in
    //      mb_type's own bins). ----
    if (!isI16x16) {
      // Unavailable neighbors default to 0x7CF for intra (ffmpeg's
      // fill_decode_caches): the luma bits read as all-coded, the
      // chroma bits as 0.
      const cbpA = left ? left.cbpLuma : 0xf
      const cbpB = top ? top.cbpLuma : 0xf
      let luma = 0
      luma |= bin(73 + (cbpA & 0x02 ? 0 : 1) + 2 * (cbpB & 0x04 ? 0 : 1))
      luma |= bin(73 + (luma & 0x01 ? 0 : 1) + 2 * (cbpB & 0x08 ? 0 : 1)) << 1
      luma |= bin(73 + (cbpA & 0x08 ? 0 : 1) + 2 * (luma & 0x01 ? 0 : 1)) << 2
      luma |= bin(73 + (luma & 0x04 ? 0 : 1) + 2 * (luma & 0x02 ? 0 : 1)) << 3
      mb.cbpLuma = luma
      const cA = left?.cbpChroma ?? 0
      const cB = top?.cbpChroma ?? 0
      let chromaCbp: number
      if (bin(77 + (cA > 0 ? 1 : 0) + (cB > 0 ? 2 : 0)) === 0) chromaCbp = 0
      else chromaCbp = 1 + bin(77 + 4 + (cA === 2 ? 1 : 0) + (cB === 2 ? 2 : 0))
      mb.cbpChroma = chromaCbp
      code('coded_block_pattern', luma | (chromaCbp << 4),
        `luma AC 0x${luma.toString(16)}, chroma ${chromaCbp === 0 ? 'none' : chromaCbp === 1 ? 'DC only' : 'DC + AC'} (the bins ARE the pattern — one context bin per 8×8 block)`)
    }

    // ---- transform_size_8x8_flag for INTER macroblocks: after the
    //      CBP (its CodedBlockPatternLuma > 0 guard needs the value
    //      just read), before mb_qp_delta — §7.3.5.3's order. It is
    //      read for ANY inter macroblock with luma coefficients (it
    //      sizes the residual's transform, not the motion
    //      partitions). ----
    if (interMb) {
      const dct8x8Allowed =
        pps.transform8x8Mode &&
        (mb.inter!.partition !== '8x8' ||
          // P_8x8/B_8x8 read the flag only when EVERY sub-mb is
          // 8×8-shaped: P's P_L0_8x8 (0); B's B_Direct_8x8,
          // B_L0_8x8, B_L1_8x8, B_Bi_8x8 (0..3) — §7.3.5.3.
          (mb.inter!.subMbTypes ?? []).every((s) => (inter!.isBSlice ? s <= 3 : s === 0)))
      if (dct8x8Allowed && (mb.cbpLuma & 15) !== 0) {
        const nctx = (left?.transform8x8 ? 1 : 0) + (top?.transform8x8 ? 1 : 0)
        mb.transform8x8 = bin(399 + nctx) === 1
        code('transform_size_8x8_flag', mb.transform8x8 ? 1 : 0,
          mb.transform8x8 ? '8×8 transforms this macroblock (one 64-coefficient block per coded 8×8)' : '4×4 transforms this macroblock')
      }
    }

    // ---- mb_qp_delta (UEG0) — CUMULATIVE within the slice. ----
    if (mb.cbpLuma !== 0 || mb.cbpChroma !== 0 || isI16x16) {
      if (bin(60 + (lastQscaleDiff !== 0 ? 1 : 0)) === 1) {
        let val = 1
        let nctx = 2
        while (bin(60 + nctx) === 1) {
          nctx = 3
          val++
        }
        const d = val & 1 ? (val + 1) >> 1 : -((val + 1) >> 1)
        mb.qpDelta = d
        lastQscaleDiff = d
        // The QP accumulation WRAPS MODULO 52 (ffmpeg: qscale > 51 →
        // −52, < 0 → +52) — NOT a clamp. A +21 delta at QP 50 lands
        // at 19, not 51.
        qpY = (((qpY + d) % 52) + 52) % 52
        code('mb_qp_delta', d, `${d >= 0 ? '+' : '−'}${Math.abs(d)} from the running quantizer (now ${qpY})`)
      } else {
        lastQscaleDiff = 0
        code('mb_qp_delta', 0, 'no change to the running quantizer')
      }
    } else {
      // No qp read this macroblock (cbp 0, not I_16x16) — the flag
      // RESETS (ffmpeg: the else-branch zeroes last_qscale_diff).
      lastQscaleDiff = 0
    }

    // ---- The residual (§7.3.5.3) — the significance maps and the
    //      levels (ffmpeg's decode_cabac_residual_internal). ----
    /** The coded_block_flag (§7.3.5.3): one bcbp-context bin before
     *  each block's significance map — 0 leaves the block empty. The
     *  context inc comes from the neighboring blocks' coded state
     *  (their totalCoeff; unavailable neighbors read as nonzero —
     *  the intra default). The 8x8 blocks read none (4:2:0). */
    const CBF_BASE: readonly number[] = [85, 89, 93, 97, 101]
    const cbf = (
      cat: number,
      leftCoded: boolean,
      topCoded: boolean,
      plane: 0 | 1 | 2,
      block: number,
      isDc: boolean,
    ): boolean => {
      const close = beginRead(mbIndex, mbRow, mbCol)
      const v = bin(CBF_BASE[cat]! + (leftCoded ? 1 : 0) + (topCoded ? 2 : 0))
      close('cbf', plane, block, isDc, cat, v, undefined, leftCoded, topCoded)
      return v === 1
    }

    /** The unavailable-neighbor default of the coded_block_flag
     *  contexts: an INTRA macroblock reads unavailable neighbors as
     *  coded (ffmpeg's 0x7CF fill); an INTER macroblock reads them as
     *  empty (the inter fill's 0x00F/nnz-0). */
    const edgeCoded = !mb.inter
    /** The left/top neighbor blocks' coded state for a luma block at
     *  raster `r` (nnz > 0), the slice-local lookups. A neighbor from a
     *  PREVIOUS slice is unavailable (ffmpeg's slice_table zeroing) —
     *  raster slices are contiguous, so `mbIndex − 1 >= firstMb` is the
     *  membership test. */
    const lumaNeighborCoded = (side: 'left' | 'top', r: number): boolean => {
      if (side === 'left') {
        if (r % 4 > 0) return (lumaNnz.get(mbIndex)?.[r - 1] ?? 0) > 0
        if (mbCol > 0 && mbIndex - 1 >= firstMb) return (lumaNnz.get(mbIndex - 1)?.[r + 3] ?? 0) > 0
        return edgeCoded
      }
      if (r >= 4) return (lumaNnz.get(mbIndex)?.[r - 4] ?? 0) > 0
      if (mbRow > 0 && mbIndex - mbW >= firstMb) return (lumaNnz.get(mbIndex - mbW)?.[r + 12] ?? 0) > 0
      return edgeCoded
    }
    /** The chroma AC neighbor lookups (per plane, the 2x2 grid). */
    const chromaNeighborCoded = (plane: number, b: number, side: 'left' | 'top'): boolean => {
      const own = chromaNnz.get(mbIndex)?.[plane]
      if (side === 'left') {
        if (b % 2 === 1) return (own?.[b - 1] ?? 0) > 0
        if (mbCol > 0 && mbIndex - 1 >= firstMb) return (chromaNnz.get(mbIndex - 1)?.[plane][b + 1] ?? 0) > 0
        return edgeCoded
      }
      if (b >= 2) return (own?.[b - 2] ?? 0) > 0
      if (mbRow > 0 && mbIndex - mbW >= firstMb) return (chromaNnz.get(mbIndex - mbW)?.[plane][b + 2] ?? 0) > 0
      return edgeCoded
    }

    const blockOf = (
      plane: 0 | 1 | 2,
      block: number,
      isDc: boolean,
      cat: number,
      maxCoeff: number,
    ): void => {
      const coeff = new Int16Array(maxCoeff)
      const result = { coeff, totalCoeff: 0, bitStart: elStart, bitEnd: reader.position, elements: [] as [] }
      const indices: number[] = []
      // ---- coded_block_flag (the DC cats read the neighbors' MB
      //      flags; the AC cats the neighbor blocks' nnz). ----
      if (cat !== 5) {
        let leftCoded: boolean
        let topCoded: boolean
        // The DC cats: an AVAILABLE neighbor that never read its DC
        // block (cbp 0 / I_NxN for the luma DC16) is NOT coded — only
        // the picture-edge default reads as coded (ffmpeg's 0x7CF).
        if (cat === 0) {
          leftCoded = mbCol > 0 && mbIndex - 1 >= firstMb ? (dcCoded.get(mbIndex - 1)?.luma ?? false) : edgeCoded
          topCoded = mbRow > 0 && mbIndex - mbW >= firstMb ? (dcCoded.get(mbIndex - mbW)?.luma ?? false) : edgeCoded
        } else if (cat === 3) {
          const p = plane - 1
          leftCoded = mbCol > 0 && mbIndex - 1 >= firstMb ? (dcCoded.get(mbIndex - 1)?.chroma[p] ?? false) : edgeCoded
          topCoded = mbRow > 0 && mbIndex - mbW >= firstMb ? (dcCoded.get(mbIndex - mbW)?.chroma[p] ?? false) : edgeCoded
        } else if (cat === 4) {
          leftCoded = chromaNeighborCoded(plane - 1, block - 1, 'left')
          topCoded = chromaNeighborCoded(plane - 1, block - 1, 'top')
        } else {
          leftCoded = lumaNeighborCoded('left', cat === 1 ? block - 1 : block)
          topCoded = lumaNeighborCoded('top', cat === 1 ? block - 1 : block)
        }
        if (!cbf(cat, leftCoded, topCoded, plane, block, isDc)) {
          mb.blocks.push({ plane, block, isDc: isDc || undefined, result })
          // The cbf=0 path must translate the block id EXACTLY like
          // the coded one (the AC16 ids are raster+1) — recording at
          // the raw block id clobbers the NEXT raster position's nnz.
          recordNnz(plane, block, isDc, 0, cat === 1)
          return
        }
      }
      // The significance map: positions 0..maxCoeff-2 read
      // significant_coeff_flag (the last position is implicitly
      // significant when no last-flag fired); each significant
      // position reads last_significant_coeff_flag.
      let lastFlag = false
      const sigCount = cat === 5 ? 63 : maxCoeff - 1
      for (let p = 0; p < sigCount; p++) {
        const sigCtx = cat === 5 ? SIG_BASE[5]! + SIG_OFFSET_8X8[p]! : SIG_BASE[cat]! + p
        const closeSig = beginRead(mbIndex, mbRow, mbCol)
        const significant = bin(sigCtx) === 1
        closeSig('sig', plane, block, isDc, cat, significant ? 1 : 0, p)
        if (significant) {
          indices.push(p)
          const lastCtx = cat === 5 ? LAST_BASE[5]! + LAST_OFFSET_8X8[p]! : LAST_BASE[cat]! + p
          const closeLast = beginRead(mbIndex, mbRow, mbCol)
          const isLast = bin(lastCtx) === 1
          closeLast('last', plane, block, isDc, cat, isLast ? 1 : 0, p)
          if (isLast) {
            lastFlag = true
            break
          }
        }
      }
      if (!lastFlag) indices.push(sigCount)
      result.totalCoeff = indices.length
      // The levels — in REVERSE scan order (the highest position
      // first), the node-context state machine walking down.
      let nodeCtx = 0
      for (let i = indices.length - 1; i >= 0; i--) {
        const p = indices[i]!
        const closeLevel = beginRead(mbIndex, mbRow, mbCol)
        const nodeBefore = nodeCtx
        let magnitude: number
        if (bin(ABS_BASE[cat]! + ABS_LEVEL1_CTX[nodeCtx]!) === 0) {
          nodeCtx = ABS_LEVEL_TRANSITION[0]![nodeCtx]!
          magnitude = 1
        } else {
          // The >1 magnitude: the unary bins at the OLD node's gt1
          // context (ffmpeg selects it before transitioning), then
          // the UEGk escape suffix beyond 14.
          const gt1 = ABS_BASE[cat]! + ABS_LEVELGT1_CTX[nodeCtx]!
          nodeCtx = ABS_LEVEL_TRANSITION[1]![nodeCtx]!
          magnitude = 2
          while (magnitude < 15 && bin(gt1) === 1) magnitude++
          if (magnitude >= 15) {
            let k = 0
            while (bypass() === 1 && k < 23) k++
            magnitude = 1
            while (k-- > 0) magnitude = magnitude * 2 + bypass()
            magnitude += 14
          }
        }
        const sign = bypass()
        coeff[p] = sign === 1 ? -magnitude : magnitude
        closeLevel('level', plane, block, isDc, cat, coeff[p]!, p, undefined, undefined, nodeBefore)
      }
      mb.blocks.push({ plane, block, isDc: isDc || undefined, result })
      // Cat 5 (the 8×8 residual) records nothing here — its block id
      // is the 8×8 index, NOT a raster position; the caller replicates
      // the total over the quadrant's four rasters.
      if (cat !== 5) recordNnz(plane, block, isDc, result.totalCoeff, cat === 1)
    }

    /** Store a block's totalCoeff for the later neighbors' contexts
     *  (and the DC-coded flags the DC cats' cbf reads). */
    const recordNnz = (plane: 0 | 1 | 2, block: number, isDc: boolean, totalCoeff: number, isAc16 = false): void => {
      if (plane === 0) {
        if (isDc) {
          const rec = dcCoded.get(mbIndex) ?? { luma: false, chroma: [false, false] }
          rec.luma = totalCoeff > 0
          dcCoded.set(mbIndex, rec)
          return
        }
        // The raster index: the I_16x16 AC blocks carry block = raster+1
        // (the CAVLC storage convention), the I_NxN blocks the raster.
        const raster = block > 0 && isAc16 ? block - 1 : block
        const arr = lumaNnz.get(mbIndex) ?? new Array(16).fill(0)
        arr[raster] = totalCoeff
        lumaNnz.set(mbIndex, arr)
      } else {
        if (isDc) {
          const rec = dcCoded.get(mbIndex) ?? { luma: false, chroma: [false, false] }
          rec.chroma[plane - 1] = totalCoeff > 0
          dcCoded.set(mbIndex, rec)
          return
        }
        const planes = chromaNnz.get(mbIndex) ?? [[0, 0, 0, 0], [0, 0, 0, 0]]
        planes[plane - 1]![block - 1] = totalCoeff
        chromaNnz.set(mbIndex, planes)
      }
    }

    if (isI16x16) {
      blockOf(0, 0, true, 0, 16)
      if (mb.cbpLuma > 0) {
        for (const raster of LUMA_BLOCK_ORDER) {
          blockOf(0, raster + 1, false, 1, 15)
        }
      }
    } else {
      for (let i8x8 = 0; i8x8 < 4; i8x8++) {
        if ((mb.cbpLuma & (1 << i8x8)) === 0) continue
        if (mb.transform8x8) {
          // One 64-coefficient block per 8×8; split into the 4
          // sub-blocks' interleaved arrays (the CAVLC storage shape
          // the reconstruction reads). The nnz records replicate the
          // count over the four raster positions (the neighbors'
          // contexts read them per 4×4 block — ffmpeg's 2×2 fill).
          const before = mb.blocks.length
          blockOf(0, i8x8, false, 5, 64)
          const total = mb.blocks[before]!.result.totalCoeff
          for (let sub = 0; sub < 4; sub++) {
            recordNnz(0, LUMA_BLOCK_ORDER[i8x8 * 4 + sub]!, false, total)
          }
        } else {
          for (let sub = 0; sub < 4; sub++) {
            const raster = LUMA_BLOCK_ORDER[i8x8 * 4 + sub]!
            blockOf(0, raster, false, 2, 16)
          }
        }
      }
    }
    if (mb.transform8x8) {
      const eights: typeof mb.blocks = []
      for (const src of mb.blocks) {
        const coeff64 = src.result.coeff
        for (let sub = 0; sub < 4; sub++) {
          const raster = LUMA_BLOCK_ORDER[src.block * 4 + sub]!
          const sub16 = new Int16Array(16)
          for (let s = 0; s < 16; s++) sub16[s] = coeff64[4 * s + sub] ?? 0
          eights.push({
            plane: 0,
            block: raster,
            result: { coeff: sub16, totalCoeff: sub16.filter((v) => v !== 0).length, bitStart: src.result.bitStart, bitEnd: src.result.bitEnd, elements: [] as [] },
          })
        }
      }
      mb.blocks = eights
    }
    // Chroma: DC (4, the natural 2×2) + AC (15 each) when coded.
    if (mb.cbpChroma > 0) {
      for (const plane of [1, 2] as const) {
        blockOf(plane, 0, true, 3, 4)
      }
    }
    if (mb.cbpChroma === 2) {
      for (const plane of [1, 2] as const) {
        for (let b = 0; b < 4; b++) {
          blockOf(plane, b + 1, false, 4, 15)
        }
      }
    }

    neighborOf.set(mbIndex, {
      is16: isI16x16,
      cbpLuma: mb.cbpLuma,
      cbpChroma: mb.cbpChroma,
      chromaMode: mb.chromaMode,
      transform8x8: mb.transform8x8,
    })
    if (inter && !interMb) {
      // Intra macroblocks inside P slices: the field records their
      // kind for the next MB's skip context and cache fills.
      inter.refField.mbType[mbIndex] =
        mbType === 25 ? MB_INTRA_PCM : isI16x16 ? MB_INTRA16x16 : MB_INTRA4x4
      inter.refField.cbp[mbIndex] = (mb.cbpLuma & 15) | (mb.cbpChroma << 4)
    }
    mbs.push(mb)
    steps.push(mbStep(mb, map, mbStart, reader.position - 1, codeBits))
    // The residual reads — exactly where CAVLC's avc:cavlc steps sit.
    steps.push(...readSteps)

    // ---- end_of_slice_flag (the terminating bin — 1 ends the
    //      slice; the walk stops). ----
    if (engine.decodeTerminate() === 1) break
  }

  return { mbs, steps }
}

/** Build the avc:mb step (the codes carry file-space bit ranges and
 *  the bins as their bit strings + the bin records; the step spans
 *  the whole MB). */
function mbStep(
  mb: AvcMb,
  map: (copyBit: number) => number,
  mbStart: number,
  readerEnd: number,
  codeBits: string[],
): DecodeStep {
  const step = {
    type: 'avc:mb',
    category: 'avc',
    bitStart: map(mbStart),
    bitEnd: map(readerEnd) + 1,
    mbIndex: mb.mbIndex,
    mbRow: mb.mbRow,
    mbCol: mb.mbCol,
    mbType: mb.mbType,
    predMode: mb.predMode,
    subModes: mb.subModes,
    chromaMode: mb.chromaMode,
    cbpLuma: mb.cbpLuma,
    cbpChroma: mb.cbpChroma,
    qpDelta: mb.qpDelta,
    inter: mb.inter,
    codes: mb.codes.map((c, i) => ({
      field: c.field,
      bitStart: c.bitStart,
      bitEnd: c.bitEnd,
      bits: codeBits[i] ?? '',
      value: c.value,
      meaning: c.meaning,
      kind: c.kind,
      mvp: c.mvp,
      bins: c.bins,
      rangeAfter: c.rangeAfter,
      offsetAfter: c.offsetAfter,
    })),
    description:
      `Macroblock (${mb.mbRow},${mb.mbCol}): ` +
      (mb.inter
        ? mb.inter.skip
          ? `P_Skip — copied from the reference at the predicted motion (${mb.inter.partitions[0]!.mvX}, ${mb.inter.partitions[0]!.mvY}) quarter-pels`
          : `P ${mb.inter.partition}${mb.inter.subMbTypes ? ` (${mb.inter.subMbTypes.map((s) => ['8×8', '8×4', '4×8', '4×4'][s]).join(' · ')})` : ''}, ${mb.inter.partitions.length} partition${mb.inter.partitions.length === 1 ? '' : 's'}, ${mb.inter.partitions[0]!.refIdx} reference${mb.inter.partitions.length === 1 ? '' : 's…'}`
        : mb.pcm
          ? 'I_PCM — raw sample bytes'
          : mb.isI16x16
            ? `I_16x16, ${INTRA_16x16_MODES[mb.predMode]} prediction, chroma ${INTRA_CHROMA_MODES[mb.chromaMode]}`
            : `I_NxN (${mb.transform8x8 ? '8×8' : '4×4'} blocks), chroma ${INTRA_CHROMA_MODES[mb.chromaMode]}`) +
      (mb.inter ? `, ${mb.blocks.length} residual block${mb.blocks.length === 1 ? '' : 's'}` : `, ${mb.blocks.length} residual block${mb.blocks.length === 1 ? '' : 's'} (CABAC)`),
  } as DecodeStep
  return step
}
