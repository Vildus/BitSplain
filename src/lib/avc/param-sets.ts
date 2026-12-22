/**
 * The SPS and PPS (H.264 §7.3.2.1) — the sequence and picture
 * parameter sets, Exp-Golomb parsed with a step per field and REAL
 * bit layouts (the code's zeros + one + info bits). The avcC's NALs
 * are parsed eagerly during the MP4 walk: they are cold structural
 * data (a few dozen bytes), and every later stage needs them.
 */
import type { DecodeStep, StepBitField } from '../steps'
import { ExpGolombReader, type AvcRead } from './exp-golomb'
import { removeEmulationPrevention, type AvcNal } from './nal'

/** The parsed sequence parameter set. */
export interface AvcSps {
  profileIdc: number
  constraintFlags: number
  levelIdc: number
  chromaFormatIdc: number
  bitDepthLumaMinus8: number
  bitDepthChromaMinus8: number
  log2MaxFrameNumMinus4: number
  /** The pic_order_cnt_lsb width − 4 (present iff picOrderCntType 0). */
  log2MaxPicOrderCntLsbMinus4: number
  picOrderCntType: number
  maxNumRefFrames: number
  picWidthInMbs: number
  picHeightInMapUnits: number
  frameMbsOnly: boolean
  /** direct_8x8_inference_flag — the direct modes' colocated
   *  granularity (true = per 8×8; the only form implemented). */
  direct8x8Inference: boolean
  /** The cropped display size, in pixels. */
  width: number
  height: number
  frameCropLeft: number
  frameCropRight: number
  frameCropTop: number
  frameCropBottom: number
  /** The High-profile extras. */
  transform8x8Possible: boolean
}

export interface AvcPps {
  picParameterSetId: number
  seqParameterSetId: number
  /** True = CABAC (not supported until S5). */
  entropyCodingMode: number
  bottomFieldPicOrderPresent: boolean
  numRefIdxL0DefaultActive: number
  numRefIdxL1DefaultActive: number
  weightedPred: boolean
  weightedBipredIdc: number
  picInitQpMinus26: number
  chromaQpIndexOffset: number
  deblockingFilterControlPresent: boolean
  constrainedIntraPred: boolean
  transform8x8Mode: boolean
  secondChromaQpIndexOffset: number
}

/** The profiles with the extra SPS/PPS syntax (the Frext family,
 *  including High). */
const FREXT_PROFILES = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135])

/** A field step with its exact (mapped-to-file) bit range. */
function fieldStep(
  nal: 'sps' | 'pps',
  read: AvcRead,
  origin: Uint32Array,
  field: string,
  value: number | string,
  meaning: string,
): DecodeStep & { type: 'avc:field' } {
  // Map copy bits → file bits (emulation prevention removed bytes
  // are skipped; within-byte offsets are preserved).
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
    nal,
    field,
    value: value as number,
    meaning,
    description: meaning,
    bitFields: bits,
  }
}

/** Parse one scaling list (needed to advance the bit position when
 *  present — rarely written by encoders). Emits no steps — the lists
 *  are advanced past, not displayed (S4 renders them if needed). */
function parseScalingList(reader: ExpGolombReader, size: number): void {
  let lastScale = 8
  let nextScale = 8
  for (let j = 0; j < size; j++) {
    if (nextScale !== 0) {
      const delta = reader.readSe()
      nextScale = (lastScale + delta.value + 256) % 256
    }
    lastScale = nextScale === 0 ? lastScale : nextScale
  }
}

/** Parse an SPS NAL; yields the field steps. */
export function* parseSps(
  bytes: Uint8Array,
  nal: AvcNal,
): Generator<DecodeStep, AvcSps> {
  const { rbsp, origin } = removeEmulationPrevention(nal, bytes)
  // The reader works on the copy (header byte at 0; RBSP from byte 1).
  const reader = new ExpGolombReader(rbsp, 1, rbsp.length)
  const F = (read: AvcRead, field: string, value: number | string, meaning: string) =>
    fieldStep('sps', read, origin, field, value, meaning)
  const u = function* (n: number, field: string, meaning: (v: number) => string): Generator<DecodeStep, number> {
    const read = reader.readBits(n)
    yield F(read, field, read.value, meaning(read.value))
    return read.value
  }
  const ue = function* (field: string, meaning: (v: number) => string): Generator<DecodeStep, number> {
    const read = reader.readUe()
    yield F(read, field, read.value, meaning(read.value))
    return read.value
  }
  const se = function* (field: string, meaning: (v: number) => string): Generator<DecodeStep, number> {
    const read = reader.readSe()
    yield F(read, field, read.value, meaning(read.value))
    return read.value
  }

  const profileIdc = yield* u(8, 'profile_idc', (v) => `the profile: ${v === 66 ? 'baseline' : v === 77 ? 'main' : v === 100 ? 'high' : v} (constrained-baseline reports 66)`)
  const constraintFlags = yield* u(8, 'constraint_flags', (v) => `the profile's constraint set flags (0x${v.toString(16).padStart(2, '0')})`)
  const levelIdc = yield* u(8, 'level_idc', (v) => `level ${v / 10} — the capability tier`)
  yield* ue('seq_parameter_set_id', (v) => `this parameter set's id: ${v}`)
  let chromaFormatIdc = 1
  let bitDepthLumaMinus8 = 0
  let bitDepthChromaMinus8 = 0
  if (FREXT_PROFILES.has(profileIdc)) {
    chromaFormatIdc = yield* ue('chroma_format_idc', (v) => `the chroma format: ${v === 1 ? '4:2:0' : v === 2 ? '4:2:2' : v === 3 ? '4:4:4' : 'monochrome'} (${v})`)
    if (chromaFormatIdc === 3) {
      yield* u(1, 'separate_colour_plane_flag', (v) => (v ? 'the colour planes are coded separately' : 'the planes are coded together'))
    }
    bitDepthLumaMinus8 = yield* ue('bit_depth_luma_minus8', (v) => `luma depth: ${v + 8} bits`)
    bitDepthChromaMinus8 = yield* ue('bit_depth_chroma_minus8', (v) => `chroma depth: ${v + 8} bits`)
    yield* u(1, 'qpprime_y_zero_transform_bypass_flag', (v) => (v ? 'lossless mode possible (qpprime bypassed)' : 'the normal transform path'))
    const scalingPresent = yield* u(1, 'seq_scaling_matrix_present', (v) => (v ? 'custom scaling matrices follow' : 'the default scaling matrices apply'))
    if (scalingPresent) {
      const count = chromaFormatIdc === 3 ? 12 : 8
      for (let i = 0; i < count; i++) {
        const listPresent = yield* u(1, `seq_scaling_list_present_${i}`, (v) => (v ? `scaling list ${i} follows` : `scaling list ${i}: all defaults`))
        if (listPresent) parseScalingList(reader, i < 6 ? 16 : 64)
      }
    }
  }
  const log2MaxFrameNumMinus4 = yield* ue('log2_max_frame_num_minus4', (v) => `frame numbers are ${v + 4} bits wide (${1 << (v + 4)} values)`)
  const picOrderCntType = yield* ue('pic_order_cnt_type', (v) => `how picture order is counted: ${v === 0 ? 'an explicit counter per frame' : v === 1 ? 'a formula from frame numbers' : 'the display order IS the decode order'}`)
  let log2MaxPicOrderCntLsbMinus4 = 0
  if (picOrderCntType === 0) {
    log2MaxPicOrderCntLsbMinus4 = yield* ue('log2_max_pic_order_cnt_lsb_minus4', (v) => `the picture-order counter is ${v + 4} bits wide`)
  } else if (picOrderCntType === 1) {
    yield* u(1, 'delta_pic_order_always_zero_flag', (v) => (v ? 'the offset is always zero' : 'an offset is coded per picture'))
    yield* se('offset_for_non_ref_pic', (v) => `a constant in the order formula (${v})`)
    yield* se('offset_for_top_to_bottom_field', (v) => `a constant in the order formula (${v})`)
    const cycles = yield* ue('num_ref_frames_in_pic_order_cnt_cycle', (v) => `${v} more formula constants follow`)
    for (let i = 0; i < cycles; i++) {
      yield* se(`offset_for_ref_frame_${i}`, (v) => `formula constant ${i}: ${v}`)
    }
  }
  const maxNumRefFrames = yield* ue('max_num_ref_frames', (v) => `up to ${v} reference pictures are kept for inter prediction`)
  yield* u(1, 'gaps_in_frame_num_value_allowed_flag', (v) => (v ? 'frame numbers may have gaps (allowed)' : 'frame numbers must be consecutive'))
  const picWidthInMbsMinus1 = yield* ue('pic_width_in_mbs_minus1', (v) => `the coded picture is ${v + 1} macroblocks wide (${(v + 1) * 16} pixels before cropping)`)
  const picHeightInMapUnitsMinus1 = yield* ue('pic_height_in_map_units_minus1', (v) => `the coded picture is ${v + 1} macroblock rows tall${''}`)
  const frameMbsOnly = yield* u(1, 'frame_mbs_only_flag', (v) => (v ? 'every picture is a full frame (no interlaced field coding)' : 'field pictures are possible (interlaced)'))
  if (!frameMbsOnly) {
    yield* u(1, 'mb_adaptive_frame_field_flag', (v) => (v ? 'macroblocks may switch frame/field' : 'whole pictures are frame or field'))
  }
  const direct8x8Inference = yield* u(1, 'direct_8x8_inference_flag', (v) => (v ? 'direct-mode motion uses 8×8 blocks' : 'direct-mode motion uses the coarser inference'))
  let cropLeft = 0
  let cropRight = 0
  let cropTop = 0
  let cropBottom = 0
  const cropping = yield* u(1, 'frame_cropping_flag', (v) => (v ? 'the display crops the coded picture' : 'no cropping — coded size is the display size'))
  if (cropping) {
    cropLeft = yield* ue('frame_crop_left_offset', (v) => `crop ${v} crop-units off the left`)
    cropRight = yield* ue('frame_crop_right_offset', (v) => `crop ${v} crop-units off the right`)
    cropTop = yield* ue('frame_crop_top_offset', (v) => `crop ${v} crop-units off the top`)
    cropBottom = yield* ue('frame_crop_bottom_offset', (v) => `crop ${v} crop-units off the bottom`)
  }
  yield* u(1, 'vui_parameters_present_flag', (v) => (v ? 'a video usability info block follows (timing/aspect hints — not needed for decoding, not parsed)' : 'no video usability info block'))
  // (The VUI is the last structure; nothing after it is needed.)

  // The display size (H.264 §7.4.2.1.1): crop units depend on chroma.
  const chroma = chromaFormatIdc === 0 || chromaFormatIdc === 3 ? 1 : 2 // CropUnitX
  const cropUnitY = (2 - (frameMbsOnly ? 1 : 0)) * (chromaFormatIdc === 0 || chromaFormatIdc === 3 ? 1 : 2)
  const width = (picWidthInMbsMinus1 + 1) * 16 - (cropLeft + cropRight) * chroma
  const height = (2 - (frameMbsOnly ? 1 : 0)) * (picHeightInMapUnitsMinus1 + 1) * 16 - (cropTop + cropBottom) * cropUnitY
  yield {
    type: 'avc:field',
    category: 'avcHeader',
    bitStart: nal.byteEnd * 8,
    bitEnd: nal.byteEnd * 8,
    nal: 'sps',
    field: 'derived_size',
    value: `${width}×${height}`,
    meaning: `derived from the fields above`,
    description: `Derived: the display is ${width}×${height} pixels — the coded ${(picWidthInMbsMinus1 + 1) * 16}×${(2 - (frameMbsOnly ? 1 : 0)) * (picHeightInMapUnitsMinus1 + 1) * 16}, cropped by (${cropLeft + cropRight})×(${cropTop + cropBottom}) crop-units`,
  }
  return {
    profileIdc,
    constraintFlags,
    levelIdc,
    chromaFormatIdc,
    bitDepthLumaMinus8,
    bitDepthChromaMinus8,
    log2MaxFrameNumMinus4,
    log2MaxPicOrderCntLsbMinus4,
    picOrderCntType,
    maxNumRefFrames,
    picWidthInMbs: picWidthInMbsMinus1 + 1,
    picHeightInMapUnits: picHeightInMapUnitsMinus1 + 1,
    frameMbsOnly: frameMbsOnly === 1,
    direct8x8Inference: direct8x8Inference === 1,
    width,
    height,
    frameCropLeft: cropLeft,
    frameCropRight: cropRight,
    frameCropTop: cropTop,
    frameCropBottom: cropBottom,
    transform8x8Possible: FREXT_PROFILES.has(profileIdc),
  }
}

/** Parse a PPS NAL; yields the field steps. `frext` — whether the
 *  referenced SPS's profile carries the extended syntax (the caller
 *  parses the SPS first — THAT is what decides the PPS syntax, per
 *  the spec's "the profile in effect"). */
export function* parsePps(
  bytes: Uint8Array,
  nal: AvcNal,
  frext: boolean,
): Generator<DecodeStep, AvcPps> {
  const { rbsp, origin } = removeEmulationPrevention(nal, bytes)
  const reader = new ExpGolombReader(rbsp, 1, rbsp.length)
  const F = (read: AvcRead, field: string, value: number | string, meaning: string) =>
    fieldStep('pps', read, origin, field, value, meaning)
  const u = function* (n: number, field: string, meaning: (v: number) => string): Generator<DecodeStep, number> {
    const read = reader.readBits(n)
    yield F(read, field, read.value, meaning(read.value))
    return read.value
  }
  const ue = function* (field: string, meaning: (v: number) => string): Generator<DecodeStep, number> {
    const read = reader.readUe()
    yield F(read, field, read.value, meaning(read.value))
    return read.value
  }
  const se = function* (field: string, meaning: (v: number) => string): Generator<DecodeStep, number> {
    const read = reader.readSe()
    yield F(read, field, read.value, meaning(read.value))
    return read.value
  }

  const ppsId = yield* ue('pic_parameter_set_id', (v) => `this picture parameter set's id: ${v}`)
  const spsId = yield* ue('seq_parameter_set_id', (v) => `applies with sequence parameter set ${v}`)
  const entropyCodingMode = yield* u(1, 'entropy_coding_mode_flag', (v) => (v ? 'CABAC — the arithmetic coder (decoded by a later stage)' : 'CAVLC — the variable-length codes'))
  yield* u(1, 'bottom_field_pic_order_in_frame_present_flag', (v) => (v ? 'the bottom field carries its own picture order' : 'it does not'))
  const numSliceGroups = yield* ue('num_slice_groups_minus1', (v) => (v === 0 ? 'one slice group — the whole picture' : `${v + 1} slice groups (FMO — unsupported)`))
  if (numSliceGroups !== 0) throw new Error(`slice groups (FMO) are not supported (num_slice_groups_minus1 = ${numSliceGroups})`)
  const l0 = yield* ue('num_ref_idx_l0_default_active_minus1', (v) => `P slices reference ${v + 1} pictures by default`)
  const l1 = yield* ue('num_ref_idx_l1_default_active_minus1', (v) => `B slices reference ${v + 1} pictures by default`)
  const weightedPred = yield* u(1, 'weighted_pred_flag', (v) => (v ? 'explicit weighted prediction in P slices' : 'no explicit weighted prediction'))
  const weightedBipredIdc = yield* u(2, 'weighted_bipred_idc', (v) => ['default', 'explicit', 'implicit'][v] ?? v)
  const picInitQpMinus26 = yield* se('pic_init_qp_minus26', (v) => `the picture's base quantizer: ${v + 26} (26 ${v >= 0 ? '+' : '−'} ${Math.abs(v)})`)
  yield* se('pic_init_qs_minus26', (v) => `the SP/SI slices' base quantizer: ${v + 26}`)
  const chromaQpIndexOffset = yield* se('chroma_qp_index_offset', (v) => `chroma quantizers shift by ${v} from luma's`)
  const deblockingFilterControlPresent = yield* u(1, 'deblocking_filter_control_present_flag', (v) => (v ? 'each slice tunes the deblocking filter' : 'the filter uses its defaults'))
  const constrainedIntraPred = yield* u(1, 'constrained_intra_pred_flag', (v) => (v ? 'intra prediction only from intra neighbors' : 'prediction may read inter-coded neighbors'))
  yield* u(1, 'redundant_pic_cnt_present_flag', (v) => (v ? 'redundant pictures follow' : 'no redundant pictures'))
  // The extended (Frext) fields — present only when the referenced
  // SPS's profile says so.
  let transform8x8Mode = 0
  let secondChromaQpIndexOffset = chromaQpIndexOffset
  if (frext) {
    transform8x8Mode = yield* u(1, 'transform_8x8_mode_flag', (v) => (v ? 'luma may use 8×8 transforms (High profile)' : 'only 4×4 transforms'))
    const scaling = yield* u(1, 'pic_scaling_matrix_present_flag', (v) => (v ? 'custom scaling matrices follow' : 'the default matrices'))
    if (scaling) {
      for (let i = 0; i < 8; i++) {
        const present = yield* u(1, `pic_scaling_list_present_${i}`, (v) => (v ? `scaling list ${i} follows` : `list ${i}: defaults`))
        if (present) parseScalingList(reader, i < 6 ? 16 : 64)
      }
    }
    secondChromaQpIndexOffset = yield* se('second_chroma_qp_index_offset', (v) => `the Cb/Cr quantizers shift by ${v}`)
  }
  return {
    picParameterSetId: ppsId,
    seqParameterSetId: spsId,
    entropyCodingMode,
    bottomFieldPicOrderPresent: false,
    numRefIdxL0DefaultActive: l0 + 1,
    numRefIdxL1DefaultActive: l1 + 1,
    weightedPred: weightedPred === 1,
    weightedBipredIdc,
    picInitQpMinus26,
    chromaQpIndexOffset,
    deblockingFilterControlPresent: deblockingFilterControlPresent === 1,
    constrainedIntraPred: constrainedIntraPred === 1,
    transform8x8Mode: transform8x8Mode === 1,
    secondChromaQpIndexOffset,
  }
}
