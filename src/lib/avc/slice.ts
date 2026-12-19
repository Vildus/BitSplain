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

export interface AvcSliceHeader {
  firstMbInSlice: number
  sliceType: number
  picParameterSetId: number
  frameNum: number
  idrPicId: number | null
  picOrderCntLsb: number
  qpDelta: number
  deblockDisabled: boolean | null
  deblockAlphaOffset: number
  deblockBetaOffset: number
  /** The picture this slice belongs to (for the row bookkeeping). */
  isIdr: boolean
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
  if (pps.entropyCodingMode === 1) {
    throw new Error('this sample is CABAC-coded — the arithmetic decoder is stage S5 (CAVLC samples decode now)')
  }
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
    const read = reader.readBits(sps.log2MaxFrameNumMinus4 + 4)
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
  if (pps.deblockingFilterControlPresent) {
    const mode = reader.readUe()
    if (mode.value === 0) {
      deblockDisabled = false
      yield fieldStep(mode, origin, 'disable_deblocking_filter_idc', mode.value, 'the deblocking filter runs over this slice')
    } else if (mode.value === 1) {
      deblockDisabled = true
      yield fieldStep(mode, origin, 'disable_deblocking_filter_idc', mode.value, 'the deblocking filter is OFF for this slice')
    } else {
      deblockDisabled = false
      const alpha = reader.readSe()
      const beta = reader.readSe()
      deblockAlphaOffset = alpha.value
      deblockBetaOffset = beta.value
      yield fieldStep(mode, origin, 'disable_deblocking_filter_idc', mode.value, 'the deblocking filter runs with custom strengths')
      yield fieldStep(alpha, origin, 'slice_alpha_c0_offset_div2', alpha.value, `the filter's alpha threshold shift (${alpha.value * 2})`)
      yield fieldStep(beta, origin, 'slice_beta_offset_div2', beta.value, `the filter's beta threshold shift (${beta.value * 2})`)
    }
  }

  // The macroblock layer — the next stage (S3/S4: the modes, CAVLC
  // residuals, reconstruction). State it honestly at the walk's end.
  yield {
    type: 'avc:field',
    category: 'avcHeader',
    bitStart: nal.byteEnd * 8,
    bitEnd: nal.byteEnd * 8,
    nal: 'slice',
    field: 'macroblock_layer',
    value: 'next stage',
    meaning: 'the walk continues here in the next stage',
    description:
      "The macroblock layer starts here — each macroblock's type, prediction modes, and CAVLC-coded " +
      'residuals, then the reconstruction (intra prediction + the inverse transform + the deblocking ' +
      'filter) painting the image row by row. This layer is the next stage of the AVC epic.',
  }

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
  }
}
