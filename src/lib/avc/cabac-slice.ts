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

/** The per-category residual context bases (ffmpeg's frame-picture
 *  offset tables): 0 luma DC16, 1 luma AC16, 2 luma 4x4, 3 chroma
 *  DC, 4 chroma AC, 5 luma 8x8. */
const SIG_BASE: readonly number[] = [0, 1, 2, 3, 4, 5].map((c) => SIG_FLAG_OFFSET[c]!)
const LAST_BASE: readonly number[] = [0, 1, 2, 3, 4, 5].map((c) => LAST_FLAG_OFFSET[c]!)
const ABS_BASE: readonly number[] = [0, 1, 2, 3, 4, 5].map((c) => ABS_LEVEL_OFFSET[c]!)

/** The scans as natural-index tables: scan[s] = the coefficient
 *  array position of scan index s (from the reconstruction's
 *  canonical [x, y] tables — ONE source for CAVLC and CABAC). */
const clip3 = (lo: number, hi: number, v: number): number => (v < lo ? lo : v > hi ? hi : v)


/** The CABAC macroblock-layer walk. `map` translates copy-space bits
 *  to file bits (the emulation-prevention origin table); `startBit`
 *  is slice_data's first bit in copy space (the engine's 9-bit init
 *  reads from there). */
export function walkCabacMbLayer(
  rbsp: Uint8Array,
  startBit: number,
  mbW: number,
  mbH: number,
  pps: AvcPps,
  sliceQpY: number,
  map: (copyBit: number) => number,
): { mbs: AvcMb[]; steps: DecodeStep[] } {
  const reader = new MsbBitReader(rbsp, 0, rbsp.length)
  reader.pos = startBit
  // §7.3.4: slice_data's CABAC form byte-aligns first (the
  // cabac_alignment_one_bit padding) — the engine's 9-bit init reads
  // from the next byte boundary.
  if (reader.position & 7) reader.pos = (reader.position & ~7) + 8
  let engine = new CabacDecoder(reader)
  const ctx = initCabacContexts(sliceQpY)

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
  /** The current syntax element's bin log + records + anchor (the
   * copy-space reader position where it began). */
  let elStart = reader.position
  let binLog = ''
  /** The current element's bin records (the EC trace, parallel to
   *  binLog) — reset by code() and sliced per residual read. */
  let elBins: AvcCodeBin[] = []

  /** Record one engine bin. */
  const note = (ctxIdx: number | null, rec: CabacBinRecord): void => {
    elBins.push({
      ctxIdx, bin: rec.bin, stateBefore: rec.stateBefore, valMps: rec.valMps,
      rangeBefore: rec.rangeBefore, offsetBefore: rec.offsetBefore,
      rLps: rec.rLps, renormBits: rec.renormBits,
    })
  }

  /** Decision with logging. */
  const bin = (ctxIdx: number): 0 | 1 => {
    const rec = {} as CabacBinRecord
    const b = engine.decodeDecision(ctx[ctxIdx]!, rec)
    note(ctxIdx, rec)
    binLog += String(b)
    return b
  }
  const bypass = (): 0 | 1 => {
    const rec = {} as CabacBinRecord
    const b = engine.decodeBypass(rec)
    note(null, rec)
    binLog += String(b)
    return b
  }
  /** The terminating bin (mb_type's I_PCM branch) — no context. */
  const term = (): 0 | 1 => {
    const rec = {} as CabacBinRecord
    const b = engine.decodeTerminate(rec)
    note(null, rec)
    binLog += String(b)
    return b
  }
  /** The bin strings per code record (parallel to `codes` — the
   *  step's AvcMbCode.bits). */
  let codeBits: string[] = []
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
    codeBits.push(binLog)
    binLog = ''
    elBins = []
    elStart = reader.position
  }
  let codes: AvcMbCodeRead[] = []
  /** This MB's residual read steps (pushed right after the avc:mb
   *  step, in decode order — exactly where CAVLC's avc:cavlc reads
   *  go). */
  let readSteps: DecodeStep[] = []
  /** Begin a residual read: the returned closer turns everything the
   *  engine decoded since into one avc:cabac step. The bit span is
   *  the reader's position drift — the arithmetic coder consumed
   *  these bytes; individual bins map to no fixed bits. */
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
      extra: { position?: number; leftCoded?: boolean; topCoded?: boolean; nodeCtx?: number } = {},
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
        ...extra,
        value,
        bins: elBins.slice(binsFrom),
        rangeAfter: engine.codIRange,
        offsetAfter: engine.codIOffset,
      } as DecodeStep)
    }
  }

  for (let mbIndex = 0; mbIndex < mbW * mbH; mbIndex++) {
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
    binLog = ''
    const mbStart = reader.position
    const mb: AvcMb = {
      mbIndex, mbRow, mbCol,
      mbType: 0, predMode: 0,
      chromaMode: 0, cbpLuma: 0, cbpChroma: 0, qpDelta: 0,
      blocks: [], isI16x16: false, transform8x8: false,
      codes,
    }

    // ---- mb_type (the I-slice FL/TR binarization, ffmpeg's
    //      decode_cabac_intra_mb_type). ----
    let mbType: number
    {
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
      mb.mbType = mbType
      code('mb_type', mbType,
        mbType === 25 ? 'I_PCM — the samples follow raw'
          : mbType === 0 ? 'I_NxN — 4×4 (or 8×8) intra prediction'
            : `I_16x16 — ${INTRA_16x16_MODES[(mbType - 1) % 4]} prediction (Table 7-11 entry ${mbType})`)
    }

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
      binLog = ''
      elBins = []
      mbs.push(mb)
      steps.push(mbStep(mb, map, mbStart, reader.position - 1, codeBits))
      steps.push(...readSteps)
      if (engine.decodeTerminate() === 1) break
      continue
    }

    const isI16x16 = mbType !== 0
    mb.isI16x16 = isI16x16
    if (isI16x16) {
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

    // ---- intra_chroma_pred_mode (TR cMax 3). The ctx inc: BOTH
    //      neighbors contribute 1 (the corpus oracle's form — each
    //      side's chroma-mode-nonzero flag adds one). ----
    {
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
        qpY = clip3(0, 51, qpY + d)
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
      close('cbf', plane, block, isDc, cat, v, { leftCoded, topCoded })
      return v === 1
    }

    /** The left/top neighbor blocks' coded state for a luma block at
     *  raster `r` (nnz > 0), the picture-wide lookups. */
    const lumaNeighborCoded = (side: 'left' | 'top', r: number): boolean => {
      if (side === 'left') {
        if (r % 4 > 0) return (lumaNnz.get(mbIndex)?.[r - 1] ?? 0) > 0
        if (mbCol > 0) return (lumaNnz.get(mbIndex - 1)?.[r + 3] ?? 0) > 0
        return true
      }
      if (r >= 4) return (lumaNnz.get(mbIndex)?.[r - 4] ?? 0) > 0
      if (mbRow > 0) return (lumaNnz.get(mbIndex - mbW)?.[r + 12] ?? 0) > 0
      return true
    }
    /** The chroma AC neighbor lookups (per plane, the 2x2 grid). */
    const chromaNeighborCoded = (plane: number, b: number, side: 'left' | 'top'): boolean => {
      const own = chromaNnz.get(mbIndex)?.[plane]
      if (side === 'left') {
        if (b % 2 === 1) return (own?.[b - 1] ?? 0) > 0
        if (mbCol > 0) return (chromaNnz.get(mbIndex - 1)?.[plane][b + 1] ?? 0) > 0
        return true
      }
      if (b >= 2) return (own?.[b - 2] ?? 0) > 0
      if (mbRow > 0) return (chromaNnz.get(mbIndex - mbW)?.[plane][b + 2] ?? 0) > 0
      return true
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
          leftCoded = mbCol > 0 ? (dcCoded.get(mbIndex - 1)?.luma ?? false) : true
          topCoded = mbRow > 0 ? (dcCoded.get(mbIndex - mbW)?.luma ?? false) : true
        } else if (cat === 3) {
          const p = plane - 1
          leftCoded = mbCol > 0 ? (dcCoded.get(mbIndex - 1)?.chroma[p] ?? false) : true
          topCoded = mbRow > 0 ? (dcCoded.get(mbIndex - mbW)?.chroma[p] ?? false) : true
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
        closeSig('sig', plane, block, isDc, cat, significant ? 1 : 0, { position: p })
        if (significant) {
          indices.push(p)
          const lastCtx = cat === 5 ? LAST_BASE[5]! + LAST_OFFSET_8X8[p]! : LAST_BASE[cat]! + p
          const closeLast = beginRead(mbIndex, mbRow, mbCol)
          const isLast = bin(lastCtx) === 1
          closeLast('last', plane, block, isDc, cat, isLast ? 1 : 0, { position: p })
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
        closeLevel('level', plane, block, isDc, cat, coeff[p]!, { position: p, nodeCtx: nodeBefore })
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
    codes: mb.codes.map((c, i) => ({
      field: c.field,
      bitStart: c.bitStart,
      bitEnd: c.bitEnd,
      bits: codeBits[i] ?? '',
      value: c.value,
      meaning: c.meaning,
      kind: c.kind,
      bins: c.bins,
      rangeAfter: c.rangeAfter,
      offsetAfter: c.offsetAfter,
    })),
    description:
      `Macroblock (${mb.mbRow},${mb.mbCol}): ` +
      (mb.pcm
        ? 'I_PCM — raw sample bytes'
        : mb.isI16x16
          ? `I_16x16, ${INTRA_16x16_MODES[mb.predMode]} prediction, chroma ${INTRA_CHROMA_MODES[mb.chromaMode]}`
          : `I_NxN (${mb.transform8x8 ? '8×8' : '4×4'} blocks), chroma ${INTRA_CHROMA_MODES[mb.chromaMode]}`) +
      `, ${mb.blocks.length} residual block${mb.blocks.length === 1 ? '' : 's'} (CABAC)`,
  } as DecodeStep
  return step
}
