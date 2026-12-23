/**
 * The AVC slice header (H.264 §7.3.3) — I-slices. Opens a sample's
 * video data: the NAL units are listed, the slice header's fields
 * decode Exp-Golomb style with exact bit layouts, and the macroblock
 * layer's arrival is stated honestly at the walk's end.
 */
import type { DecodeStep, StepBitField } from '../steps'
import { ExpGolombReader, type AvcRead } from './exp-golomb'
import { removeEmulationPrevention, type AvcNal } from './nal'
import type { AvcSps, AvcPps } from './param-sets'
import { parseMbLayer, INTRA_16x16_MODES, INTRA_CHROMA_MODES, type AvcMb } from './mb-layer'
import { CavlcReader } from './cavlc'
import { walkCabacMbLayer } from './cabac-slice'
import { walkCavlcInterMbLayer } from './cavlc-inter'
import { MotionField, newMotionCache, type MotionCache } from './motion'

/** One reference-picture-list reordering command (§7.3.3.1.1). */
export interface AvcRefListReorder {
  idc: number
  /** idc 0/1: the short-term delta; idc 2: long_term_pic_num;
   *  idc 4: the POC delta (abs_diff_poc). */
  value: number
}

/** The explicit weighted-prediction table (§7.3.3.2). */
export interface AvcWeightTable {
  lumaLog2WeightDenom: number
  chromaLog2WeightDenom: number
  /** List 0, per reference index: [weight, offset] — undefined = the
   *  flag was 0 (default weighting: weight 1 << denom, offset 0). */
  luma: ([number, number] | null)[]
  chroma: ([number, number] | null)[][]
  /** List 1 (B slices with EXPLICIT weighted bipred only —
   *  weighted_bipred_idc 1; null otherwise). */
  luma1: ([number, number] | null)[] | null
  chroma1: ([number, number] | null)[][] | null
}

export interface AvcSliceHeader {
  firstMbInSlice: number
  sliceType: number
  picParameterSetId: number
  frameNum: number
  idrPicId: number | null
  picOrderCntLsb: number
  qpDelta: number
  deblockDisabled: boolean | null
  /** The raw disable_deblocking_filter_idc (0 filter, 1 off, 2 skip
   *  slice boundaries) — the deblocking filter's edge gating. */
  deblockIdc: number
  deblockAlphaOffset: number
  deblockBetaOffset: number
  /** The picture this slice belongs to (for the row bookkeeping). */
  isIdr: boolean
  /** How many macroblocks the slice data walk parsed. */
  mbCount: number
  /** True when the walk ended exactly on the RBSP trailing bits —
   *  the slice's macroblocks were consumed bit-exactly. */
  sliceDataConsumed: boolean
  /** The parsed macroblocks (the reconstruction's input — S4). */
  mbs: AvcMb[]
  /** ---- Inter (P-slice) context. ---- */
  /** num_ref_idx_l0_active_minus1 + 1 (the PPS default unless the
   *  slice overrode it). */
  numRefIdxL0: number
  /** num_ref_idx_l1_active_minus1 + 1 (B slices; the PPS default
   *  unless overridden — P/I report the PPS default). */
  numRefIdxL1: number
  /** The reference-list reordering commands (empty = none). */
  refListReordering: AvcRefListReorder[]
  /** List 1's reordering commands (B slices only). */
  refListReorderingL1: AvcRefListReorder[]
  /** direct_spatial_mv_pred_flag (B slices; false for P/I). */
  directSpatialMvPred: boolean
  /** The weighted prediction table (null = not present). */
  weightTable: AvcWeightTable | null
  /** cabac_init_idc (CABAC P/B slices only; 0 for I). */
  cabacInitIdc: number
  /** The adaptive marking commands (MMCO) — the sequence state
   *  applies them to its reference buffer (§8.2.5.4). */
  mmcoCommands: { mmco: number; value: number }[]
}

function fieldStep(
  read: AvcRead,
  origin: Uint32Array,
  field: string,
  value: number | string,
  meaning: string,
): DecodeStep & { type: 'avc:field' } {
  const map = (copyBit: number): number =>
    origin[copyBit >> 3]! * 8 + (copyBit & 7)
  const bits: StepBitField[] = [
    { group: 'avc', role: 'structure', bitStart: map(read.bitStart), bitEnd: map(read.bitEnd - 1) + 1, label: `${field} = ${value}` },
  ]
  return {
    type: 'avc:field',
    category: 'avcHeader',
    bitStart: map(read.bitStart),
    bitEnd: map(read.bitEnd - 1) + 1,
    nal: 'slice',
    field,
    value: value as number,
    meaning,
    description: meaning,
    bitFields: bits,
  }
}

/** The per-picture inter state the P-slice walk reads and fills: the
 *  picture-wide motion fields (the neighbor contexts) and the
 *  per-slice neighbor cache. One MotionField per picture — the walk
 *  records every decoded macroblock into it as it goes. */
export interface AvcInterWalkContext {
  refField: MotionField
  cache: MotionCache
  sliceId: number
  /** Stop after the slice header (no macroblock walk): the mp4 model
   *  pre-parses the first slice's header this way to build the
   *  reference lists BEFORE the real parse — the B walk's direct
   *  modes read the COLOCATED picture (list 1's slot 0) during the
   *  walk, and that picture is only known once list 1 is built. */
  stopAfterHeader?: boolean
  /** The colocated picture's finished motion field (B slices —
   *  list 1's slot 0; spatial/temporal direct read it). */
  colocatedField?: MotionField
  /** The colocated picture's POC (temporal direct's scaling). */
  colocatedPoc?: number
  /** The colocated picture's list-0 POCs at ITS decode time
   *  (temporal direct: the colocated refIdx indexes this list). */
  colocatedList0Poc?: number[]
  /** The colocated picture's list-1 POCs at ITS decode time. */
  colocatedList1Poc?: number[]
  /** The current picture's list-0 POCs (temporal direct remaps the
   *  colocated block's reference into this list). */
  list0Poc?: number[]
  /** The current picture's POC (temporal direct's iTRb). */
  currentPoc?: number
  /** The SPS's direct_8x8_inference_flag (temporal direct's
   *  colocated granularity; per-4×4 is rejected by name). */
  direct8x8Inference?: boolean
}

/** Parse a slice NAL (I, P or B; header + data as far as this stage walks). */
export function* parseSlice(
  bytes: Uint8Array,
  nal: AvcNal,
  sps: AvcSps,
  pps: AvcPps,
  inter?: AvcInterWalkContext,
): Generator<DecodeStep, AvcSliceHeader> {
  let refField: MotionField = new MotionField(1, 1)
  let cache: MotionCache = newMotionCache()
  let sliceId = 0
  if (inter) {
    refField = inter.refField
    cache = inter.cache
    sliceId = inter.sliceId
  }
  const { rbsp, origin } = removeEmulationPrevention(nal, bytes)
  const reader = new ExpGolombReader(rbsp, 1, rbsp.length)
  const firstMb = reader.readUe()
  yield fieldStep(firstMb, origin, 'first_mb_in_slice', firstMb.value, `the slice starts at macroblock ${firstMb.value} (row ${Math.floor(firstMb.value / sps.picWidthInMbs)}, column ${firstMb.value % sps.picWidthInMbs})`)
  const sliceType = reader.readUe()
  const sliceTypeNum = sliceType.value % 5
  const typeName = ['P', 'B', 'I', 'SP', 'SI'][sliceTypeNum] ?? `type ${sliceType.value}`
  yield fieldStep(sliceType, origin, 'slice_type', sliceType.value, `a ${typeName}-slice — ${sliceTypeNum === 0 ? 'inter-coded: macroblocks may predict from the reference pictures' : sliceTypeNum === 1 ? 'inter-coded with TWO reference lists: macroblocks may predict from the past (list 0), the future (list 1), or an average of both (biprediction)' : sliceTypeNum === 2 ? 'intra-coded only (no motion): every macroblock predicts from its neighbors' : '…'}`)
  if (sliceTypeNum !== 2 && sliceTypeNum !== 0 && sliceTypeNum !== 1) {
    throw new Error(`unsupported slice_type ${sliceType.value} (${typeName}) — SP/SI slices are a later stage`)
  }
  const isPSlice = sliceTypeNum === 0
  const isBSlice = sliceTypeNum === 1
  const ppsId = reader.readUe()
  yield fieldStep(ppsId, origin, 'pic_parameter_set_id', ppsId.value, `this slice uses picture parameter set ${ppsId.value}`)
  const frameNum = reader.readBits(sps.log2MaxFrameNumMinus4 + 4)
  yield fieldStep(frameNum, origin, 'frame_num', frameNum.value, `the frame's number (${frameNum.value}) — ${sps.log2MaxFrameNumMinus4 + 4} bits wide`)
  let idrPicId: number | null = null
  const isIdr = nal.type === 5
  if (isIdr) {
    const read = reader.readUe()
    idrPicId = read.value
    yield fieldStep(read, origin, 'idr_pic_id', idrPicId, `the IDR picture's id (${idrPicId}) — this frame restarts the reference chain`)
  }
  let picOrderCntLsb = 0
  if (sps.picOrderCntType === 0) {
    const read = reader.readBits(sps.log2MaxPicOrderCntLsbMinus4 + 4)
    picOrderCntLsb = read.value
    yield fieldStep(read, origin, 'pic_order_cnt_lsb', picOrderCntLsb, `the display-order counter (${picOrderCntLsb})`)
  }
  // ---- B-only: direct_spatial_mv_pred_flag (§7.3.3) — how B_Skip
  //      and B_Direct macroblocks derive their motion: spatially
  //      from the neighbors, or temporally from the colocated
  //      picture (§8.4.1.2). ----
  let directSpatialMvPred = false
  if (isBSlice) {
    const read = reader.readBit()
    directSpatialMvPred = read.value === 1
    yield fieldStep(read, origin, 'direct_spatial_mv_pred_flag', read.value, directSpatialMvPred ? 'direct macroblocks derive their motion from their NEIGHBORS (spatial direct — the colocated picture only vetoes)' : 'direct macroblocks derive their motion from the COLOCATED picture (temporal direct — scaled by the POC distance)')
  }
  // ---- The inter reference management (§7.3.3.1): the number of
  //      references, the list reordering, the weights — the spec's
  //      order: the ref-count override and reordering FIRST, then
  //      the weight table; the reference marking and cabac_init_idc
  //      follow below. B slices manage BOTH lists (list 1 = the
  //      future in display order). ----
  let numRefIdxL0 = pps.numRefIdxL0DefaultActive
  let numRefIdxL1 = pps.numRefIdxL1DefaultActive
  const refListReordering: AvcRefListReorder[] = []
  const refListReorderingL1: AvcRefListReorder[] = []
  let weightTable: AvcWeightTable | null = null
  let cabacInitIdc = 0
  if (isPSlice || isBSlice) {
    const override = reader.readBit()
    yield fieldStep(override, origin, 'num_ref_idx_active_override_flag', override.value, override.value ? 'this slice overrides how many reference pictures it uses' : `use the PPS default (${numRefIdxL0} list-0 reference${numRefIdxL0 === 1 ? '' : 's'}${isBSlice ? `, ${numRefIdxL1} list-1` : ''})`)
    if (override.value === 1) {
      const read = reader.readUe()
      numRefIdxL0 = read.value + 1
      yield fieldStep(read, origin, 'num_ref_idx_l0_active_minus1', read.value, `this slice predicts from ${numRefIdxL0} list-0 reference picture${numRefIdxL0 === 1 ? '' : 's'}`)
      if (isBSlice) {
        const read1 = reader.readUe()
        numRefIdxL1 = read1.value + 1
        yield fieldStep(read1, origin, 'num_ref_idx_l1_active_minus1', read1.value, `this slice predicts from ${numRefIdxL1} list-1 reference picture${numRefIdxL1 === 1 ? '' : 's'}`)
      }
    }
    // ---- ref_pic_list_reordering (§7.3.3.1.1): list 0, and for B
    //      slices list 1 as its own command section.
    const readReorder = function* (list: 0 | 1): Generator<DecodeStep, AvcRefListReorder[]> {
      const commands: AvcRefListReorder[] = []
      const reorderFlag = reader.readBit()
      yield fieldStep(reorderFlag, origin, `ref_pic_list_reordering_flag_l${list}`, reorderFlag.value, reorderFlag.value ? `the list-${list} reference list is REORDERED before use (the commands follow)` : `the list-${list} reference list stays in its default order`)
      if (reorderFlag.value === 1) {
        for (;;) {
          const idc = reader.readUe()
          if (idc.value === 3) {
            yield fieldStep(idc, origin, 'reordering_of_pic_nums_idc', 3, 'the end of the reordering commands')
            break
          }
          let value = 0
          let meaning = ''
          if (idc.value === 0 || idc.value === 1) {
            const d = reader.readUe()
            value = d.value + 1
            meaning = `the next list-${list} slot points at the short-term picture ${idc.value === 0 ? 'before' : 'after'} this one by ${value} frame number${value === 1 ? '' : 's'} (abs_diff_pic_num_minus1 + 1 = ${value})`
          } else if (idc.value === 2) {
            value = reader.readUe().value
            meaning = `the next list-${list} slot points at long-term picture ${value}`
          } else if (idc.value === 4) {
            const d = reader.readUe()
            value = d.value + 1
            meaning = `the next list-${list} slot points at the short-term picture with POC difference ${value}`
          } else {
            throw new Error(`invalid reordering_of_pic_nums_idc ${idc.value}`)
          }
          commands.push({ idc: idc.value, value })
          yield fieldStep(idc, origin, 'reordering_of_pic_nums_idc', idc.value, meaning)
        }
      }
      return commands
    }
    refListReordering.push(...(yield* readReorder(0)))
    if (isBSlice) refListReorderingL1.push(...(yield* readReorder(1)))
    // ---- pred_weight_table (§7.3.3.2): explicit weighting — P
    //      slices when the PPS allows it (weighted_pred_flag), B
    //      slices only with weighted_bipred_idc 1 (EXPLICIT; idc 2
    //      derives the weights implicitly from POC distances and
    //      reads nothing here). Per reference: the luma pair, then
    //      the chroma pairs (each plane's weight and offset); B
    //      slices carry the table for BOTH lists. ----
    const readWeights = isBSlice ? pps.weightedBipredIdc === 1 : pps.weightedPred
    if (readWeights) {
      const lumaDenom = reader.readUe()
      yield fieldStep(lumaDenom, origin, 'luma_log2_weight_denom', lumaDenom.value, `the luma weights divide by 2^${lumaDenom.value} (${1 << lumaDenom.value})`)
      const chromaDenom = reader.readUe()
      yield fieldStep(chromaDenom, origin, 'chroma_log2_weight_denom', chromaDenom.value, `the chroma weights divide by 2^${chromaDenom.value} (${1 << chromaDenom.value})`)
      const table: AvcWeightTable = {
        lumaLog2WeightDenom: lumaDenom.value,
        chromaLog2WeightDenom: chromaDenom.value,
        luma: new Array(numRefIdxL0).fill(null),
        chroma: Array.from({ length: numRefIdxL0 }, () => [] as [number, number][]),
        luma1: isBSlice ? new Array(numRefIdxL1).fill(null) : null,
        chroma1: isBSlice ? Array.from({ length: numRefIdxL1 }, () => [] as [number, number][]) : null,
      }
      /** One list's per-reference weight entries. */
      const readList = function* (list: 0 | 1, count: number): Generator<DecodeStep, void> {
        const luma = list === 0 ? table.luma : table.luma1!
        const chroma = list === 0 ? table.chroma : table.chroma1!
        for (let i = 0; i < count; i++) {
          const flag = reader.readBit()
          if (flag.value === 1) {
            const w = reader.readSe()
            const o = reader.readSe()
            luma[i] = [w.value, o.value]
            yield fieldStep(flag, origin, `luma_weight_l${list}_flag[${i}]`, 1, `list-${list} reference ${i}: luma is weighted — pred = (${w.value} × sample + ${1 << lumaDenom.value}) >> ${lumaDenom.value} ${o.value >= 0 ? '+' : '−'} ${Math.abs(o.value)}`)
          } else {
            yield fieldStep(flag, origin, `luma_weight_l${list}_flag[${i}]`, 0, `list-${list} reference ${i}: default luma weighting (the samples copy unchanged)`)
          }
          const cflag = reader.readBit()
          if (cflag.value === 1) {
            const wCb = reader.readSe()
            const oCb = reader.readSe()
            const wCr = reader.readSe()
            const oCr = reader.readSe()
            chroma[i] = [[wCb.value, oCb.value], [wCr.value, oCr.value]]
            yield fieldStep(cflag, origin, `chroma_weight_l${list}_flag[${i}]`, 1, `list-${list} reference ${i}: chroma is weighted (Cb ${wCb.value}/${oCb.value}, Cr ${wCr.value}/${oCr.value})`)
          } else {
            yield fieldStep(cflag, origin, `chroma_weight_l${list}_flag[${i}]`, 0, `list-${list} reference ${i}: default chroma weighting`)
          }
        }
      }
      yield* readList(0, numRefIdxL0)
      if (isBSlice) yield* readList(1, numRefIdxL1)
      weightTable = table
    }
  }

  // dec_ref_pic_marking (present when nal_ref_idc != 0 — parameter
  // sets and reference pictures). For IDR: two flags; the non-IDR
  // forms are the adaptive marking commands (MMCO).
  const mmcoCommands: { mmco: number; value: number }[] = []
  if (nal.refIdc !== 0) {
    if (isIdr) {
      const noOutput = reader.readBit()
      yield fieldStep(noOutput, origin, 'no_output_of_prior_pics_flag', noOutput.value, noOutput.value ? 'prior pictures are not output — rare' : 'prior pictures stay in the output buffer (the usual)')
      const longTerm = reader.readBit()
      yield fieldStep(longTerm, origin, 'long_term_reference_flag', longTerm.value, longTerm.value ? 'this IDR becomes a long-term reference' : 'references stay short-term (the usual)')
    } else {
      const adaptive = reader.readBit()
      yield fieldStep(adaptive, origin, 'adaptive_ref_pic_marking_mode_flag', adaptive.value, adaptive.value ? 'reference marking is commanded per-slice (MMCO commands follow)' : 'the sliding window marks references (the usual)')
      if (adaptive.value === 1) {
        for (;;) {
          const mmco = reader.readUe()
          if (mmco.value === 0) {
            yield fieldStep(mmco, origin, 'mmco_command', 0, 'the end of the marking commands')
            break
          }
          let value = 0
          if (mmco.value === 1 || mmco.value === 3) value = reader.readUe().value + 1
          if (mmco.value === 2 || mmco.value === 3 || mmco.value === 6) value = reader.readUe().value
          if (mmco.value === 4) value = reader.readUe().value + 1
          mmcoCommands.push({ mmco: mmco.value, value })
          const names: Record<number, string> = {
            1: 'mark a short-term picture unused',
            2: 'mark a long-term picture unused',
            3: 'assign a long-term frame index to a short-term picture',
            4: 'set the maximum long-term frame index',
            5: 'the current picture becomes a long-term reference',
            6: 'the current picture becomes a long-term reference at an index',
          }
          yield fieldStep(mmco, origin, 'mmco_command', mmco.value, `memory management control operation ${mmco.value}: ${names[mmco.value] ?? '?'} (${value})`)
        }
      }
    }
  }

  // ---- cabac_init_idc (§7.3.3): the P/B context model.
  if (pps.entropyCodingMode === 1 && (isPSlice || isBSlice)) {
    const read = reader.readUe()
    cabacInitIdc = read.value
    yield fieldStep(read, origin, 'cabac_init_idc', read.value, `the CABAC context model's initialization table ${read.value} (the ${isBSlice ? 'B' : 'P'}-slice probabilities)`)
  }
  let qpDelta = 0
  let deblockDisabled: boolean | null = null
  let deblockAlphaOffset = 0
  let deblockBetaOffset = 0
  const qpRead = reader.readSe()
  qpDelta = qpRead.value
  yield fieldStep(qpRead, origin, 'slice_qp_delta', qpDelta, `this slice's quantizer: ${(pps.picInitQpMinus26 + 26) + qpDelta} (the picture base ${pps.picInitQpMinus26 + 26} ${qpDelta >= 0 ? '+' : '−'} ${Math.abs(qpDelta)})`)
  let deblockIdc = 0
  if (pps.deblockingFilterControlPresent) {
    const mode = reader.readUe()
    deblockIdc = mode.value
    if (mode.value === 1) {
      deblockDisabled = true
      yield fieldStep(mode, origin, 'disable_deblocking_filter_idc', mode.value, 'the deblocking filter is OFF for this slice')
    } else {
      // §7.4.3: the offsets are read whenever idc != 1 — including the
      // default-strength idc 0 (a 0/0 pair still occupies two se(v)
      // codes; skipping them desyncs the whole macroblock layer).
      deblockDisabled = false
      const alpha = reader.readSe()
      const beta = reader.readSe()
      deblockAlphaOffset = alpha.value
      deblockBetaOffset = beta.value
      yield fieldStep(mode, origin, 'disable_deblocking_filter_idc', mode.value,
        mode.value === 0
          ? 'the deblocking filter runs over this slice with default strengths'
          : 'the deblocking filter runs over this slice with custom strengths')
      yield fieldStep(alpha, origin, 'slice_alpha_c0_offset_div2', alpha.value, `the filter's alpha threshold shift (${alpha.value * 2})`)
      yield fieldStep(beta, origin, 'slice_beta_offset_div2', beta.value, `the filter's beta threshold shift (${beta.value * 2})`)
    }
  }

  // ---- The macroblock layer (§7.3.4) — one step per macroblock (the
  // decisions), one HOT step per VLC read (coeff_token, trailing-one
  // signs, level codes, total_zeros, run_befores — the JPEG/VP8
  // per-coefficient treatment: no materialized descriptions or
  // bitFields, they derive lazily). The reconstruction (intra
  // prediction + inverse transforms + deblocking) is act III. The
  // CAVLC reader works in the same RBSP-copy bit space as the header
  // reader; positions map back to file space through the origin table.
  const mbW = sps.picWidthInMbs
  const mbH = sps.picHeightInMapUnits // frame_mbs_only — I-slices only
  const map = (copyBit: number): number =>
    origin[Math.min(copyBit >> 3, origin.length - 1)]! * 8 + (copyBit & 7)

  if (pps.entropyCodingMode === 1) {
    // ---- CABAC (S5): the arithmetic walk. The slice header is
    //  Exp-Golomb regardless; the macroblock layer's bins start at
    //  slice_data's first bit. For I-slices cabac_init_idc is absent
    //  (P/B only) — the engine's 9-bit init reads from here. ----
    if (inter?.stopAfterHeader) {
      // The pre-pass: header only, no macroblock walk (the walk must
      // not run — its bins would double-read the arithmetic stream).
      return {
        firstMbInSlice: firstMb.value,
        sliceType: sliceType.value,
        picParameterSetId: ppsId.value,
        frameNum: frameNum.value,
        idrPicId,
        picOrderCntLsb,
        qpDelta,
        deblockDisabled,
        deblockAlphaOffset,
        deblockBetaOffset,
        isIdr,
        mbCount: 0,
        sliceDataConsumed: false,
        mbs: [],
        deblockIdc,
        numRefIdxL0,
        numRefIdxL1,
        refListReorderingL1,
        directSpatialMvPred,
        refListReordering,
        weightTable,
        cabacInitIdc,
        mmcoCommands,
      }
    }
    const walked = walkCabacMbLayer(
      rbsp, reader.position, firstMb.value, mbW, mbH, pps,
      Math.min(51, Math.max(0, pps.picInitQpMinus26 + 26 + qpDelta)),
      map,
      isPSlice || isBSlice
        ? {
            numRefIdxL0, numRefIdxL1,
            refListReorderingL1,
            directSpatialMvPred,
            direct8x8Inference: inter?.direct8x8Inference ?? sps.direct8x8Inference,
            cabacInitIdc, refField, cache, sliceId,
            isBSlice,
            colocatedField: inter?.colocatedField,
            colocatedPoc: inter?.colocatedPoc,
            colocatedList0Poc: inter?.colocatedList0Poc,
            colocatedList1Poc: inter?.colocatedList1Poc,
            list0Poc: inter?.list0Poc,
            currentPoc: inter?.currentPoc,
          }
        : undefined,
    )
    for (const s of walked.steps) yield s
    return {
      firstMbInSlice: firstMb.value,
      sliceType: sliceType.value,
      picParameterSetId: ppsId.value,
      frameNum: frameNum.value,
      idrPicId,
      picOrderCntLsb,
      qpDelta,
      deblockDisabled,
      deblockAlphaOffset,
      deblockBetaOffset,
      isIdr,
      mbCount: walked.mbs.length,
      sliceDataConsumed: true,
      mbs: walked.mbs,
      deblockIdc,
      numRefIdxL0,
      numRefIdxL1,
      refListReorderingL1,
      directSpatialMvPred,
      refListReordering,
      weightTable,
      cabacInitIdc,
      mmcoCommands,
    }
  }

  // ---- CAVLC inter slices (P and B): the inter walk — the mirror
  //      of the CABAC one, the reads as Exp-Golomb codes. The I
  //      slice stays on the parseMbLayer loop below. ----
  if (isPSlice || isBSlice) {
    if (inter?.stopAfterHeader) {
      // The pre-pass: header only, no macroblock walk (the walk must
      // not run — the reference-closure simulation reads headers, and
      // its throwaway motion field would poison nothing but cost a
      // full walk's time).
      return {
        firstMbInSlice: firstMb.value,
        sliceType: sliceType.value,
        picParameterSetId: ppsId.value,
        frameNum: frameNum.value,
        idrPicId,
        picOrderCntLsb,
        qpDelta,
        deblockDisabled,
        deblockAlphaOffset,
        deblockBetaOffset,
        isIdr,
        mbCount: 0,
        sliceDataConsumed: false,
        mbs: [],
        deblockIdc,
        numRefIdxL0,
        numRefIdxL1,
        refListReorderingL1,
        directSpatialMvPred,
        refListReordering,
        weightTable,
        cabacInitIdc,
        mmcoCommands,
      }
    }
    const walked = walkCavlcInterMbLayer(
      rbsp, reader.position, firstMb.value, mbW, mbH, pps, sps,
      Math.min(51, Math.max(0, pps.picInitQpMinus26 + 26 + qpDelta)),
      map,
      {
        numRefIdxL0, numRefIdxL1,
        directSpatialMvPred,
        direct8x8Inference: inter?.direct8x8Inference ?? sps.direct8x8Inference,
        refField, cache, sliceId,
        isBSlice,
        colocatedField: inter?.colocatedField,
        colocatedPoc: inter?.colocatedPoc,
        colocatedList0Poc: inter?.colocatedList0Poc,
        colocatedList1Poc: inter?.colocatedList1Poc,
        list0Poc: inter?.list0Poc,
        currentPoc: inter?.currentPoc,
      },
    )
    for (const s of walked.steps) yield s
    const cavlcEnd = new CavlcReader(rbsp, reader.position)
    return {
      firstMbInSlice: firstMb.value,
      sliceType: sliceType.value,
      picParameterSetId: ppsId.value,
      frameNum: frameNum.value,
      idrPicId,
      picOrderCntLsb,
      qpDelta,
      deblockDisabled,
      deblockAlphaOffset,
      deblockBetaOffset,
      isIdr,
      mbCount: walked.mbs.length,
      sliceDataConsumed: !cavlcEnd.moreData(),
      mbs: walked.mbs,
      deblockIdc,
      numRefIdxL0,
      numRefIdxL1,
      refListReorderingL1,
      directSpatialMvPred,
      refListReordering,
      weightTable,
      cabacInitIdc,
      mmcoCommands,
    }
  }

  const cavlc = new CavlcReader(rbsp, reader.position)
  /** The raw bits of a copy-space range (from the RBSP copy — immune
   *  to emulation-prevention straddles). */
  const bitsOf = (from: number, to: number): string => {
    let s = ''
    for (let b = from; b < to; b++) s += String((rbsp[b >> 3]! >>> (7 - (b & 7))) & 1)
    return s
  }

  // The pre-pass (the B reference-closure simulation and tests): the
  // header only, no macroblock walk — the CAVLC I path honors
  // stopAfterHeader exactly like the inter one (the simulation walks
  // every sample's header; walking a CAVLC keyframe's full MB layer
  // per sim start was pure waste).
  if (inter?.stopAfterHeader) {
    return {
      firstMbInSlice: firstMb.value,
      sliceType: sliceType.value,
      picParameterSetId: ppsId.value,
      frameNum: frameNum.value,
      idrPicId,
      picOrderCntLsb,
      qpDelta,
      deblockDisabled,
      deblockAlphaOffset,
      deblockBetaOffset,
      isIdr,
      mbCount: 0,
      sliceDataConsumed: false,
      mbs: [],
      deblockIdc,
      numRefIdxL0,
      numRefIdxL1,
      refListReorderingL1,
      directSpatialMvPred,
      refListReordering,
      weightTable,
      cabacInitIdc,
      mmcoCommands,
    }
  }

  const mbSteps: DecodeStep[] = []
  const mbs: AvcMb[] = []
  let mbCount = 0
  parseMbLayer(
    cavlc,
    firstMb.value,
    mbW,
    mbH,
    pps,
    sps,
    (mb, mbTypeRead, mbEndBit) => {
      mbCount++
      mbs.push(mb)
      const mbBitStart = map(mbTypeRead.bitStart)
      const mbBitEnd = map(mbEndBit - 1) + 1
      const qp = pps.picInitQpMinus26 + 26 + qpDelta + mb.qpDelta
      mbSteps.push({
        type: 'avc:mb',
        category: 'avc',
        bitStart: mbBitStart,
        bitEnd: mbBitEnd,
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
        codes: mb.codes.map((c) => ({
          field: c.field,
          bitStart: map(c.bitStart),
          bitEnd: map(c.bitEnd - 1) + 1,
          bits: bitsOf(c.bitStart, c.bitEnd),
          value: c.value,
          meaning: c.meaning,
          kind: c.kind,
          codeNum: c.codeNum,
        })),
        description:
          `Macroblock (${mb.mbRow},${mb.mbCol}): ` +
          (mb.pcm
            ? 'I_PCM — raw sample bytes'
            : mb.isI16x16
              ? `I_16x16, ${INTRA_16x16_MODES[mb.predMode]} prediction, chroma ${INTRA_CHROMA_MODES[mb.chromaMode]}`
              : `I_NxN (${mb.transform8x8 ? '8×8' : '4×4'} blocks), chroma ${INTRA_CHROMA_MODES[mb.chromaMode]}`) +
          `, ${mb.blocks.length} residual block${mb.blocks.length === 1 ? '' : 's'}` +
          `, qp ${qp}`,
      })
      // One hot step per VLC read of every residual block, in bit
      // order (values queue in scan order, the runs then place them).
      for (const b of mb.blocks) {
        for (const el of b.result.elements) {
          mbSteps.push({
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
    },
  )
  for (const s of mbSteps) yield s
  const sliceDataConsumed = !cavlc.moreData()

  return {
    firstMbInSlice: firstMb.value,
    sliceType: sliceType.value,
    picParameterSetId: ppsId.value,
    frameNum: frameNum.value,
    idrPicId,
    picOrderCntLsb,
    qpDelta,
    deblockDisabled,
    deblockAlphaOffset,
    deblockBetaOffset,
    isIdr,
    mbCount,
    sliceDataConsumed,
    mbs,
    deblockIdc,
    numRefIdxL0,
    numRefIdxL1,
    refListReorderingL1,
    directSpatialMvPred,
    refListReordering,
    weightTable,
    cabacInitIdc,
    mmcoCommands,
  }
}