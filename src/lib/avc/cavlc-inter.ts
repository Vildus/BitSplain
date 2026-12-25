/**
 * The CAVLC inter macroblock-layer walk (H.264 §7.3.4/7.3.5 with
 * entropy_coding_mode_flag 0, P and B slices): the structural mirror
 * of walkCabacMbLayer — the SAME partition/motion machinery (the
 * shared motion library: fill_motion_caches, the MVP predictors, the
 * direct derivations), the reads as Exp-Golomb codes instead of
 * arithmetic bins. The slice-data framing is CAVLC's own:
 *
 *   - mb_skip_run (§7.3.4): a RUN of skipped macroblocks per read —
 *     not CABAC's per-MB skip flag. A run > 0 is followed by a
 *     more_rbsp_data() check (the slice may end on the run).
 *   - ref_idx is te(v) (§9.1.1, the truncated Exp-Golomb): ONE
 *     INVERTED BIT when exactly two references are active (ref 0
 *     codes as '1'), a plain ue(v) beyond that, and NOT READ at all
 *     when only one is active. ffmpeg: tmp = get_bits1() ^ 1.
 *   - P_8x8ref0 (mb_type 4): the sub-mb types are read but NO ref_idx
 *     is — every sub uses reference 0 (ffmpeg's IS_REF0 handling).
 *   - the slice ends at more_rbsp_data() — no end_of_slice_flag.
 *
 * The produced AvcMb[] shape is the same as the CABAC walk's, so the
 * reconstruction, the deblock and every tab work unchanged. The MB's
 * own code reads (mb_type, ref_idx, mvd, CBP, qp) ride the avc:mb
 * step; each residual VLC read is a hot avc:cavlc step — the AVC
 * timeline shape, honored exactly.
 */
import type { DecodeStep } from '../steps'
import type { AvcRead } from './exp-golomb'
import { CavlcReader } from './cavlc'
import { CBP_INTER } from './cavlc-tables'
import type { AvcPps, AvcSps } from './param-sets'
import {
  INTRA_16x16_MODES,
  INTRA_CHROMA_MODES,
  parseIntraMb,
  readMbResiduals,
  type AvcMb,
  type MbResiduals,
} from './mb-layer'
import { B_MB_TYPES } from './cabac-slice'
import {
  applyDirectSub,
  applyDirect16,
  applyDirectSub4,
  applyTemporalDirectSub,
  applyTemporalDirect16,
  applyTemporalDirectSub4,
  clearMotionField4,
  deriveDirectCandidates,
  fillMotionCaches,
  GROUPED_TO_RASTER,
  LIST_NOT_USED,
  MB_16x16,
  MB_16x8,
  MB_8x16,
  MB_8x8,
  MB_DIRECT2,
  MB_INTRA4x4,
  MB_INTRA16x16,
  MB_INTRA_PCM,
  MB_L0,
  MB_L1,
  MB_P0L0,
  MB_P0L1,
  MB_P1L0,
  MB_P1L1,
  MB_SKIP,
  PART_NOT_AVAILABLE,
  predictMv,
  predictMv16x8,
  predictMv8x16,
  predictMvSkip,
  SCAN8,
  type AvcDirectSub,
  type AvcMbInter,
  type AvcMbPartition,
  type AvcMvpDerivation,
  type AvcTemporalDirectInputs,
  type MotionCache,
  type MotionField,
} from './motion'

/** The inter walk context (the slice header's inter fields + the
 *  picture-wide motion state) — CabacInterContext minus the
 *  CABAC-only cabacInitIdc. */
export interface CavlcInterContext {
  numRefIdxL0: number
  numRefIdxL1: number
  refField: MotionField
  cache: MotionCache
  sliceId: number
  isBSlice: boolean
  directSpatialMvPred: boolean
  /** The SPS's direct_8x8_inference_flag. */
  direct8x8Inference: boolean
  colocatedField?: MotionField
  colocatedPoc?: number
  list0Poc?: number[]
  currentPoc?: number
  colocatedList0Poc?: number[]
  colocatedList1Poc?: number[]
}

export function walkCavlcInterMbLayer(
  rbsp: Uint8Array,
  startBit: number,
  firstMb: number,
  mbW: number,
  mbH: number,
  pps: AvcPps,
  sps: AvcSps,
  sliceQpY: number,
  map: (copyBit: number) => number,
  inter: CavlcInterContext,
): { mbs: AvcMb[]; steps: DecodeStep[] } {
  void sps
  const reader = new CavlcReader(rbsp, startBit)
  const totalMbs = mbW * mbH
  const mbs: AvcMb[] = []
  const steps: DecodeStep[] = []
  /** The per-MB block totals (the nC neighbor context). */
  const decoded = new Map<number, MbResiduals>()
  let qpY = sliceQpY

  /** The raw bits of a copy-space range. */
  const bitsOf = (from: number, to: number): string => {
    let s = ''
    for (let b = from; b < to; b++) s += String((rbsp[b >> 3]! >>> (7 - (b & 7))) & 1)
    return s
  }

  /** Replicate a value over a partition's cache slots
   *  (fill_rectangle: w×h in 4×4 slots, stride 8). */
  const fillSlots = (block: number, w: number, h: number, fn: (slot: number) => void): void => {
    const base = SCAN8[block]!
    for (let r = 0; r < h; r++) {
      for (let c2 = 0; c2 < w; c2++) fn(base + r * 8 + c2)
    }
  }

  /** The direct derivation (§8.4.1.2) for all four quadrants — the
   *  shared machinery, verbatim from the CABAC walk. */
  const directSubsFor = (
    mbIndex: number,
    useCache: MotionCache,
    writeMask?: boolean[],
    wholeMb = false,
    force8x8 = false,
  ): AvcDirectSub[] => {
    const fld = inter.refField
    const wq = (q: number): boolean => (writeMask ? writeMask[q]! : true)
    if (!inter.directSpatialMvPred) {
      if (!inter.colocatedField || !inter.list0Poc || inter.currentPoc === undefined || inter.colocatedPoc === undefined) {
        throw new Error('temporal direct: the colocated picture and the current list-0 POCs must be threaded into the walk (the mp4 model pre-parse provides them)')
      }
      const t: AvcTemporalDirectInputs = {
        colocated: inter.colocatedField,
        colocatedList0Poc: inter.colocatedList0Poc ?? [],
        colocatedList1Poc: inter.colocatedList1Poc ?? [],
        list0Poc: inter.list0Poc,
        currentPoc: inter.currentPoc,
        colocatedPoc: inter.colocatedPoc,
        numRefsL0: inter.numRefIdxL0,
      }
      if (!inter.direct8x8Inference) {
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
    if (!inter.direct8x8Inference) {
      if (wholeMb) return [applyDirect16(useCache, fld, mbIndex, cand, inter.colocatedField)]
      if (force8x8) {
        return [0, 1, 2, 3].map((q) => applyDirectSub(useCache, fld, mbIndex, q, cand, inter.colocatedField, wq(q)))
      }
      return Array.from({ length: 16 }, (_, g) =>
        applyDirectSub4(useCache, fld, mbIndex, g, cand, inter.colocatedField, wq(g >> 2)),
      )
    }
    return [0, 1, 2, 3].map((q) => applyDirectSub(useCache, fld, mbIndex, q, cand, inter.colocatedField, wq(q)))
  }

  /** B_Skip/B_Direct_16x16: the direct partition SHAPE follows the
   *  colocated MB's type (ffmpeg's pred_*_direct_motion). Only a
   *  colocated 8×8-or-smaller MB uses the per-4×4 form when
   *  direct_8x8_inference = 0; a 16×8/8×16 colocated MB uses per-8×8
   *  representatives, and a 16×16/intra one uses a single whole-MB
   *  vector. */
  const directSubsForWhole = (mbIndex: number, useCache: MotionCache): AvcDirectSub[] => {
    if (inter.direct8x8Inference) return directSubsFor(mbIndex, useCache)
    const colType = inter.colocatedField?.mbType[mbIndex] ?? 0
    const col16 =
      (colType & (MB_INTRA4x4 | MB_INTRA16x16 | MB_INTRA_PCM | MB_16x16)) !== 0
    const colSplit = (colType & (MB_16x8 | MB_8x16)) !== 0
    if (col16) return directSubsFor(mbIndex, useCache, undefined, true)
    if (colSplit) return directSubsFor(mbIndex, useCache, undefined, false, true)
    return directSubsFor(mbIndex, useCache)
  }

  /** ref_idx (te(v), §9.1.1): one INVERTED bit with exactly two
   *  references, a plain ue beyond that. Not called with one. */
  const readTe = (numRefs: number): { read: AvcRead; value: number } => {
    if (numRefs === 2) {
      const read = reader.readBit()
      return { read, value: 1 - read.value }
    }
    const read = reader.readUe()
    return { read, value: read.value }
  }

  /** The current macroblock's code reads (they ride the avc:mb step). */
  let codes: AvcMb['codes'] = []

  /** Push one code read. */
  const pushCode = (
    field: string,
    read: AvcRead,
    value: number,
    kind: 'ue' | 'se' | 'me' | 'u',
    meaning: string,
    mvp?: AvcMvpDerivation,
  ): void => {
    const rec = {
      field,
      bitStart: read.bitStart,
      bitEnd: read.bitEnd,
      value,
      kind,
      codeNum: kind === 'se' ? (value > 0 ? 2 * value - 1 : -2 * value) : value,
      meaning,
    } as (typeof codes)[number]
    if (mvp) rec.mvp = mvp
    codes.push(rec)
  }

  /** Build the avc:mb step (mirrors the CABAC walk's mbStep — the
   *  CAVLC codes carry Exp-Golomb codeNums and bit strings). */
  const mbStepOf = (mb: AvcMb, anchor: AvcRead, mbEndBit: number): DecodeStep =>
    ({
      type: 'avc:mb',
      category: 'avc',
      bitStart: map(anchor.bitStart),
      bitEnd: map(mbEndBit - 1) + 1,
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
      codes: mb.codes.map((c) => ({
        field: c.field,
        bitStart: map(c.bitStart),
        bitEnd: map(c.bitEnd - 1) + 1,
        bits: bitsOf(c.bitStart, c.bitEnd),
        value: c.value,
        meaning: c.meaning,
        kind: c.kind,
        codeNum: c.codeNum,
        mvp: c.mvp,
      })),
      description:
        `Macroblock (${mb.mbRow},${mb.mbCol}): ` +
        (mb.inter
          ? mb.inter.skip
            ? `P_Skip — copied from the reference at the predicted motion (${mb.inter.partitions[0]!.mvX}, ${mb.inter.partitions[0]!.mvY}) quarter-pels`
            : `${inter.isBSlice ? 'B' : 'P'} ${mb.inter.partition}${mb.inter.subMbTypes ? ` (${mb.inter.subMbTypes.map((s) => ['8×8', '8×4', '4×8', '4×4'][s] ?? 'direct').join(' · ')})` : ''}, ${mb.inter.partitions.length} partition${mb.inter.partitions.length === 1 ? '' : 's'}, ${mb.inter.partitions[0]!.refIdx} reference${mb.inter.partitions.length === 1 ? '' : 's…'}`
          : mb.pcm
            ? 'I_PCM — raw sample bytes'
            : mb.isI16x16
              ? `I_16x16, ${INTRA_16x16_MODES[mb.predMode]} prediction, chroma ${INTRA_CHROMA_MODES[mb.chromaMode]}`
              : `I_NxN (${mb.transform8x8 ? '8×8' : '4×4'} blocks), chroma ${INTRA_CHROMA_MODES[mb.chromaMode]}`) +
        `, ${mb.blocks.length} residual block${mb.blocks.length === 1 ? '' : 's'}`,
    }) as DecodeStep

  /** One hot avc:cavlc step per residual VLC read (the I-slice
   *  walk's emission, shared shape). */
  const pushResidualSteps = (mb: AvcMb): void => {
    for (const b of mb.blocks) {
      for (const el of b.result.elements) {
        steps.push({
          type: 'avc:cavlc',
          category: 'avc',
          bitStart: map(el.bitStart),
          bitEnd: map(el.bitEnd - 1) + 1,
          kind: el.kind,
          mbIndex: mb.mbIndex,
          mbRow: mb.mbRow,
          mbCol: mb.mbCol,
          plane: b.plane,
          block: b.block,
          isDc: b.isDc,
          code: el.code,
          codeLen: el.codeLen ?? el.bitEnd - el.bitStart,
          nC: el.nC,
          table: el.table,
          trailingOnes: el.trailingOnes,
          totalCoeff: el.totalCoeff,
          k: el.k,
          value: el.value,
          suffixLength: el.suffixLength,
          levelPrefix: el.levelPrefix,
          levelSuffix: el.levelSuffix,
          nCLeft: el.nCLeft,
          nCTop: el.nCTop,
          totalZeros: el.totalZeros,
          zerosLeft: el.zerosLeft,
          run: el.run,
          zigzag: el.zigzag,
        })
      }
    }
  }

  /** Emit one finished macroblock (the step + its residual steps). */
  const emit = (mb: AvcMb, anchor: AvcRead, mbEndBit: number): void => {
    mbs.push(mb)
    steps.push(mbStepOf(mb, anchor, mbEndBit))
    pushResidualSteps(mb)
  }

  /** A skipped macroblock's record (P: the predicted motion; B: the
   *  direct derivation) — the CABAC walk's skip branches, the field
   *  writes verbatim. */
  const makeSkipMb = (mbIndex: number, anchor: AvcRead, run: number, first: boolean): AvcMb => {
    const mbRow = Math.floor(mbIndex / mbW)
    const mbCol = mbIndex % mbW
    const field = inter.refField
    field.sliceId[mbIndex] = inter.sliceId
    clearMotionField4(field, mbIndex)
    const mb: AvcMb = {
      mbIndex, mbRow, mbCol, mbType: 0, predMode: 0,
      chromaMode: 0, cbpLuma: 0, cbpChroma: 0, qpDelta: 0,
      blocks: [], isI16x16: false, transform8x8: false,
      codes: [],
    }
    if (first) {
      pushCode('mb_skip_run', anchor, run, 'ue',
        `a run of ${run} skipped macroblock${run === 1 ? '' : 's'} — each copies its reference at the PREDICTED position (P) or takes the direct prediction (B): no codes, no residual`)
      mb.codes = codes
    }
    if (inter.isBSlice) {
      // B_Skip = B_Direct_16x16 with cbp 0 (§8.4.1.2.1): the
      // placeholder type fills the caches, then the direct derivation
      // per 8×8 quadrant.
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
    } else {
      // pred_pskip_motion: the picture-wide neighbor read with the
      // zero shortcut.
      const mvp = predictMvSkip(field, mbIndex)
      mb.inter = {
        skip: true,
        partition: '16x16',
        partitions: [{ raster: 0, w4: 4, h4: 4, list: 0, refIdx: 0, mvdX: 0, mvdY: 0, mvp, mvX: mvp.mvpX, mvY: mvp.mvpY }],
      }
      mb.mbType = 0
      mb.predMode = 0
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
    }
    return mb
  }

  // ---- §7.3.4's slice-data loop (the CAVLC form): a mb_skip_run
  //      read at the top of every iteration, a more_rbsp_data()
  //      check after each macroblock — no end_of_slice_flag. ----
  let mbIndex = firstMb
  for (;;) {
    // ---- mb_skip_run: a RUN of skipped macroblocks. ----
    const runRead = reader.readUe()
    const run = runRead.value
    if (run > 0) {
      if (run > totalMbs) throw new Error(`mb_skip_run ${run} exceeds the picture's macroblock count`)
      for (let s = 0; s < run; s++, mbIndex++) {
        codes = []
        const mb = makeSkipMb(mbIndex, runRead, run, s === 0)
        emit(mb, runRead, runRead.bitEnd)
      }
      if (!reader.moreData()) break
    }
    if (mbIndex >= totalMbs) throw new Error('slice data runs past the picture\'s macroblock count')

    // ---- macroblock_layer: mb_type (ue). ----
    const mbTypeRead = reader.readUe()
    const v = mbTypeRead.value
    const mbRow = Math.floor(mbIndex / mbW)
    const mbCol = mbIndex % mbW
    const field = inter.refField
    const cache = inter.cache
    field.sliceId[mbIndex] = inter.sliceId
    clearMotionField4(field, mbIndex)
    const mb: AvcMb = {
      mbIndex, mbRow, mbCol, mbType: 0, predMode: 0,
      chromaMode: 0, cbpLuma: 0, cbpChroma: 0, qpDelta: 0,
      blocks: [], isI16x16: false, transform8x8: false,
      codes: [],
    }
    codes = []
    mb.codes = codes
    // A run of zero: the read still happened — record it on this
    // macroblock (every bit the decoder consumed is visible).
    pushCode('mb_skip_run', runRead, 0, 'ue', 'no skipped macroblocks precede this one')

    const isB = inter.isBSlice
    const interMb = isB ? v <= 22 : v <= 4
    const pRawType = v
    if (interMb) {
      // ============== The inter partition machinery ==============
      pushCode('mb_type', mbTypeRead, v, 'ue',
        isB
          ? v === 0 ? 'B_Direct_16x16 — the motion comes from the direct derivation (the neighbors and the colocated picture)'
            : v === 22 ? 'B_8x8 — four sub-macroblocks, each with its own sub-shape'
              : `B ${B_MB_TYPES[v - 1]!.shape}${B_MB_TYPES[v - 1]!.lists.length > 1 ? ' partitions' : ''} (Table 7-11 entry ${v})`
          : v === 0 ? 'P_L0_16x16 — one partition covering the macroblock, predicted from list 0'
            : v === 1 ? 'P_L0_L0_16x8 — two 16×8 partitions'
              : v === 2 ? 'P_L0_L0_8x16 — two 8×16 partitions'
                : v === 3 ? 'P_8x8 — four 8×8 partitions, each with its own sub-shape'
                  : 'P_8x8ref0 — four 8×8 sub-macroblocks, all implicitly referencing picture 0 (no ref_idx read)')

      const numRefsL0 = inter.numRefIdxL0
      const numRefsL1 = inter.numRefIdxL1

      const parts: AvcMbPartition[] = []
      let subMbTypes: number[] | undefined
      let shape: '16x16' | '16x8' | '8x16' | '8x8'

      if (isB) {
        // ================= The B-slice partition machinery =================
        const readRefIdxB = (block: number, list: 0 | 1): number => {
          const numRefs = list === 0 ? numRefsL0 : numRefsL1
          if (numRefs === 1) return 0
          const { read, value } = readTe(numRefs)
          pushCode(`ref_idx_l${list}[${block}]`, read, value, 'ue',
            `this partition reads list-${list} reference picture ${value}${numRefs === 2 ? ' — te(v), ONE inverted bit (two references active)' : ''}`)
          return value
        }
        const readMvdB = (list: 0 | 1, block: number): { x: number; y: number; read: AvcRead } => {
          const rx = reader.readSe()
          const ry = reader.readSe()
          void list
          void block
          // The code record spans BOTH axis reads (they are contiguous).
          return { x: rx.value, y: ry.value, read: { value: rx.value, bitStart: rx.bitStart, bitEnd: ry.bitEnd } }
        }

        if (v === 0) {
          // ---- B_Direct_16x16: the placeholder fill, the direct
          //      derivation, then the shared CBP/qp/residual reads. ----
          shape = '16x16'
          fillMotionCaches(field, cache, mbIndex, MB_DIRECT2 | MB_L0 | MB_L1)
          const subs = directSubsForWhole(mbIndex, cache)
          for (const s of subs) {
            const l0On = s.l0RefIdx >= 0
            parts.push({
              raster: s.raster, w4: s.size4, h4: s.size4,
              list: l0On ? 0 : 1,
              refIdx: l0On ? s.l0RefIdx : s.l1RefIdx,
              mvdX: 0, mvdY: 0,
              mvp: { a: { available: false, ref: 0, mvX: 0, mvY: 0 }, b: { available: false, ref: 0, mvX: 0, mvY: 0 }, c: { available: false, ref: 0, mvX: 0, mvY: 0 }, rule: 'direct', mvpX: 0, mvpY: 0 },
              mvX: l0On ? s.mvL0X : s.mvL1X,
              mvY: l0On ? s.mvL0Y : s.mvL1Y,
              direct: true,
              l1: l0On && s.l1RefIdx >= 0 ? { refIdx: s.l1RefIdx, mvX: s.mvL1X, mvY: s.mvL1Y, mvdX: 0, mvdY: 0 } : undefined,
            })
          }
          const useL0 = subs.some((s) => s.l0RefIdx >= 0)
          const useL1 = subs.some((s) => s.l1RefIdx >= 0)
          field.mbType[mbIndex] = MB_DIRECT2 | (useL0 ? MB_L0 : 0) | (useL1 ? MB_L1 : 0)
        } else if (v === 22) {
          // ---- B_8x8: the four sub-mb types (ue, values 0..12),
          //      the direct fills for the direct subs, then the refs
          //      and mvds per list per sub-partition. ----
          shape = '8x8'
          subMbTypes = []
          for (let i = 0; i < 4; i++) {
            const sub = reader.readUe()
            if (sub.value >= 13) throw new Error(`B sub_mb_type ${sub.value} out of range`)
            subMbTypes.push(sub.value)
            pushCode(`sub_mb_type[${i}]`, sub, sub.value, 'ue',
              sub.value === 0 ? 'B_Direct_8x8 — the sub-macroblock takes the direct prediction'
                : sub.value === 1 ? 'B_L0_8x8'
                  : sub.value === 2 ? 'B_L1_8x8'
                    : sub.value === 3 ? 'B_Bi_8x8'
                      : sub.value === 4 ? 'B_L0_8x4'
                        : sub.value === 5 ? 'B_L0_4x8'
                          : sub.value === 6 ? 'B_L1_8x4'
                            : sub.value === 7 ? 'B_L1_4x8'
                              : sub.value === 8 ? 'B_Bi_8x4'
                                : sub.value === 9 ? 'B_Bi_4x8'
                                  : sub.value === 10 ? 'B_L0_4x4'
                                    : sub.value === 11 ? 'B_L1_4x4'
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
          }
          // The direct subs' fills (before the refs). The derivation
          // runs for ALL four quadrants, but only the DIRECT
          // quadrants write the field.
          const writeMask = subMbTypes.map((s) => s === 0)
          const directSubs: AvcDirectSub[] = directSubsFor(mbIndex, cache, writeMask)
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
                fillSlots(4 * i, 2, 2, (slot) => {
                  cache.ref[list]![slot] = LIST_NOT_USED
                  cache.mvX[list]![slot] = 0
                  cache.mvY[list]![slot] = 0
                  cache.mvdAbsX[list]![slot] = 0
                  cache.mvdAbsY[list]![slot] = 0
                })
                continue
              }
              const refIdx = readRefIdxB(4 * i, list)
              subRefs[i]![list] = refIdx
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
              cache.ref[list]![SCAN8[4 * i]!] = refIdx
              for (let j = 0; j < subCount; j++) {
                const block = 4 * i + blockWidth * j
                const mvp = predictMv(cache, list, block, blockWidth, refIdx)
                const { x: mvdX, y: mvdY, read } = readMvdB(list, block)
                const mvX = mvp.mvpX + mvdX
                const mvY = mvp.mvpY + mvdY
                fillSlots(block, blockWidth, subH, (slot) => {
                  cache.mvX[list]![slot] = mvX
                  cache.mvY[list]![slot] = mvY
                  cache.mvdAbsX[list]![slot] = Math.min(70, Math.abs(mvdX))
                  cache.mvdAbsY[list]![slot] = Math.min(70, Math.abs(mvdY))
                })
                pushCode(`mvd_l${list}[${block}]`, read, mvdX * 0x10000 + (mvdY & 0xffff), 'se',
                  `the list-${list} motion vector difference (${mvdX}, ${mvdY}) quarter-pels — the prediction was (${mvp.mvpX}, ${mvp.mvpY}), so the motion is (${mvX}, ${mvY})`, mvp)
                // A BIPRED sub-partition (both lists) gets ONE record:
                // the list-0 read is the primary, the list-1 read
                // rides as the l1 twin.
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
              if (!quad.has(s.raster)) continue
              const l0On = s.l0RefIdx >= 0
              parts.push({
                raster: s.raster, w4: s.size4, h4: s.size4,
                list: l0On ? 0 : 1,
                refIdx: l0On ? s.l0RefIdx : s.l1RefIdx,
                mvdX: 0, mvdY: 0,
                mvp: { a: { available: false, ref: 0, mvX: 0, mvY: 0 }, b: { available: false, ref: 0, mvX: 0, mvY: 0 }, c: { available: false, ref: 0, mvX: 0, mvY: 0 }, rule: 'direct', mvpX: 0, mvpY: 0 },
                mvX: l0On ? s.mvL0X : s.mvL1X,
                mvY: l0On ? s.mvL0Y : s.mvL1Y,
                direct: true,
                l1: l0On && s.l1RefIdx >= 0 ? { refIdx: s.l1RefIdx, mvX: s.mvL1X, mvY: s.mvL1Y, mvdX: 0, mvdY: 0 } : undefined,
              })
            }
          }
          field.mbType[mbIndex] = MB_8x8 |
            (parts.some((p) => p.list === 0 || p.l1) ? MB_L0 : 0) |
            (parts.some((p) => p.list === 1 || p.l1) ? MB_L1 : 0)
          for (let i = 0; i < 4; i++) field.direct[mbIndex * 4 + i] = subMbTypes[i] === 0 ? 1 : 0
        } else {
          // ---- The explicit B types 1..21: refs for both lists
          //      first, then the mvds for both lists. ----
          const t = B_MB_TYPES[v - 1]!
          shape = t.shape
          let flags = shape === '16x16' ? MB_16x16 : shape === '16x8' ? MB_16x8 : MB_8x16
          for (let p = 0; p < t.lists.length; p++) {
            if ((t.lists[p]! & 1) !== 0) flags |= p === 0 ? MB_P0L0 : MB_P1L0
            if ((t.lists[p]! & 2) !== 0) flags |= p === 0 ? MB_P0L1 : MB_P1L1
          }
          fillMotionCaches(field, cache, mbIndex, flags)
          for (let i = 0; i < 4; i++) field.direct[mbIndex * 4 + i] = 0
          for (let slot = SCAN8[0]!; slot < SCAN8[15]! + 1; slot++) {
            if (slot % 8 >= 4 && slot % 8 <= 7 && Math.floor(slot / 8) >= 1) cache.direct[slot] = 0
          }
          const blocks = shape === '16x16' ? [0] : shape === '16x8' ? [0, 8] : [0, 4]
          const w4 = shape === '8x16' ? 2 : 4
          const h4 = shape === '16x8' ? 2 : 4
          const partRefs: (number | undefined)[][] = t.lists.map(() => [])
          // Stage 1: refs per list.
          for (const list of [0, 1] as const) {
            for (let p = 0; p < t.lists.length; p++) {
              const blockP = blocks[p]!
              if ((t.lists[p]! & (list + 1)) === 0) {
                fillSlots(blockP, w4, h4, (slot) => {
                  cache.ref[list]![slot] = LIST_NOT_USED
                  cache.mvX[list]![slot] = 0
                  cache.mvY[list]![slot] = 0
                  cache.mvdAbsX[list]![slot] = 0
                  cache.mvdAbsY[list]![slot] = 0
                })
                continue
              }
              const refIdx = readRefIdxB(blocks[p]!, list)
              partRefs[p]![list] = refIdx
              fillSlots(blocks[p]!, w4, h4, (slot) => {
                cache.ref[list]![slot] = refIdx
              })
            }
          }
          // Stage 2: mvds per list per partition — the DIRECTIONAL
          // predictors for 16×8 and 8×16.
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
              const { x: mvdX, y: mvdY, read } = readMvdB(list, block)
              const mvX = mvp.mvpX + mvdX
              const mvY = mvp.mvpY + mvdY
              fillSlots(block, w4, h4, (slot) => {
                cache.mvX[list]![slot] = mvX
                cache.mvY[list]![slot] = mvY
                cache.mvdAbsX[list]![slot] = Math.min(70, Math.abs(mvdX))
                cache.mvdAbsY[list]![slot] = Math.min(70, Math.abs(mvdY))
              })
              pushCode(`mvd_l${list}[${block}]`, read, mvdX * 0x10000 + (mvdY & 0xffff), 'se',
                `the list-${list} motion vector difference (${mvdX}, ${mvdY}) quarter-pels — the prediction was (${mvp.mvpX}, ${mvp.mvpY}), so the motion is (${mvX}, ${mvY})`, mvp)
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
          field.mbType[mbIndex] = flags
        }

        // ---- The picture-wide field: the mv/mvd replication, the
        //      per-quadrant refs. ----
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
      } else {
        // ================= The P-slice partition machinery =================
        const numRefs = inter.numRefIdxL0
        const readRefs = pRawType !== 4 // P_8x8ref0: no ref reads at all
        shape = pRawType === 0 ? '16x16' : pRawType === 1 ? '16x8' : pRawType === 2 ? '8x16' : '8x8'
        const flags =
          (pRawType === 0 ? MB_16x16 : pRawType === 1 ? MB_16x8 : pRawType === 2 ? MB_8x16 : MB_8x8) |
          MB_P0L0 | MB_P1L0
        fillMotionCaches(field, cache, mbIndex, flags)
        // The not-yet-decoded right 8×8s' top pairs: unavailable for
        // the LEFT-half sub-partitions' C candidates (§6.4.9).
        for (const n of [4, 5, 12, 13]) {
          const slot = SCAN8[n]!
          cache.ref[0]![slot] = PART_NOT_AVAILABLE
          cache.mvdAbsX[0]![slot] = 0
          cache.mvdAbsY[0]![slot] = 0
        }

        /** Read ONE partition's ref_idx (filling its cache slots —
         *  P_8x8's sub-refs write only the three NON-CORNER slots,
         *  the corner lands at the sub's own mvd turn). */
        const readRef = (spec: { block: number; cacheW: number; cacheH: number; sub8x8?: boolean }): number => {
          let refIdx = 0
          if (readRefs && numRefs > 1) {
            const { read, value } = readTe(numRefs)
            refIdx = value
            pushCode(`ref_idx_l0[${spec.block}]`, read, value, 'ue',
              `this partition reads reference picture ${value} of list 0${numRefs === 2 ? ' — te(v), ONE inverted bit (two references active)' : ''}`)
          }
          fillSlots(spec.block, spec.cacheW, spec.cacheH, (slot) => {
            if (!(spec.sub8x8 && slot === SCAN8[spec.block])) cache.ref[0]![slot] = refIdx
          })
          return refIdx
        }
        /** Read ONE partition's mvd pair + MVP. */
        const readMvdPart = (
          spec: { block: number; w4: number; h4: number; cacheW: number; cacheH: number; predict: (refIdx: number) => AvcMvpDerivation },
          refIdx: number,
        ): AvcMbPartition => {
          const { block, w4, h4, cacheW, cacheH, predict } = spec
          const mvp = predict(refIdx)
          const rx = reader.readSe()
          const ry = reader.readSe()
          const mvdX = rx.value
          const mvdY = ry.value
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
          pushCode(`mvd_l0[${block}]`, { value: mvdX, bitStart: rx.bitStart, bitEnd: ry.bitEnd }, mvdX * 0x10000 + (mvdY & 0xffff), 'se',
            `the motion vector difference (${mvdX}, ${mvdY}) quarter-pels — the prediction (mvp) was (${mvp.mvpX}, ${mvp.mvpY}), so the motion is (${mvX}, ${mvY}) = (${(mvX / 4).toFixed(2)}, ${(mvY / 4).toFixed(2)}) pixels`, mvp)
          return {
            raster: GROUPED_TO_RASTER[block]!,
            w4, h4, list: 0, refIdx, mvdX, mvdY, mvp, mvX, mvY,
          }
        }
        /** Read a shape's partitions: refs first, then mvd pairs. */
        const readShape = (
          specs: { block: number; w4: number; h4: number; cacheW: number; cacheH: number; predict: (refIdx: number) => AvcMvpDerivation }[],
        ): AvcMbPartition[] => {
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
          // P_8x8 / P_8x8ref0: four sub-macroblocks, each with its
          // own sub-mb type (ue: 0 8×8, 1 8×4, 2 4×8, 3 4×4).
          subMbTypes = []
          for (let i = 0; i < 4; i++) {
            const sub = reader.readUe()
            if (sub.value >= 4) throw new Error(`P sub_mb_type ${sub.value} out of range`)
            subMbTypes.push(sub.value)
            pushCode(`sub_mb_type[${i}]`, sub, sub.value, 'ue',
              sub.value === 0 ? 'P_L0_8x8 — the 8×8 block is one partition'
                : sub.value === 1 ? 'P_L0_8x4 — two 8×4 partitions'
                  : sub.value === 2 ? 'P_L0_4x8 — two 4×8 partitions'
                    : 'P_L0_4x4 — four 4×4 partitions')
          }
          const subRefs: number[] = []
          for (let i = 0; i < 4; i++) {
            subRefs.push(readRef({ block: 4 * i, cacheW: 2, cacheH: 2, sub8x8: true }))
          }
          for (let i = 0; i < 4; i++) {
            const sub = subMbTypes[i]!
            const blockWidth = sub === 0 || sub === 1 ? 2 : 1
            const cacheH = sub === 0 || sub === 2 ? 2 : 1
            const subCount = sub === 0 ? 1 : sub === 3 ? 4 : 2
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

        // The picture-wide fields: the mv/mvd replication and the
        // per-quadrant refs (the partition COVERING each quadrant's
        // top-left 4×4).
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

      mb.inter = { skip: false, partition: shape, subMbTypes, partitions: parts } as AvcMbInter

      // ---- coded_block_pattern: me(v) through the INTER table
      //      (Table 9-4's Inter column). ----
      const cbpRead = reader.readUe()
      const cbp = CBP_INTER[cbpRead.value] ?? -1
      if (cbp < 0) throw new Error(`coded_block_pattern codeNum ${cbpRead.value} out of Table 9-4's Inter range`)
      mb.cbpLuma = cbp & 0x0f
      mb.cbpChroma = cbp >> 4
      pushCode('coded_block_pattern', cbpRead, cbp, 'me',
        `codeNum ${cbpRead.value} → Table 9-4 (inter) → CBP ${cbp} (luma AC 0x${(cbp & 0x0f).toString(16)}, chroma ${cbp >> 4})`)

      // ---- transform_size_8x8_flag: after the CBP (its
      //      CodedBlockPatternLuma > 0 guard needs the value just
      //      read), before mb_qp_delta — §7.3.5.3's order. Read for
      //      ANY inter macroblock with luma coefficients whose
      //      partitions are all 8×8-shaped. ----
      const dct8x8Allowed =
        pps.transform8x8Mode &&
        (shape !== '8x8' ||
          (subMbTypes ?? []).every((s) => (isB ? s <= 3 : s === 0)))
      if (dct8x8Allowed && (mb.cbpLuma & 15) !== 0) {
        const flag = reader.readBit()
        mb.transform8x8 = flag.value === 1
        pushCode('transform_size_8x8_flag', flag, flag.value, 'u',
          mb.transform8x8 ? '8×8 transforms this macroblock (one 64-coefficient block per coded 8×8)' : '4×4 transforms this macroblock')
      }

      // ---- mb_qp_delta (se) — CUMULATIVE within the slice, the QP
      //      accumulation WRAPS MODULO 52 (never a clamp). ----
      if (mb.cbpLuma !== 0 || mb.cbpChroma !== 0) {
        const qpRead = reader.readSe()
        mb.qpDelta = qpRead.value
        qpY = (((qpY + qpRead.value) % 52) + 52) % 52
        pushCode('mb_qp_delta', qpRead, qpRead.value, 'se',
          `${qpRead.value >= 0 ? '+' : '−'}${Math.abs(qpRead.value)} from the running quantizer (now ${qpY})`)
      }
      readMbResiduals(reader, mb, decoded, mbW, firstMb)
    } else {
      // ---- An intra macroblock inside a P/B slice: the I-slice
      //      body with mb_type normalized (P: v − 5, B: v − 23). ----
      const iType = isB ? v - 23 : v - 5
      if (iType > 25) throw new Error(`invalid mb_type ${v} in a ${isB ? 'B' : 'P'} slice`)
      mb.mbType = iType
      pushCode('mb_type', mbTypeRead, v, 'ue',
        iType === 25 ? 'I_PCM — the samples follow raw'
          : iType === 0 ? 'I_NxN — 4×4 (or 8×8) intra prediction'
            : `I_16x16 — ${INTRA_16x16_MODES[(iType - 1) % 4]} prediction (Table 7-11 entry ${iType})`)
      parseIntraMb(reader, mb, iType, decoded, mbW, pps.transform8x8Mode, firstMb)
      // The qp wrap for the intra records' descriptions: recompute
      // from the parsed delta.
      if (mb.qpDelta !== 0) qpY = (((qpY + mb.qpDelta) % 52) + 52) % 52
      // ---- The field records the intra kind for the NEXT MB's
      //      cache fills (the CABAC walk's rule): an intra
      //      macroblock's neighbor slots must read as LIST_NOT_USED
      //      ("exists, does not use the list"), NOT unavailable —
      //      an unwritten mbType 0 made them PART_NOT_AVAILABLE,
      //      which fired the D-slot fallback in later macroblocks'
      //      MVP derivations and mispredicted their motion (a real
      //      bug: main-cavlc's frame 1, MB 13 — its C fell back to
      //      the diagonal D and read a wrong (64,20) motion; the
      //      true prediction was (0,0)). ----
      const isI16 = iType > 0 && iType !== 25
      field.mbType[mbIndex] = iType === 25 ? MB_INTRA_PCM : isI16 ? MB_INTRA16x16 : MB_INTRA4x4
      field.cbp[mbIndex] = (mb.cbpLuma & 15) | (mb.cbpChroma << 4)
    }

    emit(mb, mbTypeRead, reader.position)
    mbIndex++
    if (!reader.moreData()) break
  }

  return { mbs, steps }
}
