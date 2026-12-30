/**
 * AV1 uncompressed frame header (spec §5.9). The header is literal
 * MSB-first bits (not arithmetic-coded) and ends at byte_alignment;
 * tile data follows in the same OBU_FRAME payload or in separate
 * OBU_TILE_GROUP payloads.
 *
 * The parser is complete for keyframes/intra-only frames and parses
 * the inter header syntax far enough to name unsupported features.
 * Reconstruction state is not consulted; frame_size_with_refs and
 * reference-dependent syntax are rejected by name until the inter
 * decoder lands.
 */
import type { DecodeStep } from '../steps'
import { MsbBitReader } from '../msb-bit-reader'
import type { Av1FrameKind } from './peek'
import type { Av1SequenceHeader } from './sequence-header'
import { defaultAv1FilmGrainParams, readAv1FilmGrainParams, type Av1FilmGrainParams, type Av1FilmGrainReference } from './film-grain-params'

export interface Av1TileInfo {
  tileCols: number
  tileRows: number
  tileColsLog2: number
  tileRowsLog2: number
  miColStarts: number[]
  miRowStarts: number[]
  contextUpdateTileId: number
  tileSizeBytes: number
}

export interface Av1QuantParams {
  baseQIdx: number
  deltaQYDc: number
  deltaQUDc: number
  deltaQUAc: number
  deltaQVDc: number
  deltaQVAc: number
  usingQmatrix: boolean
  qmY: number
  qmU: number
  qmV: number
}

export interface Av1SegmentationParams {
  enabled: boolean
  updateMap: boolean
  temporalUpdate: boolean
  updateData: boolean
  featureEnabled: boolean[][]
  featureData: number[][]
  segIdPreSkip: boolean
  lastActiveSegId: number
}

export interface Av1LoopFilterParams {
  level: number[]
  sharpness: number
  deltaEnabled: boolean
  deltaUpdate: boolean
  refDeltas: number[]
  modeDeltas: number[]
}

export interface Av1CdefParams {
  damping: number
  bits: number
  yPriStrength: number[]
  ySecStrength: number[]
  uvPriStrength: number[]
  uvSecStrength: number[]
}

export interface Av1RestorationParams {
  type: number[]
  usesLr: boolean
  usesChromaLr: boolean
  unitShift: number
  uvShift: number
  unitSize: number[]
}

export interface Av1FrameHeader {
  showExistingFrame: boolean
  frameToShowMapIdx: number
  frameType: Av1FrameKind
  showFrame: boolean
  showableFrame: boolean
  errorResilientMode: boolean
  disableCdfUpdate: boolean
  allowScreenContentTools: boolean
  forceIntegerMv: boolean
  currentFrameId: number
  frameSizeOverrideFlag: boolean
  orderHint: number
  primaryRefFrame: number
  refreshFrameFlags: number
  refOrderHint: number[]
  /** Slot index for each of the seven inter reference types. */
  refFrameIdx: number[]
  frameRefsShortSignaling: boolean
  allowHighPrecisionMv: boolean
  /** 0=8-tap, 1=smooth, 2=sharp, 3=bilinear, 4=switchable. */
  interpFilter: number
  isFilterSwitchable: boolean
  isMotionModeSwitchable: boolean
  useRefFrameMvs: boolean
  /** Coded (post-superres-downscale) luma width. */
  frameWidth: number
  frameHeight: number
  /** Width after the normative superres upscale (equal to frameWidth when
   *  superres is off). */
  upscaledWidth: number
  /** Superres denominator in 1/8 units; 8 means no scaling. */
  superresDenominator: number
  renderWidth: number
  renderHeight: number
  allowIntrabc: boolean
  disableFrameEndUpdateCdf: boolean
  tileInfo: Av1TileInfo
  quant: Av1QuantParams
  segmentation: Av1SegmentationParams
  deltaQPresent: boolean
  deltaQRes: number
  deltaLfPresent: boolean
  deltaLfRes: number
  deltaLfMulti: boolean
  codedLossless: boolean
  allLossless: boolean
  losslessSegments: boolean[]
  loopFilter: Av1LoopFilterParams
  cdef: Av1CdefParams
  restoration: Av1RestorationParams
  txMode: number
  referenceSelect: boolean
  skipModePresent: boolean
  /** Skip-mode availability and its reference pair, derived from the
   *  reference order hints before the skip_mode_present bit is read. */
  skipModeAllowed: boolean
  skipModeRef0: number
  skipModeRef1: number
  allowWarpedMotion: boolean
  reducedTxSet: boolean
  gmType: number[]
  gmParams: number[][]
  /** True when the frame header asks for film-grain synthesis. */
  filmGrainApply: boolean
  /** Full grain model for this frame (display only, never a reference). */
  filmGrain: Av1FilmGrainParams
  /** Bit position just past the uncompressed header (before alignment). */
  headerEndBit: number
  /** Byte-aligned header length from the frame payload start. */
  headerBytes: number
}

export interface Av1FrameHeaderParse {
  header: Av1FrameHeader
  steps: DecodeStep[]
}

const PRIMARY_REF_NONE = 7
const MAX_TILE_WIDTH = 4096
const MAX_TILE_AREA = 4096 * 2304
const MAX_TILE_COLS = 64
const MAX_TILE_ROWS = 64
const RESTORE_NONE = 0
const RESTORE_SWITCHABLE = 1
const RESTORE_WIENER = 2
const RESTORE_SGRPROJ = 3
const SEG_LVL_MAX = 8
const MAX_SEGMENTS = 8
const SEG_FEATURE_BITS = [8, 6, 6, 6, 6, 3, 0, 0]
const SEG_FEATURE_SIGNED = [1, 1, 1, 1, 1, 0, 0, 0]
const SEG_FEATURE_MAX = [255, 63, 63, 63, 63, 7, 0, 0]
const NUM_REF_FRAMES = 8
const REFS_PER_FRAME = 7
const TOTAL_REFS_PER_FRAME = 8

function relativeDist(seq: Av1SequenceHeader, a: number, b: number): number {
  if (!seq.enableOrderHint) return 0
  const bits = seq.orderHintBits
  const m = 1 << (bits - 1)
  const diff = a - b
  return (diff & (m - 1)) - (diff & m)
}

/** libaom's av1_set_frame_refs: short signaling names LAST and GOLDEN
 *  slots explicitly, then fills the remaining five reference types from
 *  the reference map in anti-chronological order. */
function deriveShortRefFrameIndices(
  seq: Av1SequenceHeader,
  orderHint: number,
  lstMapIdx: number,
  gldMapIdx: number,
  refs: NonNullable<Av1FrameHeaderOptions['refFrames']>,
): number[] {
  const curSort = 1 << (seq.orderHintBits - 1)
  const infos = Array.from({ length: 8 }, (_, mapIdx) => {
    const ref = refs[mapIdx]
    const sortIdx = !ref || ref.orderHint === undefined
      ? -1
      : curSort + relativeDist(seq, ref.orderHint, orderHint)
    return { mapIdx, sortIdx }
  })
  const lstSort = infos[lstMapIdx]?.sortIdx ?? -1
  const gldSort = infos[gldMapIdx]?.sortIdx ?? -1
  if (lstSort === -1 || lstSort >= curSort) {
    throw new Error('AV1 inter frame requests a look-ahead frame as LAST (named rejection: invalid reference)')
  }
  if (gldSort === -1 || gldSort >= curSort) {
    throw new Error('AV1 inter frame requests a look-ahead frame as GOLDEN (named rejection: invalid reference)')
  }
  infos.sort((a, b) => a.sortIdx - b.sortIdx || a.mapIdx - b.mapIdx)
  const remapped = new Array<number>(7).fill(0)
  const flag = new Array<boolean>(7).fill(false)
  let fwdStart = 0
  let fwdEnd = 7
  for (let i = 0; i < 8; i++) {
    if (infos[i]!.sortIdx === -1) {
      fwdStart++
      continue
    }
    if (infos[i]!.sortIdx >= curSort) {
      fwdEnd = i - 1
      break
    }
  }
  let bwdStart = fwdEnd + 1
  let bwdEnd = 7
  const setRef = (refType: number, info: { mapIdx: number }): void => {
    remapped[refType - 1] = info.mapIdx
    flag[refType - 1] = true
  }
  if (bwdStart <= bwdEnd) setRef(7, infos[bwdEnd--]!) // ALTREF
  if (bwdStart <= bwdEnd) setRef(5, infos[bwdStart++]!) // BWDREF
  if (bwdStart <= bwdEnd) setRef(6, infos[bwdStart]!) // ALTREF2
  for (let i = fwdStart; i <= fwdEnd; i++) {
    if (infos[i]!.mapIdx === lstMapIdx) setRef(1, infos[i]!) // LAST
    if (infos[i]!.mapIdx === gldMapIdx) setRef(4, infos[i]!) // GOLDEN
  }
  const order = [2, 3, 5, 6, 7] // LAST2, LAST3, BWDREF, ALTREF2, ALTREF
  let refIdx = 0
  for (; refIdx < order.length; refIdx++) {
    const refType = order[refIdx]!
    if (flag[refType - 1]) continue
    while (fwdStart <= fwdEnd &&
      (infos[fwdEnd]!.mapIdx === lstMapIdx || infos[fwdEnd]!.mapIdx === gldMapIdx)) {
      fwdEnd--
    }
    if (fwdStart > fwdEnd) break
    setRef(refType, infos[fwdEnd--]!)
  }
  for (; refIdx < order.length; refIdx++) {
    const refType = order[refIdx]!
    if (flag[refType - 1]) continue
    setRef(refType, infos[fwdStart]!)
  }
  return remapped
}

/** libaom's av1_setup_skip_mode_allowed: skip mode names the nearest
 *  forward/backward pair (or the two nearest forward references). */
function deriveSkipMode(
  seq: Av1SequenceHeader,
  orderHint: number,
  referenceSelect: boolean,
  frameIsIntra: boolean,
  refFrameIdx: number[],
  refs: NonNullable<Av1FrameHeaderOptions['refFrames']>,
): { allowed: boolean; ref0: number; ref1: number } {
  if (!seq.enableOrderHint || frameIsIntra || !referenceSelect) {
    return { allowed: false, ref0: -1, ref1: -1 }
  }
  let forwardHint = -1
  let backwardHint = 0x7fffffff
  let forwardIdx = -1
  let backwardIdx = -1
  const hints = refFrameIdx.map((slot) => refs[slot]?.orderHint)
  for (let i = 0; i < 7; i++) {
    const refHint = hints[i]
    if (refHint === undefined) continue
    const dist = relativeDist(seq, refHint, orderHint)
    if (dist < 0) {
      if (forwardHint === -1 || relativeDist(seq, refHint, forwardHint) > 0) {
        forwardHint = refHint
        forwardIdx = i
      }
    } else if (dist > 0) {
      if (backwardHint === 0x7fffffff || relativeDist(seq, refHint, backwardHint) < 0) {
        backwardHint = refHint
        backwardIdx = i
      }
    }
  }
  if (forwardIdx >= 0 && backwardIdx >= 0) {
    return {
      allowed: true,
      ref0: Math.min(forwardIdx, backwardIdx),
      ref1: Math.max(forwardIdx, backwardIdx),
    }
  }
  if (forwardIdx >= 0) {
    let secondHint = -1
    let secondIdx = -1
    for (let i = 0; i < 7; i++) {
      const refHint = hints[i]
      if (refHint === undefined) continue
      if (relativeDist(seq, refHint, forwardHint) < 0 &&
        (secondHint === -1 || relativeDist(seq, refHint, secondHint) > 0)) {
        secondHint = refHint
        secondIdx = i
      }
    }
    if (secondIdx >= 0) {
      return {
        allowed: true,
        ref0: Math.min(forwardIdx, secondIdx),
        ref1: Math.max(forwardIdx, secondIdx),
      }
    }
  }
  return { allowed: false, ref0: -1, ref1: -1 }
}

const floorLog2 = (n: number): number => Math.floor(Math.log2(n))
const tileLog2 = (blkSize: number, target: number): number => {
  let k = 0
  while ((blkSize << k) < target) k++
  return k
}

function readNs(reader: MsbBitReader, n: number): number {
  const w = floorLog2(n) + 1
  const m = (1 << w) - n
  const v = reader.readBits(w - 1)
  if (v < m) return v
  return (v << 1) - m + reader.readBit()
}

function readSu(reader: MsbBitReader, n: number): number {
  const value = reader.readBits(n)
  const sign = 1 << (n - 1)
  return value >= sign ? value - 2 * sign : value
}

function readTileInfo(
  reader: MsbBitReader,
  seq: Av1SequenceHeader,
  frameWidth: number,
  frameHeight: number,
  add: (name: string, value: number | string, from: number, to: number, description: string) => void,
): Av1TileInfo {
  const miCols = 2 * ((frameWidth + 7) >> 3)
  const miRows = 2 * ((frameHeight + 7) >> 3)
  const sbCols = seq.use128x128Superblock ? (miCols + 31) >> 5 : (miCols + 15) >> 4
  const sbRows = seq.use128x128Superblock ? (miRows + 31) >> 5 : (miRows + 15) >> 4
  const sbShift = seq.use128x128Superblock ? 5 : 4
  const sbSize = sbShift + 2
  const maxTileWidthSb = MAX_TILE_WIDTH >> sbSize
  const maxTileAreaSb = MAX_TILE_AREA >> (2 * sbSize)
  const minLog2TileCols = tileLog2(maxTileWidthSb, sbCols)
  const maxLog2TileCols = tileLog2(1, Math.min(sbCols, MAX_TILE_COLS))
  const maxLog2TileRows = tileLog2(1, Math.min(sbRows, MAX_TILE_ROWS))
  const minLog2Tiles = Math.max(
    minLog2TileCols,
    tileLog2(maxTileAreaSb, sbRows * sbCols),
  )

  let from = reader.position
  const uniform = reader.readBit() === 1
  add('uniform_tile_spacing_flag', uniform ? 1 : 0, from, reader.position,
    uniform ? 'uniform tile spacing' : 'non-uniform tile spacing')
  const miColStarts: number[] = []
  const miRowStarts: number[] = []
  let tileColsLog2: number
  let tileRowsLog2: number
  let tileCols: number
  let tileRows: number
  if (uniform) {
    tileColsLog2 = minLog2TileCols
    while (tileColsLog2 < maxLog2TileCols) {
      from = reader.position
      const increment = reader.readBit() === 1
      add('increment_tile_cols_log2', increment ? 1 : 0, from, reader.position,
        increment ? `tile columns log2 increases to ${tileColsLog2 + 1}` : 'tile columns log2 stops')
      if (!increment) break
      tileColsLog2++
    }
    const tileWidthSb = (sbCols + (1 << tileColsLog2) - 1) >> tileColsLog2
    let i = 0
    for (let startSb = 0; startSb < sbCols; startSb += tileWidthSb) {
      miColStarts[i++] = startSb << sbShift
    }
    miColStarts[i] = miCols
    tileCols = i

    const minLog2TileRows = Math.max(minLog2Tiles - tileColsLog2, 0)
    tileRowsLog2 = minLog2TileRows
    while (tileRowsLog2 < maxLog2TileRows) {
      from = reader.position
      const increment = reader.readBit() === 1
      add('increment_tile_rows_log2', increment ? 1 : 0, from, reader.position,
        increment ? `tile rows log2 increases to ${tileRowsLog2 + 1}` : 'tile rows log2 stops')
      if (!increment) break
      tileRowsLog2++
    }
    const tileHeightSb = (sbRows + (1 << tileRowsLog2) - 1) >> tileRowsLog2
    i = 0
    for (let startSb = 0; startSb < sbRows; startSb += tileHeightSb) {
      miRowStarts[i++] = startSb << sbShift
    }
    miRowStarts[i] = miRows
    tileRows = i
  } else {
    let widestTileSb = 0
    let startSb = 0
    let i = 0
    for (; startSb < sbCols; i++) {
      miColStarts[i] = startSb << sbShift
      const maxWidth = Math.min(sbCols - startSb, maxTileWidthSb)
      from = reader.position
      const widthMinus1 = readNs(reader, maxWidth)
      add('width_in_sbs_minus_1', widthMinus1, from, reader.position,
        `tile column ${i} width ${widthMinus1 + 1} superblocks`)
      const sizeSb = widthMinus1 + 1
      widestTileSb = Math.max(sizeSb, widestTileSb)
      startSb += sizeSb
    }
    miColStarts[i] = miCols
    tileCols = i
    tileColsLog2 = tileLog2(1, tileCols)

    let maxTileAreaSb2 = minLog2Tiles > 0 ? (sbRows * sbCols) >> (minLog2Tiles + 1) : sbRows * sbCols
    const maxTileHeightSb = Math.max(Math.floor(maxTileAreaSb2 / widestTileSb), 1)
    startSb = 0
    i = 0
    for (; startSb < sbRows; i++) {
      miRowStarts[i] = startSb << sbShift
      const maxHeight = Math.min(sbRows - startSb, maxTileHeightSb)
      from = reader.position
      const heightMinus1 = readNs(reader, maxHeight)
      add('height_in_sbs_minus_1', heightMinus1, from, reader.position,
        `tile row ${i} height ${heightMinus1 + 1} superblocks`)
      startSb += heightMinus1 + 1
    }
    miRowStarts[i] = miRows
    tileRows = i
    tileRowsLog2 = tileLog2(1, tileRows)
  }

  let contextUpdateTileId = 0
  let tileSizeBytes = 4
  if (tileColsLog2 > 0 || tileRowsLog2 > 0) {
    from = reader.position
    contextUpdateTileId = reader.readBits(tileRowsLog2 + tileColsLog2)
    add('context_update_tile_id', contextUpdateTileId, from, reader.position,
      `context update tile ${contextUpdateTileId}`)
    from = reader.position
    tileSizeBytes = reader.readBits(2) + 1
    add('tile_size_bytes_minus_1', tileSizeBytes - 1, from, reader.position,
      `tile sizes use ${tileSizeBytes} bytes`)
  }

  return {
    tileCols,
    tileRows,
    tileColsLog2,
    tileRowsLog2,
    miColStarts,
    miRowStarts,
    contextUpdateTileId,
    tileSizeBytes,
  }
}

function readDeltaQ(reader: MsbBitReader, add: (name: string, value: number | string, from: number, to: number, description: string) => void, name: string): number {
  let from = reader.position
  const coded = reader.readBit() === 1
  add(`${name}.delta_coded`, coded ? 1 : 0, from, reader.position,
    coded ? `${name} delta is coded` : `${name} delta is zero`)
  if (!coded) return 0
  from = reader.position
  const value = readSu(reader, 7)
  add(name, value, from, reader.position, `${name} delta ${value}`)
  return value
}

function readQuantizationParams(
  reader: MsbBitReader,
  seq: Av1SequenceHeader,
  add: (name: string, value: number | string, from: number, to: number, description: string) => void,
): Av1QuantParams {
  let from = reader.position
  const baseQIdx = reader.readBits(8)
  add('base_q_idx', baseQIdx, from, reader.position, `base quantizer index ${baseQIdx}`)
  const deltaQYDc = readDeltaQ(reader, add, 'delta_q_y_dc')
  let deltaQUDc = 0
  let deltaQUAc = 0
  let deltaQVDc = 0
  let deltaQVAc = 0
  let diffUvDelta = false
  if (seq.color.numPlanes > 1) {
    if (seq.color.separateUvDeltaQ) {
      from = reader.position
      diffUvDelta = reader.readBit() === 1
      add('diff_uv_delta', diffUvDelta ? 1 : 0, from, reader.position,
        diffUvDelta ? 'separate U/V delta quantizers' : 'shared U/V delta quantizers')
    }
    deltaQUDc = readDeltaQ(reader, add, 'delta_q_u_dc')
    deltaQUAc = readDeltaQ(reader, add, 'delta_q_u_ac')
    if (diffUvDelta) {
      deltaQVDc = readDeltaQ(reader, add, 'delta_q_v_dc')
      deltaQVAc = readDeltaQ(reader, add, 'delta_q_v_ac')
    } else {
      deltaQVDc = deltaQUDc
      deltaQVAc = deltaQUAc
    }
  }
  from = reader.position
  const usingQmatrix = reader.readBit() === 1
  add('using_qmatrix', usingQmatrix ? 1 : 0, from, reader.position,
    usingQmatrix ? 'quantization matrices enabled' : 'no quantization matrices')
  let qmY = 0
  let qmU = 0
  let qmV = 0
  if (usingQmatrix) {
    from = reader.position
    qmY = reader.readBits(4)
    add('qm_y', qmY, from, reader.position, `luma quantization matrix level ${qmY}`)
    from = reader.position
    qmU = reader.readBits(4)
    add('qm_u', qmU, from, reader.position, `U quantization matrix level ${qmU}`)
    if (seq.color.separateUvDeltaQ) {
      from = reader.position
      qmV = reader.readBits(4)
      add('qm_v', qmV, from, reader.position, `V quantization matrix level ${qmV}`)
    } else {
      qmV = qmU
    }
  }
  return { baseQIdx, deltaQYDc, deltaQUDc, deltaQUAc, deltaQVDc, deltaQVAc, usingQmatrix, qmY, qmU, qmV }
}

function readSegmentationParams(
  reader: MsbBitReader,
  primaryRefFrame: number,
  add: (name: string, value: number | string, from: number, to: number, description: string) => void,
  previous: Av1SegmentationParams | null | undefined,
): Av1SegmentationParams {
  let from = reader.position
  const enabled = reader.readBit() === 1
  add('segmentation_enabled', enabled ? 1 : 0, from, reader.position,
    enabled ? 'segmentation enabled' : 'segmentation disabled')
  const featureEnabled: boolean[][] = Array.from({ length: MAX_SEGMENTS }, () => Array(SEG_LVL_MAX).fill(false))
  const featureData: number[][] = Array.from({ length: MAX_SEGMENTS }, () => Array(SEG_LVL_MAX).fill(0))
  let updateMap = false
  let temporalUpdate = false
  let updateData = false
  if (enabled) {
    if (primaryRefFrame === PRIMARY_REF_NONE) {
      updateMap = true
      temporalUpdate = false
      updateData = true
    } else {
      from = reader.position
      updateMap = reader.readBit() === 1
      add('segmentation_update_map', updateMap ? 1 : 0, from, reader.position,
        updateMap ? 'segment map is updated' : 'segment map is copied')
      if (updateMap) {
        from = reader.position
        temporalUpdate = reader.readBit() === 1
        add('segmentation_temporal_update', temporalUpdate ? 1 : 0, from, reader.position,
          temporalUpdate ? 'temporal segment prediction' : 'no temporal segment prediction')
      }
      from = reader.position
      updateData = reader.readBit() === 1
      add('segmentation_update_data', updateData ? 1 : 0, from, reader.position,
        updateData ? 'segment feature data follows' : 'segment feature data is copied')
    }
    if (updateData) {
      for (let i = 0; i < MAX_SEGMENTS; i++) {
        for (let j = 0; j < SEG_LVL_MAX; j++) {
          from = reader.position
          const on = reader.readBit() === 1
          add(`feature_enabled[${i}][${j}]`, on ? 1 : 0, from, reader.position,
            `segment ${i} feature ${j} ${on ? 'enabled' : 'disabled'}`)
          featureEnabled[i]![j] = on
          if (on) {
            const bits = SEG_FEATURE_BITS[j]!
            const limit = SEG_FEATURE_MAX[j]!
            if (SEG_FEATURE_SIGNED[j]) {
              from = reader.position
              const value = readSu(reader, bits + 1)
              featureData[i]![j] = Math.max(-limit, Math.min(limit, value))
              add(`feature_value[${i}][${j}]`, featureData[i]![j]!, from, reader.position,
                `segment ${i} feature ${j} = ${featureData[i]![j]}`)
            } else {
              from = reader.position
              const value = reader.readBits(bits)
              featureData[i]![j] = Math.min(limit, value)
              add(`feature_value[${i}][${j}]`, featureData[i]![j]!, from, reader.position,
                `segment ${i} feature ${j} = ${featureData[i]![j]}`)
            }
          }
        }
      }
    } else if (previous) {
      // libaom's segfeatures_copy(&cm->seg, &cm->prev_frame->seg).
      for (let i = 0; i < MAX_SEGMENTS; i++) {
        for (let j = 0; j < SEG_LVL_MAX; j++) {
          featureEnabled[i]![j] = previous.featureEnabled[i]?.[j] ?? false
          featureData[i]![j] = previous.featureData[i]?.[j] ?? 0
        }
      }
    }
  }
  let segIdPreSkip = false
  let lastActiveSegId = 0
  for (let i = 0; i < MAX_SEGMENTS; i++) {
    for (let j = 0; j < SEG_LVL_MAX; j++) {
      if (featureEnabled[i]![j]) {
        lastActiveSegId = i
        if (j >= 5) segIdPreSkip = true
      }
    }
  }
  return { enabled, updateMap, temporalUpdate, updateData, featureEnabled, featureData, segIdPreSkip, lastActiveSegId }
}

function readLoopFilterParams(
  reader: MsbBitReader,
  seq: Av1SequenceHeader,
  codedLossless: boolean,
  allowIntrabc: boolean,
  add: (name: string, value: number | string, from: number, to: number, description: string) => void,
): Av1LoopFilterParams {
  const level = [0, 0, 0, 0]
  let sharpness = 0
  let deltaEnabled = false
  let deltaUpdate = false
  const refDeltas = [1, 0, 0, 0, -1, 0, -1, -1]
  const modeDeltas = [0, 0]
  if (codedLossless || allowIntrabc) {
    return { level, sharpness, deltaEnabled, deltaUpdate, refDeltas, modeDeltas }
  }
  let from = reader.position
  level[0] = reader.readBits(6)
  add('loop_filter_level[0]', level[0]!, from, reader.position, `luma vertical filter level ${level[0]}`)
  from = reader.position
  level[1] = reader.readBits(6)
  add('loop_filter_level[1]', level[1]!, from, reader.position, `luma horizontal filter level ${level[1]}`)
  if (seq.color.numPlanes > 1 && (level[0] !== 0 || level[1] !== 0)) {
    from = reader.position
    level[2] = reader.readBits(6)
    add('loop_filter_level[2]', level[2]!, from, reader.position, `U filter level ${level[2]}`)
    from = reader.position
    level[3] = reader.readBits(6)
    add('loop_filter_level[3]', level[3]!, from, reader.position, `V filter level ${level[3]}`)
  }
  from = reader.position
  sharpness = reader.readBits(3)
  add('loop_filter_sharpness', sharpness, from, reader.position, `loop filter sharpness ${sharpness}`)
  from = reader.position
  deltaEnabled = reader.readBit() === 1
  add('loop_filter_delta_enabled', deltaEnabled ? 1 : 0, from, reader.position,
    deltaEnabled ? 'loop filter deltas enabled' : 'loop filter deltas disabled')
  if (deltaEnabled) {
    from = reader.position
    deltaUpdate = reader.readBit() === 1
    add('loop_filter_delta_update', deltaUpdate ? 1 : 0, from, reader.position,
      deltaUpdate ? 'loop filter deltas updated' : 'loop filter deltas unchanged')
    if (deltaUpdate) {
      for (let i = 0; i < TOTAL_REFS_PER_FRAME; i++) {
        from = reader.position
        const update = reader.readBit() === 1
        add(`update_ref_delta[${i}]`, update ? 1 : 0, from, reader.position,
          update ? `reference delta ${i} updated` : `reference delta ${i} unchanged`)
        if (update) {
          from = reader.position
          const value = readSu(reader, 7)
          refDeltas[i] = value
          add(`loop_filter_ref_deltas[${i}]`, value, from, reader.position,
            `reference delta ${i} = ${value}`)
        }
      }
      for (let i = 0; i < 2; i++) {
        from = reader.position
        const update = reader.readBit() === 1
        add(`update_mode_delta[${i}]`, update ? 1 : 0, from, reader.position,
          update ? `mode delta ${i} updated` : `mode delta ${i} unchanged`)
        if (update) {
          from = reader.position
          const value = readSu(reader, 7)
          modeDeltas[i] = value
          add(`loop_filter_mode_deltas[${i}]`, value, from, reader.position,
            `mode delta ${i} = ${value}`)
        }
      }
    }
  }
  return { level, sharpness, deltaEnabled, deltaUpdate, refDeltas, modeDeltas }
}

function readCdefParams(
  reader: MsbBitReader,
  seq: Av1SequenceHeader,
  codedLossless: boolean,
  allowIntrabc: boolean,
  add: (name: string, value: number | string, from: number, to: number, description: string) => void,
): Av1CdefParams {
  const yPriStrength = [0]
  const ySecStrength = [0]
  const uvPriStrength = [0]
  const uvSecStrength = [0]
  if (codedLossless || allowIntrabc || !seq.enableCdef) {
    return { damping: 3, bits: 0, yPriStrength, ySecStrength, uvPriStrength, uvSecStrength }
  }
  let from = reader.position
  const damping = reader.readBits(2) + 3
  add('cdef_damping_minus_3', damping - 3, from, reader.position, `CDEF damping ${damping}`)
  from = reader.position
  const bits = reader.readBits(2)
  add('cdef_bits', bits, from, reader.position, `${1 << bits} CDEF strength entries`)
  const count = 1 << bits
  yPriStrength.length = count
  ySecStrength.length = count
  uvPriStrength.length = count
  uvSecStrength.length = count
  for (let i = 0; i < count; i++) {
    from = reader.position
    yPriStrength[i] = reader.readBits(4)
    add(`cdef_y_pri_strength[${i}]`, yPriStrength[i]!, from, reader.position,
      `CDEF Y primary strength ${yPriStrength[i]}`)
    from = reader.position
    let sec = reader.readBits(2)
    if (sec === 3) sec++
    ySecStrength[i] = sec
    add(`cdef_y_sec_strength[${i}]`, sec, from, reader.position,
      `CDEF Y secondary strength ${sec}`)
    if (seq.color.numPlanes > 1) {
      from = reader.position
      uvPriStrength[i] = reader.readBits(4)
      add(`cdef_uv_pri_strength[${i}]`, uvPriStrength[i]!, from, reader.position,
        `CDEF UV primary strength ${uvPriStrength[i]}`)
      from = reader.position
      sec = reader.readBits(2)
      if (sec === 3) sec++
      uvSecStrength[i] = sec
      add(`cdef_uv_sec_strength[${i}]`, sec, from, reader.position,
        `CDEF UV secondary strength ${sec}`)
    }
  }
  return { damping, bits, yPriStrength, ySecStrength, uvPriStrength, uvSecStrength }
}

function readRestorationParams(
  reader: MsbBitReader,
  seq: Av1SequenceHeader,
  allLossless: boolean,
  allowIntrabc: boolean,
  add: (name: string, value: number | string, from: number, to: number, description: string) => void,
): Av1RestorationParams {
  const type = [RESTORE_NONE, RESTORE_NONE, RESTORE_NONE]
  let usesLr = false
  let usesChromaLr = false
  let unitShift = 0
  let uvShift = 0
  const unitSize = [0, 0, 0]
  if (allLossless || allowIntrabc || !seq.enableRestoration) {
    return { type, usesLr, usesChromaLr, unitShift, uvShift, unitSize }
  }
  const remap = [RESTORE_NONE, RESTORE_SWITCHABLE, RESTORE_WIENER, RESTORE_SGRPROJ]
  for (let i = 0; i < seq.color.numPlanes; i++) {
    let from = reader.position
    const lrType = reader.readBits(2)
    type[i] = remap[lrType]!
    add(`lr_type[${i}]`, lrType, from, reader.position,
      `plane ${i} restoration type ${type[i]}`)
    if (type[i] !== RESTORE_NONE) {
      usesLr = true
      if (i > 0) usesChromaLr = true
    }
  }
  if (usesLr) {
    let from = reader.position
    if (seq.use128x128Superblock) {
      unitShift = reader.readBit() + 1
      add('lr_unit_shift', unitShift - 1, from, reader.position,
        `loop restoration unit shift ${unitShift}`)
    } else {
      unitShift = reader.readBit()
      add('lr_unit_shift', unitShift, from, reader.position,
        `loop restoration unit shift ${unitShift}`)
      if (unitShift) {
        from = reader.position
        const extra = reader.readBit()
        unitShift += extra
        add('lr_unit_extra_shift', extra, from, reader.position,
          `loop restoration extra shift ${extra}`)
      }
    }
    unitSize[0] = 256 >> (2 - unitShift)
    if (seq.color.subsamplingX && seq.color.subsamplingY && usesChromaLr) {
      from = reader.position
      uvShift = reader.readBit()
      add('lr_uv_shift', uvShift, from, reader.position,
        `chroma restoration shift ${uvShift}`)
    } else {
      uvShift = 0
    }
    unitSize[1] = unitSize[0]! >> uvShift
    unitSize[2] = unitSize[0]! >> uvShift
  }
  return { type, usesLr, usesChromaLr, unitShift, uvShift, unitSize }
}

function readPrimitiveQUniform(reader: MsbBitReader, n: number): number {
  if (n <= 1) return 0
  const l = Math.floor(Math.log2(n)) + 1
  const m = (1 << l) - n
  const v = reader.readBits(l - 1)
  return v < m ? v : (v << 1) - m + reader.readBit()
}

function readPrimitiveSubexpfin(reader: MsbBitReader, n: number, k: number): number {
  let i = 0
  let mk = 0
  for (;;) {
    const b = i ? k + i - 1 : k
    const a = 1 << b
    if (n <= mk + 3 * a) return readPrimitiveQUniform(reader, n - mk) + mk
    if (reader.readBit() === 0) return reader.readBits(b) + mk
    i++
    mk += a
  }
}

function invRecenterNonneg(r: number, v: number): number {
  if (v > (r << 1)) return v
  if ((v & 1) === 0) return (v >> 1) + r
  return r - ((v + 1) >> 1)
}

function invRecenterFiniteNonneg(n: number, r: number, v: number): number {
  if ((r << 1) <= n) return invRecenterNonneg(r, v)
  return n - 1 - invRecenterNonneg(n - 1 - r, v)
}

function readSignedPrimitiveRefSubexpfin(
  reader: MsbBitReader,
  n: number,
  k: number,
  ref: number,
): number {
  // libaom's signed wrapper maps the signed range onto a finite
  // non-negative range, recenters, then shifts back.
  ref += n - 1
  const scaledN = (n << 1) - 1
  const v = readPrimitiveSubexpfin(reader, scaledN, k)
  return invRecenterFiniteNonneg(scaledN, ref, v) - (n - 1)
}

function readGlobalParam(
  reader: MsbBitReader,
  type: number,
  idx: number,
  allowHighPrecisionMv: boolean,
  prevGm: number[],
): number {
  if (idx < 2) {
    if (type === 1) {
      // TRANSLATION: the translation-only precision/range rules.
      const absBits = 9 - (allowHighPrecisionMv ? 0 : 1)
      const decFactor = 8192 * (allowHighPrecisionMv ? 1 : 2)
      const precDiff = 13 + (allowHighPrecisionMv ? 0 : 1)
      const ref = prevGm[idx]! >> precDiff
      return readSignedPrimitiveRefSubexpfin(
        reader, (1 << absBits) + 1, 3, ref,
      ) * decFactor
    }
    // ROTZOOM/AFFINE translation components use the general precision.
    const ref = prevGm[idx]! >> 10
    return readSignedPrimitiveRefSubexpfin(reader, (1 << 12) + 1, 3, ref) * 1024
  }
  const ref = (prevGm[idx]! >> 1) - (idx === 2 || idx === 5 ? 1 << 15 : 0)
  const round = idx === 2 || idx === 5 ? 1 << 16 : 0
  return readSignedPrimitiveRefSubexpfin(reader, (1 << 12) + 1, 3, ref) * 2 + round
}

function readGlobalMotionParams(
  reader: MsbBitReader,
  frameIsIntra: boolean,
  allowHighPrecisionMv: boolean,
  prevGmParams: number[][],
  add: (name: string, value: number | string, from: number, to: number, description: string) => void,
): { gmType: number[]; gmParams: number[][] } {
  const gmType = Array(8).fill(0)
  const gmParams: number[][] = Array.from({ length: 8 }, () => [0, 0, 1 << 16, 0, 0, 1 << 16])
  if (frameIsIntra) return { gmType, gmParams }
  for (let ref = 1; ref <= 7; ref++) {
    let from = reader.position
    const isGlobal = reader.readBit() === 1
    let type = 0
    if (isGlobal) {
      from = reader.position
      const isRotZoom = reader.readBit() === 1
      if (isRotZoom) {
        type = 2
      } else {
        from = reader.position
        const isTranslation = reader.readBit() === 1
        type = isTranslation ? 1 : 3
      }
    }
    gmType[ref] = type
    add(`gm_type[${ref}]`, type, from, reader.position, `reference ${ref} global-motion type ${type}`)
    if (type >= 2) {
      gmParams[ref]![2] = readGlobalParam(reader, type, 2, allowHighPrecisionMv, prevGmParams[ref]!)
      gmParams[ref]![3] = readGlobalParam(reader, type, 3, allowHighPrecisionMv, prevGmParams[ref]!)
      if (type === 3) {
        gmParams[ref]![4] = readGlobalParam(reader, type, 4, allowHighPrecisionMv, prevGmParams[ref]!)
        gmParams[ref]![5] = readGlobalParam(reader, type, 5, allowHighPrecisionMv, prevGmParams[ref]!)
      } else {
        gmParams[ref]![4] = -gmParams[ref]![3]!
        gmParams[ref]![5] = gmParams[ref]![2]!
      }
    }
    if (type >= 1) {
      gmParams[ref]![0] = readGlobalParam(reader, type, 0, allowHighPrecisionMv, prevGmParams[ref]!)
      gmParams[ref]![1] = readGlobalParam(reader, type, 1, allowHighPrecisionMv, prevGmParams[ref]!)
    }
  }
  return { gmType, gmParams }
}

export interface Av1FrameHeaderOptions {
  /** Reference state for frame_size_with_refs, short-signaled reference
   *  indices and skip-mode derivation (inter only). */
  refFrames?: ({
    width: number
    height: number
    renderWidth: number
    renderHeight: number
    orderHint?: number
  } & Av1FilmGrainReference)[]
  /** Previous global-motion params for inter global motion. */
  prevGmParams?: number[][]
  /** The previous decoded frame's segmentation state. When the current
   *  header says segmentation_update_data = 0, libaom copies these
   *  features (and derives seg_id_pre_skip / last_active_segid from the
   *  copied set) rather than reading a new feature matrix. */
  previousSegmentation?: Av1SegmentationParams | null
}

const SUPERRES_SCALE_BITS = 3
const SUPERRES_SCALE_DENOMINATOR_MIN = 9

/** libaom's setup_superres: read use_superres and, when present, the
 *  denominator, then reduce only the coded width. The upscaled width is
 *  the pre-reduction frame width. */
function readSuperres(
  reader: MsbBitReader,
  seq: Av1SequenceHeader,
  upscaledWidth: number,
  add: (name: string, value: number | string, from: number, to: number, description: string) => void,
): { frameWidth: number; denominator: number } {
  if (!seq.enableSuperres) return { frameWidth: upscaledWidth, denominator: 8 }
  const useSuperres = flagWith(reader, add, 'use_superres', 'super-resolution applied')
  if (!useSuperres) return { frameWidth: upscaledWidth, denominator: 8 }
  const from = reader.position
  const denominator = reader.readBits(SUPERRES_SCALE_BITS) + SUPERRES_SCALE_DENOMINATOR_MIN
  add('superres_denominator', denominator, from, reader.position,
    `super-resolution denominator ${denominator}/8`)
  const minDim = Math.min(16, upscaledWidth)
  const scaled = Math.max(
    minDim,
    Math.floor((upscaledWidth * 8 + Math.floor(denominator / 2)) / denominator),
  )
  return { frameWidth: scaled, denominator }
}

function flagWith(
  reader: MsbBitReader,
  add: (name: string, value: number | string, from: number, to: number, description: string) => void,
  name: string,
  description: string,
): boolean {
  const from = reader.position
  const value = reader.readBit() === 1
  add(name, value ? 1 : 0, from, reader.position, description)
  return value
}

export function parseAv1FrameHeader(
  bytes: Uint8Array,
  start: number,
  end: number,
  seq: Av1SequenceHeader,
  options: Av1FrameHeaderOptions = {},
): Av1FrameHeaderParse {
  const reader = new MsbBitReader(bytes, start, end, 'AV1 frame header')
  const steps: DecodeStep[] = []
  const add = (
    name: string,
    value: number | string,
    bitStart: number,
    bitEnd: number,
    description: string,
  ): void => {
    steps.push({
      type: 'av1:frame-header',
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

  const startBit = reader.position
  let showExistingFrame = false
  let frameToShowMapIdx = 0
  let frameType: Av1FrameKind = 'key'
  let showFrame = true
  let showableFrame = false
  let errorResilientMode = false
  let refreshFrameFlags = 0
  const refOrderHint: number[] = []
  let currentFrameId = 0
  let frameSizeOverrideFlag = false
  let orderHint = 0
  let primaryRefFrame = PRIMARY_REF_NONE
  let allowHighPrecisionMv = false
  let allowIntrabc = false
  let disableFrameEndUpdateCdf = false
  let refFrameIdx: number[] = []
  let frameRefsShortSignaling = false
  let interpFilter = 0
  let isFilterSwitchable = false
  let isMotionModeSwitchable = false
  let useRefFrameMvs = false
  let frameWidth = seq.maxFrameWidth
  let frameHeight = seq.maxFrameHeight
  let upscaledWidth = frameWidth
  let superresDenominator = 8
  let renderWidth = frameWidth
  let renderHeight = frameHeight
  let allowWarpedMotion = false
  let referenceSelect = false
  let skipModePresent = false
  let txMode = 1
  let reducedTxSet = false
  let filmGrainApply = false
  let filmGrain: Av1FilmGrainParams = defaultAv1FilmGrainParams()

  if (seq.reducedStillPictureHeader) {
    showExistingFrame = false
    frameType = 'key'
    showFrame = true
    showableFrame = false
    errorResilientMode = true
  } else {
    showExistingFrame = flag('show_existing_frame', (v) =>
      v ? 'show an existing reference frame' : 'a coded frame follows')
    if (showExistingFrame) {
      frameToShowMapIdx = read('frame_to_show_map_idx', 3, (v) => `show reference slot ${v}`)
      if (seq.decoderModelInfoPresent && !seq.timingInfo?.equalPictureInterval) {
        const n = seq.decoderModelInfo!.framePresentationTimeLengthMinus1 + 1
        read('frame_presentation_time', n, (v) => `frame presentation time ${v}`)
      }
      if (seq.frameIdNumbersPresent) {
        const idLen = seq.additionalFrameIdLengthMinus1 + seq.deltaFrameIdLengthMinus2 + 3
        read('display_frame_id', idLen, (v) => `display frame id ${v}`)
      }
      refreshFrameFlags = 0
      const header: Av1FrameHeader = {
        showExistingFrame,
        frameToShowMapIdx,
        frameType: 'key',
        showFrame: true,
        showableFrame: true,
        errorResilientMode: false,
        disableCdfUpdate: false,
        allowScreenContentTools: false,
        forceIntegerMv: false,
        currentFrameId: 0,
        frameSizeOverrideFlag: false,
        orderHint: 0,
        primaryRefFrame: PRIMARY_REF_NONE,
        refreshFrameFlags,
        refOrderHint,
        refFrameIdx,
        frameRefsShortSignaling,
        allowHighPrecisionMv,
        interpFilter,
        isFilterSwitchable,
        isMotionModeSwitchable,
        useRefFrameMvs,
        frameWidth: seq.maxFrameWidth,
        frameHeight: seq.maxFrameHeight,
        upscaledWidth: seq.maxFrameWidth,
        superresDenominator: 8,
        renderWidth: seq.maxFrameWidth,
        renderHeight: seq.maxFrameHeight,
        allowIntrabc: false,
        disableFrameEndUpdateCdf: true,
        tileInfo: {
          tileCols: 1, tileRows: 1, tileColsLog2: 0, tileRowsLog2: 0,
          miColStarts: [0, 2 * ((seq.maxFrameWidth + 7) >> 3)],
          miRowStarts: [0, 2 * ((seq.maxFrameHeight + 7) >> 3)],
          contextUpdateTileId: 0, tileSizeBytes: 4,
        },
        quant: { baseQIdx: 0, deltaQYDc: 0, deltaQUDc: 0, deltaQUAc: 0, deltaQVDc: 0, deltaQVAc: 0, usingQmatrix: false, qmY: 0, qmU: 0, qmV: 0 },
        segmentation: { enabled: false, updateMap: false, temporalUpdate: false, updateData: false, featureEnabled: [], featureData: [], segIdPreSkip: false, lastActiveSegId: 0 },
        deltaQPresent: false,
        deltaQRes: 0,
        deltaLfPresent: false,
        deltaLfRes: 0,
        deltaLfMulti: false,
        codedLossless: false,
        allLossless: false,
        losslessSegments: [],
        loopFilter: { level: [0, 0, 0, 0], sharpness: 0, deltaEnabled: false, deltaUpdate: false, refDeltas: [1, 0, 0, 0, -1, 0, -1, -1], modeDeltas: [0, 0] },
        cdef: { damping: 3, bits: 0, yPriStrength: [0], ySecStrength: [0], uvPriStrength: [0], uvSecStrength: [0] },
        restoration: { type: [0, 0, 0], usesLr: false, usesChromaLr: false, unitShift: 0, uvShift: 0, unitSize: [0, 0, 0] },
        txMode: 1,
        referenceSelect: false,
        skipModePresent: false,
        skipModeAllowed: false,
        skipModeRef0: -1,
        skipModeRef1: -1,
        allowWarpedMotion: false,
        reducedTxSet: false,
        gmType: Array(8).fill(0),
        gmParams: Array.from({ length: 8 }, () => [0, 0, 1 << 16, 0, 0, 1 << 16]),
        filmGrainApply: false,
        filmGrain: defaultAv1FilmGrainParams(),
        headerEndBit: reader.position,
        headerBytes: Math.ceil((reader.position - startBit) / 8),
      }
      return { header, steps }
    }
    frameType = (['key', 'inter', 'intra-only', 'switch'] as const)[read('frame_type', 2, (v) =>
      `frame type ${['KEY_FRAME', 'INTER_FRAME', 'INTRA_ONLY_FRAME', 'SWITCH_FRAME'][v]}`)]!
    showFrame = flag('show_frame', (v) => (v ? 'show this frame' : 'do not show this frame'))
    if (showFrame && seq.decoderModelInfoPresent && !seq.timingInfo?.equalPictureInterval) {
      const n = seq.decoderModelInfo!.framePresentationTimeLengthMinus1 + 1
      read('frame_presentation_time', n, (v) => `frame presentation time ${v}`)
    }
    if (showFrame) {
      showableFrame = frameType !== 'key'
    } else {
      showableFrame = flag('showable_frame', (v) => (v ? 'frame may be shown later' : 'frame is never shown'))
    }
    errorResilientMode =
      frameType === 'switch' || (frameType === 'key' && showFrame)
        ? true
        : flag('error_resilient_mode', (v) => (v ? 'error-resilient mode' : 'normal error resilience'))
  }

  const frameIsIntra = frameType === 'key' || frameType === 'intra-only'
  if (frameType === 'key' && showFrame) {
    // RefValid/RefOrderHint reset (no bits).
  }

  const disableCdfUpdate = flag('disable_cdf_update', (v) =>
    v ? 'CDF updates disabled for this frame' : 'CDF updates enabled')
  let allowScreenContentTools: boolean
  if (seq.seqForceScreenContentTools === 2) {
    allowScreenContentTools = flag('allow_screen_content_tools', (v) =>
      v ? 'screen-content tools allowed' : 'screen-content tools disabled')
  } else {
    allowScreenContentTools = seq.seqForceScreenContentTools !== 0
  }
  let forceIntegerMv: boolean
  if (allowScreenContentTools) {
    forceIntegerMv = seq.seqForceIntegerMv === 2
      ? flag('force_integer_mv', (v) => (v ? 'integer motion vectors' : 'fractional motion vectors allowed'))
      : seq.seqForceIntegerMv !== 0
  } else {
    forceIntegerMv = false
  }
  if (frameIsIntra) forceIntegerMv = true

  if (seq.frameIdNumbersPresent) {
    const idLen = seq.additionalFrameIdLengthMinus1 + seq.deltaFrameIdLengthMinus2 + 3
    currentFrameId = read('current_frame_id', idLen, (v) => `current frame id ${v}`)
    // mark_ref_frames has no bits.
  }

  if (frameType === 'switch') {
    frameSizeOverrideFlag = true
  } else if (seq.reducedStillPictureHeader) {
    frameSizeOverrideFlag = false
  } else {
    frameSizeOverrideFlag = flag('frame_size_override_flag', (v) =>
      v ? 'frame size may differ from the sequence maximum' : 'frame size is the sequence maximum')
  }
  if (seq.orderHintBits > 0) {
    orderHint = read('order_hint', seq.orderHintBits, (v) => `order hint ${v}`)
  }
  if (!frameIsIntra && !errorResilientMode) {
    primaryRefFrame = read('primary_ref_frame', 3, (v) => `primary reference frame ${v}`)
  }
  if (seq.decoderModelInfoPresent) {
    const bufferRemovalPresent = flag('buffer_removal_time_present_flag', (v) =>
      v ? 'buffer removal times follow' : 'no buffer removal times')
    if (bufferRemovalPresent) {
      for (let op = 0; op <= seq.operatingPointsCount - 1; op++) {
        if (!seq.decoderModelPresentForOp[op]) continue
        const opIdc = seq.operatingPointIdc[op]!
        const inTemporal = (opIdc >> 0) & 1
        const inSpatial = (opIdc >> 8) & 1
        if (opIdc === 0 || (inTemporal && inSpatial)) {
          const n = seq.decoderModelInfo!.bufferRemovalTimeLengthMinus1 + 1
          read(`buffer_removal_time[${op}]`, n, (v) => `operating point ${op} buffer removal time ${v}`)
        }
      }
    }
  }

  if (frameType === 'switch' || (frameType === 'key' && showFrame)) {
    refreshFrameFlags = (1 << NUM_REF_FRAMES) - 1
  } else {
    refreshFrameFlags = read('refresh_frame_flags', 8, (v) => `refresh reference slots 0x${v.toString(16).padStart(2, '0')}`)
  }
  if (!frameIsIntra || refreshFrameFlags !== (1 << NUM_REF_FRAMES) - 1) {
    if (errorResilientMode && seq.enableOrderHint) {
      for (let i = 0; i < NUM_REF_FRAMES; i++) {
        refOrderHint.push(read(`ref_order_hint[${i}]`, seq.orderHintBits, (v) => `reference ${i} order hint ${v}`))
      }
    }
  }

  if (!frameIsIntra) {
    if (seq.enableOrderHint) {
      frameRefsShortSignaling = flag('frame_refs_short_signaling', (v) =>
        v ? 'reference indices are derived from last/gold' : 'reference indices are explicit')
      if (frameRefsShortSignaling) {
        const lastIdx = read('last_frame_idx', 3, (v) => `last reference index ${v}`)
        const goldIdx = read('gold_frame_idx', 3, (v) => `gold reference index ${v}`)
        if (!options.refFrames) {
          throw new Error('AV1 short-signaled references need decoder reference state (named rejection)')
        }
        refFrameIdx = deriveShortRefFrameIndices(seq, orderHint, lastIdx, goldIdx, options.refFrames)
        add('derived_ref_frame_idx', refFrameIdx.join(','), reader.position, reader.position,
          `derived reference slots ${refFrameIdx.join(', ')}`)
      }
    }
    for (let i = 0; i < REFS_PER_FRAME; i++) {
      if (!frameRefsShortSignaling) {
        refFrameIdx.push(read(`ref_frame_idx[${i}]`, 3, (v) => `reference ${i} uses slot ${v}`))
      }
      if (seq.frameIdNumbersPresent) {
        const n = seq.deltaFrameIdLengthMinus2 + 2
        read(`delta_frame_id_minus_1[${i}]`, n, (v) => `reference ${i} delta frame id ${v + 1}`)
      }
    }
    if (frameSizeOverrideFlag && !errorResilientMode) {
      // frame_size_with_refs: read found_ref bits; the referenced
      // dimensions come from the state, which the decoder supplies.
      let foundRef = false
      for (let i = 0; i < REFS_PER_FRAME; i++) {
        const found = flag(`found_ref[${i}]`, (v) =>
          v ? `frame size inherited from reference ${i}` : `reference ${i} size not used`)
        if (found) {
          const ref = options.refFrames?.[refFrameIdx[i]!]
          if (!ref) throw new Error('AV1 frame size references an unavailable reference frame')
          upscaledWidth = ref.width
          frameHeight = ref.height
          {
            const superres = readSuperres(reader, seq, upscaledWidth, add)
            frameWidth = superres.frameWidth
            superresDenominator = superres.denominator
          }
          renderWidth = ref.renderWidth
          renderHeight = ref.renderHeight
          foundRef = true
          break
        }
      }
      if (!foundRef) {
        frameWidth = read('frame_width_minus_1', seq.frameWidthBits, (v) => `frame width ${v + 1}`) + 1
        frameHeight = read('frame_height_minus_1', seq.frameHeightBits, (v) => `frame height ${v + 1}`) + 1
        upscaledWidth = frameWidth
        {
          const superres = readSuperres(reader, seq, upscaledWidth, add)
          frameWidth = superres.frameWidth
          superresDenominator = superres.denominator
        }
        const renderDifferent = flag('render_and_frame_size_different', (v) =>
          v ? 'render size differs from frame size' : 'render size equals frame size')
        if (renderDifferent) {
          renderWidth = read('render_width_minus_1', 16, (v) => `render width ${v + 1}`) + 1
          renderHeight = read('render_height_minus_1', 16, (v) => `render height ${v + 1}`) + 1
        } else {
          renderWidth = upscaledWidth
          renderHeight = frameHeight
        }
      }
    } else {
      frameWidth = frameSizeOverrideFlag
        ? read('frame_width_minus_1', seq.frameWidthBits, (v) => `frame width ${v + 1}`) + 1
        : seq.maxFrameWidth
      frameHeight = frameSizeOverrideFlag
        ? read('frame_height_minus_1', seq.frameHeightBits, (v) => `frame height ${v + 1}`) + 1
        : seq.maxFrameHeight
      upscaledWidth = frameWidth
      {
        const superres = readSuperres(reader, seq, upscaledWidth, add)
        frameWidth = superres.frameWidth
        superresDenominator = superres.denominator
      }
      const renderDifferent = flag('render_and_frame_size_different', (v) =>
        v ? 'render size differs from frame size' : 'render size equals frame size')
      if (renderDifferent) {
        renderWidth = read('render_width_minus_1', 16, (v) => `render width ${v + 1}`) + 1
        renderHeight = read('render_height_minus_1', 16, (v) => `render height ${v + 1}`) + 1
      } else {
        renderWidth = upscaledWidth
        renderHeight = frameHeight
      }
    }
    allowHighPrecisionMv = forceIntegerMv
      ? false
      : flag('allow_high_precision_mv', (v) => (v ? 'high-precision motion vectors' : 'normal motion-vector precision'))
    isFilterSwitchable = flag('is_filter_switchable', (v) =>
      v ? 'switchable interpolation filter' : 'fixed interpolation filter')
    if (isFilterSwitchable) {
      interpFilter = 4
    } else {
      interpFilter = read('interpolation_filter', 2, (v) => `interpolation filter ${v}`)
    }
    isMotionModeSwitchable = flag('is_motion_mode_switchable', (v) =>
      v ? 'motion mode is switchable' : 'motion mode is fixed')
    if (!errorResilientMode && seq.enableRefFrameMvs) {
      useRefFrameMvs = flag('use_ref_frame_mvs', (v) =>
        v ? 'reference-frame motion vectors enabled' : 'reference-frame motion vectors disabled')
    }
  } else {
    frameWidth = frameSizeOverrideFlag
      ? read('frame_width_minus_1', seq.frameWidthBits, (v) => `frame width ${v + 1}`) + 1
      : seq.maxFrameWidth
    frameHeight = frameSizeOverrideFlag
      ? read('frame_height_minus_1', seq.frameHeightBits, (v) => `frame height ${v + 1}`) + 1
      : seq.maxFrameHeight
    upscaledWidth = frameWidth
    {
      const superres = readSuperres(reader, seq, upscaledWidth, add)
      frameWidth = superres.frameWidth
      superresDenominator = superres.denominator
    }
    const renderDifferent = flag('render_and_frame_size_different', (v) =>
      v ? 'render size differs from frame size' : 'render size equals frame size')
    if (renderDifferent) {
      renderWidth = read('render_width_minus_1', 16, (v) => `render width ${v + 1}`) + 1
      renderHeight = read('render_height_minus_1', 16, (v) => `render height ${v + 1}`) + 1
    } else {
      renderWidth = upscaledWidth
      renderHeight = frameHeight
    }
    if (allowScreenContentTools && upscaledWidth === frameWidth) {
      allowIntrabc = flag('allow_intrabc', (v) => (v ? 'intra block copy allowed' : 'intra block copy disabled'))
    }
  }

  if (seq.reducedStillPictureHeader || disableCdfUpdate) {
    disableFrameEndUpdateCdf = true
  } else {
    disableFrameEndUpdateCdf = flag('disable_frame_end_update_cdf', (v) =>
      v ? 'frame-end CDF update disabled' : 'frame-end CDF update enabled')
  }

  // CDF initialization/loading is state, not bits.
  const tileInfo = readTileInfo(reader, seq, frameWidth, frameHeight, add)
  const quant = readQuantizationParams(reader, seq, add)
  const segmentation = readSegmentationParams(reader, primaryRefFrame, add, options.previousSegmentation)

  let deltaQPresent = false
  let deltaQRes = 0
  if (quant.baseQIdx > 0) {
    deltaQPresent = flag('delta_q_present', (v) => (v ? 'per-block quantizer deltas present' : 'no per-block quantizer deltas'))
  }
  if (deltaQPresent) {
    deltaQRes = 1 << read('delta_q_res', 2, (v) => `quantizer delta resolution ${1 << v}`)
  }
  let deltaLfPresent = false
  let deltaLfRes = 0
  let deltaLfMulti = false
  if (deltaQPresent) {
    if (!allowIntrabc) {
      deltaLfPresent = flag('delta_lf_present', (v) => (v ? 'per-block loop-filter deltas present' : 'no loop-filter deltas'))
    }
    if (deltaLfPresent) {
      deltaLfRes = 1 << read('delta_lf_res', 2, (v) => `loop-filter delta resolution ${1 << v}`)
      deltaLfMulti = flag('delta_lf_multi', (v) => (v ? 'per-plane loop-filter deltas' : 'shared loop-filter delta'))
    }
  }

  const losslessSegments = Array(MAX_SEGMENTS).fill(false)
  for (let i = 0; i < MAX_SEGMENTS; i++) {
    // libaom's av1_get_qindex: the segment ALT_Q feature shifts the
    // base index and clamps to [0, 255].
    const altQ = segmentation.featureEnabled[i]?.[0]
      ? segmentation.featureData[i]?.[0] ?? 0
      : 0
    const qindex = Math.max(0, Math.min(255, quant.baseQIdx + altQ))
    losslessSegments[i] =
      qindex === 0 &&
      quant.deltaQYDc === 0 &&
      quant.deltaQUAc === 0 &&
      quant.deltaQUDc === 0 &&
      quant.deltaQVAc === 0 &&
      quant.deltaQVDc === 0
  }
  const codedLossless = losslessSegments.every(Boolean)
  const allLossless = codedLossless && frameWidth === upscaledWidth

  const loopFilter = readLoopFilterParams(reader, seq, codedLossless, allowIntrabc, add)
  const cdef = readCdefParams(reader, seq, codedLossless, allowIntrabc, add)
  const restoration = readRestorationParams(reader, seq, allLossless, allowIntrabc, add)

  if (codedLossless) {
    txMode = 0 // TX_MODE_ONLY_4X4
  } else {
    txMode = flag('tx_mode_select', (v) => (v ? 'TX_MODE_SELECT' : 'TX_MODE_LARGEST'))
      ? 2
      : 1
  }
  if (frameIsIntra) {
    referenceSelect = false
  } else {
    referenceSelect = flag('reference_select', (v) => (v ? 'compound references selectable' : 'single references only'))
  }
  const skipMode = deriveSkipMode(
    seq,
    orderHint,
    referenceSelect,
    frameIsIntra,
    refFrameIdx,
    options.refFrames ?? [],
  )
  const skipModeAllowed = skipMode.allowed
  const skipModeRef0 = skipMode.ref0
  const skipModeRef1 = skipMode.ref1
  if (!frameIsIntra && skipModeAllowed) {
    skipModePresent = flag('skip_mode_present', (v) => (v ? 'skip mode present' : 'no skip mode'))
  } else {
    // The bit is present only when skip mode is allowed for this frame.
    skipModePresent = false
  }
  if (frameIsIntra || errorResilientMode || !seq.enableWarpedMotion) {
    allowWarpedMotion = false
  } else {
    allowWarpedMotion = flag('allow_warped_motion', (v) => (v ? 'warped motion allowed' : 'warped motion disabled'))
  }
  reducedTxSet = flag('reduced_tx_set', (v) => (v ? 'reduced transform set' : 'full transform set'))
  const { gmType, gmParams } = readGlobalMotionParams(
    reader,
    frameIsIntra,
    allowHighPrecisionMv,
    options.prevGmParams ?? Array.from({ length: 8 }, () => [0, 0, 1 << 16, 0, 0, 1 << 16]),
    add,
  )

  filmGrain = readAv1FilmGrainParams(
    reader, seq, frameType, showFrame, showableFrame, refFrameIdx,
    options.refFrames ?? [], add,
  )
  filmGrainApply = filmGrain.applyGrain

  const headerEndBit = reader.position
  const headerBytes = Math.ceil((headerEndBit - startBit) / 8)

  return {
    header: {
      showExistingFrame,
      frameToShowMapIdx,
      frameType,
      showFrame,
      showableFrame,
      errorResilientMode,
      disableCdfUpdate,
      allowScreenContentTools,
      forceIntegerMv,
      currentFrameId,
      frameSizeOverrideFlag,
      orderHint,
      primaryRefFrame,
      refreshFrameFlags,
      refOrderHint,
      refFrameIdx,
      frameRefsShortSignaling,
      allowHighPrecisionMv,
      interpFilter,
      isFilterSwitchable,
      isMotionModeSwitchable,
      useRefFrameMvs,
      frameWidth,
      frameHeight,
      upscaledWidth,
      superresDenominator,
      renderWidth,
      renderHeight,
      allowIntrabc,
      disableFrameEndUpdateCdf,
      tileInfo,
      quant,
      segmentation,
      deltaQPresent,
      deltaQRes,
      deltaLfPresent,
      deltaLfRes,
      deltaLfMulti,
      codedLossless,
      allLossless,
      losslessSegments,
      loopFilter,
      cdef,
      restoration,
      txMode,
      referenceSelect,
      skipModePresent,
      skipModeAllowed,
      skipModeRef0,
      skipModeRef1,
      allowWarpedMotion,
      reducedTxSet,
      gmType,
      gmParams,
      filmGrainApply,
      filmGrain,
      headerEndBit,
      headerBytes,
    },
    steps,
  }
}