/**
 * AV1 sequence header OBU (spec §5.5). This is metadata: containers
 * use it to learn dimensions/profile and the decoder uses it as its
 * sequence state. It is intentionally core-safe; the frame decoder
 * and entropy machinery live in the lazy AV1 chunk.
 */
import type { DecodeStep } from '../steps'
import { MsbBitReader } from '../msb-bit-reader'
import { AV1_OBU, walkAv1Obus } from './obu'

export interface Av1TimingInfo {
  numUnitsInDisplayTick: number
  timeScale: number
  equalPictureInterval: boolean
  numTicksPerPictureMinus1: number
}

export interface Av1DecoderModelInfo {
  bufferDelayLengthMinus1: number
  numUnitsInDecodingTick: number
  bufferRemovalTimeLengthMinus1: number
  framePresentationTimeLengthMinus1: number
}

export interface Av1ColorConfig {
  highBitDepth: boolean
  twelveBit: boolean
  bitDepth: number
  monoChrome: boolean
  numPlanes: number
  colorDescriptionPresent: boolean
  colorPrimaries: number
  transferCharacteristics: number
  matrixCoefficients: number
  colorRange: number
  subsamplingX: number
  subsamplingY: number
  chromaSamplePosition: number
  separateUvDeltaQ: boolean
}

export interface Av1SequenceHeader {
  seqProfile: number
  stillPicture: boolean
  reducedStillPictureHeader: boolean
  timingInfoPresent: boolean
  timingInfo: Av1TimingInfo | null
  decoderModelInfoPresent: boolean
  decoderModelInfo: Av1DecoderModelInfo | null
  initialDisplayDelayPresent: boolean
  operatingPointsCount: number
  operatingPointIdc: number[]
  seqLevelIdx: number[]
  seqTier: number[]
  decoderModelPresentForOp: boolean[]
  initialDisplayDelayPresentForOp: boolean[]
  initialDisplayDelayMinusOne: number[]
  frameWidthBits: number
  frameHeightBits: number
  maxFrameWidth: number
  maxFrameHeight: number
  frameIdNumbersPresent: boolean
  deltaFrameIdLengthMinus2: number
  additionalFrameIdLengthMinus1: number
  use128x128Superblock: boolean
  enableFilterIntra: boolean
  enableIntraEdgeFilter: boolean
  enableInterintraCompound: boolean
  enableMaskedCompound: boolean
  enableWarpedMotion: boolean
  enableDualFilter: boolean
  enableOrderHint: boolean
  enableJntComp: boolean
  enableRefFrameMvs: boolean
  seqForceScreenContentTools: number
  seqForceIntegerMv: number
  orderHintBits: number
  enableSuperres: boolean
  enableCdef: boolean
  enableRestoration: boolean
  color: Av1ColorConfig
  filmGrainParamsPresent: boolean
}

export interface Av1SequenceParse {
  header: Av1SequenceHeader
  steps: DecodeStep[]
}

const SELECT_SCREEN_CONTENT_TOOLS = 2
const SELECT_INTEGER_MV = 2
const CP_BT_709 = 1
const TC_SRGB = 13
const MC_IDENTITY = 0

/** AV1 uvlc(): leading zero bits, then a value of that width. */
function readUvlc(reader: MsbBitReader): number {
  let leadingZeros = 0
  while (reader.readBit() === 0) {
    leadingZeros++
    if (leadingZeros > 32) throw new Error('the AV1 uvlc code is unreasonably long')
  }
  if (leadingZeros === 0) return 0
  return 2 ** leadingZeros - 1 + reader.readBits(leadingZeros)
}

export function parseAv1SequenceHeader(
  bytes: Uint8Array,
  start: number,
  end: number,
): Av1SequenceParse {
  const reader = new MsbBitReader(bytes, start, end, 'AV1 sequence header')
  const steps: DecodeStep[] = []

  const add = (
    name: string,
    value: number | string,
    bitStart: number,
    bitEnd: number,
    description: string,
  ): void => {
    steps.push({
      type: 'av1:sequence',
      category: 'av1Header',
      bitStart,
      bitEnd,
      field: name,
      value: String(value),
      description,
    })
  }
  const read = (name: string, n: number, describe: (v: number) => string): number => {
    const from = reader.position
    const value = reader.readBits(n)
    add(name, value, from, reader.position, describe(value))
    return value
  }
  const flag = (name: string, describe: (v: number) => string): boolean =>
    read(name, 1, describe) === 1
  const derived = (name: string, value: number | string, description: string): void => {
    add(name, value, reader.position, reader.position, description)
  }

  const seqProfile = read('seq_profile', 3, (v) => `AV1 sequence profile ${v}`)
  const stillPicture = flag('still_picture', (v) => (v ? 'still picture' : 'not a still picture'))
  const reducedStillPictureHeader = flag('reduced_still_picture_header', (v) =>
    v ? 'reduced still-picture header (no inter syntax)' : 'full sequence header')

  let timingInfoPresent = false
  let timingInfo: Av1TimingInfo | null = null
  let decoderModelInfoPresent = false
  let decoderModelInfo: Av1DecoderModelInfo | null = null
  let initialDisplayDelayPresent = false
  let operatingPointsCount = 1
  const operatingPointIdc: number[] = []
  const seqLevelIdx: number[] = []
  const seqTier: number[] = []
  const decoderModelPresentForOp: boolean[] = []
  const initialDisplayDelayPresentForOp: boolean[] = []
  const initialDisplayDelayMinusOne: number[] = []

  if (reducedStillPictureHeader) {
    derived('seq_level_idx[0]', 0, 'reduced still-picture header implies level index 0')
    seqLevelIdx.push(0)
    seqTier.push(0)
    decoderModelPresentForOp.push(false)
    initialDisplayDelayPresentForOp.push(false)
  } else {
    timingInfoPresent = flag('timing_info_present_flag', (v) =>
      v ? 'timing info is present' : 'no timing info')
    if (timingInfoPresent) {
      const numUnitsInDisplayTick = read('timing_info.num_units_in_display_tick', 32, (v) =>
        `${v} display ticks per unit`)
      const timeScale = read('timing_info.time_scale', 32, (v) => `${v} time-scale units per second`)
      const equalPictureInterval = flag('timing_info.equal_picture_interval', (v) =>
        v ? 'equal picture interval' : 'variable picture interval')
      let numTicksPerPictureMinus1 = 0
      if (equalPictureInterval) {
        const from = reader.position
        numTicksPerPictureMinus1 = readUvlc(reader)
        add('timing_info.num_ticks_per_picture_minus_1', numTicksPerPictureMinus1, from, reader.position,
          `${numTicksPerPictureMinus1} ticks per picture minus one`)
      }
      timingInfo = {
        numUnitsInDisplayTick,
        timeScale,
        equalPictureInterval,
        numTicksPerPictureMinus1,
      }
      decoderModelInfoPresent = flag('decoder_model_info_present_flag', (v) =>
        v ? 'decoder model info is present' : 'no decoder model info')
      if (decoderModelInfoPresent) {
        decoderModelInfo = {
          bufferDelayLengthMinus1: read('decoder_model_info.buffer_delay_length_minus_1', 5, (v) =>
            `buffer delay length ${v + 1} bits`),
          numUnitsInDecodingTick: read('decoder_model_info.num_units_in_decoding_tick', 32, (v) =>
            `${v} decoding ticks per unit`),
          bufferRemovalTimeLengthMinus1: read('decoder_model_info.buffer_removal_time_length_minus_1', 5, (v) =>
            `buffer removal time length ${v + 1} bits`),
          framePresentationTimeLengthMinus1: read('decoder_model_info.frame_presentation_time_length_minus_1', 5, (v) =>
            `frame presentation time length ${v + 1} bits`),
        }
      }
    }
    initialDisplayDelayPresent = flag('initial_display_delay_present_flag', (v) =>
      v ? 'initial display delay is present' : 'no initial display delay')
    operatingPointsCount = read('operating_points_cnt_minus_1', 5, (v) =>
      `${v + 1} operating point${v === 0 ? '' : 's'}`) + 1
    for (let i = 0; i < operatingPointsCount; i++) {
      operatingPointIdc.push(read(`operating_point_idc[${i}]`, 12, (v) =>
        `operating point ${i} IDC 0x${v.toString(16).padStart(3, '0')}`))
      const level = read(`seq_level_idx[${i}]`, 5, (v) => `operating point ${i} level index ${v}`)
      seqLevelIdx.push(level)
      if (level > 7) {
        seqTier.push(read(`seq_tier[${i}]`, 1, (v) => `operating point ${i} tier ${v}`))
      } else {
        seqTier.push(0)
      }
      if (decoderModelInfoPresent) {
        const present = flag(`decoder_model_present_for_this_op[${i}]`, (v) =>
          v ? `decoder model present for operating point ${i}` : `no decoder model for operating point ${i}`)
        decoderModelPresentForOp.push(present)
        if (present) {
          const n = decoderModelInfo!.bufferDelayLengthMinus1 + 1
          read(`decoder_buffer_delay[${i}]`, n, (v) => `decoder buffer delay ${v}`)
          read(`encoder_buffer_delay[${i}]`, n, (v) => `encoder buffer delay ${v}`)
          flag(`low_delay_mode_flag[${i}]`, (v) => (v ? 'low-delay mode' : 'not low-delay mode'))
        }
      } else {
        decoderModelPresentForOp.push(false)
      }
      if (initialDisplayDelayPresent) {
        const present = flag(`initial_display_delay_present_for_this_op[${i}]`, (v) =>
          v ? `initial display delay present for operating point ${i}` : `no initial display delay for operating point ${i}`)
        initialDisplayDelayPresentForOp.push(present)
        if (present) {
          initialDisplayDelayMinusOne.push(read(`initial_display_delay_minus_1[${i}]`, 4, (v) =>
            `initial display delay minus one = ${v}`))
        }
      }
    }
  }

  const frameWidthBits = read('frame_width_bits_minus_1', 4, (v) =>
    `frame width is coded in ${v + 1} bits`) + 1
  const frameHeightBits = read('frame_height_bits_minus_1', 4, (v) =>
    `frame height is coded in ${v + 1} bits`) + 1
  const maxFrameWidth = read('max_frame_width_minus_1', frameWidthBits, (v) =>
    `maximum frame width ${v + 1}`) + 1
  const maxFrameHeight = read('max_frame_height_minus_1', frameHeightBits, (v) =>
    `maximum frame height ${v + 1}`) + 1

  let frameIdNumbersPresent = false
  let deltaFrameIdLengthMinus2 = 0
  let additionalFrameIdLengthMinus1 = 0
  if (!reducedStillPictureHeader) {
    frameIdNumbersPresent = flag('frame_id_numbers_present_flag', (v) =>
      v ? 'frame IDs are present' : 'no frame IDs')
    if (frameIdNumbersPresent) {
      deltaFrameIdLengthMinus2 = read('delta_frame_id_length_minus_2', 4, (v) =>
        `delta frame id length ${v + 2} bits`)
      additionalFrameIdLengthMinus1 = read('additional_frame_id_length_minus_1', 3, (v) =>
        `additional frame id length ${v + 1} bits`)
    }
  }

  const use128x128Superblock = flag('use_128x128_superblock', (v) =>
    v ? '128×128 superblocks' : '64×64 superblocks')
  const enableFilterIntra = flag('enable_filter_intra', (v) =>
    v ? 'filter intra enabled' : 'filter intra disabled')
  const enableIntraEdgeFilter = flag('enable_intra_edge_filter', (v) =>
    v ? 'intra edge filter enabled' : 'intra edge filter disabled')

  let enableInterintraCompound = false
  let enableMaskedCompound = false
  let enableWarpedMotion = false
  let enableDualFilter = false
  let enableOrderHint = false
  let enableJntComp = false
  let enableRefFrameMvs = false
  let seqForceScreenContentTools = SELECT_SCREEN_CONTENT_TOOLS
  let seqForceIntegerMv = SELECT_INTEGER_MV
  let orderHintBits = 0
  if (!reducedStillPictureHeader) {
    enableInterintraCompound = flag('enable_interintra_compound', (v) =>
      v ? 'inter-intra compound enabled' : 'inter-intra compound disabled')
    enableMaskedCompound = flag('enable_masked_compound', (v) =>
      v ? 'masked compound enabled' : 'masked compound disabled')
    enableWarpedMotion = flag('enable_warped_motion', (v) =>
      v ? 'warped motion enabled' : 'warped motion disabled')
    enableDualFilter = flag('enable_dual_filter', (v) =>
      v ? 'dual interpolation filter enabled' : 'dual interpolation filter disabled')
    enableOrderHint = flag('enable_order_hint', (v) =>
      v ? 'order hints enabled' : 'order hints disabled')
    if (enableOrderHint) {
      enableJntComp = flag('enable_jnt_comp', (v) =>
        v ? 'joint compound enabled' : 'joint compound disabled')
      enableRefFrameMvs = flag('enable_ref_frame_mvs', (v) =>
        v ? 'reference frame MVs enabled' : 'reference frame MVs disabled')
    }
    const chooseScreenContent = flag('seq_choose_screen_content_tools', (v) =>
      v ? 'screen-content tools selected by the encoder' : 'screen-content tool flag follows')
    seqForceScreenContentTools = chooseScreenContent
      ? SELECT_SCREEN_CONTENT_TOOLS
      : read('seq_force_screen_content_tools', 1, (v) => `force screen-content tools = ${v}`)
    if (seqForceScreenContentTools > 0) {
      const chooseIntegerMv = flag('seq_choose_integer_mv', (v) =>
        v ? 'integer MV selected by the encoder' : 'integer MV flag follows')
      seqForceIntegerMv = chooseIntegerMv
        ? SELECT_INTEGER_MV
        : read('seq_force_integer_mv', 1, (v) => `force integer MV = ${v}`)
    } else {
      seqForceIntegerMv = SELECT_INTEGER_MV
    }
    if (enableOrderHint) {
      orderHintBits = read('order_hint_bits_minus_1', 3, (v) =>
        `order hint is ${v + 1} bits`) + 1
    }
  }

  const enableSuperres = flag('enable_superres', (v) =>
    v ? 'super-resolution enabled' : 'super-resolution disabled')
  const enableCdef = flag('enable_cdef', (v) => (v ? 'CDEF enabled' : 'CDEF disabled'))
  const enableRestoration = flag('enable_restoration', (v) =>
    v ? 'loop restoration enabled' : 'loop restoration disabled')

  // ---- color_config() ----
  const highBitDepth = flag('color_config.high_bitdepth', (v) =>
    v ? 'high bit depth' : '8-bit color')
  let twelveBit = false
  let bitDepth: number
  if (seqProfile === 2 && highBitDepth) {
    twelveBit = flag('color_config.twelve_bit', (v) => (v ? '12-bit' : '10-bit'))
    bitDepth = twelveBit ? 12 : 10
  } else {
    bitDepth = highBitDepth ? 10 : 8
  }
  let monoChrome: boolean
  if (seqProfile === 1) {
    monoChrome = false
  } else {
    monoChrome = flag('color_config.mono_chrome', (v) => (v ? 'monochrome' : 'color'))
  }
  const numPlanes = monoChrome ? 1 : 3
  const colorDescriptionPresent = flag('color_config.color_description_present_flag', (v) =>
    v ? 'color description follows' : 'color description unspecified')
  let colorPrimaries = 2
  let transferCharacteristics = 2
  let matrixCoefficients = 2
  if (colorDescriptionPresent) {
    colorPrimaries = read('color_config.color_primaries', 8, (v) => `color primaries ${v}`)
    transferCharacteristics = read('color_config.transfer_characteristics', 8, (v) =>
      `transfer characteristics ${v}`)
    matrixCoefficients = read('color_config.matrix_coefficients', 8, (v) =>
      `matrix coefficients ${v}`)
  }
  let colorRange = 0
  let subsamplingX = 1
  let subsamplingY = 1
  let chromaSamplePosition = 0
  let separateUvDeltaQ = false
  if (monoChrome) {
    colorRange = read('color_config.color_range', 1, (v) => (v ? 'full range' : 'studio range'))
    subsamplingX = 1
    subsamplingY = 1
    chromaSamplePosition = 0
  } else if (
    colorPrimaries === CP_BT_709 &&
    transferCharacteristics === TC_SRGB &&
    matrixCoefficients === MC_IDENTITY
  ) {
    colorRange = 1
    subsamplingX = 0
    subsamplingY = 0
  } else {
    colorRange = read('color_config.color_range', 1, (v) => (v ? 'full range' : 'studio range'))
    if (seqProfile === 0) {
      subsamplingX = 1
      subsamplingY = 1
    } else if (seqProfile === 1) {
      subsamplingX = 0
      subsamplingY = 0
    } else if (bitDepth === 12) {
      subsamplingX = read('color_config.subsampling_x', 1, (v) => `chroma subsampling X = ${v}`)
      subsamplingY = subsamplingX
        ? read('color_config.subsampling_y', 1, (v) => `chroma subsampling Y = ${v}`)
        : 0
    } else {
      subsamplingX = 1
      subsamplingY = 0
    }
    if (subsamplingX && subsamplingY) {
      chromaSamplePosition = read('color_config.chroma_sample_position', 2, (v) =>
        `chroma sample position ${v}`)
    }
  }
  if (!monoChrome) {
    separateUvDeltaQ = flag('color_config.separate_uv_delta_q', (v) =>
      v ? 'separate UV delta Q' : 'shared UV delta Q')
  }

  const filmGrainParamsPresent = flag('film_grain_params_present', (v) =>
    v ? 'film grain parameters may be present' : 'no film grain parameters')

  return {
    header: {
      seqProfile,
      stillPicture,
      reducedStillPictureHeader,
      timingInfoPresent,
      timingInfo,
      decoderModelInfoPresent,
      decoderModelInfo,
      initialDisplayDelayPresent,
      operatingPointsCount,
      operatingPointIdc,
      seqLevelIdx,
      seqTier,
      decoderModelPresentForOp,
      initialDisplayDelayPresentForOp,
      initialDisplayDelayMinusOne,
      frameWidthBits,
      frameHeightBits,
      maxFrameWidth,
      maxFrameHeight,
      frameIdNumbersPresent,
      deltaFrameIdLengthMinus2,
      additionalFrameIdLengthMinus1,
      use128x128Superblock,
      enableFilterIntra,
      enableIntraEdgeFilter,
      enableInterintraCompound,
      enableMaskedCompound,
      enableWarpedMotion,
      enableDualFilter,
      enableOrderHint,
      enableJntComp,
      enableRefFrameMvs,
      seqForceScreenContentTools,
      seqForceIntegerMv,
      orderHintBits,
      enableSuperres,
      enableCdef,
      enableRestoration,
      color: {
        highBitDepth,
        twelveBit,
        bitDepth,
        monoChrome,
        numPlanes,
        colorDescriptionPresent,
        colorPrimaries,
        transferCharacteristics,
        matrixCoefficients,
        colorRange,
        subsamplingX,
        subsamplingY,
        chromaSamplePosition,
        separateUvDeltaQ,
      },
      filmGrainParamsPresent,
    },
    steps,
  }
}

/** Find and parse the first sequence-header OBU in a byte range. */
export function findAv1SequenceHeader(
  bytes: Uint8Array,
  start: number,
  end: number,
): Av1SequenceParse | null {
  for (const obu of walkAv1Obus(bytes, start, end)) {
    if (obu.type === AV1_OBU.SEQUENCE_HEADER) {
      return parseAv1SequenceHeader(bytes, obu.payloadStart, obu.payloadEnd)
    }
  }
  return null
}