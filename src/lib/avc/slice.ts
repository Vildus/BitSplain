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

/** Parse an I-slice NAL (header + data as far as this stage walks). */
export function* parseSlice(
  bytes: Uint8Array,
  nal: AvcNal,
  sps: AvcSps,
  pps: AvcPps,
): Generator<DecodeStep, AvcSliceHeader> {
  const { rbsp, origin } = removeEmulationPrevention(nal, bytes)
  const reader = new ExpGolombReader(rbsp, 1, rbsp.length)
  const firstMb = reader.readUe()
  yield fieldStep(firstMb, origin, 'first_mb_in_slice', firstMb.value, `the slice starts at macroblock ${firstMb.value} (row ${Math.floor(firstMb.value / sps.picWidthInMbs)}, column ${firstMb.value % sps.picWidthInMbs})`)
  const sliceType = reader.readUe()
  const typeName = sliceType.value === 2 ? 'I' : sliceType.value === 4 ? 'SI' : sliceType.value === 7 ? 'I (all slices)' : sliceType.value === 9 ? 'SI (all slices)' : `type ${sliceType.value}`
  yield fieldStep(sliceType, origin, 'slice_type', sliceType.value, `an ${typeName}-slice — intra-coded only (no motion): ${typeName === 'I' || typeName.startsWith('I') ? 'every macroblock predicts from its neighbors' : ''}`)
  if (sliceType.value !== 2 && sliceType.value !== 4 && sliceType.value !== 7 && sliceType.value !== 9) {
    throw new Error(`not an I/SI slice (slice_type = ${sliceType.value}) — inter slices are a later stage`)
  }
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
  // dec_ref_pic_marking (present when nal_ref_idc != 0 — parameter
  // sets and reference pictures). For IDR: two flags; the non-IDR
  // forms are the inter epic.
  if (nal.refIdc !== 0) {
    if (isIdr) {
      const noOutput = reader.readBit()
      yield fieldStep(noOutput, origin, 'no_output_of_prior_pics_flag', noOutput.value, noOutput.value ? 'prior pictures are not output — rare' : 'prior pictures stay in the output buffer (the usual)')
      const longTerm = reader.readBit()
      yield fieldStep(longTerm, origin, 'long_term_reference_flag', longTerm.value, longTerm.value ? 'this IDR becomes a long-term reference' : 'references stay short-term (the usual)')
    }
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
    const walked = walkCabacMbLayer(
      rbsp, reader.position, mbW, mbH, pps,
      Math.min(51, Math.max(0, pps.picInitQpMinus26 + 26 + qpDelta)),
      map,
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
  }
}
