/**
 * AV1 tile walk and reconstruction (decoder chunk).
 *
 * Scope: profile 0 (8-bit 4:2:0) and profile 1 (8-bit 4:4:4). The decoder
 * implements the full
 * intra mode set, inter prediction (compound/inter-intra/global/warped
 * motion), the post-filter pipeline and temporal-unit display events;
 * unsupported variants are named rejections, never silent fallbacks.
 * The arithmetic syntax and reconstruction follow libaom, and aomdec's
 * I420 output is the oracle.
 */
import type { Av1TokenStep, DecodeStep } from '../steps'
import { MsbBitReader } from '../msb-bit-reader'
import { av1InverseTransformAdd, av1InverseWht4x4Add } from './inverse-transform'
import { markAv1Decoded, predictAv1FilterIntra, predictAv1Intra, type Av1Plane } from './intra-predict'
import { Av1ArithmeticDecoder, av1SymbolProbability } from './entropy'
import { Av1TraceComplete, av1ReadSymbol, cloneAv1FrameCdf, makeAv1FrameCdf, resetAv1FrameCdfCounters, type Av1FrameCdf, type Av1NmvState, type Av1SymbolTrace, type Cdf } from './decoder-cdf'
import { av1SymbolFieldId } from './field-names'
import {
  findCompoundMvRefs,
  findSingleRefMvRefs,
  hasTopRight,
  lowerMvPrecision,
  readDrlIndex,
  readInterMode,
  type MotionFieldContext,
  type Mv,
} from './mv-refs'
import { predictInterPlane, predictInterPlaneCompoundAccum } from './inter-predict'
import { av1ScaleFactorsFor, av1SuperresUpscaleFrame, av1SuperresUpscaleFrameVisible, type Av1ScaleFactors } from './superres'
import { findWarpProjection, findWarpSamples, predictWarpPlane, predictWarpPlaneCompoundAccum, selectWarpSamples, warpModelFromGlobalParams, type Av1WarpModel, type WarpSampleSet } from './warp'
import { av1DiffWeightedMask, av1MaskForPlane, av1WedgeMask } from './compound-mask'
import { av1InterIntraMasks } from './interintra-tables'
import { av1QMatrixDequant } from './quant-matrix'
import { applyAv1FilmGrain } from './film-grain'
import type { Av1FilmGrainParams } from './film-grain-params'
import { applyAv1LoopFilter } from './loop-filter'
import { applyAv1Cdef } from './cdef'
import {
  applyAv1Restoration,
  makeRestorationRefs,
  readRestorationUnit,
  LR_TYPE_NONE,
  type RestorationRefs,
  type RestorationUnitInfo,
} from './restoration'
import { createAv1DecoderState, type Av1DecoderState, type Av1ReferenceFrame } from './reference'
import { buildMotionField, buildReferenceMvField, referenceFrameSides, referenceOrderHints } from './motion-field'
import { parseAv1FrameHeader, type Av1FrameHeader } from './frame-header'
import type { Av1SequenceHeader } from './sequence-header'
import type { Av1FrameKind } from './peek'
import {
  av1BsizeToMaxDepthTable,
  av1BsizeToTxSizeDepthTable,
  av1EobGroupStart,
  av1EobOffsetBits,
  av1ExtTxInv,
  av1ExtTxSetIndex,
  av1ExtTxSetLookup,
  av1ExtTxUsed,
  av1IntraModeToTxType,
  av1NumExtTxSet,
  av1KTxbCtxDcSignContexts,
  av1KTxbCtxSigns,
  av1KTxbCtxSkipContexts,
  av1MaxTxsizeLookup,
  av1MaxTxsizeRectLookup,
  av1MiSizeHigh,
  av1MiSizeHighLog2,
  av1MiSizeWide,
  av1MiSizeWideLog2,
  av1ObmcMask1,
  av1ObmcMask2,
  av1ObmcMask4,
  av1ObmcMask8,
  av1ObmcMask16,
  av1ObmcMask32,
  av1ObmcMask64,
  av1NumPelsLog2Lookup,
  av1PaletteColorIndexContextLookup,
  av1NzMapCtxOffset16x16,
  av1NzMapCtxOffset16x32,
  av1NzMapCtxOffset16x4,
  av1NzMapCtxOffset32x16,
  av1NzMapCtxOffset32x32,
  av1NzMapCtxOffset32x64,
  av1NzMapCtxOffset32x8,
  av1NzMapCtxOffset4x16,
  av1NzMapCtxOffset4x4,
  av1NzMapCtxOffset4x8,
  av1NzMapCtxOffset64x32,
  av1NzMapCtxOffset8x16,
  av1NzMapCtxOffset8x8,
  av1NzMapCtxOffset8x32,
  av1SizeGroupLookup,
  av1SsSizeLookup,
  av1SubsizeLookup,
  av1SubTxSizeMap,
  av1ScanOrders,
  av1TxSizeHigh,
  av1TxSizeHighLog2,
  av1TxSizeHighUnit,
  av1TxSizeWide,
  av1TxSizeWideUnit,
  av1TxModeToBiggestTxSize,
  av1TxsizeLog2Minus4,
  av1TxsizeSqrMap,
  av1TxsizeToBsize,
  av1TxsizeSqrUpMap,
  av1TxTypeToClass,
} from './tables'

const BLOCK_4X4 = 0
const BLOCK_8X8 = 3
const BLOCK_64X64 = 12
const BLOCK_128X128 = 15
const PARTITION_NONE = 0
const PARTITION_HORZ = 1
const PARTITION_VERT = 2
const PARTITION_SPLIT = 3
const PARTITION_HORZ_A = 4
const PARTITION_HORZ_B = 5
const PARTITION_VERT_A = 6
const PARTITION_VERT_B = 7
const PARTITION_HORZ_4 = 8
const PARTITION_VERT_4 = 9
const MAX_MIB_MASK = 31
const COEFF_CONTEXT_MASK = 7
const NUM_BASE_LEVELS = 2
const MAX_BASE_BR_RANGE = 15
const BR_CDF_SIZE = 4
const COEFF_BASE_RANGE = 12

const NZ_OFFSET: Record<number, number[]> = {
  0: av1NzMapCtxOffset4x4,
  1: av1NzMapCtxOffset8x8,
  2: av1NzMapCtxOffset16x16,
  3: av1NzMapCtxOffset32x32,
  4: av1NzMapCtxOffset32x32,
  5: av1NzMapCtxOffset4x8,
  6: av1NzMapCtxOffset16x4,
  7: av1NzMapCtxOffset8x16,
  8: av1NzMapCtxOffset32x8,
  9: av1NzMapCtxOffset16x32,
  10: av1NzMapCtxOffset32x16,
  11: av1NzMapCtxOffset32x64,
  12: av1NzMapCtxOffset64x32,
  13: av1NzMapCtxOffset4x16,
  14: av1NzMapCtxOffset16x4,
  15: av1NzMapCtxOffset8x32,
  16: av1NzMapCtxOffset32x8,
  17: av1NzMapCtxOffset32x64,
  18: av1NzMapCtxOffset32x16,
}

const TX_TYPE_DCT_DCT = 0
const PLANE_TYPE_Y = 0
const PLANE_TYPE_UV = 1

export interface Av1BlockInfo {
  miRow: number
  miCol: number
  /** Pixel geometry (luma plane) for the Image tab's hit-testing. */
  x: number
  y: number
  width: number
  height: number
  /** MI-grid geometry for neighbour/MV-candidate scans. */
  widthMi: number
  heightMi: number
  /** Index of this block's av1:block step in the sample timeline. */
  stepIndex: number
  bsize: number
  mode: number
  uvMode: number
  angleY: number
  angleUv: number
  skip: boolean
  txSize: number
  /** First transform type decoded for this block (the DCT tab's map view). */
  txType?: number
  /** Palette sizes (0 = off, otherwise 2..8) for luma/chroma. */
  paletteY: number
  paletteUv: number
  /** Sorted palette colors, indexed by the block's palette map. */
  paletteColorsY?: number[]
  paletteColorsU?: number[]
  paletteColorsV?: number[]
  /** Decoded palette index maps (luma and shared U/V), with stride. */
  paletteMapY?: Uint8Array
  paletteMapUv?: Uint8Array
  paletteMapStrideY?: number
  paletteMapStrideUv?: number
  cflAlphaIdx: number
  cflSigns: number
  isInter: boolean
  /** Intra block copy: the block predicts from the current frame. */
  useIntrabc?: boolean
  /** Segment id (0..7) and whether temporal segment prediction was used. */
  segmentId: number
  segIdPredicted?: boolean
  /** First reference (0 = INTRA_FRAME, 1..7 = LAST..ALTREF, -1 = NONE). */
  refFrame: number
  /** Second reference for compound prediction (-1 = NONE_FRAME, 0 = INTRA). */
  refFrame1: number
  mv: Mv
  /** Second motion vector for compound prediction. */
  mv1: Mv
  /** Per-block interpolation filters (vertical/horizontal filter ids). */
  interpFilterY: number
  interpFilterX: number
  motionMode: number
  interIntra: boolean
  interIntraMode: number
  /** Inter-intra wedge blend (sign is always 0 for inter-intra). */
  useWedgeInterintra: boolean
  interIntraWedgeIndex: number
  compoundType: number
  compGroupIdx: number
  compoundIdx: number
  /** Masked-compound parameters (wedge: index/sign; diff-weighted: mask type). */
  wedgeIndex: number
  wedgeSign: number
  maskType: number
  partition: number
  skipMode: boolean
  /** Quantizer index in force for this block (delta-Q state). */
  currentQIndex: number
  /** Per-block loop-filter delta state (delta_lf_present only). */
  deltaLfFromBase: number
  deltaLf: number[]
  /** Per-MI luma transform sizes for inter TX_MODE_SELECT. */
  interTxSizes?: number[]
  /** Local warped-motion model for motion_mode = WARPED_CAUSAL. */
  warp?: Av1WarpModel
  numProjRef?: number
  /** Filter-intra syntax (libaom's FILTER_INTRA_MODE_INFO). */
  useFilterIntra: boolean
  filterIntraMode: number
}

export interface Av1PlaneData {
  y: Uint8Array
  u: Uint8Array
  v: Uint8Array
}

/** A reference picture as the UI needs it: the slot's real planes and
 *  identity. The codec entry adds the container source sample/frame. */
export interface Av1ReferenceView {
  slot: number
  orderHint: number
  frameType: Av1FrameKind
  width: number
  height: number
  y: Uint8Array
  u: Uint8Array
  v: Uint8Array
  sourceSample?: number
  sourceFrame?: number
}

/** The extra planes the Image/DCT/Motion tabs need. Captured only for
 *  UI opens (`captureUi`), never for the ordinary decode path. */
export interface Av1UiCapture {
  /** Prediction + residual, before any loop filter. */
  preFilter: Av1PlaneData
  /** After deblocking. */
  deblocked: Av1PlaneData
  /** After CDEF (before loop restoration). */
  cdef: Av1PlaneData
  /** The zero-residual prediction, at coded pixels; elsewhere a copy
   *  of the reconstruction (so an uncoded residual is honestly zero). */
  prediction: Av1PlaneData
  /** The reference slots this frame predicted from (pre-refresh). */
  references: Av1ReferenceView[]
}

export interface Av1IntraFrame {
  width: number
  height: number
  y: Uint8Array
  u: Uint8Array
  v: Uint8Array
  header: Av1FrameHeader
  steps: DecodeStep[]
  blocks: Av1BlockInfo[]
  /** Present only for UI opens. */
  ui?: Av1UiCapture
}

function planeSubsampling(seq: Av1SequenceHeader, plane: number): { ssX: number; ssY: number } {
  return plane === 0
    ? { ssX: 0, ssY: 0 }
    : { ssX: seq.color.subsamplingX, ssY: seq.color.subsamplingY }
}

function planeDimension(size: number, ss: number): number {
  return (size + (1 << ss) - 1) >> ss
}

function planeDimensions(
  width: number,
  height: number,
  plane: number,
  seq: Av1SequenceHeader,
): { width: number; height: number } {
  if (plane === 0) return { width, height }
  return {
    width: planeDimension(width, seq.color.subsamplingX),
    height: planeDimension(height, seq.color.subsamplingY),
  }
}

function clamp(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value
}

function roundPow2(value: number, bits: number): number {
  return (value + (1 << bits) - 1) >> bits
}

function txSizeEntropyCtx(txSize: number): number {
  return (av1TxsizeSqrMap[txSize]! + av1TxsizeSqrUpMap[txSize]! + 1) >> 1
}

function getAdjustedTxSize(txSize: number): number {
  if (txSize === 4 || txSize === 11 || txSize === 12) return 3
  if (txSize === 17) return 9
  if (txSize === 18) return 10
  return txSize
}

function maxUvTxSize(bsize: number): number {
  return getAdjustedTxSize(av1MaxTxsizeRectLookup[bsize]!)
}

function isChromaRef(
  miRow: number,
  miCol: number,
  bsize: number,
  seq: Av1SequenceHeader,
): boolean {
  // Monochrome has no chroma syntax at all; every plane loop stops
  // after luma (the chroma-ref break becomes the loop exit).
  if (seq.color.numPlanes === 1) return false
  const bw = av1MiSizeWide[bsize]!
  const bh = av1MiSizeHigh[bsize]!
  const ssX = seq.color.subsamplingX
  const ssY = seq.color.subsamplingY
  return ((miRow & 1) !== 0 || (bh & 1) === 0 || ssY === 0) &&
    ((miCol & 1) !== 0 || (bw & 1) === 0 || ssX === 0)
}

function entropyOrigin(
  miRow: number,
  miCol: number,
  bsize: number,
  plane: number,
  seq: Av1SequenceHeader,
): { row: number; col: number } {
  if (plane === 0) return { row: miRow, col: miCol }
  const ssX = seq.color.subsamplingX
  const ssY = seq.color.subsamplingY
  let rowOffset = miRow
  let colOffset = miCol
  if (ssY && (miRow & 1) !== 0 && av1MiSizeHigh[bsize] === 1) rowOffset = miRow - 1
  if (ssX && (miCol & 1) !== 0 && av1MiSizeWide[bsize] === 1) colOffset = miCol - 1
  return { row: rowOffset >> ssY, col: colOffset >> ssX }
}

function cdfElementProb(cdf: Cdf, element: number): number {
  return (element > 0 ? cdf[element - 1]! : 32768) - cdf[element]!
}

function gatherPartitionCdf(cdf: Cdf, bsize: number, vertical: boolean): Cdf {
  let value = 32768
  const subtract = (symbol: number): void => { value -= cdfElementProb(cdf, symbol) }
  if (vertical) {
    subtract(PARTITION_VERT); subtract(PARTITION_SPLIT); subtract(PARTITION_HORZ_A)
    subtract(PARTITION_VERT_A); subtract(PARTITION_VERT_B)
    if (bsize !== BLOCK_128X128) subtract(PARTITION_VERT_4)
  } else {
    subtract(PARTITION_HORZ); subtract(PARTITION_SPLIT); subtract(PARTITION_HORZ_A)
    subtract(PARTITION_HORZ_B); subtract(PARTITION_VERT_A)
    if (bsize !== BLOCK_128X128) subtract(PARTITION_HORZ_4)
  }
  return Uint16Array.from([32768 - value, 0])
}

function readGatheredSymbol(
  sink: Parameters<typeof av1ReadSymbol>[0],
  cdf: Cdf,
  field: string,
): number {
  const beforeTell = sink.decoder.tell()
  const beforeFrac = sink.decoder.tellFrac()
  const rangeBefore = sink.decoder.range
  const difBefore = sink.decoder.offset
  const cntBefore = sink.decoder.count
  const bytesBefore = sink.decoder.bytesRead
  const stepIndex = sink.steps.length
  const tracing = sink.trace !== undefined &&
    (sink.traceBlockIndex === undefined || sink.traceBlockIndex === sink.blockIndex) &&
    (sink.traceStepStart === undefined || stepIndex >= sink.traceStepStart) &&
    (sink.traceStepEnd === undefined || stepIndex < sink.traceStepEnd)
  const cdfBefore = tracing ? new Uint16Array(cdf) : null
  const value = sink.decoder.decodeCdf(cdf, 2)
  const interval = sink.decoder.symbolInterval
  const fieldId = av1SymbolFieldId(field)
  const startBit = sink.tileStartByte * 8 + Math.max(0, Math.floor(beforeTell))
  const endBit = Math.max(startBit + 1, sink.tileStartByte * 8 + Math.ceil(sink.decoder.tell()))
  const bitEnd = Math.min(endBit, sink.tileEndByte * 8)
  const selected = av1SymbolProbability(cdf, value)
  sink.steps.push({
    type: 'av1:symbol', category: 'av1',
    bitStart: startBit, bitEnd: bitEnd,
    field: fieldId, value, context: 0, cdf: selected,
    range: sink.decoder.range, count: 0, tileIndex: sink.tileIndex,
    blockIndex: sink.blockIndex,
  })
  if (tracing && cdfBefore) {
    const record: Av1SymbolTrace = {
      field: fieldId,
      value,
      context: 0,
      nsyms: 2,
      cdfBefore,
      cdfAfter: new Uint16Array(cdf),
      probBefore: selected,
      probAfter: selected,
      rangeBefore,
      rangeAfter: sink.decoder.range,
      difBefore,
      difAfter: sink.decoder.offset,
      cntBefore,
      cntAfter: sink.decoder.count,
      intervalLow: interval.low,
      intervalHigh: interval.high,
      renormBytes: sink.decoder.bytesRead - bytesBefore,
      bitStart: startBit,
      bitEnd,
      cost: (sink.decoder.tellFrac() - beforeFrac) / 8,
    }
    sink.trace!(record)
  }
  return value
}

function getLowerLevelsCtxEob(bhl: number, width: number, scanIdx: number): number {
  if (scanIdx === 0) return 0
  if (scanIdx <= (width << bhl) / 8) return 1
  if (scanIdx <= (width << bhl) / 4) return 2
  return 3
}

function getBrCtxEob(pos: number, bhl: number, txClass: number): number {
  const col = pos >> bhl
  const row = pos - (col << bhl)
  if (pos === 0) return 0
  if (txClass === 0 && row < 2 && col < 2) return 7
  if (txClass === 1 && col === 0) return 7
  if (txClass === 2 && row === 0) return 7
  return 14
}

function getBrCtx(
  levels: Uint8Array,
  pos: number,
  bhl: number,
  txClass: number,
  w: number,
  h: number,
): number {
  const col = pos >> bhl
  const row = pos - (col << bhl)
  const at = (c: number, r: number): number =>
    c < w && r < h ? levels[c * h + r]! : 0
  // libaom get_br_ctx: the first two neighbours are (row+1, col) and
  // (row, col+1); HORIZ adds (row, col+2), VERT adds (row+2, col).
  let mag = at(col, row + 1) + at(col + 1, row)
  if (txClass === 0) mag += at(col + 1, row + 1)
  else if (txClass === 1) mag += at(col + 2, row)
  else mag += at(col, row + 2)
  mag = Math.min((mag + 1) >> 1, 6)
  if (pos === 0) return mag
  if (txClass === 0 && row < 2 && col < 2) return mag + 7
  if (txClass === 1 && col === 0) return mag + 7
  if (txClass === 2 && row === 0) return mag + 7
  return mag + 14
}

function getLowerLevelsCtx(
  levels: Uint8Array,
  pos: number,
  bhl: number,
  w: number,
  h: number,
  txSize: number,
  txClass: number,
): number {
  const col = pos >> bhl
  const row = pos - (col << bhl)
  const at = (c: number, r: number): number =>
    c < w && r < h ? Math.min(levels[c * h + r]!, 3) : 0
  if (txClass !== 0) {
    // libaom get_nz_mag: the two forward neighbours plus three more
    // along the transform direction (HORIZ reaches right, VERT down).
    const mag = txClass === 1
      ? at(col, row + 1) + at(col + 1, row) + at(col + 2, row) + at(col + 3, row) + at(col + 4, row)
      : at(col, row + 1) + at(col + 1, row) + at(col, row + 2) + at(col, row + 3) + at(col, row + 4)
    const ctx = Math.min((mag + 1) >> 1, 4)
    const index = txClass === 1 ? col : row
    return ctx + (index < 2 ? 26 + index * 5 : 36)
  }
  const mag = at(col, row + 1) + at(col + 1, row) + at(col + 1, row + 1) +
    at(col, row + 2) + at(col + 2, row)
  const ctx = Math.min((mag + 1) >> 1, 4)
  return ctx + (NZ_OFFSET[txSize]?.[pos] ?? 0)
}

interface TileDecoder {
  bytes: Uint8Array
  header: Av1FrameHeader
  seq: Av1SequenceHeader
  cdf: Av1FrameCdf
  sink: Parameters<typeof av1ReadSymbol>[0]
  steps: DecodeStep[]
  blocks: Av1BlockInfo[]
  miRows: number
  miCols: number
  miGrid: (Av1BlockInfo | null)[]
  y: Av1Plane
  u: Av1Plane
  v: Av1Plane
  /** UI-only zero-residual prediction planes + their written mask. */
  prediction?: { y: Av1Plane; u: Av1Plane; v: Av1Plane } | null
  /** UI capture also emits coefficient token steps. */
  captureUi: boolean
  /** Syntax-only replay: skip pixel prediction/post-filters. */
  syntaxOnly: boolean
  aboveEntropy: Uint8Array[]
  leftEntropy: Uint8Array[]
  aboveTxfm: Uint8Array
  leftTxfm: Uint8Array
  abovePartition: Uint8Array
  leftPartition: Uint8Array
  tileMiRowStart: number
  tileMiRowEnd: number
  tileMiColStart: number
  tileMiColEnd: number
  state: Av1DecoderState
  /** Current frame's segment ids, read/copied during the tile walk. */
  segMap: Uint8Array
  /** The primary reference's segment map (libaom's last_frame_seg_map),
   *  valid only when its dimensions match this frame. */
  prevSegMap: Uint8Array | null
  frameIsIntra: boolean
  /** Temporal MV candidates for use_ref_frame_mvs (null otherwise). */
  motion: MotionFieldContext | null
  /** Global-motion warp models by reference type (null when not usable). */
  globalWarp: (Av1WarpModel | null)[]
  /** Per reference type (1..7): true when the reference is in the future. */
  refFrameSignBias: boolean[]
  /** Per-frame quantizer/loop-filter delta state (libaom's
   *  current_base_qindex and delta_lf_from_base). */
  currentBaseQIndex: number
  deltaLfFromBase: number
  deltaLf: number[]
  /** CDEF strength index per 64x64 unit (8x8-cell key), and which of
   *  the current superblock's four CDEF units have been read. */
  cdefStrength: Map<string, number>
  cdefTransmitted: boolean[]
  /** Per-plane restoration units and the reference parameter state
   *  used by the unit syntax (previous unit's Wiener/SGRPROJ params). */
  restorationUnits: Map<number, RestorationUnitInfo>[]
  restorationRead: Set<number>[]
  restorationRefs: RestorationRefs
}

function neighborInfo(tile: TileDecoder, miRow: number, miCol: number): {
  above: Av1BlockInfo | null
  left: Av1BlockInfo | null
} {
  // libaom's xd->up_available/left_available are tile-relative: a
  // neighbour in an already-decoded adjacent tile is still unavailable
  // to this tile's entropy contexts.
  const above = miRow > tile.tileMiRowStart ? tile.miGrid[(miRow - 1) * tile.miCols + miCol] ?? null : null
  const left = miCol > tile.tileMiColStart ? tile.miGrid[miRow * tile.miCols + miCol - 1] ?? null : null
  return { above, left }
}

function readPartition(
  tile: TileDecoder,
  miRow: number,
  miCol: number,
  bsize: number,
  hasRows: boolean,
  hasCols: boolean,
): number {
  if (!hasRows && !hasCols) return PARTITION_SPLIT
  const bsl = Math.log2(av1MiSizeWide[bsize]!) - 1
  const above = (tile.abovePartition[miCol]! >> bsl) & 1
  const left = (tile.leftPartition[miRow & MAX_MIB_MASK]! >> bsl) & 1
  const ctx = (left * 2 + above) + bsl * 4
  const cdf = tile.cdf.partition[ctx]!
  if (hasRows && hasCols) {
    const nsyms = bsize <= BLOCK_8X8 ? 4 : bsize === BLOCK_128X128 ? 8 : 10
    return av1ReadSymbol(tile.sink, cdf, nsyms, 'partition', ctx)
  }
  const gathered = gatherPartitionCdf(cdf, bsize, !hasRows)
  const bit = readGatheredSymbol(tile.sink, gathered, !hasRows ? 'partition_bottom' : 'partition_right')
  if (!hasRows) return bit ? PARTITION_SPLIT : PARTITION_HORZ
  return bit ? PARTITION_SPLIT : PARTITION_VERT
}

// The generated table is [bsize][0=above,1=left].
function av1PartitionContextValue(bsize: number, above: boolean): number {
  const row = av1PartitionContextTable[bsize] ?? [31, 31]
  return above ? row[0]! : row[1]!
}

import { av1PartitionContextLookup as av1PartitionContextTable } from './tables'

function readTxSize(tile: TileDecoder, bsize: number, miRow: number, miCol: number): number {
  if (bsize <= BLOCK_4X4) return av1MaxTxsizeRectLookup[bsize]!
  const maxDepth = av1BsizeToMaxDepthTable[bsize]!
  const cat = av1BsizeToTxSizeDepthTable[bsize]! - 1
  const maxRect = av1MaxTxsizeRectLookup[bsize]!
  const maxW = av1TxSizeWide[maxRect]!
  const maxH = av1TxSizeHigh[maxRect]!
  const { above, left } = neighborInfo(tile, miRow, miCol)
  let aboveCtx = tile.aboveTxfm[miCol]! >= maxW ? 1 : 0
  let leftCtx = tile.leftTxfm[miRow & MAX_MIB_MASK]! >= maxH ? 1 : 0
  const hasAbove = miRow > tile.tileMiRowStart
  const hasLeft = miCol > tile.tileMiColStart
  // libaom's get_tx_size_context: an inter neighbour contributes its
  // whole block size, not the transform-size context it left behind.
  if (hasAbove && above?.isInter) aboveCtx = av1BlockWidth(above.bsize) >= maxW ? 1 : 0
  if (hasLeft && left?.isInter) leftCtx = av1BlockHeight(left.bsize) >= maxH ? 1 : 0
  let ctx: number
  if (hasAbove && hasLeft) ctx = aboveCtx + leftCtx
  else if (hasAbove) ctx = aboveCtx
  else if (hasLeft) ctx = leftCtx
  else ctx = 0
  if (maxDepth === 0) return maxRect
  const depth = av1ReadSymbol(tile.sink, tile.cdf.txSize[cat]?.[ctx] ?? tile.cdf.txSize[0]![0]!, maxDepth + 1, 'tx_size', ctx)
  let tx = maxRect
  for (let d = 0; d < depth; d++) tx = av1SubTxSizeMap[tx]!
  return tx
}

function updateTxfmContexts(
  tile: TileDecoder,
  txSize: number,
  bsize: number,
  miRow: number,
  miCol: number,
  skip = false,
  isInter = false,
): void {
  const n4w = av1MiSizeWide[bsize]!
  const n4h = av1MiSizeHigh[bsize]!
  const bw = skip && isInter ? n4w * 4 : av1TxSizeWide[txSize]!
  const bh = skip && isInter ? n4h * 4 : av1TxSizeHigh[txSize]!
  for (let i = 0; i < n4w; i++) tile.aboveTxfm[miCol + i] = bw
  for (let i = 0; i < n4h; i++) tile.leftTxfm[(miRow + i) & MAX_MIB_MASK] = bh
}

function resetEntropyForBlock(tile: TileDecoder, plane: number, planeBsize: number, row: number, col: number): void {
  const w = av1MiSizeWide[planeBsize]!
  const h = av1MiSizeHigh[planeBsize]!
  for (let i = 0; i < w; i++) tile.aboveEntropy[plane]![col + i] = 0
  for (let i = 0; i < h; i++) tile.leftEntropy[plane]![row + i] = 0
}

function txbContext(
  tile: TileDecoder,
  plane: number,
  planeBsize: number,
  txSize: number,
  entropyRow: number,
  entropyCol: number,
): { skip: number; dcSign: number } {
  const wUnits = av1TxSizeWideUnit[txSize]!
  const hUnits = av1TxSizeHighUnit[txSize]!
  let dc = 0
  for (let i = 0; i < wUnits; i++) {
    dc += av1KTxbCtxSigns[(tile.aboveEntropy[plane]![entropyCol + i]! >> 3) & 3]!
  }
  for (let i = 0; i < hUnits; i++) {
    dc += av1KTxbCtxSigns[(tile.leftEntropy[plane]![entropyRow + i]! >> 3) & 3]!
  }
  const dcSign = av1KTxbCtxDcSignContexts[dc + 2 * 16]!
  let skip: number
  if (plane === 0) {
    if (planeBsize === av1TxsizeToBsize[txSize]) skip = 0
    else {
      let top = 0
      let left = 0
      for (let i = 0; i < wUnits; i++) top |= tile.aboveEntropy[plane]![entropyCol + i]!
      for (let i = 0; i < hUnits; i++) left |= tile.leftEntropy[plane]![entropyRow + i]!
      top = Math.min(top & COEFF_CONTEXT_MASK, 4)
      left = Math.min(left & COEFF_CONTEXT_MASK, 4)
      skip = av1KTxbCtxSkipContexts[top]![left]!
    }
  } else {
    let aboveAny = 0
    let leftAny = 0
    for (let i = 0; i < wUnits; i++) aboveAny ||= tile.aboveEntropy[plane]![entropyCol + i]! !== 0 ? 1 : 0
    for (let i = 0; i < hUnits; i++) leftAny ||= tile.leftEntropy[plane]![entropyRow + i]! !== 0 ? 1 : 0
    const base = aboveAny + leftAny
    const offset = av1NumPelsLog2Lookup[planeBsize]! > av1NumPelsLog2Lookup[av1TxsizeToBsize[txSize]!] ? 10 : 7
    skip = base + offset
  }
  return { skip, dcSign }
}

function writeEntropyContext(
  tile: TileDecoder,
  plane: number,
  txSize: number,
  culLevel: number,
  entropyRow: number,
  entropyCol: number,
): void {
  const wUnits = av1TxSizeWideUnit[txSize]!
  const hUnits = av1TxSizeHighUnit[txSize]!
  // libaom's av1_set_entropy_contexts clips context writes at the
  // frame's right/bottom edge: entries beyond the visible MI grid are
  // zero, never the block's cul_level (a bottom-edge 32x32 luma block
  // writes only six of its eight left-context slots). Chroma context
  // grids follow the sequence's subsampling (ceil(mi/2) in 4:2:0).
  const { ssX, ssY } = planeSubsampling(tile.seq, plane)
  const contextCols = plane === 0 ? tile.miCols : planeDimension(tile.miCols, ssX)
  const contextRows = plane === 0 ? tile.miRows : planeDimension(tile.miRows, ssY)
  for (let i = 0; i < wUnits; i++) {
    tile.aboveEntropy[plane]![entropyCol + i] = entropyCol + i < contextCols ? culLevel : 0
  }
  for (let i = 0; i < hUnits; i++) {
    tile.leftEntropy[plane]![entropyRow + i] = entropyRow + i < contextRows ? culLevel : 0
  }
}

function extTxSetType(txSize: number, isInter: boolean, reduced: boolean): number {
  const sqrUp = av1TxsizeSqrUpMap[txSize]!
  if (sqrUp > 3) return 0
  if (sqrUp === 3) return isInter ? 1 : 0
  if (reduced) return isInter ? 1 : 2
  const square = av1TxsizeSqrMap[txSize]!
  return av1ExtTxSetLookup[isInter ? 1 : 0]![square === 2 ? 1 : 0]!
}

function readLumaTxType(tile: TileDecoder, txSize: number, mode: number): number {
  const setType = extTxSetType(txSize, false, tile.header.reducedTxSet)
  const count = av1NumExtTxSet[setType]!
  if (count <= 1) return 0
  const eset = av1ExtTxSetIndex[0]![setType]!
  const square = av1TxsizeSqrMap[txSize]!
  const cdf = tile.cdf.intraExtTx[eset]?.[square]?.[mode]
  if (!cdf) throw new Error(`AV1 missing intra transform CDF for set ${setType} tx ${txSize} mode ${mode}`)
  const symbol = av1ReadSymbol(tile.sink, cdf, count, 'tx_type', mode)
  return av1ExtTxInv[setType]![symbol]!
}

function readInterTxType(tile: TileDecoder, txSize: number): number {
  const setType = extTxSetType(txSize, true, tile.header.reducedTxSet)
  const count = av1NumExtTxSet[setType]!
  if (count <= 1) return 0
  const eset = av1ExtTxSetIndex[1]![setType]!
  const square = av1TxsizeSqrMap[txSize]!
  const cdf = tile.cdf.interExtTx[eset]?.[square]
  if (!cdf) throw new Error(`AV1 missing inter transform CDF for set ${setType} tx ${txSize}`)
  const symbol = av1ReadSymbol(tile.sink, cdf, count, 'tx_type', 0)
  return av1ExtTxInv[setType]![symbol]!
}

function interChromaTxType(lumaTxType: number, txSize: number, reduced: boolean): number {
  const setType = extTxSetType(txSize, true, reduced)
  return av1ExtTxUsed[setType]![lumaTxType] ? lumaTxType : 0
}

function chromaTxType(uvMode: number, txSize: number): number {
  let txType = av1IntraModeToTxType[uvMode] ?? 0
  const setType = extTxSetType(txSize, false, false)
  if (!av1ExtTxUsed[setType]![txType]) txType = 0
  return txType
}

interface Coefficients {
  culLevel: number
  eob: number
  txType: number
  values: Int32Array
}

function tokenBitRange(
  tile: TileDecoder,
  tellStart: number,
  tellEnd: number,
): { bitStart: number; bitEnd: number } {
  const start = tile.sink.tileStartByte * 8 + Math.max(0, Math.floor(tellStart))
  const end = tile.sink.tileStartByte * 8 + Math.max(Math.floor(tellStart) + 1, Math.ceil(tellEnd))
  return {
    bitStart: start,
    bitEnd: Math.min(Math.max(start + 1, end), tile.sink.tileEndByte * 8),
  }
}

/** Emit one coefficient token for the UI's DCT/EC views. The hot
 *  sequential path does not pay for these records. */
function emitAv1Token(
  tile: TileDecoder,
  block: Av1BlockInfo,
  plane: number,
  tuIndex: number,
  txSize: number,
  scanSize: number,
  txType: number,
  kind: 'coeff' | 'zero' | 'eob',
  position: number,
  value: number,
  dequant: number,
  dequantShift: number,
  tuX: number,
  tuY: number,
  bitStart: number,
  bitEnd: number,
): Av1TokenStep | null {
  if (!tile.captureUi) return null
  const step: Av1TokenStep = {
    type: 'av1:token',
    category: 'av1',
    bitStart,
    bitEnd,
    miRow: block.miRow,
    miCol: block.miCol,
    plane,
    tuIndex,
    txSize,
    scanSize,
    txType,
    kind,
    position,
    value,
    dequant,
    dequantShift,
    tuX,
    tuY,
    blockIndex: tile.blocks.length - 1,
  }
  tile.steps.push(step)
  return step
}

function addAv1Residual(
  tile: TileDecoder,
  block: Av1BlockInfo,
  coeffs: Coefficients,
  txSize: number,
  txType: number,
  dest: Uint8Array,
  stride: number,
  x: number,
  y: number,
): void {
  if (tile.header.losslessSegments[block.segmentId]) {
    if (txSize !== 0) {
      throw new Error(`AV1 lossless block has non-4x4 transform ${txSize} (corrupt frame)`)
    }
    av1InverseWht4x4Add(coeffs.values, coeffs.eob, dest, stride, x, y)
    return
  }
  av1InverseTransformAdd(coeffs.values, txSize, txType, dest, stride, x, y)
}

function decodeCoefficients(
  tile: TileDecoder,
  block: Av1BlockInfo,
  plane: number,
  planeBsize: number,
  txSize: number,
  entropyRow: number,
  entropyCol: number,
  blockIndex: number,
  opts: { txType?: number; isInter?: boolean; tuIndex?: number; tuX?: number; tuY?: number } = {},
): Coefficients {
  const coeffTxSize = getAdjustedTxSize(txSize)
  const w = av1TxSizeWide[coeffTxSize]!
  const h = av1TxSizeHigh[coeffTxSize]!
  const bhl = av1TxSizeHighLog2[coeffTxSize]!
  const txsCtx = txSizeEntropyCtx(txSize)
  const planeType = plane === 0 ? PLANE_TYPE_Y : PLANE_TYPE_UV
  const txb = txbContext(tile, plane, planeBsize, txSize, entropyRow, entropyCol)
  const skipTell = tile.sink.decoder.tell()
  const allZero = av1ReadSymbol(tile.sink, tile.cdf.txbSkip[txsCtx]![txb.skip]!, 2, 'txb_skip', txb.skip)
  if (allZero) {
    writeEntropyContext(tile, plane, txSize, 0, entropyRow, entropyCol)
    if (tile.captureUi) {
      const range = tokenBitRange(tile, skipTell, tile.sink.decoder.tell())
      emitAv1Token(
        tile, block, plane, opts.tuIndex ?? 0, txSize, coeffTxSize, opts.txType ?? 0,
        'eob', 0, 0, 0, 0, opts.tuX ?? 0, opts.tuY ?? 0,
        range.bitStart, range.bitEnd,
      )
    }
    return { culLevel: 0, eob: 0, txType: 0, values: new Int32Array(w * h) }
  }

  const txType = tile.header.losslessSegments[block.segmentId]
    ? 0
    : opts.txType !== undefined
      ? opts.txType
      : plane === 0
        ? opts.isInter
          ? readInterTxType(tile, txSize)
          : readLumaTxType(
              tile,
              txSize,
              block.useFilterIntra ? av1FimodeToIntradir[block.filterIntraMode]! : block.mode,
            )
        : opts.isInter
          ? interChromaTxType(0, txSize, tile.header.reducedTxSet)
          : chromaTxType(block.uvMode, txSize)
  if (block.txType === undefined || block.txType === 0) block.txType = txType
  const txClass = av1TxTypeToClass[txType]!
  const eobMultiSize = av1TxsizeLog2Minus4[txSize]!
  const eobCdf = eobMultiSize === 0 ? tile.cdf.eobMulti16
    : eobMultiSize === 1 ? tile.cdf.eobMulti32
      : eobMultiSize === 2 ? tile.cdf.eobMulti64
        : eobMultiSize === 3 ? tile.cdf.eobMulti128
          : eobMultiSize === 4 ? tile.cdf.eobMulti256
            : eobMultiSize === 5 ? tile.cdf.eobMulti512
              : tile.cdf.eobMulti1024
  const eobMultiCtx = txClass === 0 ? 0 : 1
  const eobTellStart = tile.sink.decoder.tell()
  const eobPt = av1ReadSymbol(tile.sink, eobCdf[planeType]![eobMultiCtx]!, eobMultiSize + 5, 'eob_pt', eobMultiCtx) + 1
  const eobOffsetBits = av1EobOffsetBits[eobPt]!
  let eobExtra = 0
  if (eobOffsetBits > 0) {
    const extraCtx = eobPt - 3
    const bit = av1ReadSymbol(tile.sink, tile.cdf.eobExtra[txsCtx]![planeType]![extraCtx]!, 2, 'eob_extra', extraCtx)
    if (bit) eobExtra += 1 << (eobOffsetBits - 1)
    for (let i = 1; i < eobOffsetBits; i++) {
      const literal = tile.sink.decoder.decodeLiteral(1)
      if (literal) eobExtra += 1 << (eobOffsetBits - 1 - i)
    }
  }
  let eob = av1EobGroupStart[eobPt]!
  if (eob > 2) eob += eobExtra

  const txArea = av1TxSizeWide[txSize]! * av1TxSizeHigh[txSize]!
  const dequantShift = (txArea > 256 ? 1 : 0) + (txArea > 1024 ? 1 : 0)
  const qmEnabled = tile.header.quant.usingQmatrix &&
    !tile.header.losslessSegments[block.segmentId]
  const qmLevel = plane === 0
    ? tile.header.quant.qmY
    : plane === 1 ? tile.header.quant.qmU : tile.header.quant.qmV
  const dequantFor = (pos: number): number => {
    const isDc = pos === 0
    let base: number
    if (plane === 0) {
      const qindex = block.currentQIndex + (isDc ? tile.header.quant.deltaQYDc : 0)
      base = isDc ? dcQuant(qindex) : acQuant(qindex)
    } else {
      const dcDelta = plane === 1 ? tile.header.quant.deltaQUDc : tile.header.quant.deltaQVDc
      const acDelta = plane === 1 ? tile.header.quant.deltaQUAc : tile.header.quant.deltaQVAc
      const qindex = block.currentQIndex + (isDc ? dcDelta : acDelta)
      base = isDc ? dcQuant(qindex) : acQuant(qindex)
    }
    return av1QMatrixDequant(base, qmLevel, plane, txSize, txType, pos, qmEnabled)
  }
  const tokenByScan = new Map<number, Av1TokenStep>()
  if (tile.captureUi) {
    const range = tokenBitRange(tile, eobTellStart, tile.sink.decoder.tell())
    emitAv1Token(
      tile, block, plane, opts.tuIndex ?? 0, txSize, coeffTxSize, txType,
      'eob', eob, 0, 0, dequantShift, opts.tuX ?? 0, opts.tuY ?? 0,
      range.bitStart, range.bitEnd,
    )
  }

  const scan = av1ScanOrders[txSize]![txType]!
  const levels = new Uint8Array(w * h)
  const last = eob - 1
  const lastPos = scan[last]!
  const lastCtx = getLowerLevelsCtxEob(bhl, w, last)
  const lastTell = tile.sink.decoder.tell()
  let level = av1ReadSymbol(tile.sink, tile.cdf.coeffBaseEob[txsCtx]![planeType]![lastCtx]!, 3, 'coeff_base_eob', lastCtx) + 1
  if (level > NUM_BASE_LEVELS) {
    const brCtx = getBrCtxEob(lastPos, bhl, txClass)
    const brCdf = tile.cdf.coeffBr[Math.min(txsCtx, 3)]![planeType]![brCtx]!
    for (let idx = 0; idx < COEFF_BASE_RANGE; idx += BR_CDF_SIZE - 1) {
      const k = av1ReadSymbol(tile.sink, brCdf, BR_CDF_SIZE, 'coeff_br', brCtx)
      level += k
      if (k < BR_CDF_SIZE - 1) break
    }
  }
  levels[lastPos] = level
  if (tile.captureUi) {
    const range = tokenBitRange(tile, lastTell, tile.sink.decoder.tell())
    const token = emitAv1Token(
      tile, block, plane, opts.tuIndex ?? 0, txSize, coeffTxSize, txType,
      level === 0 ? 'zero' : 'coeff', last, level, dequantFor(lastPos),
      dequantShift, opts.tuX ?? 0, opts.tuY ?? 0, range.bitStart, range.bitEnd,
    )
    if (token) tokenByScan.set(last, token)
  }

  const readBaseLevel = (c: number, ctx: number): void => {
    const pos = scan[c]!
    const levelTell = tile.sink.decoder.tell()
    let lev = av1ReadSymbol(tile.sink, tile.cdf.coeffBase[txsCtx]![planeType]![ctx]!, 4, 'coeff_base', ctx)
    if (lev > NUM_BASE_LEVELS) {
      const brCtx = getBrCtx(levels, pos, bhl, txClass, w, h)
      const brCdf = tile.cdf.coeffBr[Math.min(txsCtx, 3)]![planeType]![brCtx]!
      for (let idx = 0; idx < COEFF_BASE_RANGE; idx += BR_CDF_SIZE - 1) {
        const k = av1ReadSymbol(tile.sink, brCdf, BR_CDF_SIZE, 'coeff_br', brCtx)
        lev += k
        if (k < BR_CDF_SIZE - 1) break
      }
    }
    levels[pos] = lev
    if (tile.captureUi) {
      const range = tokenBitRange(tile, levelTell, tile.sink.decoder.tell())
      const token = emitAv1Token(
        tile, block, plane, opts.tuIndex ?? 0, txSize, coeffTxSize, txType,
        lev === 0 ? 'zero' : 'coeff', c, lev, dequantFor(pos),
        dequantShift, opts.tuX ?? 0, opts.tuY ?? 0, range.bitStart, range.bitEnd,
      )
      if (token) tokenByScan.set(c, token)
    }
  }
  if (txClass === 0) {
    for (let c = eob - 2; c >= 1; c--) {
      readBaseLevel(c, getLowerLevelsCtx(levels, scan[c]!, bhl, w, h, txSize, txClass))
    }
    if (eob > 1) readBaseLevel(0, 0)
  } else {
    for (let c = eob - 2; c >= 0; c--) {
      readBaseLevel(c, getLowerLevelsCtx(levels, scan[c]!, bhl, w, h, txSize, txClass))
    }
  }

  const values = new Int32Array(w * h)
  let culLevel = 0
  let dcVal = 0
  const dequant = block.currentQIndex
  const dcQ = dequant
  void dcQ
  for (let c = 0; c < eob; c++) {
    const pos = scan[c]!
    let lev = levels[pos]!
    if (lev) {
      let sign: number
      if (c === 0) {
        sign = av1ReadSymbol(tile.sink, tile.cdf.dcSign[planeType]![txb.dcSign]!, 2, 'dc_sign', txb.dcSign)
      } else {
        sign = tile.sink.decoder.decodeLiteral(1)
      }
      if (lev >= MAX_BASE_BR_RANGE) {
        let x = 1
        let length = 0
        let bit = 0
        while (!bit) {
          bit = tile.sink.decoder.decodeLiteral(1)
          length++
          if (length > 20) throw new Error('AV1 golomb code is unreasonably long')
        }
        for (let i = 0; i < length - 1; i++) x = (x << 1) + tile.sink.decoder.decodeLiteral(1)
        lev += x - 1
      }
      if (c === 0) dcVal = sign ? -lev : lev
      lev &= 0xfffff
      const token = tokenByScan.get(c)
      if (token) {
        token.value = sign ? -lev : lev
        token.kind = lev === 0 ? 'zero' : 'coeff'
      }
      culLevel += lev
      const isDc = pos === 0
      const q = isDc ? tile.header.quant.baseQIdx : tile.header.quant.baseQIdx
      void q
      let dq = 0
      if (plane === 0) {
        const qindex = block.currentQIndex + (isDc ? tile.header.quant.deltaQYDc : 0)
        dq = isDc ? dcQuant(qindex) : acQuant(qindex)
      } else {
        const dcDelta = plane === 1 ? tile.header.quant.deltaQUDc : tile.header.quant.deltaQVDc
        const acDelta = plane === 1 ? tile.header.quant.deltaQUAc : tile.header.quant.deltaQVAc
        const qindex = block.currentQIndex + (isDc ? dcDelta : acDelta)
        dq = isDc ? dcQuant(qindex) : acQuant(qindex)
      }
      dq = av1QMatrixDequant(dq, qmLevel, plane, txSize, txType, pos, qmEnabled)
      let dqCoeff = (lev * dq) & 0xffffff
      // libaom's av1_get_tx_scale uses the UNADJUSTED transform area
      // (64x64 -> 2, 32x32 -> 1); the coefficient buffer may be the
      // adjusted 32x32 low-frequency quadrant.
      const txArea = av1TxSizeWide[txSize]! * av1TxSizeHigh[txSize]!
      const shift = (txArea > 256 ? 1 : 0) + (txArea > 1024 ? 1 : 0)
      dqCoeff = dqCoeff >> shift
      if (sign) dqCoeff = -dqCoeff
      values[pos] = clamp(dqCoeff, -(1 << 15), (1 << 15) - 1)
    }
  }
  culLevel = Math.min(COEFF_CONTEXT_MASK, culLevel)
  if (dcVal < 0) culLevel |= 1 << 3
  else if (dcVal > 0) culLevel += 2 << 3
  writeEntropyContext(tile, plane, txSize, culLevel, entropyRow, entropyCol)
  void blockIndex
  return { culLevel, eob, txType, values }
}

import { av1AcQlookupQTX, av1DcQlookupQTX } from './tables'
function dcQuant(qindex: number): number {
  return av1DcQlookupQTX[clamp(qindex, 0, 255)]!
}
function acQuant(qindex: number): number {
  return av1AcQlookupQTX[clamp(qindex, 0, 255)]!
}

function readDeltaQIndex(tile: TileDecoder): number {
  let abs = av1ReadSymbol(tile.sink, tile.cdf.deltaQ, 4, 'delta_q', 0)
  if (abs >= 3) {
    const remBits = tile.sink.decoder.decodeLiteral(3) + 1
    const threshold = (1 << remBits) + 1
    abs = tile.sink.decoder.decodeLiteral(remBits) + threshold
  }
  if (abs === 0) return 0
  const sign = tile.sink.decoder.decodeLiteral(1)
  return sign ? -abs : abs
}

function readDeltaLfLevel(tile: TileDecoder, cdf: Cdf, context: number): number {
  let abs = av1ReadSymbol(tile.sink, cdf, 4, 'delta_lf', context)
  if (abs >= 3) {
    const remBits = tile.sink.decoder.decodeLiteral(3) + 1
    const threshold = (1 << remBits) + 1
    abs = tile.sink.decoder.decodeLiteral(remBits) + threshold
  }
  if (abs === 0) return 0
  const sign = tile.sink.decoder.decodeLiteral(1)
  return sign ? -abs : abs
}

/** libaom's read_cdef: the first non-skipped block of each 64x64 CDEF
 *  unit carries the unit's strength index (cdef_bits literal bits). */
function readCdef(tile: TileDecoder, miRow: number, miCol: number, skip: boolean): void {
  const header = tile.header
  if (header.codedLossless || header.allowIntrabc) return
  const mibSize = tile.seq.use128x128Superblock ? 32 : 16
  if ((miRow & (mibSize - 1)) === 0 && (miCol & (mibSize - 1)) === 0) {
    tile.cdefTransmitted = [false, false, false, false]
  }
  const rowIn = (miRow & 16) !== 0
  const colIn = (miCol & 16) !== 0
  const index = tile.seq.use128x128Superblock ? (colIn ? 1 : 0) + (rowIn ? 2 : 0) : 0
  if (!tile.cdefTransmitted[index] && !skip) {
    const strength = header.cdef.bits > 0 ? tile.sink.decoder.decodeLiteral(header.cdef.bits) : 0
    const unitX = Math.floor(miCol / 16) * 8
    const unitY = Math.floor(miRow / 16) * 8
    tile.cdefStrength.set(`${unitX},${unitY}`, strength)
    tile.cdefTransmitted[index] = true
  }
}

/** libaom's read_delta_q_params: the delta is read only at the top-left
 *  MI of a superblock, and skipped for a fully-skipped superblock. */
function readDeltaQParams(
  tile: TileDecoder,
  bsize: number,
  miRow: number,
  miCol: number,
  skip: boolean,
): void {
  const header = tile.header
  if (!header.deltaQPresent) return
  const mibSize = tile.seq.use128x128Superblock ? 32 : 16
  const sbBsize = tile.seq.use128x128Superblock ? BLOCK_128X128 : BLOCK_64X64
  const atSuperblockOrigin = (miCol & (mibSize - 1)) === 0 && (miRow & (mibSize - 1)) === 0
  if ((bsize !== sbBsize || !skip) && atSuperblockOrigin) {
    tile.currentBaseQIndex = clamp(
      tile.currentBaseQIndex + readDeltaQIndex(tile) * header.deltaQRes,
      1,
      255,
    )
    if (header.deltaLfPresent) {
      if (header.deltaLfMulti) {
        // FRAME_LF_COUNT is 4 for color (Y vertical/horizontal, U,
        // V) and 2 for monochrome (Y vertical/horizontal only).
        const lfCount = tile.seq.color.numPlanes > 1 ? 4 : 2
        for (let i = 0; i < lfCount; i++) {
          tile.deltaLf[i] = clamp(
            tile.deltaLf[i]! + readDeltaLfLevel(tile, tile.cdf.deltaLfMulti[i]!, i) * header.deltaLfRes,
            -63,
            63,
          )
        }
      } else {
        tile.deltaLfFromBase = clamp(
          tile.deltaLfFromBase + readDeltaLfLevel(tile, tile.cdf.deltaLf, 0) * header.deltaLfRes,
          -63,
          63,
        )
      }
    }
  }
}

const SEG_LVL_ALT_Q = 0
const SEG_LVL_REF_FRAME = 5
const SEG_LVL_SKIP = 6
const SEG_LVL_GLOBALMV = 7
const MAX_SEGMENTS = 8

function segFeatureActive(tile: TileDecoder, segmentId: number, feature: number): boolean {
  const seg = tile.header.segmentation
  return seg.enabled && seg.featureEnabled[segmentId]?.[feature] === true
}

function segFeatureValue(tile: TileDecoder, segmentId: number, feature: number): number {
  return tile.header.segmentation.featureData[segmentId]?.[feature] ?? 0
}

function segmentQIndex(tile: TileDecoder, segmentId: number): number {
  let q = tile.currentBaseQIndex
  if (segFeatureActive(tile, segmentId, SEG_LVL_ALT_Q)) {
    q += segFeatureValue(tile, segmentId, SEG_LVL_ALT_Q)
  }
  return clamp(q, 0, 255)
}

function deltaState(
  tile: TileDecoder,
  segmentId: number,
): { currentQIndex: number; deltaLfFromBase: number; deltaLf: number[] } {
  return {
    currentQIndex: segmentQIndex(tile, segmentId),
    deltaLfFromBase: tile.deltaLfFromBase,
    deltaLf: tile.deltaLf.slice(),
  }
}

function setSegmentId(
  tile: TileDecoder,
  miRow: number,
  miCol: number,
  bsize: number,
  segmentId: number,
): void {
  const bw = av1MiSizeWide[bsize]!
  const bh = av1MiSizeHigh[bsize]!
  const xEnd = Math.min(tile.miCols, miCol + bw)
  const yEnd = Math.min(tile.miRows, miRow + bh)
  for (let r = miRow; r < yEnd; r++) {
    tile.segMap.fill(segmentId, r * tile.miCols + miCol, r * tile.miCols + xEnd)
  }
}

function previousSegMapFor(tile: TileDecoder): Uint8Array | null {
  return tile.prevSegMap
}

function predictedSegmentId(
  tile: TileDecoder,
  miRow: number,
  miCol: number,
  bsize: number,
): number {
  const map = previousSegMapFor(tile)
  if (!map) return 0
  const bw = av1MiSizeWide[bsize]!
  const bh = av1MiSizeHigh[bsize]!
  const xEnd = Math.min(tile.miCols, miCol + bw)
  const yEnd = Math.min(tile.miRows, miRow + bh)
  let id = MAX_SEGMENTS - 1
  for (let r = miRow; r < yEnd; r++) {
    for (let c = miCol; c < xEnd; c++) id = Math.min(id, map[r * tile.miCols + c]!)
  }
  return id
}

function negDeinterleave(diff: number, ref: number, max: number): number {
  if (ref === 0) return diff
  if (ref >= max - 1) return max - diff - 1
  if (2 * ref < max) {
    if (diff <= 2 * ref) return (diff & 1) ? ref + ((diff + 1) >> 1) : ref - (diff >> 1)
    return diff
  }
  if (diff <= 2 * (max - ref - 1)) {
    return (diff & 1) ? ref + ((diff + 1) >> 1) : ref - (diff >> 1)
  }
  return max - (diff + 1)
}

/** libaom's av1_get_spatial_seg_pred: the CDF context and the spatial
 *  predictor come from the already-decoded current-frame segment map. */
function spatialSegmentPrediction(
  tile: TileDecoder,
  miRow: number,
  miCol: number,
): { pred: number; cdfIndex: number } {
  const up = miRow > tile.tileMiRowStart
  const left = miCol > tile.tileMiColStart
  const at = (r: number, c: number): number => tile.segMap[r * tile.miCols + c]!
  const prevUl = up && left ? at(miRow - 1, miCol - 1) : -1
  const prevU = up ? at(miRow - 1, miCol) : -1
  const prevL = left ? at(miRow, miCol - 1) : -1
  let cdfIndex: number
  if (prevUl < 0) cdfIndex = 0
  else if (prevUl === prevU && prevUl === prevL) cdfIndex = 2
  else if (prevUl === prevU || prevUl === prevL || prevU === prevL) cdfIndex = 1
  else cdfIndex = 0
  let pred: number
  if (prevU < 0) pred = prevL < 0 ? 0 : prevL
  else if (prevL < 0) pred = prevU
  else pred = prevUl === prevU ? prevU : prevL
  return { pred, cdfIndex }
}

function readSegmentId(
  tile: TileDecoder,
  miRow: number,
  miCol: number,
  skip: boolean,
): number {
  const { pred, cdfIndex } = spatialSegmentPrediction(tile, miRow, miCol)
  if (skip) return pred
  const coded = av1ReadSymbol(
    tile.sink, tile.cdf.spatialPredSeg[cdfIndex]!, MAX_SEGMENTS, 'segment_id', cdfIndex,
  )
  const lastActive = tile.header.segmentation.lastActiveSegId
  const id = negDeinterleave(coded, pred, lastActive + 1)
  if (id < 0 || id > lastActive) {
    throw new Error(`AV1 corrupted segment id ${id} (last active ${lastActive})`)
  }
  return id
}

function readIntraSegmentId(
  tile: TileDecoder,
  bsize: number,
  miRow: number,
  miCol: number,
  skip: boolean,
): number {
  if (!tile.header.segmentation.enabled) return 0
  const id = readSegmentId(tile, miRow, miCol, skip)
  setSegmentId(tile, miRow, miCol, bsize, id)
  return id
}

function readInterSegmentId(
  tile: TileDecoder,
  bsize: number,
  miRow: number,
  miCol: number,
  preskip: boolean,
  skip: boolean,
): { id: number; predicted: boolean } {
  const seg = tile.header.segmentation
  if (!seg.enabled) return { id: 0, predicted: false }
  if (!seg.updateMap) {
    // Copy the previous frame's map; the segment id is its minimum.
    const source = previousSegMapFor(tile)
    const bw = av1MiSizeWide[bsize]!
    const bh = av1MiSizeHigh[bsize]!
    const xEnd = Math.min(tile.miCols, miCol + bw)
    const yEnd = Math.min(tile.miRows, miRow + bh)
    for (let r = miRow; r < yEnd; r++) {
      for (let c = miCol; c < xEnd; c++) {
        tile.segMap[r * tile.miCols + c] = source ? source[r * tile.miCols + c]! : 0
      }
    }
    return { id: predictedSegmentId(tile, miRow, miCol, bsize), predicted: false }
  }
  if (preskip) {
    if (!seg.segIdPreSkip) return { id: 0, predicted: false }
  } else if (skip) {
    const id = readSegmentId(tile, miRow, miCol, true)
    setSegmentId(tile, miRow, miCol, bsize, id)
    return { id, predicted: false }
  }
  let id: number
  let predicted = false
  if (seg.temporalUpdate) {
    const { above, left } = neighborInfo(tile, miRow, miCol)
    const ctx = (above?.segIdPredicted ? 1 : 0) + (left?.segIdPredicted ? 1 : 0)
    predicted = av1ReadSymbol(
      tile.sink, tile.cdf.segmentPred[ctx]!, 2, 'seg_id_predicted', ctx,
    ) !== 0
    id = predicted
      ? predictedSegmentId(tile, miRow, miCol, bsize)
      : readSegmentId(tile, miRow, miCol, false)
  } else {
    id = readSegmentId(tile, miRow, miCol, false)
  }
  setSegmentId(tile, miRow, miCol, bsize, id)
  return { id, predicted }
}

/** libaom's av1_find_ref_dv: when no already-coded IBC neighbour
 *  supplies a DV, point one superblock up (or left with the required
 *  wavefront delay) so the source is guaranteed to be decoded. */
function findIntrabcRefDv(tile: TileDecoder, miRow: number): Mv {
  const mibSize = tile.seq.use128x128Superblock ? 32 : 16
  if (miRow - mibSize < tile.tileMiRowStart) {
    return { row: 0, col: (-4 * mibSize - 256) * 8 }
  }
  return { row: (-4 * mibSize) * 8, col: 0 }
}

/** Port of av1_is_dv_valid. IBC may only copy from the current tile's
 *  already-decoded wavefront; the 256-pixel delay is the hardware
 *  constraint that keeps the source ahead of the decode. */
function isIntrabcDvValid(
  tile: TileDecoder,
  dv: Mv,
  bsize: number,
  miRow: number,
  miCol: number,
): boolean {
  const bw = av1BlockWidth(bsize)
  const bh = av1BlockHeight(bsize)
  if ((dv.row & 7) !== 0 || (dv.col & 7) !== 0) return false
  const srcTop = miRow * 4 * 8 + dv.row
  const tileTop = tile.tileMiRowStart * 4 * 8
  if (srcTop < tileTop) return false
  const srcLeft = miCol * 4 * 8 + dv.col
  const tileLeft = tile.tileMiColStart * 4 * 8
  if (srcLeft < tileLeft) return false
  const srcBottom = (miRow * 4 + bh) * 8 + dv.row
  const tileBottom = tile.tileMiRowEnd * 4 * 8
  if (srcBottom > tileBottom) return false
  const srcRight = (miCol * 4 + bw) * 8 + dv.col
  const tileRight = tile.tileMiColEnd * 4 * 8
  if (srcRight > tileRight) return false

  if (isChromaRef(miRow, miCol, bsize, tile.seq)) {
    if (bw < 8 && tile.seq.color.subsamplingX && srcLeft < tileLeft + 4 * 8) return false
    if (bh < 8 && tile.seq.color.subsamplingY && srcTop < tileTop + 4 * 8) return false
  }

  const mibSizeLog2 = tile.seq.use128x128Superblock ? 5 : 4
  const maxMibSize = 1 << mibSizeLog2
  const activeSbRow = miRow >> mibSizeLog2
  const activeSb64Col = (miCol * 4) >> 6
  const sbSize = maxMibSize * 4
  const srcSbRow = Math.floor((srcBottom / 8 - 1) / sbSize)
  const srcSb64Col = Math.floor((srcRight / 8 - 1) / 64)
  const totalSb64PerRow = Math.floor((tile.tileMiColEnd - tile.tileMiColStart - 1) / 16) + 1
  const activeSb64 = activeSbRow * totalSb64PerRow + activeSb64Col
  const srcSb64 = srcSbRow * totalSb64PerRow + srcSb64Col
  if (srcSb64 >= activeSb64 - 4) return false

  const gradient = 1 + 4 + (sbSize > 64 ? 1 : 0)
  const wfOffset = gradient * (activeSbRow - srcSbRow)
  if (srcSbRow > activeSbRow || srcSb64Col >= activeSb64Col - 4 + wfOffset) return false
  return true
}

function readIntrabcBlockMode(
  tile: TileDecoder,
  bsize: number,
  miRow: number,
  miCol: number,
  skip: boolean,
  partition: number,
  segmentId: number,
): Av1BlockInfo {
  const widthMi = av1MiSizeWide[bsize]!
  const heightMi = av1MiSizeHigh[bsize]!
  const mvCtx = mvContextFor(tile)
  const query = { miRow, miCol, bsize, widthMi, heightMi, partition, gm0: { row: 0, col: 0 } }
  const refs = findSingleRefMvRefs(mvCtx, query, INTRA_FRAME)
  // av1_find_best_ref_mvs lowers both candidates before choosing.
  const nearest = lowerMvPrecision(refs.mvRefList[0], false, false)
  const near = lowerMvPrecision(refs.mvRefList[1], false, false)
  let dvRef = nearest.row === 0 && nearest.col === 0 ? near : nearest
  if (dvRef.row === 0 && dvRef.col === 0) dvRef = findIntrabcRefDv(tile, miRow)
  // DV is integer-pel; libaom validates before truncating to full pixels.
  const dvAligned = (dvRef.row & 7) === 0 && (dvRef.col & 7) === 0
  dvRef = {
    row: (dvRef.row >> 3) * 8,
    col: (dvRef.col >> 3) * 8,
  }
  const mv = readMv(tile, dvRef, -1, tile.cdf.ndvc)
  if (!dvAligned || !isIntrabcDvValid(tile, mv, bsize, miRow, miCol)) {
    throw new Error('AV1 intra block copy has an invalid displacement vector (corrupt frame)')
  }
  const txSize = tile.header.losslessSegments[segmentId]
    ? 0
    : txSizeFromTxMode(bsize, tile.header.txMode)
  const block: Av1BlockInfo = {
    miRow, miCol, bsize, mode: 0, uvMode: 0, angleY: 0, angleUv: 0,
    skip, txSize,
    txType: 0,
    x: miCol * 4, y: miRow * 4,
    width: av1BlockWidth(bsize), height: av1BlockHeight(bsize),
    widthMi, heightMi,
    stepIndex: 0,
    paletteY: 0, paletteUv: 0, cflAlphaIdx: 0, cflSigns: 0,
    useFilterIntra: false, filterIntraMode: 0,
    isInter: true, useIntrabc: true,
    segmentId,
    refFrame: INTRA_FRAME, refFrame1: NONE_FRAME,
    mv, mv1: { row: 0, col: 0 },
    interpFilterY: 3, interpFilterX: 3,
    motionMode: 0, interIntra: false, interIntraMode: 0,
    useWedgeInterintra: false, interIntraWedgeIndex: 0,
    compoundType: 0, compGroupIdx: 0, compoundIdx: 1,
    wedgeIndex: 0, wedgeSign: 0, maskType: 0,
    partition, skipMode: false,
    ...deltaState(tile, segmentId),
  }
  if (tile.header.txMode === 2 && !skip) {
    readInterTxSizes(tile, block)
  } else {
    updateTxfmContexts(tile, txSize, bsize, miRow, miCol, skip, true)
  }
  return block
}

const PALETTE_MAX_SIZE = 8

function paletteBsizeContext(bsize: number): number {
  return av1NumPelsLog2Lookup[bsize]! - av1NumPelsLog2Lookup[BLOCK_8X8]!
}

function paletteModeContext(tile: TileDecoder, miRow: number, miCol: number): number {
  const above = miRow > tile.tileMiRowStart ? tile.miGrid[(miRow - 1) * tile.miCols + miCol] : null
  const left = miCol > tile.tileMiColStart ? tile.miGrid[miRow * tile.miCols + miCol - 1] : null
  return (above && above.paletteY > 0 ? 1 : 0) + (left && left.paletteY > 0 ? 1 : 0)
}

function paletteAddToCache(cache: number[], value: number): void {
  if (cache.length > 0 && cache[cache.length - 1] === value) return
  cache.push(value)
}

/** libaom's av1_get_palette_cache: merge the sorted palette lists of
 *  the above and left blocks, excluding duplicates. */
function paletteCache(
  tile: TileDecoder,
  plane: number,
  miRow: number,
  miCol: number,
): number[] {
  const row = miRow * 4
  const above = row % 64 !== 0 && miRow > tile.tileMiRowStart
    ? tile.miGrid[(miRow - 1) * tile.miCols + miCol]
    : null
  const left = miCol > tile.tileMiColStart ? tile.miGrid[miRow * tile.miCols + miCol - 1] : null
  const aboveColors = plane === 0 ? above?.paletteColorsY : above?.paletteColorsU
  const leftColors = plane === 0 ? left?.paletteColorsY : left?.paletteColorsU
  const aboveSize = plane === 0 ? above?.paletteY ?? 0 : above?.paletteUv ?? 0
  const leftSize = plane === 0 ? left?.paletteY ?? 0 : left?.paletteUv ?? 0
  if (aboveSize === 0 && leftSize === 0) return []
  const cache: number[] = []
  let ai = 0
  let li = 0
  let an = aboveSize
  let ln = leftSize
  while (an > 0 && ln > 0) {
    const a = aboveColors![ai]!
    const l = leftColors![li]!
    if (l < a) {
      paletteAddToCache(cache, l)
      li++
      ln--
    } else {
      paletteAddToCache(cache, a)
      ai++
      an--
      if (l === a) {
        li++
        ln--
      }
    }
  }
  while (an-- > 0) paletteAddToCache(cache, aboveColors![ai++]!)
  while (ln-- > 0) paletteAddToCache(cache, leftColors![li++]!)
  return cache
}

function mergePaletteColors(colors: number[], cached: number[], n: number, nCached: number): void {
  if (nCached === 0) return
  let cacheIdx = 0
  let transIdx = nCached
  for (let i = 0; i < n; i++) {
    if (cacheIdx < nCached && (transIdx >= n || cached[cacheIdx]! <= colors[transIdx]!)) {
      colors[i] = cached[cacheIdx++]!
    } else {
      colors[i] = colors[transIdx++]!
    }
  }
}

function ceilLog2(value: number): number {
  if (value < 2) return 0
  return 32 - Math.clz32(value - 1)
}

function readPaletteColorsY(
  tile: TileDecoder,
  n: number,
  miRow: number,
  miCol: number,
): number[] {
  const bitDepth = 8
  const cache = paletteCache(tile, 0, miRow, miCol)
  const colors = new Array<number>(PALETTE_MAX_SIZE).fill(0)
  const cached: number[] = []
  let idx = 0
  for (let i = 0; i < cache.length && idx < n; i++) {
    if (tile.sink.decoder.decodeLiteral(1)) cached[idx++] = cache[i]!
  }
  if (idx < n) {
    const nCached = idx
    colors[idx++] = tile.sink.decoder.decodeLiteral(bitDepth)
    if (idx < n) {
      let bits = bitDepth - 3 + tile.sink.decoder.decodeLiteral(2)
      let range = (1 << bitDepth) - colors[idx - 1]! - 1
      for (; idx < n; idx++) {
        const delta = tile.sink.decoder.decodeLiteral(bits) + 1
        colors[idx] = clamp(colors[idx - 1]! + delta, 0, (1 << bitDepth) - 1)
        range -= colors[idx]! - colors[idx - 1]!
        bits = Math.min(bits, ceilLog2(range))
      }
    }
    mergePaletteColors(colors, cached, n, nCached)
  } else {
    for (let i = 0; i < n; i++) colors[i] = cached[i]!
  }
  return colors
}

function readPaletteColorsUv(
  tile: TileDecoder,
  n: number,
  miRow: number,
  miCol: number,
): { u: number[]; v: number[] } {
  const bitDepth = 8
  const cache = paletteCache(tile, 1, miRow, miCol)
  const u = new Array<number>(PALETTE_MAX_SIZE).fill(0)
  const v = new Array<number>(PALETTE_MAX_SIZE).fill(0)
  const cached: number[] = []
  let idx = 0
  for (let i = 0; i < cache.length && idx < n; i++) {
    if (tile.sink.decoder.decodeLiteral(1)) cached[idx++] = cache[i]!
  }
  if (idx < n) {
    const nCached = idx
    u[idx++] = tile.sink.decoder.decodeLiteral(bitDepth)
    if (idx < n) {
      let bits = bitDepth - 3 + tile.sink.decoder.decodeLiteral(2)
      let range = (1 << bitDepth) - u[idx - 1]!
      for (; idx < n; idx++) {
        const delta = tile.sink.decoder.decodeLiteral(bits)
        u[idx] = clamp(u[idx - 1]! + delta, 0, (1 << bitDepth) - 1)
        range -= u[idx]! - u[idx - 1]!
        bits = Math.min(bits, ceilLog2(range))
      }
    }
    mergePaletteColors(u, cached, n, nCached)
  } else {
    for (let i = 0; i < n; i++) u[i] = cached[i]!
  }

  if (tile.sink.decoder.decodeLiteral(1)) {
    const maxVal = 1 << bitDepth
    let bits = bitDepth - 4 + tile.sink.decoder.decodeLiteral(2)
    v[0] = tile.sink.decoder.decodeLiteral(bitDepth)
    for (let i = 1; i < n; i++) {
      let delta = tile.sink.decoder.decodeLiteral(bits)
      if (delta && tile.sink.decoder.decodeLiteral(1)) delta = -delta
      let value = v[i - 1]! + delta
      if (value < 0) value += maxVal
      if (value >= maxVal) value -= maxVal
      v[i] = value
    }
  } else {
    for (let i = 0; i < n; i++) v[i] = tile.sink.decoder.decodeLiteral(bitDepth)
  }
  return { u, v }
}

interface PaletteColorContext {
  context: number
  colorOrder: number[]
}

/** libaom's av1_get_palette_color_index_context. */
function paletteColorIndexContext(
  map: Uint8Array,
  stride: number,
  r: number,
  c: number,
  paletteSize: number,
): PaletteColorContext {
  const neighbors = [
    c - 1 >= 0 ? map[r * stride + c - 1]! : -1,
    c - 1 >= 0 && r - 1 >= 0 ? map[(r - 1) * stride + c - 1]! : -1,
    r - 1 >= 0 ? map[(r - 1) * stride + c]! : -1,
  ]
  const scores = new Array<number>(PALETTE_MAX_SIZE + 10).fill(0)
  const weights = [2, 1, 2]
  for (let i = 0; i < 3; i++) {
    const neighbor = neighbors[i]!
    if (neighbor >= 0) scores[neighbor]! += weights[i]!
  }
  const colorOrder = new Array<number>(PALETTE_MAX_SIZE)
  const inverse = new Array<number>(PALETTE_MAX_SIZE)
  for (let i = 0; i < PALETTE_MAX_SIZE; i++) {
    colorOrder[i] = i
    inverse[i] = i
  }
  for (let i = 0; i < 3; i++) {
    let max = scores[i]!
    let maxIdx = i
    for (let j = i + 1; j < paletteSize; j++) {
      if (scores[j]! > max) {
        max = scores[j]!
        maxIdx = j
      }
    }
    if (maxIdx !== i) {
      const maxScore = scores[maxIdx]!
      const maxColorOrder = colorOrder[maxIdx]!
      for (let k = maxIdx; k > i; k--) {
        scores[k] = scores[k - 1]!
        colorOrder[k] = colorOrder[k - 1]!
        inverse[colorOrder[k]!] = k
      }
      scores[i] = maxScore
      colorOrder[i] = maxColorOrder
      inverse[colorOrder[i]!] = i
    }
  }
  const multipliers = [1, 2, 2]
  let hash = 0
  for (let i = 0; i < 3; i++) hash += scores[i]! * multipliers[i]!
  const context = av1PaletteColorIndexContextLookup[hash] ?? -1
  if (context < 0) throw new Error(`AV1 invalid palette color-index context hash ${hash}`)
  return { context, colorOrder }
}

function readUniform(tile: TileDecoder, n: number): number {
  const l = 32 - Math.clz32(n)
  const m = (1 << l) - n
  const v = tile.sink.decoder.decodeLiteral(l - 1)
  if (v < m) return v
  return (v << 1) - m + tile.sink.decoder.decodeLiteral(1)
}

function paletteDimensions(
  tile: TileDecoder,
  bsize: number,
  plane: number,
  miRow: number,
  miCol: number,
): { width: number; height: number; rows: number; cols: number } {
  const blockWidth = av1MiSizeWide[bsize]! * 4
  const blockHeight = av1MiSizeHigh[bsize]! * 4
  const blockRows = Math.max(0, Math.min(blockHeight, (tile.miRows - miRow) * 4))
  const blockCols = Math.max(0, Math.min(blockWidth, (tile.miCols - miCol) * 4))
  const { ssX, ssY } = planeSubsampling(tile.seq, plane)
  const planeWidth = blockWidth >> ssX
  const planeHeight = blockHeight >> ssY
  const sub8x = plane > 0 && planeWidth < 4
  const sub8y = plane > 0 && planeHeight < 4
  return {
    width: planeWidth + (sub8x ? 2 : 0),
    height: planeHeight + (sub8y ? 2 : 0),
    rows: (blockRows >> ssY) + (sub8y ? 2 : 0),
    cols: (blockCols >> ssX) + (sub8x ? 2 : 0),
  }
}

/** libaom's av1_decode_palette_tokens: a wavefront walk over the
 *  block's color-index map, with the last row/column replicated into
 *  the padded map area. */
function readPaletteTokens(
  tile: TileDecoder,
  block: Av1BlockInfo,
  plane: number,
): { map: Uint8Array; stride: number } | null {
  const n = plane === 0 ? block.paletteY : block.paletteUv
  if (n === 0) return null
  const { width, height, rows, cols } = paletteDimensions(tile, block.bsize, plane, block.miRow, block.miCol)
  const map = new Uint8Array(width * height)
  map[0] = readUniform(tile, n)
  const cdf = plane === 0 ? tile.cdf.paletteYColorIndex : tile.cdf.paletteUvColorIndex
  const field = plane === 0 ? 'palette_color_y' : 'palette_color_uv'
  for (let i = 1; i < rows + cols - 1; i++) {
    for (let j = Math.min(i, cols - 1); j >= Math.max(0, i - rows + 1); j--) {
      const r = i - j
      const { context, colorOrder } = paletteColorIndexContext(map, width, r, j, n)
      const colorIdx = av1ReadSymbol(tile.sink, cdf[n - 2]![context]!, n, field, context)
      map[r * width + j] = colorOrder[colorIdx]!
    }
  }
  if (cols < width) {
    for (let i = 0; i < rows; i++) {
      map.fill(map[i * width + cols - 1]!, i * width + cols, i * width + width)
    }
  }
  for (let i = rows; i < height; i++) {
    map.set(map.subarray((rows - 1) * width, rows * width), i * width)
  }
  return { map, stride: width }
}

function readIntraBlockMode(
  tile: TileDecoder,
  bsize: number,
  miRow: number,
  miCol: number,
  opts: { skip?: boolean; interFrame?: boolean; partition?: number; segmentId?: number } = {},
): Av1BlockInfo {
  const { above, left } = neighborInfo(tile, miRow, miCol)
  let segmentId: number
  let skip: boolean
  if (opts.interFrame) {
    segmentId = opts.segmentId ?? 0
    skip = opts.skip ?? false
  } else {
    segmentId = tile.header.segmentation.segIdPreSkip
      ? readIntraSegmentId(tile, bsize, miRow, miCol, false)
      : 0
    skip = readSkipTxfm(tile, miRow, miCol, segmentId)
    if (!tile.header.segmentation.segIdPreSkip) {
      segmentId = readIntraSegmentId(tile, bsize, miRow, miCol, skip)
    }
    // Keyframes read CDEF/delta after skip; the inter path has already
    // read them before deciding is_inter.
    readCdef(tile, miRow, miCol, skip)
    readDeltaQParams(tile, bsize, miRow, miCol, skip)
  }
  if (tile.header.allowIntrabc) {
    const useIntrabc = av1ReadSymbol(tile.sink, tile.cdf.intrabc, 2, 'intrabc', 0) !== 0
    if (useIntrabc) {
      return readIntrabcBlockMode(tile, bsize, miRow, miCol, skip, opts.partition ?? 0, segmentId)
    }
  }
  const aboveMode = above?.mode ?? 0
  const leftMode = left?.mode ?? 0
  const modeCtx = av1IntraModeContext[aboveMode]! * 5 + av1IntraModeContext[leftMode]!
  void modeCtx
  const yCdf = opts.interFrame
    ? tile.cdf.ifYMode[av1SizeGroupLookup[bsize]!]!
    : tile.cdf.kfYMode[av1IntraModeContext[aboveMode]!]![av1IntraModeContext[leftMode]!]!
  const mode = av1ReadSymbol(tile.sink, yCdf, 13, 'y_mode', modeCtx)
  let angleY = 0
  if (bsize >= BLOCK_8X8 && mode >= 1 && mode <= 8) {
    angleY = av1ReadSymbol(tile.sink, tile.cdf.angleDelta[mode - 1]!, 7, 'angle_delta_y', mode - 1) - 3
  }
  const chromaRef = isChromaRef(miRow, miCol, bsize, tile.seq)
  let uvMode = 0
  let angleUv = 0
  let cflAlphaIdx = 0
  let cflSigns = 0
  if (chromaRef) {
    // libaom's is_cfl_allowed: a lossless segment only allows CfL when
    // the chroma partition itself is 4x4; lossy blocks allow it for
    // luma partitions up to 32x32.
    const cflAllowed = tile.header.losslessSegments[segmentId]
      ? av1SsSizeLookup[bsize]![tile.seq.color.subsamplingX]![tile.seq.color.subsamplingY] === BLOCK_4X4 ? 1 : 0
      : av1BlockWidth(bsize) <= 32 && av1BlockHeight(bsize) <= 32 ? 1 : 0
    const uvCdf = tile.cdf.uvMode[cflAllowed]![mode]!
    const uvNsyms = cflAllowed ? 14 : 13
    uvMode = av1ReadSymbol(tile.sink, uvCdf, uvNsyms, 'uv_mode', mode)
    if (uvMode === 13) {
      const joint = av1ReadSymbol(tile.sink, tile.cdf.cflSign, 8, 'cfl_sign', 0)
      cflSigns = joint
      const signU = ((joint + 1) * 11) >> 5
      const signV = (joint + 1) - 3 * signU
      if (signU !== 0) {
        const actx = joint + 1 - 3
        cflAlphaIdx = av1ReadSymbol(tile.sink, tile.cdf.cflAlpha[actx]!, 16, 'cfl_alpha_u', actx) << 4
      }
      if (signV !== 0) {
        const actx = signV * 3 + signU - 3
        cflAlphaIdx += av1ReadSymbol(tile.sink, tile.cdf.cflAlpha[actx]!, 16, 'cfl_alpha_v', actx)
      }
    }
    const uvIntra = uvMode
    if (bsize >= BLOCK_8X8 && uvIntra >= 1 && uvIntra <= 8) {
      angleUv = av1ReadSymbol(tile.sink, tile.cdf.angleDelta[uvIntra - 1]!, 7, 'angle_delta_uv', uvIntra - 1) - 3
    }
  }
  let paletteY = 0
  let paletteUv = 0
  let paletteColorsY: number[] | undefined
  let paletteColorsU: number[] | undefined
  let paletteColorsV: number[] | undefined
  const paletteAllowed = tile.header.allowScreenContentTools &&
    av1BlockWidth(bsize) <= 64 && av1BlockHeight(bsize) <= 64 && bsize >= BLOCK_8X8
  if (paletteAllowed) {
    const bsizeCtx = paletteBsizeContext(bsize)
    if (mode === 0) {
      const pctx = paletteModeContext(tile, miRow, miCol)
      const hasPalette = av1ReadSymbol(
        tile.sink, tile.cdf.paletteYMode[bsizeCtx]![pctx]!, 2, 'palette_y_mode', pctx,
      ) !== 0
      if (hasPalette) {
        paletteY = av1ReadSymbol(
          tile.sink, tile.cdf.paletteYSize[bsizeCtx]!, 7, 'palette_y_size', bsizeCtx,
        ) + 2
        paletteColorsY = readPaletteColorsY(tile, paletteY, miRow, miCol)
      }
    }
    if (chromaRef && uvMode === 0) {
      const pctx = paletteY > 0 ? 1 : 0
      const hasPalette = av1ReadSymbol(
        tile.sink, tile.cdf.paletteUvMode[pctx]!, 2, 'palette_uv_mode', pctx,
      ) !== 0
      if (hasPalette) {
        paletteUv = av1ReadSymbol(
          tile.sink, tile.cdf.paletteUvSize[bsizeCtx]!, 7, 'palette_uv_size', bsizeCtx,
        ) + 2
        const colors = readPaletteColorsUv(tile, paletteUv, miRow, miCol)
        paletteColorsU = colors.u
        paletteColorsV = colors.v
      }
    }
  }
  // libaom's read_filter_intra_mode_info: only DC_PRED luma blocks
  // with no palette and a block size up to 32x32 carry the flag.
  let useFilterIntra = false
  let filterIntraMode = 0
  if (
    tile.seq.enableFilterIntra &&
    mode === 0 &&
    paletteY === 0 &&
    av1BlockWidth(bsize) <= 32 &&
    av1BlockHeight(bsize) <= 32
  ) {
    useFilterIntra = av1ReadSymbol(
      tile.sink, tile.cdf.filterIntra[bsize]!, 2, 'filter_intra', bsize,
    ) !== 0
    if (useFilterIntra) {
      filterIntraMode = av1ReadSymbol(
        tile.sink, tile.cdf.filterIntraMode, 5, 'filter_intra_mode', 0,
      )
    }
  }
  const block: Av1BlockInfo = {
    miRow, miCol, bsize, mode, uvMode, angleY, angleUv, skip, txSize: 0,
    txType: 0,
    x: miCol * 4, y: miRow * 4,
    width: av1BlockWidth(bsize), height: av1BlockHeight(bsize),
    widthMi: av1MiSizeWide[bsize]!, heightMi: av1MiSizeHigh[bsize]!,
    stepIndex: 0,
    paletteY, paletteUv, paletteColorsY, paletteColorsU, paletteColorsV,
    cflAlphaIdx, cflSigns,
    isInter: false, segmentId, refFrame: 0, refFrame1: -1, mv: { row: 0, col: 0 }, mv1: { row: 0, col: 0 },
    interpFilterY: 0, interpFilterX: 0, motionMode: 0, interIntra: false, interIntraMode: 0,
    useWedgeInterintra: false, interIntraWedgeIndex: 0,
    compoundType: 0, compGroupIdx: 0, compoundIdx: 1,
    wedgeIndex: 0, wedgeSign: 0, maskType: 0,
    partition: opts.partition ?? 0, skipMode: false,
    useFilterIntra, filterIntraMode,
    ...deltaState(tile, segmentId),
  }
  // Palette tokens are visited after mode info and before the transform
  // size/residual syntax.
  if (paletteY > 0) {
    const decoded = readPaletteTokens(tile, block, 0)!
    block.paletteMapY = decoded.map
    block.paletteMapStrideY = decoded.stride
  }
  if (paletteUv > 0) {
    const decoded = readPaletteTokens(tile, block, 1)!
    block.paletteMapUv = decoded.map
    block.paletteMapStrideUv = decoded.stride
  }
  const txSize = tile.header.losslessSegments[segmentId]
    ? 0
    : tile.header.txMode === 2
      ? readTxSize(tile, bsize, miRow, miCol)
      : txSizeFromTxMode(bsize, tile.header.txMode)
  block.txSize = txSize
  updateTxfmContexts(tile, txSize, bsize, miRow, miCol)
  return block
}

import { av1FimodeToIntradir, av1IntraModeContext } from './tables'

function av1BlockWidth(bsize: number): number {
  return av1MiSizeWide[bsize]! * 4
}
function av1BlockHeight(bsize: number): number {
  return av1MiSizeHigh[bsize]! * 4
}


function txSizeFromTxMode(bsize: number, txMode: number): number {
  const largest = av1TxModeToBiggestTxSize[txMode]!
  const maxRect = av1MaxTxsizeRectLookup[bsize]!
  if (bsize === 0) return Math.min(av1MaxTxsizeLookup[bsize]!, largest)
  if (av1TxsizeSqrMap[maxRect]! <= largest) return maxRect
  return largest
}

function txfmPartitionContext(
  tile: TileDecoder,
  miRow: number,
  miCol: number,
  bsize: number,
  txSize: number,
  blkRow: number,
  blkCol: number,
): number {
  if (txSize <= 0) return 0
  const txw = av1TxSizeWide[txSize]!
  const txh = av1TxSizeHigh[txSize]!
  const above = tile.aboveTxfm[miCol + blkCol]! < txw ? 1 : 0
  const left = tile.leftTxfm[(miRow + blkRow) & MAX_MIB_MASK]! < txh ? 1 : 0
  const maxDim = Math.max(av1BlockWidth(bsize), av1BlockHeight(bsize))
  const maxTxSize = maxDim >= 64 ? 4 : maxDim >= 32 ? 3 : maxDim >= 16 ? 2 : maxDim >= 8 ? 1 : 0
  const category = maxTxSize >= 1
    ? ((av1TxsizeSqrUpMap[txSize]! !== maxTxSize && maxTxSize > 1 ? 1 : 0) +
      (4 - maxTxSize) * 2)
    : 0
  return category * 3 + above + left
}

function txfmPartitionUpdate(
  tile: TileDecoder,
  miRow: number,
  miCol: number,
  blkRow: number,
  blkCol: number,
  txSize: number,
  txbSize: number,
): void {
  const contextBsize = av1TxsizeToBsize[txbSize]!
  const bw = av1MiSizeWide[contextBsize]!
  const bh = av1MiSizeHigh[contextBsize]!
  const txw = av1TxSizeWide[txSize]!
  const txh = av1TxSizeHigh[txSize]!
  for (let i = 0; i < bw; i++) tile.aboveTxfm[miCol + blkCol + i] = txw
  for (let i = 0; i < bh; i++) tile.leftTxfm[(miRow + blkRow + i) & MAX_MIB_MASK] = txh
}

function setInterTxSize(
  block: Av1BlockInfo,
  blkRow: number,
  blkCol: number,
  splitSize: number,
  valueSize: number,
): void {
  const sizes = block.interTxSizes
  if (!sizes) return
  // libaom's set_inter_tx_size fills the whole split region at the
  // finest transform-unit resolution; in particular, splitting an
  // 8x8 into 4x4 TUs writes all four cells, not one.
  for (let r = 0; r < av1TxSizeHighUnit[splitSize]!; r++) {
    for (let c = 0; c < av1TxSizeWideUnit[splitSize]!; c++) {
      const rr = blkRow + r
      const cc = blkCol + c
      if (rr < block.heightMi && cc < block.widthMi) sizes[rr * block.widthMi + cc] = valueSize
    }
  }
}

function readVartx(
  tile: TileDecoder,
  bsize: number,
  txSize: number,
  depth: number,
  blkRow: number,
  blkCol: number,
  block: Av1BlockInfo,
): void {
  const maxBlocksHigh = Math.min(av1MiSizeHigh[bsize]!, tile.miRows - block.miRow)
  const maxBlocksWide = Math.min(av1MiSizeWide[bsize]!, tile.miCols - block.miCol)
  if (blkRow >= maxBlocksHigh || blkCol >= maxBlocksWide) return
  if (depth === 2) {
    setInterTxSize(block, blkRow, blkCol, txSize, txSize)
    block.txSize = txSize
    txfmPartitionUpdate(tile, block.miRow, block.miCol, blkRow, blkCol, txSize, txSize)
    return
  }
  const ctx = txfmPartitionContext(tile, block.miRow, block.miCol, bsize, txSize, blkRow, blkCol)
  const isSplit = av1ReadSymbol(tile.sink, tile.cdf.txfmPartition[ctx]!, 2, 'tx_size', ctx) !== 0
  if (isSplit) {
    const sub = av1SubTxSizeMap[txSize]!
    if (sub === 0) {
      setInterTxSize(block, blkRow, blkCol, txSize, sub)
      block.txSize = sub
      txfmPartitionUpdate(tile, block.miRow, block.miCol, blkRow, blkCol, sub, txSize)
      return
    }
    const bsw = av1TxSizeWideUnit[sub]!
    const bsh = av1TxSizeHighUnit[sub]!
    for (let row = 0; row < av1TxSizeHighUnit[txSize]!; row += bsh) {
      for (let col = 0; col < av1TxSizeWideUnit[txSize]!; col += bsw) {
        readVartx(tile, bsize, sub, depth + 1, blkRow + row, blkCol + col, block)
      }
    }
  } else {
    setInterTxSize(block, blkRow, blkCol, txSize, txSize)
    block.txSize = txSize
    txfmPartitionUpdate(tile, block.miRow, block.miCol, blkRow, blkCol, txSize, txSize)
  }
}

function readInterTxSizes(tile: TileDecoder, block: Av1BlockInfo): void {
  if (tile.header.losslessSegments[block.segmentId]) {
    block.txSize = 0
    updateTxfmContexts(tile, 0, block.bsize, block.miRow, block.miCol, block.skip, true)
    return
  }
  if (tile.header.txMode !== 2 || block.skip) return
  if (block.bsize <= BLOCK_4X4) {
    // block_signals_txsize is false for 4x4: libaom reads no vartx
    // symbol but still updates the txfm contexts with the 4x4 size.
    // Skipping this left stale contexts that changed later vartx CDFs.
    updateTxfmContexts(tile, block.txSize, block.bsize, block.miRow, block.miCol, block.skip, true)
    return
  }
  const maxTx = av1MaxTxsizeRectLookup[block.bsize]!
  const bh = av1TxSizeHighUnit[maxTx]!
  const bw = av1TxSizeWideUnit[maxTx]!
  block.interTxSizes = new Array<number>(block.widthMi * block.heightMi).fill(maxTx)
  for (let row = 0; row < block.heightMi; row += bh) {
    for (let col = 0; col < block.widthMi; col += bw) {
      readVartx(tile, block.bsize, maxTx, 0, row, col, block)
    }
  }
}

function readSkipTxfm(
  tile: TileDecoder,
  miRow: number,
  miCol: number,
  segmentId: number,
): boolean {
  if (segFeatureActive(tile, segmentId, SEG_LVL_SKIP)) return true
  const hasAbove = miRow > tile.tileMiRowStart
  const hasLeft = miCol > tile.tileMiColStart
  const above = hasAbove ? tile.miGrid[(miRow - 1) * tile.miCols + miCol] : null
  const left = hasLeft ? tile.miGrid[miRow * tile.miCols + miCol - 1] : null
  const ctx = (above?.skip ? 1 : 0) + (left?.skip ? 1 : 0)
  const skipValue = av1ReadSymbol(tile.sink, tile.cdf.skipTxfm[ctx]!, 2, 'skip_txfm', ctx) !== 0
  return skipValue
}

function readIsInInter(
  tile: TileDecoder,
  miRow: number,
  miCol: number,
  segmentId: number,
): boolean {
  if (segFeatureActive(tile, segmentId, SEG_LVL_REF_FRAME)) {
    const frame = segFeatureValue(tile, segmentId, SEG_LVL_REF_FRAME)
    if (frame < LAST_FRAME) return false
    return frame !== INTRA_FRAME
  }
  if (segFeatureActive(tile, segmentId, SEG_LVL_GLOBALMV)) return true
  const hasAbove = miRow > tile.tileMiRowStart
  const hasLeft = miCol > tile.tileMiColStart
  const above = hasAbove ? tile.miGrid[(miRow - 1) * tile.miCols + miCol] : null
  const left = hasLeft ? tile.miGrid[miRow * tile.miCols + miCol - 1] : null
  let ctx: number
  if (hasAbove && hasLeft) {
    const aboveIntra = !above?.isInter
    const leftIntra = !left?.isInter
    ctx = aboveIntra && leftIntra ? 3 : aboveIntra || leftIntra ? 1 : 0
  } else if (hasAbove || hasLeft) {
    const edge = hasAbove ? above : left
    ctx = 2 * (!edge?.isInter ? 1 : 0)
  } else {
    ctx = 0
  }
  return av1ReadSymbol(tile.sink, tile.cdf.intraInter[ctx]!, 2, 'is_inter', ctx) !== 0
}

function readSkipMode(
  tile: TileDecoder,
  bsize: number,
  miRow: number,
  miCol: number,
  segmentId: number,
): boolean {
  if (!tile.header.skipModePresent) return false
  if (Math.min(av1MiSizeWide[bsize]!, av1MiSizeHigh[bsize]!) < 2) return false
  if (segFeatureActive(tile, segmentId, SEG_LVL_SKIP)) return false
  if (
    segFeatureActive(tile, segmentId, SEG_LVL_REF_FRAME) ||
    segFeatureActive(tile, segmentId, SEG_LVL_GLOBALMV)
  ) return false
  const ctx = skipModeContext(tile, miRow, miCol)
  return av1ReadSymbol(tile.sink, tile.cdf.skipMode[ctx]!, 2, 'skip_mode', ctx) !== 0
}

function refCountContext(a: number, b: number): number {
  return a === b ? 1 : a < b ? 0 : 2
}

const NONE_FRAME = -1
const INTRA_FRAME = 0
const LAST_FRAME = 1
const LAST2_FRAME = 2
const LAST3_FRAME = 3
const GOLDEN_FRAME = 4
const BWDREF_FRAME = 5
const ALTREF2_FRAME = 6
const ALTREF_FRAME = 7

function hasSecondRef(_ref0: number, ref1: number): boolean {
  return ref1 > INTRA_FRAME
}

function isBackwardRef(ref: number): boolean {
  return ref >= BWDREF_FRAME && ref <= ALTREF_FRAME
}

function hasUniCompRefs(ref0: number, ref1: number): boolean {
  return hasSecondRef(ref0, ref1) && !(isBackwardRef(ref0) !== isBackwardRef(ref1))
}

function neighborRefCounts(tile: TileDecoder, miRow: number, miCol: number): number[] {
  const counts = new Array<number>(8).fill(0)
  const hasAbove = miRow > tile.tileMiRowStart
  const hasLeft = miCol > tile.tileMiColStart
  const above = hasAbove ? tile.miGrid[(miRow - 1) * tile.miCols + miCol] : null
  const left = hasLeft ? tile.miGrid[miRow * tile.miCols + miCol - 1] : null
  for (const neighbor of [above, left]) {
    if (!neighbor?.isInter) continue
    if (neighbor.refFrame >= LAST_FRAME && neighbor.refFrame <= ALTREF_FRAME) counts[neighbor.refFrame]!++
    if (neighbor.refFrame1 >= LAST_FRAME && neighbor.refFrame1 <= ALTREF_FRAME) counts[neighbor.refFrame1]!++
  }
  return counts
}

function referenceModeContext(tile: TileDecoder, miRow: number, miCol: number): number {
  const hasAbove = miRow > tile.tileMiRowStart
  const hasLeft = miCol > tile.tileMiColStart
  const above = hasAbove ? tile.miGrid[(miRow - 1) * tile.miCols + miCol] : null
  const left = hasLeft ? tile.miGrid[miRow * tile.miCols + miCol - 1] : null
  const aboveComp = !!above?.isInter && hasSecondRef(above.refFrame, above.refFrame1)
  const leftComp = !!left?.isInter && hasSecondRef(left.refFrame, left.refFrame1)
  if (hasAbove && hasLeft) {
    if (!aboveComp && !leftComp) {
      return (isBackwardRef(above?.refFrame ?? INTRA_FRAME) ? 1 : 0) ^
        (isBackwardRef(left?.refFrame ?? INTRA_FRAME) ? 1 : 0)
    }
    if (!aboveComp) {
      return 2 + ((isBackwardRef(above?.refFrame ?? INTRA_FRAME) || !above?.isInter) ? 1 : 0)
    }
    if (!leftComp) {
      return 2 + ((isBackwardRef(left?.refFrame ?? INTRA_FRAME) || !left?.isInter) ? 1 : 0)
    }
    return 4
  }
  if (hasAbove || hasLeft) {
    const edge = hasAbove ? above : left
    return edge?.isInter && hasSecondRef(edge.refFrame, edge.refFrame1)
      ? 3
      : (isBackwardRef(edge?.refFrame ?? INTRA_FRAME) ? 1 : 0)
  }
  return 1
}

function compReferenceTypeContext(tile: TileDecoder, miRow: number, miCol: number): number {
  const hasAbove = miRow > tile.tileMiRowStart
  const hasLeft = miCol > tile.tileMiColStart
  const above = hasAbove ? tile.miGrid[(miRow - 1) * tile.miCols + miCol] : null
  const left = hasLeft ? tile.miGrid[miRow * tile.miCols + miCol - 1] : null
  if (hasAbove && hasLeft) {
    const aboveIntra = !above?.isInter
    const leftIntra = !left?.isInter
    if (aboveIntra && leftIntra) return 2
    if (aboveIntra || leftIntra) {
      const inter = aboveIntra ? left! : above!
      if (!hasSecondRef(inter.refFrame, inter.refFrame1)) return 2
      return 1 + 2 * (hasUniCompRefs(inter.refFrame, inter.refFrame1) ? 1 : 0)
    }
    const aSingle = !hasSecondRef(above!.refFrame, above!.refFrame1)
    const lSingle = !hasSecondRef(left!.refFrame, left!.refFrame1)
    if (aSingle && lSingle) {
      return 1 + 2 * (!(isBackwardRef(above!.refFrame) !== isBackwardRef(left!.refFrame)) ? 1 : 0)
    }
    if (lSingle || aSingle) {
      const comp = aSingle ? left! : above!
      const uni = hasUniCompRefs(comp.refFrame, comp.refFrame1)
      if (!uni) return 1
      const frfa = above!.refFrame
      const frfl = left!.refFrame
      return 3 + (!(isBackwardRef(frfa) !== isBackwardRef(frfl)) ? 1 : 0)
    }
    const aUni = hasUniCompRefs(above!.refFrame, above!.refFrame1)
    const lUni = hasUniCompRefs(left!.refFrame, left!.refFrame1)
    if (!aUni && !lUni) return 0
    if (!aUni || !lUni) return 2
    return 3 + (!((above!.refFrame === BWDREF_FRAME) !== (left!.refFrame === BWDREF_FRAME)) ? 1 : 0)
  }
  if (hasAbove || hasLeft) {
    const edge = (hasAbove ? above : left)!
    if (!edge.isInter) return 2
    if (!hasSecondRef(edge.refFrame, edge.refFrame1)) return 2
    return 4 * (hasUniCompRefs(edge.refFrame, edge.refFrame1) ? 1 : 0)
  }
  return 2
}

function uniCompRefContext(counts: number[], which: number): number {
  if (which === 0) {
    const fwd = counts[LAST_FRAME]! + counts[LAST2_FRAME]! + counts[LAST3_FRAME]! + counts[GOLDEN_FRAME]!
    const bwd = counts[BWDREF_FRAME]! + counts[ALTREF2_FRAME]! + counts[ALTREF_FRAME]!
    return refCountContext(fwd, bwd)
  }
  if (which === 1) {
    return refCountContext(
      counts[LAST2_FRAME]!,
      counts[LAST3_FRAME]! + counts[GOLDEN_FRAME]!,
    )
  }
  return refCountContext(counts[LAST3_FRAME]!, counts[GOLDEN_FRAME]!)
}

function compRefContext(counts: number[], which: number): number {
  if (which === 0) {
    return refCountContext(
      counts[LAST_FRAME]! + counts[LAST2_FRAME]!,
      counts[LAST3_FRAME]! + counts[GOLDEN_FRAME]!,
    )
  }
  if (which === 1) return refCountContext(counts[LAST_FRAME]!, counts[LAST2_FRAME]!)
  return refCountContext(counts[LAST3_FRAME]!, counts[GOLDEN_FRAME]!)
}

function compBwdRefContext(counts: number[], which: number): number {
  if (which === 0) {
    return refCountContext(
      counts[BWDREF_FRAME]! + counts[ALTREF2_FRAME]!,
      counts[ALTREF_FRAME]!,
    )
  }
  return refCountContext(counts[BWDREF_FRAME]!, counts[ALTREF2_FRAME]!)
}

function skipModeContext(tile: TileDecoder, miRow: number, miCol: number): number {
  const above = miRow > tile.tileMiRowStart ? tile.miGrid[(miRow - 1) * tile.miCols + miCol] : null
  const left = miCol > tile.tileMiColStart ? tile.miGrid[miRow * tile.miCols + miCol - 1] : null
  return (above?.skipMode ? 1 : 0) + (left?.skipMode ? 1 : 0)
}

const COMPOUND_MODE_CTX_MAP = [
  [0, 1, 1, 1, 1],
  [1, 2, 3, 4, 4],
  [4, 4, 5, 6, 7],
]

function compoundModeContext(modeContext: number): number {
  const newCtx = modeContext & 7
  const refCtx = (modeContext >> 4) & 31
  return COMPOUND_MODE_CTX_MAP[refCtx >> 1]![Math.min(newCtx, 4)]!
}

function readReferenceFrames(
  tile: TileDecoder,
  bsize: number,
  miRow: number,
  miCol: number,
  skipMode: boolean,
  segmentId: number,
): [number, number] {
  if (skipMode) {
    return [LAST_FRAME + tile.header.skipModeRef0, LAST_FRAME + tile.header.skipModeRef1]
  }
  if (segFeatureActive(tile, segmentId, SEG_LVL_REF_FRAME)) {
    return [segFeatureValue(tile, segmentId, SEG_LVL_REF_FRAME), NONE_FRAME]
  }
  if (
    segFeatureActive(tile, segmentId, SEG_LVL_SKIP) ||
    segFeatureActive(tile, segmentId, SEG_LVL_GLOBALMV)
  ) {
    return [LAST_FRAME, NONE_FRAME]
  }
  const counts = neighborRefCounts(tile, miRow, miCol)
  const compAllowed = Math.min(av1MiSizeWide[bsize]!, av1MiSizeHigh[bsize]!) >= 2
  let mode = 0
  if (compAllowed && tile.header.referenceSelect) {
    const ctx = referenceModeContext(tile, miRow, miCol)
    mode = av1ReadSymbol(tile.sink, tile.cdf.compInter[ctx]!, 2, 'comp_inter', ctx)
  }
  if (mode === 1) {
    const ctx = compReferenceTypeContext(tile, miRow, miCol)
    const type = av1ReadSymbol(tile.sink, tile.cdf.compRefType[ctx]!, 2, 'comp_ref_type', ctx)
    if (type === 0) {
      const p = uniCompRefContext(counts, 0)
      const bit = av1ReadSymbol(tile.sink, tile.cdf.uniCompRef[p]![0]!, 2, 'uni_comp_ref', p)
      if (bit) return [BWDREF_FRAME, ALTREF_FRAME]
      const p1 = uniCompRefContext(counts, 1)
      const bit1 = av1ReadSymbol(tile.sink, tile.cdf.uniCompRef[p1]![1]!, 2, 'uni_comp_ref', p1)
      if (bit1) {
        const p2 = uniCompRefContext(counts, 2)
        const bit2 = av1ReadSymbol(tile.sink, tile.cdf.uniCompRef[p2]![2]!, 2, 'uni_comp_ref', p2)
        return bit2 ? [LAST_FRAME, GOLDEN_FRAME] : [LAST_FRAME, LAST3_FRAME]
      }
      return [LAST_FRAME, LAST2_FRAME]
    }
    const p = compRefContext(counts, 0)
    const bit = av1ReadSymbol(tile.sink, tile.cdf.compRef[p]![0]!, 2, 'comp_ref', p)
    let ref0: number
    if (!bit) {
      const p1 = compRefContext(counts, 1)
      const bit1 = av1ReadSymbol(tile.sink, tile.cdf.compRef[p1]![1]!, 2, 'comp_ref', p1)
      ref0 = bit1 ? LAST2_FRAME : LAST_FRAME
    } else {
      const p2 = compRefContext(counts, 2)
      const bit2 = av1ReadSymbol(tile.sink, tile.cdf.compRef[p2]![2]!, 2, 'comp_ref', p2)
      ref0 = bit2 ? GOLDEN_FRAME : LAST3_FRAME
    }
    const bp = compBwdRefContext(counts, 0)
    const bitBwd = av1ReadSymbol(tile.sink, tile.cdf.compBwdRef[bp]![0]!, 2, 'comp_bwdref', bp)
    let ref1: number
    if (!bitBwd) {
      const bp1 = compBwdRefContext(counts, 1)
      const bit1 = av1ReadSymbol(tile.sink, tile.cdf.compBwdRef[bp1]![1]!, 2, 'comp_bwdref', bp1)
      ref1 = bit1 ? ALTREF2_FRAME : BWDREF_FRAME
    } else {
      ref1 = ALTREF_FRAME
    }
    return [ref0, ref1]
  }
  return [readSingleRefFrameWithCounts(tile, counts), NONE_FRAME]
}

function mvContextFor(tile: TileDecoder) {
  return {
    miRows: tile.miRows,
    miCols: tile.miCols,
    tileMiRowStart: tile.tileMiRowStart,
    tileMiRowEnd: tile.tileMiRowEnd,
    tileMiColStart: tile.tileMiColStart,
    tileMiColEnd: tile.tileMiColEnd,
    sbMiSize: tile.seq.use128x128Superblock ? 32 : 16,
    miGrid: tile.miGrid,
    refFrameSignBias: tile.refFrameSignBias,
    motion: tile.motion,
  }
}

function hasOverlappableNeighbor(
  tile: TileDecoder,
  bsize: number,
  miRow: number,
  miCol: number,
): boolean {
  if (Math.min(av1MiSizeWide[bsize]!, av1MiSizeHigh[bsize]!) < 2) return false
  const width = av1MiSizeWide[bsize]!
  const height = av1MiSizeHigh[bsize]!
  // libaom's foreach_overlappable_nb_above/left: a 4-pixel-wide
  // neighbour is represented by the SECOND block of the chroma pair
  // (the one carrying chroma), and the scan steps over both.
  if (miRow > tile.tileMiRowStart) {
    const endCol = Math.min(miCol + width, tile.miCols)
    for (let c = miCol; c < endCol; ) {
      let candidate = tile.miGrid[(miRow - 1) * tile.miCols + c]
      let step = Math.min(av1MiSizeWide[candidate?.bsize ?? 0]!, av1MiSizeWide[BLOCK_64X64]!)
      if (step === 1) {
        c &= ~1
        candidate = tile.miGrid[(miRow - 1) * tile.miCols + c + 1]
        step = 2
      }
      if (candidate?.isInter) return true
      c += step
    }
  }
  if (miCol > tile.tileMiColStart) {
    const endRow = Math.min(miRow + height, tile.miRows)
    for (let r = miRow; r < endRow; ) {
      let candidate = tile.miGrid[r * tile.miCols + miCol - 1]
      let step = Math.min(av1MiSizeHigh[candidate?.bsize ?? 0]!, av1MiSizeHigh[BLOCK_64X64]!)
      if (step === 1) {
        r &= ~1
        candidate = tile.miGrid[(r + 1) * tile.miCols + miCol - 1]
        step = 2
      }
      if (candidate?.isInter) return true
      r += step
    }
  }
  return false
}

function switchableInterpContext(
  tile: TileDecoder,
  miRow: number,
  miCol: number,
  ref0: number,
  ref1: number,
  dir: number,
): number {
  const ctxOffset = (ref1 > INTRA_FRAME ? 4 : 0) + (dir & 1) * 8
  const typeOf = (b: Av1BlockInfo | null): number => {
    if (!b || !b.isInter) return 3
    if (b.refFrame !== ref0 && b.refFrame1 !== ref0) return 3
    return dir === 0 ? b.interpFilterY : b.interpFilterX
  }
  const left = miCol > tile.tileMiColStart
    ? typeOf(tile.miGrid[miRow * tile.miCols + miCol - 1])
    : 3
  const above = miRow > tile.tileMiRowStart
    ? typeOf(tile.miGrid[(miRow - 1) * tile.miCols + miCol])
    : 3
  if (left === above) return ctxOffset + left
  if (left === 3) return ctxOffset + above
  if (above === 3) return ctxOffset + left
  return ctxOffset + 3
}

/** The single-reference tree (libaom read_ref_frames for
 *  SINGLE_REFERENCE): six binary decisions select one of the seven
 *  non-intra reference types. */
function readSingleRefFrameWithCounts(tile: TileDecoder, counts: number[]): number {
  {
  const p1 = refCountContext(
    counts[1]! + counts[2]! + counts[3]! + counts[4]!,
    counts[5]! + counts[6]! + counts[7]!,
  )
  const readRef = (ctx: number, index: number): number =>
    av1ReadSymbol(tile.sink, tile.cdf.singleRef[ctx]![index]!, 2, 'ref_frame', ctx)
  const bit0 = readRef(p1, 0)
  if (bit0) {
    const p2 = refCountContext(counts[5]! + counts[6]!, counts[7]!)
    const bit1 = readRef(p2, 1)
    if (!bit1) {
      const p6 = refCountContext(counts[5]!, counts[6]!)
      return readRef(p6, 5) ? 6 : 5
    }
    return 7
  }
  const p3 = refCountContext(counts[1]! + counts[2]!, counts[3]! + counts[4]!)
  const bit2 = readRef(p3, 2)
  if (bit2) {
    const p5 = refCountContext(counts[3]!, counts[4]!)
    return readRef(p5, 4) ? 4 : 3
  }
  const p4 = refCountContext(counts[1]!, counts[2]!)
  return readRef(p4, 3) ? 2 : 1
  }
}

function readMvComponent(
  tile: TileDecoder,
  component: number,
  precision: number,
  nmv: Av1NmvState = tile.cdf.nmv,
): number {  const comp = nmv.comps[component]!
  const read = (cdf: Cdf, n: number, field: string, ctx: number) =>
    av1ReadSymbol(tile.sink, cdf, n, field, ctx)
  const sign = read(comp.sign, 2, 'mv_sign', component)
  const mvClass = read(comp.classes, 11, 'mv_class', component)
  const class0 = mvClass === 0
  let d: number
  let mag: number
  if (class0) {
    d = read(comp.class0, 2, 'mv_class0_bit', component)
    mag = 0
  } else {
    const n = mvClass
    d = 0
    for (let i = 0; i < n; i++) {
      d |= read(comp.bits[i]!, 2, 'mv_class_bit', i) << i
    }
    mag = 2 << (mvClass + 2)
  }
  const useSubpel = precision > -1
  const useHp = precision > 0
  let fr = 3
  let hp = 1
  if (useSubpel) {
    fr = read(class0 ? comp.class0Fp[d]! : comp.fp, 4, 'mv_fraction', d)
    hp = useHp ? read(class0 ? comp.class0Hp : comp.hp, 2, 'mv_hp', component) : 1
  }
  mag += ((d << 3) | (fr << 1) | hp) + 1
  return sign ? -mag : mag
}

function readMv(
  tile: TileDecoder,
  ref: Mv,
  precision: number,
  nmv: Av1NmvState = tile.cdf.nmv,
): Mv {  const read = (cdf: Cdf, n: number, field: string, ctx: number) =>
    av1ReadSymbol(tile.sink, cdf, n, field, ctx)
  const joint = read(nmv.joints, 4, 'mv_joint', 0)
  let row = 0
  let col = 0
  if (joint === 2 || joint === 3) row = readMvComponent(tile, 0, precision, nmv)
  if (joint === 1 || joint === 3) col = readMvComponent(tile, 1, precision, nmv)
  return { row: ref.row + row, col: ref.col + col }
}

function wedgeUsed(bsize: number): boolean {
  return (bsize >= 3 && bsize <= 9) || bsize === 18 || bsize === 19
}

function compGroupContext(tile: TileDecoder, miRow: number, miCol: number): number {
  const ctxOf = (b: Av1BlockInfo | null): number => {
    if (!b) return 0
    if (hasSecondRef(b.refFrame, b.refFrame1)) return b.compGroupIdx
    if (b.refFrame === ALTREF_FRAME) return 3
    return 0
  }
  const above = miRow > tile.tileMiRowStart ? ctxOf(tile.miGrid[(miRow - 1) * tile.miCols + miCol]) : 0
  const left = miCol > tile.tileMiColStart ? ctxOf(tile.miGrid[miRow * tile.miCols + miCol - 1]) : 0
  return Math.min(5, above + left)
}

function compIndexContext(
  tile: TileDecoder,
  miRow: number,
  miCol: number,
  ref0: number,
  ref1: number,
): number {
  const hintFor = (ref: number): number => {
    const slot = tile.header.refFrameIdx[ref - 1]
    if (slot === undefined) return 0
    return tile.state.refs[slot]?.orderHint ?? 0
  }
  const bck = Math.abs(getRelativeDist(tile.seq, hintFor(ref0), tile.header.orderHint))
  const fwd = Math.abs(getRelativeDist(tile.seq, hintFor(ref1), tile.header.orderHint))
  const offset = fwd === bck ? 1 : 0
  const ctxOf = (b: Av1BlockInfo | null): number => {
    if (!b) return 0
    if (hasSecondRef(b.refFrame, b.refFrame1)) return b.compoundIdx
    if (b.refFrame === ALTREF_FRAME) return 1
    return 0
  }
  const above = miRow > tile.tileMiRowStart ? ctxOf(tile.miGrid[(miRow - 1) * tile.miCols + miCol]) : 0
  const left = miCol > tile.tileMiColStart ? ctxOf(tile.miGrid[miRow * tile.miCols + miCol - 1]) : 0
  return above + left + 3 * offset
}

function isNontransGlobalMotion(
  tile: TileDecoder,
  mode: number,
  bsize: number,
  ref0: number,
  ref1: number,
): boolean {
  if (mode !== 15 && mode !== 23) return false
  if (Math.min(av1BlockWidth(bsize), av1BlockHeight(bsize)) < 8) return false
  const refs = hasSecondRef(ref0, ref1) ? [ref0, ref1] : [ref0]
  for (const ref of refs) {
    if ((tile.header.gmType[ref] ?? 0) === 1) return false
  }
  return true
}

function isGlobalWarpBlock(
  tile: TileDecoder,
  mode: number,
  bsize: number,
  ref: number,
): boolean {
  if (mode !== 15 && mode !== 23) return false
  if (Math.min(av1BlockWidth(bsize), av1BlockHeight(bsize)) < 8) return false
  return (tile.header.gmType[ref] ?? 0) > 1
}

/** libaom's is_global_mv_block: GLOBALMV/GLOBAL_GLOBALMV with a
 *  non-translational model (ROTZOOM/AFFINE). Translation models are
 *  ordinary global motion and may still use OBMC. */
function isGlobalMvBlock(
  tile: TileDecoder,
  mode: number,
  bsize: number,
  ref: number,
): boolean {
  if (mode !== 15 && mode !== 23) return false
  if (Math.min(av1BlockWidth(bsize), av1BlockHeight(bsize)) < 8) return false
  return (tile.header.gmType[ref] ?? 0) > 1
}

function integerMvPrecision(v: number): number {
  const mod = v % 8
  if (mod === 0) return v
  let out = v - mod
  if (Math.abs(mod) > 4) out += mod > 0 ? 8 : -8
  return out
}

function globalMvFor(
  tile: TileDecoder,
  ref: number,
  bsize: number,
  miRow: number,
  miCol: number,
): Mv {
  const type = tile.header.gmType[ref] ?? 0
  if (type === 0) return { row: 0, col: 0 }
  const params = tile.header.gmParams[ref]!
  const allowHp = tile.header.allowHighPrecisionMv
  const forceInteger = tile.header.forceIntegerMv
  if (type === 1) {
    let row = params[0]! >> 13
    let col = params[1]! >> 13
    if (forceInteger) {
      row = integerMvPrecision(row)
      col = integerMvPrecision(col)
    }
    return { row, col }
  }
  const bw = av1BlockWidth(bsize)
  const bh = av1BlockHeight(bsize)
  const x = miCol * 4 + bw / 2 - 1
  const y = miRow * 4 + bh / 2 - 1
  const xc = (params[2]! - 65536) * x + params[3]! * y + params[0]!
  const yc = params[4]! * x + (params[5]! - 65536) * y + params[1]!
  const roundSigned = (value: number, bits: number): number => {
    const sign = value < 0 ? -1 : 1
    return sign * Math.floor((Math.abs(value) + 2 ** (bits - 1)) / 2 ** bits)
  }
  let col = allowHp ? roundSigned(xc, 13) : roundSigned(xc, 14) * 2
  let row = allowHp ? roundSigned(yc, 13) : roundSigned(yc, 14) * 2
  if (forceInteger) {
    row = integerMvPrecision(row)
    col = integerMvPrecision(col)
  }
  return { row, col }
}

function readInterpFilters(
  tile: TileDecoder,
  bsize: number,
  miRow: number,
  miCol: number,
  ref0: number,
  ref1: number,
  skipMode: boolean,
  motionMode: number,
  mode: number,
): [number, number] {
  const nonTranslationGlobal = isNontransGlobalMotion(tile, mode, bsize, ref0, ref1)
  const interpNeeded = !skipMode && motionMode !== 2 && !nonTranslationGlobal
  if (!interpNeeded) {
    const filter = tile.header.interpFilter === 4 ? 0 : tile.header.interpFilter
    return [filter, filter]
  }
  if (!tile.header.isFilterSwitchable) {
    return [tile.header.interpFilter, tile.header.interpFilter]
  }
  const yCtx = switchableInterpContext(tile, miRow, miCol, ref0, ref1, 0)
  const y = av1ReadSymbol(tile.sink, tile.cdf.switchableInterp[yCtx]!, 3, 'switchable_interp', yCtx)
  if (!tile.seq.enableDualFilter) return [y, y]
  const xCtx = switchableInterpContext(tile, miRow, miCol, ref0, ref1, 1)
  const x = av1ReadSymbol(tile.sink, tile.cdf.switchableInterp[xCtx]!, 3, 'switchable_interp', xCtx)
  return [y, x]
}

function readInterBlockModeInfo(
  tile: TileDecoder,
  bsize: number,
  miRow: number,
  miCol: number,
  partition: number,
  skip: boolean,
  skipMode: boolean,
  segmentId: number,
): Av1BlockInfo {
  const widthMi = av1MiSizeWide[bsize]!
  const heightMi = av1MiSizeHigh[bsize]!
  let [refFrame, refFrame1] = readReferenceFrames(tile, bsize, miRow, miCol, skipMode, segmentId)
  const isCompound = hasSecondRef(refFrame, refFrame1)
  const mvCtx = mvContextFor(tile)
  const query = {
    miRow, miCol, bsize, widthMi, heightMi, partition,
    gm0: globalMvFor(tile, refFrame, bsize, miRow, miCol),
    gm1: isCompound ? globalMvFor(tile, refFrame1, bsize, miRow, miCol) : { row: 0, col: 0 },
    gm0NonTranslation: (tile.header.gmType[refFrame] ?? 0) > 1,
    gm1NonTranslation: isCompound && (tile.header.gmType[refFrame1] ?? 0) > 1,
  }
  const singleRefs = isCompound ? null : findSingleRefMvRefs(mvCtx, query, refFrame)
  const compoundRefs = isCompound ? findCompoundMvRefs(mvCtx, query, refFrame, refFrame1) : null
  const modeContext = isCompound
    ? compoundModeContext(compoundRefs!.modeContext)
    : singleRefs!.modeContext
  const read = (cdf: Cdf, n: number, field: string, ctx: number) =>
    av1ReadSymbol(tile.sink, cdf, n, field, ctx)
  const segmentForcesGlobal = segFeatureActive(tile, segmentId, SEG_LVL_SKIP) ||
    segFeatureActive(tile, segmentId, SEG_LVL_GLOBALMV)
  const mode = skipMode
    ? 17
    : segmentForcesGlobal
      ? 15
      : isCompound
        ? 17 + read(tile.cdf.interCompoundMode[modeContext]!, 8, 'inter_compound_mode', modeContext)
        : readInterMode(modeContext, read, tile.cdf)
  const refMvCount = isCompound ? compoundRefs!.refMvCount : singleRefs!.refMvCount
  const weights = isCompound ? compoundRefs!.weights : singleRefs!.weights
  const refMvIdx = skipMode ? 0 : readDrlIndex(mode, refMvCount, weights, read, tile.cdf.drl)
  const allowHp = tile.header.allowHighPrecisionMv && !tile.header.forceIntegerMv
  const forceInteger = tile.header.forceIntegerMv
  let mv: Mv
  let mv1: Mv = { row: 0, col: 0 }
  if (isCompound) {
    const stack0 = compoundRefs!.stack0
    const stack1 = compoundRefs!.stack1
    const nearest0 = lowerMvPrecision(compoundRefs!.mvRefList0[0], allowHp, forceInteger)
    const nearest1 = lowerMvPrecision(compoundRefs!.mvRefList1[0], allowHp, forceInteger)
    const nearIndex = Math.min(refMvIdx + 1, Math.max(0, stack0.length - 1))
    const near0 = lowerMvPrecision(stack0[nearIndex] ?? nearest0, allowHp, forceInteger)
    const near1 = lowerMvPrecision(stack1[nearIndex] ?? nearest1, allowHp, forceInteger)
    const refMv0 = stack0[refMvIdx] ?? nearest0
    const refMv1 = stack1[refMvIdx] ?? nearest1
    const specialRefIndex = (mode === 21 || mode === 22) ? 1 + refMvIdx : refMvIdx
    const specialRef0 = stack0[specialRefIndex] ?? nearest0
    const specialRef1 = stack1[specialRefIndex] ?? nearest1
    const precision = forceInteger ? -1 : allowHp ? 1 : 0
    if (mode === 17) { mv = nearest0; mv1 = nearest1 }
    else if (mode === 18) { mv = near0; mv1 = near1 }
    else if (mode === 19) { mv = nearest0; mv1 = readMv(tile, specialRef1, precision) }
    else if (mode === 20) { mv = readMv(tile, specialRef0, precision); mv1 = nearest1 }
    else if (mode === 21) { mv = near0; mv1 = readMv(tile, specialRef1, precision) }
    else if (mode === 22) { mv = readMv(tile, specialRef0, precision); mv1 = near1 }
    else if (mode === 23) {
      mv = globalMvFor(tile, refFrame, bsize, miRow, miCol)
      mv1 = globalMvFor(tile, refFrame1, bsize, miRow, miCol)
    } else {
      mv = readMv(tile, refMv0, precision)
      mv1 = readMv(tile, refMv1, precision)
    }
  } else {
    const nearest = lowerMvPrecision(singleRefs!.mvRefList[0], allowHp, forceInteger)
    let near = lowerMvPrecision(singleRefs!.mvRefList[1], allowHp, forceInteger)
    if (mode === 14 && refMvIdx > 0) {
      const candidate = singleRefs!.stack[1 + refMvIdx]
      if (candidate) near = { row: candidate.row, col: candidate.col }
    }
    if (mode === 13) {
      mv = nearest
    } else if (mode === 14) {
      mv = near
    } else if (mode === 15) {
      mv = globalMvFor(tile, refFrame, bsize, miRow, miCol)
    } else {
      const refMv = refMvCount > 1 ? singleRefs!.stack[refMvIdx]! : nearest
      const precision = forceInteger ? -1 : allowHp ? 1 : 0
      mv = readMv(tile, refMv, precision)
    }
  }

  let interIntra = false
  let interIntraMode = 0
  let useWedgeInterintra = false
  let interIntraWedgeIndex = 0
  if (
    tile.seq.enableInterintraCompound &&
    !skipMode &&
    bsize >= BLOCK_8X8 && bsize <= 9 &&
    refFrame > INTRA_FRAME && refFrame1 === NONE_FRAME &&
    mode >= 13 && mode < 17
  ) {
    const bsizeGroup = av1SizeGroupLookup[bsize]!
    interIntra = av1ReadSymbol(
      tile.sink, tile.cdf.interintra[bsizeGroup]!, 2, 'interintra', bsizeGroup,
    ) !== 0
    if (interIntra) {
      interIntraMode = av1ReadSymbol(
        tile.sink, tile.cdf.interintraMode[bsizeGroup]!, 4, 'interintra_mode', bsizeGroup,
      )
      // The intra leg is represented as ref_frame[1] = INTRA_FRAME.
      refFrame1 = INTRA_FRAME
      if (wedgeUsed(bsize)) {
        useWedgeInterintra = av1ReadSymbol(
          tile.sink, tile.cdf.wedgeInterintra[bsize]!, 2, 'wedge_interintra', bsize,
        ) !== 0
        if (useWedgeInterintra) {
          interIntraWedgeIndex = av1ReadSymbol(
            tile.sink, tile.cdf.wedgeIdx[bsize]!, 16, 'wedge_idx', bsize,
          )
        }
      }
    }
  }

  let motionMode = 0
  let warpSamples: WarpSampleSet | null = null
  let warpModel: Av1WarpModel | null = null
  let numProjRef = 0
  if (
    tile.header.isMotionModeSwitchable &&
    Math.min(widthMi, heightMi) >= 2 &&
    !skipMode &&
    refFrame1 !== INTRA_FRAME &&
    mode >= 13 && mode <= 24 &&
    !isCompound
  ) {
    // motion_mode_allowed: no overlappable neighbour, or a global-MV
    // block (with non-integer MVs), means simple translation and no
    // motion_mode symbol is read.
    const overlappable = hasOverlappableNeighbor(tile, bsize, miRow, miCol)
    const globalSimple = !tile.header.forceIntegerMv && isGlobalMvBlock(tile, mode, bsize, refFrame)
    if (overlappable && !globalSimple) {
      const sampleBlock = {
        miRow, miCol, bsize, widthMi, heightMi,
        isInter: true, refFrame, refFrame1, mv,
      }
      const topRight = hasTopRight(mvCtx, query)
      warpSamples = findWarpSamples(tile, sampleBlock, topRight)
      numProjRef = warpSamples.count
      // libaom's motion_mode_allowed: a scaled reference can only use
      // OBMC (the binary symbol), never the three-way warped-causal
      // form, even when the local warp model has projected references.
      const motionRef = referenceFor(tile, refFrame)
      const motionScaled = av1ScaleFactorsFor(
        motionRef.width, motionRef.height,
        tile.header.frameWidth, tile.header.frameHeight,
      ).scaled
      const allowed = numProjRef >= 1 && tile.header.allowWarpedMotion &&
        !tile.header.forceIntegerMv && !motionScaled
        ? 2
        : 1
      if (allowed === 2) {
        motionMode = av1ReadSymbol(tile.sink, tile.cdf.motionMode[bsize]!, 3, 'motion_mode', bsize)
      } else {
        motionMode = av1ReadSymbol(tile.sink, tile.cdf.obmc[bsize]!, 2, 'motion_mode', bsize)
      }
      if (motionMode === 2) {
        if (warpSamples.count > 1) {
          numProjRef = selectWarpSamples(mv, warpSamples, bsize)
        }
        warpModel = findWarpProjection(warpSamples, bsize, mv, miRow, miCol)
      }
    }
  }

  let compGroupIdx = 0
  let compoundIdx = 1
  let compoundType = 0
  let wedgeIndex = 0
  let wedgeSign = 0
  let maskType = 0
  if (isCompound && !skipMode) {
    const maskedUsed = Math.min(widthMi, heightMi) >= 2 &&
      tile.seq.enableMaskedCompound
    if (maskedUsed) {
      const ctx = compGroupContext(tile, miRow, miCol)
      compGroupIdx = av1ReadSymbol(tile.sink, tile.cdf.compGroupIdx[ctx]!, 2, 'comp_group_idx', ctx)
    }
    if (compGroupIdx === 0) {
      if (tile.seq.enableJntComp) {
        const ctx = compIndexContext(tile, miRow, miCol, refFrame, refFrame1)
        compoundIdx = av1ReadSymbol(tile.sink, tile.cdf.compoundIdx[ctx]!, 2, 'compound_idx', ctx)
        compoundType = compoundIdx ? 0 : 1
      }
    } else {
      if (wedgeUsed(bsize)) {
        compoundType = 2 + av1ReadSymbol(
          tile.sink, tile.cdf.compoundType[bsize]!, 2, 'compound_type', bsize,
        )
      } else {
        compoundType = 3
      }
      if (compoundType === 2) {
        wedgeIndex = av1ReadSymbol(tile.sink, tile.cdf.wedgeIdx[bsize]!, 16, 'wedge_idx', bsize)
        wedgeSign = tile.sink.decoder.decodeLiteral(1)
      } else {
        compoundType = 3
        maskType = tile.sink.decoder.decodeLiteral(1)
      }
    }
  }

  const [interpFilterY, interpFilterX] = readInterpFilters(
    tile, bsize, miRow, miCol, refFrame, refFrame1, skipMode, motionMode, mode,
  )

  // TX_MODE_SELECT is read in the residual walk, after the mode info.
  // Other modes have a frame-level size and update the tx contexts now.
  const txSize = tile.header.losslessSegments[segmentId]
    ? 0
    : txSizeFromTxMode(bsize, tile.header.txMode)
  const block: Av1BlockInfo = {
    miRow, miCol, bsize, mode, uvMode: 0, angleY: 0, angleUv: 0,
    skip, txSize,
    txType: 0,
    x: miCol * 4, y: miRow * 4,
    width: av1BlockWidth(bsize), height: av1BlockHeight(bsize),
    widthMi, heightMi,
    stepIndex: 0,
    paletteY: 0, paletteUv: 0, cflAlphaIdx: 0, cflSigns: 0,
    useFilterIntra: false, filterIntraMode: 0,
    isInter: true, segmentId, refFrame, refFrame1, mv, mv1,
    interpFilterY, interpFilterX, motionMode, interIntra, interIntraMode,
    useWedgeInterintra, interIntraWedgeIndex,
    compoundType, compGroupIdx, compoundIdx,
    wedgeIndex, wedgeSign, maskType,
    partition, skipMode,
    warp: warpModel ?? undefined,
    numProjRef,
    ...deltaState(tile, segmentId),
  }
  if (tile.header.txMode === 2 && !skip) {
    readInterTxSizes(tile, block)
  } else {
    updateTxfmContexts(tile, txSize, bsize, miRow, miCol, skip, true)
  }
  return block
}

function readInterFrameModeInfo(
  tile: TileDecoder,
  bsize: number,
  miRow: number,
  miCol: number,
  partition: number,
): Av1BlockInfo {
  const pre = readInterSegmentId(tile, bsize, miRow, miCol, true, false)
  let segmentId = pre.id
  let segIdPredicted = pre.predicted
  // libaom's read_skip_mode: skip mode implies compound references, so
  // it is not signaled for blocks below 8x8, and segment features that
  // force a single reference or global MV make it implicitly zero.
  const skipMode = readSkipMode(tile, bsize, miRow, miCol, segmentId)
  const skip = skipMode || readSkipTxfm(tile, miRow, miCol, segmentId)
  if (!tile.header.segmentation.segIdPreSkip) {
    const post = readInterSegmentId(tile, bsize, miRow, miCol, false, skip)
    segmentId = post.id
    segIdPredicted = post.predicted
  }
  readCdef(tile, miRow, miCol, skip)
  readDeltaQParams(tile, bsize, miRow, miCol, skip)
  const isInter = skipMode || readIsInInter(tile, miRow, miCol, segmentId)
  let block: Av1BlockInfo
  if (isInter) {
    block = readInterBlockModeInfo(tile, bsize, miRow, miCol, partition, skip, skipMode, segmentId)
  } else {
    block = readIntraBlockMode(tile, bsize, miRow, miCol, {
      skip,
      interFrame: true,
      partition,
      segmentId,
    })
  }
  block.segIdPredicted = segIdPredicted
  return block
}

function decodeLeafBlock(
  tile: TileDecoder,
  bsize: number,
  miRow: number,
  miCol: number,
  partition: number,
): void {  const block = tile.frameIsIntra
    ? readIntraBlockMode(tile, bsize, miRow, miCol, { partition })
    : readInterFrameModeInfo(tile, bsize, miRow, miCol, partition)
  block.stepIndex = tile.steps.length
  const blockIndex = tile.blocks.length
  tile.blocks.push(block)
  tile.sink.blockIndex = blockIndex
  const bw = av1MiSizeWide[bsize]!
  const bh = av1MiSizeHigh[bsize]!
  for (let r = 0; r < bh && miRow + r < tile.miRows; r++) {
    for (let c = 0; c < bw && miCol + c < tile.miCols; c++) {
      tile.miGrid[(miRow + r) * tile.miCols + miCol + c] = block
    }
  }
  tile.steps.push({
    type: 'av1:block', category: 'av1',
    bitStart: tile.sink.tileStartByte * 8, bitEnd: tile.sink.tileStartByte * 8,
    miRow, miCol, bsize, segmentId: block.segmentId, skip: block.skip, txSize: block.txSize,
    txType: TX_TYPE_DCT_DCT, isInter: block.isInter, refFrame: block.refFrame,
    useIntrabc: block.useIntrabc,
    paletteY: block.paletteY || undefined,
    paletteUv: block.paletteUv || undefined,
    mode: block.mode, uvMode: block.uvMode,
    mv: block.isInter ? block.mv : undefined,
  })
  if (
    tile.sink.trace &&
    tile.sink.traceStepEnd !== undefined &&
    tile.steps.length > tile.sink.traceStepEnd
  ) {
    throw new Av1TraceComplete()
  }
  if (block.skip) {
    for (let plane = 0; plane < 3; plane++) {
      if (plane > 0 && !isChromaRef(miRow, miCol, bsize, tile.seq)) break
      const { ssX, ssY } = planeSubsampling(tile.seq, plane)
      const planeBsize = plane === 0 ? bsize : av1SsSizeLookup[bsize]![ssX]![ssY]!
      const origin = entropyOrigin(miRow, miCol, bsize, plane, tile.seq)
      resetEntropyForBlock(tile, plane, planeBsize, origin.row, origin.col)
    }
  }
  if (block.isInter) reconstructInterBlock(tile, block)
  else reconstructBlock(tile, block, bsize, miRow, miCol)
}

function cflAlpha(alphaIdx: number, jointSign: number, plane: number): number {
  const sign = plane === 1 ? ((jointSign + 1) * 11) >> 5 : (jointSign + 1) - 3 * (((jointSign + 1) * 11) >> 5)
  if (sign === 0) return 0
  const magnitude = plane === 1 ? alphaIdx >> 4 : alphaIdx & 15
  return sign === 2 ? magnitude + 1 : -magnitude - 1
}

function predictCflChroma(
  tile: TileDecoder,
  block: Av1BlockInfo,
  plane: number,
  txSize: number,
  txX: number,
  txY: number,
  pred: Uint8Array,
): void {
  const w = av1TxSizeWide[txSize]!
  const h = av1TxSizeHigh[txSize]!
  const alpha = cflAlpha(block.cflAlphaIdx, block.cflSigns, plane)
  if (alpha === 0) return
  const ac = new Int16Array(w * h)
  let sum = (w * h) >> 1
  const samples = new Uint16Array(w * h)
  const { ssX, ssY } = planeSubsampling(tile.seq, plane)
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      const lx = (txX << ssX) + c * (1 << ssX)
      const ly = (txY << ssY) + r * (1 << ssY)
      const at = (x: number, y: number): number => {
        // Luma reconstruction writes the full transform rectangle into
        // the padded plane, including the frame's right/bottom border;
        // libaom's CFL store reads those same border samples.
        return tile.y.data[y * tile.y.stride + x]!
      }
      let q3: number
      if (ssX === 0 && ssY === 0) {
        q3 = at(lx, ly) << 3
      } else if (ssX === 1 && ssY === 0) {
        q3 = (at(lx, ly) + at(lx + 1, ly)) << 2
      } else if (ssX === 0 && ssY === 1) {
        q3 = (at(lx, ly) + at(lx, ly + 1)) << 2
      } else {
        q3 = (at(lx, ly) + at(lx + 1, ly) + at(lx, ly + 1) + at(lx + 1, ly + 1)) << 1
      }
      samples[r * w + c] = q3
      sum += q3
    }
  }
  const avg = sum >> (Math.log2(w * h))
  for (let i = 0; i < w * h; i++) {
    ac[i] = samples[i]! - avg
    const product = alpha * ac[i]!
    const scaled = product < 0
      ? -Math.floor((-product + 32) / 64)
      : Math.floor((product + 32) / 64)
    pred[i] = Math.max(0, Math.min(255, pred[i]! + scaled))
  }
}

function intraEdgeFilterType(tile: TileDecoder, block: Av1BlockInfo, plane: number): number {
  const smooth = (mode: number): boolean => mode >= 9 && mode <= 11
  if (plane === 0) {
    const above = block.miRow > tile.tileMiRowStart
      ? tile.miGrid[(block.miRow - 1) * tile.miCols + block.miCol]
      : null
    const left = block.miCol > tile.tileMiColStart
      ? tile.miGrid[block.miRow * tile.miCols + block.miCol - 1]
      : null
    return (above && smooth(above.mode)) || (left && smooth(left.mode)) ? 1 : 0
  }
  // libaom's chroma_above_mbmi/chroma_left_mbmi: the bottom-right-most
  // luma MI of the chroma block that owns the neighbouring chroma edge.
  const { ssX, ssY } = planeSubsampling(tile.seq, plane)
  const bw = av1MiSizeWide[block.bsize]!
  const bh = av1MiSizeHigh[block.bsize]!
  let chromaUp = block.miRow > tile.tileMiRowStart
  let chromaLeft = block.miCol > tile.tileMiColStart
  // libaom's av1_common_int.h: the sub-2-MI neighbour adjustment only
  // applies to a subsampled chroma plane. In 4:4:4 every MI owns a
  // chroma sample, so row/column 1 has a real above/left neighbour.
  if (ssY && bh < 2) chromaUp = (block.miRow - 1) > tile.tileMiRowStart
  if (ssX && bw < 2) chromaLeft = (block.miCol - 1) > tile.tileMiColStart
  const baseRow = block.miRow - (block.miRow & ssY)
  const baseCol = block.miCol - (block.miCol & ssX)
  const aboveRow = baseRow - 1
  const aboveCol = baseCol + ssX
  const leftRow = baseRow + ssY
  const leftCol = baseCol - 1
  const above = chromaUp && aboveRow >= 0 && aboveCol < tile.miCols
    ? tile.miGrid[aboveRow * tile.miCols + aboveCol]
    : null
  const left = chromaLeft && leftRow < tile.miRows && leftCol >= 0
    ? tile.miGrid[leftRow * tile.miCols + leftCol]
    : null
  const chromaSmooth = (b: Av1BlockInfo | null): boolean =>
    !!b && !b.isInter && smooth(b.uvMode)
  return chromaSmooth(above) || chromaSmooth(left) ? 1 : 0
}

function reconstructBlock(tile: TileDecoder, block: Av1BlockInfo, bsize: number, miRow: number, miCol: number): void {
  const maxBlocksWide = Math.min(av1MiSizeWide[bsize]!, tile.miCols - miCol)
  const maxBlocksHigh = Math.min(av1MiSizeHigh[bsize]!, tile.miRows - miRow)
  const muW = Math.min(maxBlocksWide, av1MiSizeWide[BLOCK_64X64]!)
  const muH = Math.min(maxBlocksHigh, av1MiSizeHigh[BLOCK_64X64]!)
  const chromaRef = isChromaRef(miRow, miCol, bsize, tile.seq)
  for (let row = 0; row < maxBlocksHigh; row += muH) {
    for (let col = 0; col < maxBlocksWide; col += muW) {
      for (let plane = 0; plane < 3; plane++) {
        if (plane > 0 && !chromaRef) break
        const { ssX, ssY } = planeSubsampling(tile.seq, plane)
        const planeBsize = plane === 0 ? bsize : av1SsSizeLookup[bsize]![ssX]![ssY]!
        if (planeBsize === 255) throw new Error(`AV1 block size ${bsize} has no plane ${plane} size`)
        const txSize = plane === 0
        ? block.txSize
        : tile.header.losslessSegments[block.segmentId]
          ? 0
          : maxUvTxSize(planeBsize)
        const stepR = av1TxSizeHighUnit[txSize]!
        const stepC = av1TxSizeWideUnit[txSize]!
        const unitH = roundPow2(Math.min(muH + row, maxBlocksHigh), ssY)
        const unitW = roundPow2(Math.min(muW + col, maxBlocksWide), ssX)
        const origin = entropyOrigin(miRow, miCol, bsize, plane, tile.seq)
        for (let blkRow = row >> ssY; blkRow < unitH; blkRow += stepR) {
          for (let blkCol = col >> ssX; blkCol < unitW; blkCol += stepC) {
            // setup_pred_plane: a chroma block whose luma bsize is one
            // MI wide/high at an odd MI coordinate belongs to the even
            // neighbour's chroma sample, so the destination origin rounds
            // down before subsampling.
            let planeMiCol = miCol
            let planeMiRow = miRow
            if (plane > 0) {
              if (ssX && (miCol & 1) && av1MiSizeWide[bsize] === 1) planeMiCol = miCol - 1
              if (ssY && (miRow & 1) && av1MiSizeHigh[bsize] === 1) planeMiRow = miRow - 1
            }
            const txX = (planeMiCol * 4 >> ssX) + blkCol * 4
            const txY = (planeMiRow * 4 >> ssY) + blkRow * 4
            const planeRef = plane === 0 ? tile.y : plane === 1 ? tile.u : tile.v
            const mode = plane === 0 ? block.mode : block.uvMode
            const angle = plane === 0 ? block.angleY : block.angleUv
            const w = av1TxSizeWide[txSize]!
            const h = av1TxSizeHigh[txSize]!
            if (!tile.syntaxOnly) {
              const pred = new Uint8Array(w * h)
              const paletteSize = plane === 0 ? block.paletteY : block.paletteUv
              if (paletteSize > 0) {
                const colors = plane === 0
                  ? block.paletteColorsY!
                  : plane === 1
                    ? block.paletteColorsU!
                    : block.paletteColorsV!
                const map = plane === 0 ? block.paletteMapY! : block.paletteMapUv!
                const stride = plane === 0 ? block.paletteMapStrideY! : block.paletteMapStrideUv!
                for (let r = 0; r < h; r++) {
                  for (let c = 0; c < w; c++) {
                    pred[r * w + c] = colors[map[(blkRow * 4 + r) * stride + blkCol * 4 + c]!]!
                  }
                }
              } else if (plane === 0 && block.useFilterIntra) {
                predictAv1FilterIntra(planeRef, pred, txX, txY, txSize, block.filterIntraMode, {
                  x0: tile.tileMiColStart * 4,
                  y0: tile.tileMiRowStart * 4,
                  x1: tile.tileMiColEnd * 4,
                  y1: tile.tileMiRowEnd * 4,
                })
              } else {
                const edgeType = intraEdgeFilterType(tile, block, plane)
                predictAv1Intra(
                  planeRef, pred, txX, txY, txSize, mode === 13 ? 0 : mode, angle * 3,
                  { enabled: tile.seq.enableIntraEdgeFilter, type: edgeType },
                  {
                    x0: tile.tileMiColStart * (4 >> ssX),
                    y0: tile.tileMiRowStart * (4 >> ssY),
                    x1: tile.tileMiColEnd * (4 >> ssX),
                    y1: tile.tileMiRowEnd * (4 >> ssY),
                  },
                )
              }
              if (plane > 0 && mode === 13 && paletteSize === 0) predictCflChroma(tile, block, plane, txSize, txX, txY, pred)
              // predictAv1Intra writes a tightly packed block, so copy it
              // into the plane at the right stride.
              for (let r = 0; r < h; r++) {
                planeRef.data.set(pred.subarray(r * w, (r + 1) * w), (txY + r) * planeRef.stride + txX)
              }
              capturePrediction(tile, plane, txX, txY, w, h, pred, w)
            }
            let coeffs: Coefficients | null = null
            if (!block.skip) {
              coeffs = decodeCoefficients(
                tile, block, plane, planeBsize, txSize,
                origin.row + blkRow, origin.col + blkCol,
                tile.blocks.length - 1,
                { tuIndex: blkRow * 64 + blkCol, tuX: txX, tuY: txY },
              )
              if (!tile.syntaxOnly && coeffs.eob > 0) {
                addAv1Residual(tile, block, coeffs, txSize, coeffs.txType, planeRef.data, planeRef.stride, txX, txY)
              }
            }
            if (!tile.syntaxOnly) markAv1Decoded(planeRef, txX, txY, w, h)
          }
        }
      }
    }
  }
}


function referenceFor(tile: TileDecoder, refFrame: number): Av1ReferenceFrame {
  const slot = tile.header.refFrameIdx[refFrame - 1]
  if (slot === undefined) throw new Error(`AV1 reference type ${refFrame} has no slot`)
  const ref = tile.state.refs[slot]
  if (!ref) {
    throw new Error(`AV1 reference slot ${slot} is empty (named rejection: reference state unavailable)`)
  }
  return ref
}

const MAX_NEIGHBOR_OBMC = [0, 1, 2, 3, 4, 4]
const BLOCK_64 = 12

/** libaom's is_sub8x8_inter: a subsampled plane whose luma block is
 *  four pixels wide or high may be assembled from the MVs of the
 *  neighbouring luma blocks that share the chroma sample. */
function isSub8x8Inter(tile: TileDecoder, block: Av1BlockInfo, plane: number): boolean {
  if (plane === 0) return false
  const { ssX, ssY } = planeSubsampling(tile.seq, plane)
  const sub4X = av1BlockWidth(block.bsize) === 4 && ssX !== 0
  const sub4Y = av1BlockHeight(block.bsize) === 4 && ssY !== 0
  if (!sub4X && !sub4Y) return false
  const rowStart = sub4Y ? -1 : 0
  const colStart = sub4X ? -1 : 0
  for (let row = rowStart; row <= 0; row++) {
    for (let col = colStart; col <= 0; col++) {
      const r = block.miRow + row
      const c = block.miCol + col
      if (r < 0 || c < 0 || r >= tile.miRows || c >= tile.miCols) return false
      const neighbor = tile.miGrid[r * tile.miCols + c]
      if (!neighbor || !neighbor.isInter) return false
    }
  }
  return true
}

/** Chroma prediction for the sub-8x8 case: walk the 2x2 (or 2x8/8x2)
 *  pieces, taking each piece's reference and MV from the luma block
 *  that owns it. */
function predictSub8x8InterPlane(
  tile: TileDecoder,
  block: Av1BlockInfo,
  plane: number,
  planeX: number,
  planeY: number,
): void {
  const { ssX, ssY } = planeSubsampling(tile.seq, plane)
  const b4W = av1BlockWidth(block.bsize) >> ssX
  const b4H = av1BlockHeight(block.bsize) >> ssY
  const planeBsize = av1SsSizeLookup[block.bsize]![ssX]![ssY]!
  const b8W = av1BlockWidth(planeBsize)
  const b8H = av1BlockHeight(planeBsize)
  const rowStart = av1BlockHeight(block.bsize) === 4 && ssY ? -1 : 0
  const colStart = av1BlockWidth(block.bsize) === 4 && ssX ? -1 : 0
  const outPlane = plane === 0 ? tile.y : plane === 1 ? tile.u : tile.v
  let row = rowStart
  for (let y = 0; y < b8H; y += b4H, row++) {
    let col = colStart
    for (let x = 0; x < b8W; x += b4W, col++) {
      const neighbor = tile.miGrid[(block.miRow + row) * tile.miCols + block.miCol + col]!
      const ref = referenceFor(tile, neighbor.refFrame)
      const refPlane = plane === 0 ? ref.y : plane === 1 ? ref.u : ref.v
      const refWidth = plane === 0 ? ref.width : planeDimension(ref.width, ssX)
      const refHeight = plane === 0 ? ref.height : planeDimension(ref.height, ssY)
      const scale = av1ScaleFactorsFor(
        ref.width, ref.height, tile.header.frameWidth, tile.header.frameHeight,
      )
      predictInterPlane(
        refPlane, refWidth, refHeight,
        outPlane.data, outPlane.stride,
        planeX + x, planeY + y, b4W, b4H,
        neighbor.mv, ssX, ssY,
        neighbor.interpFilterX, neighbor.interpFilterY,
        planeX + x, planeY + y, refWidth, scale,
      )
    }
  }
}

function obmcMask(length: number): number[] {
  switch (length) {
    case 1: return av1ObmcMask1
    case 2: return av1ObmcMask2
    case 4: return av1ObmcMask4
    case 8: return av1ObmcMask8
    case 16: return av1ObmcMask16
    case 32: return av1ObmcMask32
    case 64: return av1ObmcMask64
    default: throw new Error(`AV1 invalid OBMC mask length ${length}`)
  }
}

function skipU4x4Obmc(
  tile: TileDecoder,
  bsize: number,
  plane: number,
  dir: number,
): boolean {
  if (plane === 0) return false
  const { ssX, ssY } = planeSubsampling(tile.seq, plane)
  const planeBsize = av1SsSizeLookup[bsize]?.[ssX]?.[ssY]
  if (planeBsize === BLOCK_4X4 || planeBsize === 1 || planeBsize === 2) return dir === 0
  return false
}

function forEachOverlappableAbove(
  tile: TileDecoder,
  block: Av1BlockInfo,
  visit: (neighbor: Av1BlockInfo, relMiCol: number, opMiSize: number, nbCol: number) => void,
): void {
  if (block.miRow <= tile.tileMiRowStart) return
  const endCol = Math.min(block.miCol + block.widthMi, tile.miCols)
  const maxCount = MAX_NEIGHBOR_OBMC[av1MiSizeWideLog2[block.bsize]!]!
  let count = 0
  let col = block.miCol
  while (col < endCol && count < maxCount) {
    let nbCol = col
    let neighbor = tile.miGrid[(block.miRow - 1) * tile.miCols + nbCol]
    if (!neighbor) break
    let step = Math.min(av1MiSizeWide[neighbor.bsize]!, av1MiSizeWide[BLOCK_64]!)
    if (step === 1) {
      nbCol &= ~1
      neighbor = tile.miGrid[(block.miRow - 1) * tile.miCols + nbCol + 1]!
      step = 2
    }
    if (neighbor?.isInter) {
      count++
      visit(neighbor, nbCol - block.miCol, Math.min(block.widthMi, step), nbCol)
    }
    col = nbCol + step
  }
}

function forEachOverlappableLeft(
  tile: TileDecoder,
  block: Av1BlockInfo,
  visit: (neighbor: Av1BlockInfo, relMiRow: number, opMiSize: number, nbRow: number) => void,
): void {
  if (block.miCol <= tile.tileMiColStart) return
  const endRow = Math.min(block.miRow + block.heightMi, tile.miRows)
  const maxCount = MAX_NEIGHBOR_OBMC[av1MiSizeHighLog2[block.bsize]!]!
  let count = 0
  let row = block.miRow
  while (row < endRow && count < maxCount) {
    let nbRow = row
    let neighbor = tile.miGrid[nbRow * tile.miCols + block.miCol - 1]
    if (!neighbor) break
    let step = Math.min(av1MiSizeHigh[neighbor.bsize]!, av1MiSizeHigh[BLOCK_64]!)
    if (step === 1) {
      nbRow &= ~1
      neighbor = tile.miGrid[(nbRow + 1) * tile.miCols + block.miCol - 1]!
      step = 2
    }
    if (neighbor?.isInter) {
      count++
      visit(neighbor, nbRow - block.miRow, Math.min(block.heightMi, step), nbRow)
    }
    row = nbRow + step
  }
}

/** OBMC blends the current block's own prediction with predictions built
 *  from the above/left neighbours' motion. The neighbour prediction uses
 *  the neighbour's ref/MV/filter but the current block's OBMC region. */
function applyObmc(
  tile: TileDecoder,
  block: Av1BlockInfo,
  plane: number,
  planeX: number,
  planeY: number,
  ssX: number,
  ssY: number,
): void {
  const outPlane = plane === 0 ? tile.y : plane === 1 ? tile.u : tile.v
  const currentBsize = block.bsize
  const blend = (m: number, v0: number, v1: number): number =>
    (m * v0 + (64 - m) * v1 + 32) >> 6

  const buildAbove = (neighbor: Av1BlockInfo, relMiCol: number, opMiSize: number, nbCol: number): void => {
    if (skipU4x4Obmc(tile, currentBsize, plane, 0)) return
    const bw = (opMiSize * 4) >> ssX
    // libaom's overlap = min(block_size_high[bsize], 64) >> 1, then
    // subsampled per plane. There is no 4-pixel minimum: chroma of an
    // 8-pixel-high luma block blends two rows, not four.
    const bh = (Math.min(av1BlockHeight(currentBsize), 64) >> 1) >> ssY
    const planeCol = (relMiCol * 4) >> ssX
    const ref = referenceFor(tile, neighbor.refFrame)
    const refPlane = plane === 0 ? ref.y : plane === 1 ? ref.u : ref.v
    const scale = av1ScaleFactorsFor(
      ref.width, ref.height, tile.header.frameWidth, tile.header.frameHeight,
    )
    const temp = new Uint8Array(128 * 128)
    predictInterPlane(
      refPlane,
      plane === 0 ? ref.width : planeDimension(ref.width, ssX),
      plane === 0 ? ref.height : planeDimension(ref.height, ssY),
      temp, 128,
      (nbCol * 4) >> ssX,
      (block.miRow * 4) >> ssY,
      bw, bh,
      neighbor.mv, ssX, ssY,
      neighbor.interpFilterX, neighbor.interpFilterY,
      planeCol, 0,
      plane === 0 ? ref.width : planeDimension(ref.width, ssX),
      scale,
    )
    const mask = obmcMask(bh)
    for (let i = 0; i < bh; i++) {
      for (let j = 0; j < bw; j++) {
        const at = (planeY + i) * outPlane.stride + planeX + planeCol + j
        outPlane.data[at] = blend(mask[i]!, outPlane.data[at]!, temp[i * 128 + planeCol + j]!)
      }
    }
  }
  forEachOverlappableAbove(tile, block, buildAbove)

  const buildLeft = (neighbor: Av1BlockInfo, relMiRow: number, opMiSize: number, nbRow: number): void => {
    if (skipU4x4Obmc(tile, currentBsize, plane, 1)) return
    const bw = (Math.min(av1BlockWidth(currentBsize), 64) >> 1) >> ssX
    const bh = (opMiSize * 4) >> ssY
    const planeRow = (relMiRow * 4) >> ssY
    const ref = referenceFor(tile, neighbor.refFrame)
    const refPlane = plane === 0 ? ref.y : plane === 1 ? ref.u : ref.v
    const scale = av1ScaleFactorsFor(
      ref.width, ref.height, tile.header.frameWidth, tile.header.frameHeight,
    )
    const temp = new Uint8Array(128 * 128)
    predictInterPlane(
      refPlane,
      plane === 0 ? ref.width : planeDimension(ref.width, ssX),
      plane === 0 ? ref.height : planeDimension(ref.height, ssY),
      temp, 128,
      (block.miCol * 4) >> ssX,
      (nbRow * 4) >> ssY,
      bw, bh,
      neighbor.mv, ssX, ssY,
      neighbor.interpFilterX, neighbor.interpFilterY,
      0, planeRow,
      plane === 0 ? ref.width : planeDimension(ref.width, ssX),
      scale,
    )
    const mask = obmcMask(bw)
    for (let i = 0; i < bh; i++) {
      for (let j = 0; j < bw; j++) {
        const at = (planeY + planeRow + i) * outPlane.stride + planeX + j
        outPlane.data[at] = blend(mask[j]!, outPlane.data[at]!, temp[(planeRow + i) * 128 + j]!)
      }
    }
  }
  forEachOverlappableLeft(tile, block, buildLeft)
}

function reconstructInterLumaTx(
  tile: TileDecoder,
  block: Av1BlockInfo,
  planeBsize: number,
  blkRow: number,
  blkCol: number,
  txSize: number,
  txTypeMap: Map<number, number>,
): void {
  const maxBlocksHigh = Math.min(av1MiSizeHigh[block.bsize]!, tile.miRows - block.miRow)
  const maxBlocksWide = Math.min(av1MiSizeWide[block.bsize]!, tile.miCols - block.miCol)
  if (blkRow >= maxBlocksHigh || blkCol >= maxBlocksWide) return
  const actual = block.interTxSizes?.[blkRow * block.widthMi + blkCol] ?? txSize
  if (actual !== txSize) {
    const sub = av1SubTxSizeMap[txSize]!
    if (sub === txSize || txSize === 0) {
      throw new Error(`AV1 tx split does not shrink: block ${block.bsize} at ${block.miRow},${block.miCol} tx ${txSize} actual ${actual} sub ${sub} at ${blkRow},${blkCol}`)
    }
    const bsw = av1TxSizeWideUnit[sub]!
    const bsh = av1TxSizeHighUnit[sub]!
    for (let row = 0; row < av1TxSizeHighUnit[txSize]!; row += bsh) {
      for (let col = 0; col < av1TxSizeWideUnit[txSize]!; col += bsw) {
        reconstructInterLumaTx(tile, block, planeBsize, blkRow + row, blkCol + col, sub, txTypeMap)
      }
    }
    return
  }
  const origin = entropyOrigin(block.miRow, block.miCol, block.bsize, 0, tile.seq)
  const txX = block.miCol * 4 + blkCol * 4
  const txY = block.miRow * 4 + blkRow * 4
  const coeffs = decodeCoefficients(
    tile, block, 0, planeBsize, txSize,
    origin.row + blkRow, origin.col + blkCol,
    tile.blocks.length - 1,
    { isInter: true, tuIndex: blkRow * 64 + blkCol, tuX: txX, tuY: txY },
  )
  txTypeMap.set(blkRow * 64 + blkCol, coeffs.txType)
  if (!tile.syntaxOnly && coeffs.eob > 0) {
    addAv1Residual(tile, block, coeffs, txSize, coeffs.txType, tile.y.data, tile.y.stride, txX, txY)
  }
  if (!tile.syntaxOnly) {
    markAv1Decoded(
      tile.y,
      block.miCol * 4 + blkCol * 4,
      block.miRow * 4 + blkRow * 4,
      av1TxSizeWide[txSize]!,
      av1TxSizeHigh[txSize]!,
    )
  }
}


const QUANT_DIST_WEIGHT = [
  [2, 3], [2, 5], [2, 7], [1, 31],
]
const QUANT_DIST_LOOKUP = [
  [9, 7], [11, 5], [12, 4], [13, 3],
]

/** libaom's av1_dist_wtd_comp_weight_assign, as an A64 mask alpha for the
 *  first predictor (alpha + second alpha = 64). */
function distWtdAlpha(tile: TileDecoder, block: Av1BlockInfo): number {
  const ref0 = referenceFor(tile, block.refFrame)
  const ref1 = referenceFor(tile, block.refFrame1)
  const d0 = Math.min(Math.abs(getRelativeDist(tile.seq, ref1.orderHint, tile.header.orderHint)), 31)
  const d1 = Math.min(Math.abs(getRelativeDist(tile.seq, tile.header.orderHint, ref0.orderHint)), 31)
  const order = d0 <= d1 ? 1 : 0
  let i = 3
  if (d0 !== 0 && d1 !== 0) {
    for (i = 0; i < 3; i++) {
      const c0 = QUANT_DIST_WEIGHT[i]![order]!
      const c1 = QUANT_DIST_WEIGHT[i]![1 - order]!
      if ((d0 > d1 && d0 * c0 < d1 * c1) || (d0 <= d1 && d0 * c0 > d1 * c1)) break
    }
  }
  return QUANT_DIST_LOOKUP[i]![order]! * 4
}

/** Blend the two pre-average compound accumulators and apply the final
 *  COMPOUND_ROUND1_BITS rounding. `alpha` is the A64 weight of predictor 0. */
function combineCompoundAccum(
  first: Int32Array,
  second: Int32Array,
  out: Uint8Array,
  stride: number,
  dstX: number,
  dstY: number,
  width: number,
  height: number,
  alpha: number | Uint8Array,
): void {
  const roundOffset = (1 << 12) + (1 << 11)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = y * width + x
      const m = typeof alpha === 'number' ? alpha : alpha[i]!
      const tmp = ((m * first[i]! + (64 - m) * second[i]!) >> 6) - roundOffset
      const value = (tmp + (1 << 3)) >> 4
      out[(dstY + y) * stride + dstX + x] = value < 0 ? 0 : value > 255 ? 255 : value
    }
  }
}

function reconstructInterBlock(tile: TileDecoder, block: Av1BlockInfo): void {
  const { bsize, miRow, miCol } = block
  const intrabc = block.useIntrabc === true
  // IBC predicts from the current frame's already reconstructed pixels;
  // it has no reference-slot picture.
  const ref = intrabc ? null : referenceFor(tile, block.refFrame)
  const scale0: Av1ScaleFactors | null = ref
    ? av1ScaleFactorsFor(ref.width, ref.height, tile.header.frameWidth, tile.header.frameHeight)
    : null
  const compound = !intrabc && hasSecondRef(block.refFrame, block.refFrame1)
  const ref1 = compound ? referenceFor(tile, block.refFrame1) : null
  const scale1: Av1ScaleFactors | null = ref1
    ? av1ScaleFactorsFor(ref1.width, ref1.height, tile.header.frameWidth, tile.header.frameHeight)
    : null
  // libaom's allow_warp: a scaled reference disables local/global warp.
  const localWarp = block.motionMode === 2 && !scale0?.scaled ? block.warp ?? null : null
  const globalWarp0 = !scale0?.scaled && isGlobalWarpBlock(tile, block.mode, bsize, block.refFrame)
    ? tile.globalWarp[block.refFrame]!
    : null
  const globalWarp1 = !scale1?.scaled && compound && isGlobalWarpBlock(tile, block.mode, bsize, block.refFrame1)
    ? tile.globalWarp[block.refFrame1]!
    : null
  const chromaRef = isChromaRef(miRow, miCol, bsize, tile.seq)
  const txTypeMap = new Map<number, number>()
  const key = (row: number, col: number) => row * 64 + col
  let compoundAlpha = 32
  let wedgeLumaMask: Uint8Array | null = null
  let diffLumaMask: Uint8Array | null = null
  if (compound && block.compoundType === 1) {
    compoundAlpha = distWtdAlpha(tile, block)
  } else if (compound && block.compoundType === 2) {
    wedgeLumaMask = av1WedgeMask(bsize, block.wedgeIndex, block.wedgeSign)
  }

  // Prediction is whole-block per plane; residual TUs are then added.
  for (let plane = 0; plane < 3; plane++) {
    if (plane > 0 && !chromaRef) break
    const { ssX, ssY } = planeSubsampling(tile.seq, plane)
    const planeBsize = plane === 0 ? bsize : av1SsSizeLookup[bsize]![ssX]![ssY]!
    if (planeBsize === 255) throw new Error(`AV1 block size ${bsize} has no plane ${plane} size`)
    const planeWidth = av1BlockWidth(planeBsize)
    const planeHeight = av1BlockHeight(planeBsize)
    // setup_pred_plane: an odd MI coordinate with a one-MI chroma
    // dimension belongs to the preceding even MI's chroma sample.
    let planeMiCol = miCol
    let planeMiRow = miRow
    if (plane > 0) {
      if (ssX && (miCol & 1) && av1MiSizeWide[bsize] === 1) planeMiCol = miCol - 1
      if (ssY && (miRow & 1) && av1MiSizeHigh[bsize] === 1) planeMiRow = miRow - 1
    }
    const planeX = (planeMiCol * 4) >> ssX
    const planeY = (planeMiRow * 4) >> ssY
    const outPlane = plane === 0 ? tile.y : plane === 1 ? tile.u : tile.v
    const refPlane = intrabc ? outPlane.data : plane === 0 ? ref!.y : plane === 1 ? ref!.u : ref!.v
    const refPlaneWidth = intrabc
      ? plane === 0 ? tile.header.frameWidth : planeDimension(tile.header.frameWidth, ssX)
      : plane === 0 ? ref!.width : planeDimension(ref!.width, ssX)
    const refPlaneHeight = intrabc
      ? plane === 0 ? tile.header.frameHeight : planeDimension(tile.header.frameHeight, ssY)
      : plane === 0 ? ref!.height : planeDimension(ref!.height, ssY)
    // libaom's av1_init_warp_params: a plane whose block is smaller than
    // 8x8 (common for chroma of a 32x8/8x32 luma block) keeps ordinary
    // translational prediction even when the luma block is warped.
    const warp0 = planeWidth >= 8 && planeHeight >= 8 ? (globalWarp0 ?? localWarp) : null
    const warp1 = planeWidth >= 8 && planeHeight >= 8 ? (globalWarp1 ?? localWarp) : null
    if (!tile.syntaxOnly) {
      if (intrabc) {
        // The source is this same plane's current-frame buffer. IBC's
        // DV is full-pel for luma (chroma can be half-pel), which is
        // exactly the bilinear filter's 0/8 phases.
        predictInterPlane(
          refPlane, refPlaneWidth, refPlaneHeight,
          outPlane.data, outPlane.stride,
          planeX, planeY, planeWidth, planeHeight,
          block.mv, ssX, ssY, 3, 3,
          planeX, planeY, outPlane.stride,
        )
      } else if (plane > 0 && isSub8x8Inter(tile, block, plane)) {
        predictSub8x8InterPlane(tile, block, plane, planeX, planeY)
      } else if (ref1) {
        const ref1Plane = plane === 0 ? ref1.y : plane === 1 ? ref1.u : ref1.v
        const ref1PlaneWidth = plane === 0 ? ref1.width : planeDimension(ref1.width, ssX)
        const ref1PlaneHeight = plane === 0 ? ref1.height : planeDimension(ref1.height, ssY)
        const pred0 = warp0
          ? predictWarpPlaneCompoundAccum(
              refPlane, refPlaneWidth, refPlaneHeight,
              planeX, planeY, planeWidth, planeHeight, ssX, ssY, warp0,
            )
          : predictInterPlaneCompoundAccum(
              refPlane, refPlaneWidth, refPlaneHeight,
              planeX, planeY, planeWidth, planeHeight,
              block.mv, ssX, ssY, block.interpFilterX, block.interpFilterY, scale0,
            )
        const pred1 = warp1
          ? predictWarpPlaneCompoundAccum(
              ref1Plane, ref1PlaneWidth, ref1PlaneHeight,
              planeX, planeY, planeWidth, planeHeight, ssX, ssY, warp1,
            )
          : predictInterPlaneCompoundAccum(
              ref1Plane, ref1PlaneWidth, ref1PlaneHeight,
              planeX, planeY, planeWidth, planeHeight,
              block.mv1, ssX, ssY, block.interpFilterX, block.interpFilterY, scale1,
            )
        let alpha: number | Uint8Array = compoundAlpha
        if (compound && block.compoundType === 2) {
          alpha = plane === 0
            ? wedgeLumaMask!
            : av1MaskForPlane(wedgeLumaMask!, block.width, block.height, planeWidth, planeHeight, ssX, ssY)
        } else if (compound && block.compoundType === 3) {
          if (plane === 0) {
            diffLumaMask = av1DiffWeightedMask(pred0, pred1, planeWidth, planeHeight, block.maskType)
            alpha = diffLumaMask
          } else {
            alpha = av1MaskForPlane(diffLumaMask!, block.width, block.height, planeWidth, planeHeight, ssX, ssY)
          }
        }
        combineCompoundAccum(
          pred0, pred1, outPlane.data, outPlane.stride,
          planeX, planeY, planeWidth, planeHeight, alpha,
        )
      } else if (warp0) {
        const pred = new Uint8Array(planeWidth * planeHeight)
        predictWarpPlane(
          refPlane, refPlaneWidth, refPlaneHeight,
          pred, planeX, planeY, planeWidth, planeHeight, ssX, ssY, warp0,
        )
        for (let y = 0; y < planeHeight; y++) {
          outPlane.data.set(
            pred.subarray(y * planeWidth, (y + 1) * planeWidth),
            (planeY + y) * outPlane.stride + planeX,
          )
        }
      } else {
        predictInterPlane(
          refPlane, refPlaneWidth, refPlaneHeight,
          outPlane.data,
          outPlane.stride,
          planeX,
          planeY,
          planeWidth,
          planeHeight,
          block.mv,
          ssX,
          ssY,
          block.interpFilterX,
          block.interpFilterY,
          planeX, planeY, refPlaneWidth, scale0,
        )
      }
      if (block.interIntra) {
        const intraModes = [0, 1, 2, 9]
        const intraMode = intraModes[block.interIntraMode] ?? 0
        const intra = new Uint8Array(planeWidth * planeHeight)
        const planeBsize = av1SsSizeLookup[bsize]![ssX]![ssY]!
        const txSize = av1MaxTxsizeRectLookup[planeBsize]!
        const edgeType = intraEdgeFilterType(tile, block, plane)
        predictAv1Intra(
          outPlane, intra, planeX, planeY, txSize, intraMode, 0,
          { enabled: tile.seq.enableIntraEdgeFilter, type: edgeType },
          {
            x0: tile.tileMiColStart * (4 >> ssX),
            y0: tile.tileMiRowStart * (4 >> ssY),
            x1: Math.min(
              tile.tileMiColEnd * (4 >> ssX),
              plane === 0 ? tile.header.frameWidth : planeDimension(tile.header.frameWidth, ssX),
            ),
            y1: Math.min(
              tile.tileMiRowEnd * (4 >> ssY),
              plane === 0 ? tile.header.frameHeight : planeDimension(tile.header.frameHeight, ssY),
            ),
          },
        )
        let mask: Uint8Array
        if (block.useWedgeInterintra) {
          const lumaMask = av1WedgeMask(bsize, block.interIntraWedgeIndex, 0)
          mask = av1MaskForPlane(lumaMask, block.width, block.height, planeWidth, planeHeight, ssX, ssY)
        } else {
          const smooth = av1InterIntraMasks[block.interIntraMode]?.[planeBsize]
          if (!smooth) throw new Error(`AV1 inter-intra mask for plane block ${planeBsize} is not generated`)
          mask = Uint8Array.from(smooth)
        }
        for (let y = 0; y < planeHeight; y++) {
          for (let x = 0; x < planeWidth; x++) {
            const m = mask[y * planeWidth + x]!
            const inter = outPlane.data[(planeY + y) * outPlane.stride + planeX + x]!
            const value = (m * intra[y * planeWidth + x]! + (64 - m) * inter + 32) >> 6
            outPlane.data[(planeY + y) * outPlane.stride + planeX + x] = value
          }
        }
      }
      if (block.motionMode === 1) {
        applyObmc(tile, block, plane, planeX, planeY, ssX, ssY)
      }
      capturePrediction(tile, plane, planeX, planeY, planeWidth, planeHeight)
    }
    if (block.skip) {
      // Skip blocks have no residual TUs, but their prediction is
      // still reconstructed and available to later intra predictors.
      if (!tile.syntaxOnly) markAv1Decoded(outPlane, planeX, planeY, planeWidth, planeHeight)
      continue
    }

    const maxBlocksWide = Math.min(av1MiSizeWide[bsize]!, tile.miCols - miCol)
    const maxBlocksHigh = Math.min(av1MiSizeHigh[bsize]!, tile.miRows - miRow)
    if (plane === 0 && block.interTxSizes) {
      const maxTx = av1MaxTxsizeRectLookup[bsize]!
      const stepR = av1TxSizeHighUnit[maxTx]!
      const stepC = av1TxSizeWideUnit[maxTx]!
      for (let blkRow = 0; blkRow < maxBlocksHigh; blkRow += stepR) {
        for (let blkCol = 0; blkCol < maxBlocksWide; blkCol += stepC) {
          reconstructInterLumaTx(tile, block, planeBsize, blkRow, blkCol, maxTx, txTypeMap)
        }
      }
    } else {
      const txSize = plane === 0
        ? block.txSize
        : tile.header.losslessSegments[block.segmentId]
          ? 0
          : maxUvTxSize(planeBsize)
      const stepR = av1TxSizeHighUnit[txSize]!
      const stepC = av1TxSizeWideUnit[txSize]!
      const origin = entropyOrigin(miRow, miCol, bsize, plane, tile.seq)
      const unitH = roundPow2(maxBlocksHigh, ssY)
      const unitW = roundPow2(maxBlocksWide, ssX)
      for (let blkRow = 0; blkRow < unitH; blkRow += stepR) {
        for (let blkCol = 0; blkCol < unitW; blkCol += stepC) {
          const txX = planeX + blkCol * 4
          const txY = planeY + blkRow * 4
          let txType: number
          let coeffs: Coefficients
          if (plane === 0) {
            coeffs = decodeCoefficients(
              tile, block, plane, planeBsize, txSize,
              origin.row + blkRow, origin.col + blkCol,
              tile.blocks.length - 1,
              { isInter: true, tuIndex: blkRow * 64 + blkCol, tuX: txX, tuY: txY },
            )
            txType = coeffs.txType
            txTypeMap.set(key(blkRow, blkCol), txType)
          } else {
            const lumaTx = txTypeMap.get(key(blkRow << ssY, blkCol << ssX)) ?? 0
            txType = interChromaTxType(lumaTx, txSize, tile.header.reducedTxSet)
            coeffs = decodeCoefficients(
              tile, block, plane, planeBsize, txSize,
              origin.row + blkRow, origin.col + blkCol,
              tile.blocks.length - 1,
              { txType, isInter: true, tuIndex: blkRow * 64 + blkCol, tuX: txX, tuY: txY },
            )
          }
          if (coeffs.eob > 0) {
            addAv1Residual(tile, block, coeffs, txSize, txType, outPlane.data, outPlane.stride, txX, txY)
          }
          markAv1Decoded(outPlane, txX, txY, av1TxSizeWide[txSize]!, av1TxSizeHigh[txSize]!)
        }
      }
    }
  }
  if (block.skip) {
    for (let plane = 0; plane < 3; plane++) {
      if (plane > 0 && !chromaRef) break
      const { ssX, ssY } = planeSubsampling(tile.seq, plane)
      const planeBsize = plane === 0 ? bsize : av1SsSizeLookup[bsize]![ssX]![ssY]!
      const origin = entropyOrigin(miRow, miCol, bsize, plane, tile.seq)
      resetEntropyForBlock(tile, plane, planeBsize, origin.row, origin.col)
    }
  }
}

function updateOnePartitionContext(
  tile: TileDecoder,
  miRow: number,
  miCol: number,
  contextBsize: number,
  fillBsize: number,
): void {
  const bw = av1MiSizeWide[fillBsize]!
  const bh = av1MiSizeHigh[fillBsize]!
  const aboveValue = av1PartitionContextValue(contextBsize, true)
  const leftValue = av1PartitionContextValue(contextBsize, false)
  for (let i = 0; i < bw; i++) tile.abovePartition[miCol + i] = aboveValue
  for (let i = 0; i < bh; i++) tile.leftPartition[(miRow + i) & MAX_MIB_MASK] = leftValue
}

function updateExtPartitionContext(
  tile: TileDecoder,
  miRow: number,
  miCol: number,
  subsize: number,
  bsize: number,
  partition: number,
): void {
  if (bsize < BLOCK_8X8) return
  const hbs = av1MiSizeWide[bsize]! >> 1
  const squareIndex = Math.log2(av1MiSizeWide[bsize]!)
  const bsize2 = av1SubsizeLookup[PARTITION_SPLIT]![squareIndex]!
  switch (partition) {
    case PARTITION_SPLIT:
      if (bsize !== BLOCK_8X8) break
      updateOnePartitionContext(tile, miRow, miCol, subsize, bsize)
      break
    case PARTITION_NONE:
    case PARTITION_HORZ:
    case PARTITION_VERT:
    case 8:
    case 9:
      updateOnePartitionContext(tile, miRow, miCol, subsize, bsize)
      break
    case PARTITION_HORZ_A:
      updateOnePartitionContext(tile, miRow, miCol, bsize2, subsize)
      updateOnePartitionContext(tile, miRow + hbs, miCol, subsize, subsize)
      break
    case PARTITION_HORZ_B:
      updateOnePartitionContext(tile, miRow, miCol, subsize, subsize)
      updateOnePartitionContext(tile, miRow + hbs, miCol, bsize2, subsize)
      break
    case PARTITION_VERT_A:
      updateOnePartitionContext(tile, miRow, miCol, bsize2, subsize)
      updateOnePartitionContext(tile, miRow, miCol + hbs, subsize, subsize)
      break
    case PARTITION_VERT_B:
      updateOnePartitionContext(tile, miRow, miCol, subsize, subsize)
      updateOnePartitionContext(tile, miRow, miCol + hbs, bsize2, subsize)
      break
    default:
      throw new Error(`AV1 invalid partition ${partition} during context update`)
  }
}

function readRestorationUnits(
  tile: TileDecoder,
  miRow: number,
  miCol: number,
  bsize: number,
): void {
  const { header, seq } = tile
  const sbBsize = seq.use128x128Superblock ? BLOCK_128X128 : BLOCK_64X64
  if (bsize !== sbBsize) return
  // libaom sizes the restoration unit grid from the UPSCALED plane
  // dimensions (av1_get_upsampled_plane_size), even though the units are
  // parsed from the coded MI grid. The superres denominator maps MI
  // coordinates into that upscaled grid.
  const width = header.upscaledWidth
  const height = header.frameHeight
  for (let plane = 0; plane < seq.color.numPlanes; plane++) {
    const frameType = header.restoration.type[plane]!
    if (frameType === LR_TYPE_NONE) continue
    const unitSize = header.restoration.unitSize[plane]!
    if (!unitSize) continue
    const isUv = plane > 0
    const { ssX, ssY } = planeSubsampling(seq, plane)
    const planeW = isUv ? planeDimension(width, ssX) : width
    const planeH = isUv ? planeDimension(height, ssY) : height
    const horz = Math.max(Math.floor((planeW + (unitSize >> 1)) / unitSize), 1)
    const vert = Math.max(Math.floor((planeH + (unitSize >> 1)) / unitSize), 1)
    // libaom's av1_loop_restoration_corners_in_sb: a unit is read by
    // the tile that owns the SB containing its top-left corner. This
    // is what makes multi-tile LR syntax line up; a global "already
    // read" set would read units in the wrong tile.
    const miSizeX = 4 >> ssX
    const miSizeY = 4 >> ssY
    const scaled = header.upscaledWidth !== header.frameWidth
    const miToNumX = scaled ? miSizeX * header.superresDenominator : miSizeX
    const miToNumY = miSizeY
    const denomX = scaled ? unitSize * 8 : unitSize
    const denomY = unitSize
    const rndX = denomX - 1
    const rndY = denomY - 1
    const rcol0 = Math.floor((miCol * miToNumX + rndX) / denomX)
    const rrow0 = Math.floor((miRow * miToNumY + rndY) / denomY)
    const rcol1 = Math.min(
      Math.floor(((miCol + av1MiSizeWide[sbBsize]!) * miToNumX + rndX) / denomX),
      horz,
    )
    const rrow1 = Math.min(
      Math.floor(((miRow + av1MiSizeHigh[sbBsize]!) * miToNumY + rndY) / denomY),
      vert,
    )
    if (rcol0 >= rcol1 || rrow0 >= rrow1) continue
    for (let rrow = rrow0; rrow < rrow1; rrow++) {
      for (let rcol = rcol0; rcol < rcol1; rcol++) {
        const index = rcol + rrow * horz
        if (tile.restorationUnits[plane]!.has(index)) continue
        const unit = readRestorationUnit(
          tile.sink,
          tile.cdf,
          frameType,
          plane,
          tile.restorationRefs,
        )
        tile.restorationUnits[plane]!.set(index, unit)
      }
    }
  }
}

function decodePartition(tile: TileDecoder, miRow: number, miCol: number, bsize: number): void {
  if (
    miRow >= tile.miRows || miCol >= tile.miCols ||
    miRow >= tile.tileMiRowEnd || miCol >= tile.tileMiColEnd
  ) return
  readRestorationUnits(tile, miRow, miCol, bsize)
  const bw = av1MiSizeWide[bsize]!
  const hbs = bw >> 1
  const hasRows = miRow + hbs < tile.tileMiRowEnd
  const hasCols = miCol + hbs < tile.tileMiColEnd
  const partition = bsize < BLOCK_8X8
    ? PARTITION_NONE
    : readPartition(tile, miRow, miCol, bsize, hasRows, hasCols)
  const squareIndex = Math.log2(av1MiSizeWide[bsize]!)
  const subsize = av1SubsizeLookup[partition]?.[squareIndex]
  if (subsize === undefined || subsize === 255) {
    throw new Error(`AV1 invalid partition ${partition} for block size ${bsize}`)
  }
  if (partition !== PARTITION_NONE) {
    tile.steps.push({
      type: 'av1:partition', category: 'av1',
      bitStart: tile.sink.tileStartByte * 8, bitEnd: tile.sink.tileStartByte * 8,
      miRow, miCol, bsize, partition, context: 0,
    })
  }
  const bsize2 = av1SubsizeLookup[PARTITION_SPLIT]?.[squareIndex]
  if (partition === PARTITION_NONE) {
    decodeLeafBlock(tile, subsize, miRow, miCol, partition)
  } else if (partition === PARTITION_SPLIT) {
    decodePartition(tile, miRow, miCol, subsize)
    decodePartition(tile, miRow, miCol + hbs, subsize)
    decodePartition(tile, miRow + hbs, miCol, subsize)
    decodePartition(tile, miRow + hbs, miCol + hbs, subsize)
  } else if (partition === PARTITION_HORZ) {
    decodeLeafBlock(tile, subsize, miRow, miCol, partition)
    if (hasRows) decodeLeafBlock(tile, subsize, miRow + hbs, miCol, partition)
  } else if (partition === PARTITION_VERT) {
    decodeLeafBlock(tile, subsize, miRow, miCol, partition)
    if (hasCols) decodeLeafBlock(tile, subsize, miRow, miCol + hbs, partition)
  } else if (partition === PARTITION_HORZ_A) {
    decodeLeafBlock(tile, bsize2!, miRow, miCol, partition)
    decodeLeafBlock(tile, bsize2!, miRow, miCol + hbs, partition)
    decodeLeafBlock(tile, subsize, miRow + hbs, miCol, partition)
  } else if (partition === PARTITION_HORZ_B) {
    decodeLeafBlock(tile, subsize, miRow, miCol, partition)
    decodeLeafBlock(tile, bsize2!, miRow + hbs, miCol, partition)
    decodeLeafBlock(tile, bsize2!, miRow + hbs, miCol + hbs, partition)
  } else if (partition === PARTITION_VERT_A) {
    decodeLeafBlock(tile, bsize2!, miRow, miCol, partition)
    decodeLeafBlock(tile, bsize2!, miRow + hbs, miCol, partition)
    decodeLeafBlock(tile, subsize, miRow, miCol + hbs, partition)
  } else if (partition === PARTITION_VERT_B) {
    decodeLeafBlock(tile, subsize, miRow, miCol, partition)
    decodeLeafBlock(tile, bsize2!, miRow, miCol + hbs, partition)
    decodeLeafBlock(tile, bsize2!, miRow + hbs, miCol + hbs, partition)
  } else if (partition === PARTITION_HORZ_4) {
    const quarter = bw >> 2
    for (let i = 0; i < 4; i++) {
      const row = miRow + i * quarter
      if (i > 0 && row >= tile.miRows) break
      decodeLeafBlock(tile, subsize, row, miCol, partition)
    }
  } else if (partition === PARTITION_VERT_4) {
    const quarter = bw >> 2
    for (let i = 0; i < 4; i++) {
      const col = miCol + i * quarter
      if (i > 0 && col >= tile.miCols) break
      decodeLeafBlock(tile, subsize, miRow, col, partition)
    }
  } else {
    throw new Error(`AV1 partition type ${partition} is not implemented yet (named rejection)`)
  }
  updateExtPartitionContext(tile, miRow, miCol, subsize, bsize, partition)
}

export interface Av1FrameDecode {
  frame: Av1IntraFrame
  state: Av1DecoderState
}

function getRelativeDist(seq: Av1SequenceHeader, a: number, b: number): number {
  if (!seq.enableOrderHint) return 0
  const bits = seq.orderHintBits
  const m = 1 << (bits - 1)
  const diff = a - b
  return (diff & (m - 1)) - (diff & m)
}

function validateFrameSupport(
  header: Av1FrameHeader,
  seq: Av1SequenceHeader,
  allowInter: boolean,
  allowMonochrome: boolean,
): void {
  if (header.showExistingFrame) {
    throw new Error(
      `AV1 show_existing_frame displays reference slot ${header.frameToShowMapIdx} ` +
        '(a display event, not a coded picture); open it from the sample list (named rejection)',
    )
  }
  const frameIsIntra = header.frameType === 'key' || header.frameType === 'intra-only'
  if (!allowInter && !frameIsIntra) {
    throw new Error(
      `AV1 frame type ${header.frameType} is not an intra frame (named rejection: inter decoding is not implemented yet)`,
    )
  }
  if (seq.seqProfile > 1) {
    throw new Error(`AV1 profile ${seq.seqProfile} is not implemented yet (named rejection: profiles 0 and 1 only)`)
  }
  if (seq.operatingPointsCount !== 1 || (seq.operatingPointIdc[0] ?? 0) !== 0) {
    throw new Error('AV1 scalability / multiple operating points are not implemented yet (named rejection)')
  }
  if (seq.color.bitDepth !== 8) {
    throw new Error(`AV1 decoder currently requires 8-bit samples, got ${seq.color.bitDepth} (named rejection)`)
  }
  if (allowMonochrome && !seq.color.monoChrome) {
    throw new Error('the internal AV1 alpha path requires a monochrome stream (named rejection)')
  }
  if (seq.color.monoChrome) {
    // The internal AVIF auxiliary-alpha path may decode monochrome;
    // every public/standalone entry keeps the named rejection. Alpha
    // color metadata is ignored (the Y samples are the matte).
    if (!allowMonochrome) {
      throw new Error('AV1 decoder currently requires color, not monochrome (named rejection)')
    }
    if (header.superresDenominator !== 8) {
      throw new Error('AV1 super-resolution for monochrome is not implemented yet (named rejection)')
    }
    if (header.filmGrainApply) {
      throw new Error('AV1 film grain for monochrome is not implemented yet (named rejection)')
    }
    return
  }
  if (
    seq.color.colorPrimaries === 9 ||
    seq.color.transferCharacteristics === 16 ||
    seq.color.transferCharacteristics === 18 ||
    seq.color.matrixCoefficients === 9
  ) {
    throw new Error('AV1 HDR / BT.2020 color is not implemented yet (named rejection)')
  }
  const ssX = seq.color.subsamplingX
  const ssY = seq.color.subsamplingY
  const is420 = ssX === 1 && ssY === 1
  const is444 = ssX === 0 && ssY === 0
  if (!is420 && !is444) {
    throw new Error('AV1 decoder currently requires 4:2:0 or 4:4:4 color (named rejection)')
  }
  if (seq.seqProfile === 0 && !is420) {
    throw new Error('AV1 profile 0 requires 4:2:0 color (named rejection)')
  }
  if (seq.seqProfile === 1 && !is444) {
    throw new Error('AV1 profile 1 requires 4:4:4 color (named rejection)')
  }
  if (is444 && header.superresDenominator !== 8) {
    throw new Error('AV1 super-resolution for 4:4:4 is not implemented yet (named rejection)')
  }
  if (is444 && header.filmGrainApply) {
    throw new Error('AV1 film grain for 4:4:4 is not implemented yet (named rejection)')
  }
}

function initialFrameContext(
  header: Av1FrameHeader,
  state: Av1DecoderState,
): Av1FrameCdf {
  const fallback = makeAv1FrameCdf(header.quant.baseQIdx)
  if (header.primaryRefFrame === 7) return fallback
  const slot = header.refFrameIdx[header.primaryRefFrame]
  if (slot === undefined) return fallback
  const ref = state.refs[slot]
  if (!ref) {
    throw new Error(`AV1 primary reference slot ${slot} is empty (named rejection)`)
  }
  return cloneAv1FrameCdf(ref.context)
}

/** Decode one coded frame and return the updated reference state. */
function cloneAv1Plane(plane: Av1Plane): Av1Plane {
  return {
    data: plane.data.slice(),
    width: plane.width,
    height: plane.height,
    stride: plane.stride,
    decoded: plane.decoded.slice(),
  }
}

function cropPlane(plane: Av1Plane): Uint8Array {
  const out = new Uint8Array(plane.width * plane.height)
  for (let y = 0; y < plane.height; y++) {
    out.set(plane.data.subarray(y * plane.stride, y * plane.stride + plane.width), y * plane.width)
  }
  return out
}

function cropPlaneRegion(plane: Av1Plane, width: number, height: number): Uint8Array {
  const out = new Uint8Array(width * height)
  for (let y = 0; y < height; y++) {
    out.set(plane.data.subarray(y * plane.stride, y * plane.stride + width), y * width)
  }
  return out
}

function cropMask(plane: Av1Plane): Uint8Array {
  const out = new Uint8Array(plane.width * plane.height)
  for (let y = 0; y < plane.height; y++) {
    out.set(plane.decoded.subarray(y * plane.width, (y + 1) * plane.width), y * plane.width)
  }
  return out
}

/** Copy a coded prediction region into the UI-only prediction planes. */
function capturePrediction(
  tile: TileDecoder,
  plane: number,
  x: number,
  y: number,
  w: number,
  h: number,
  source?: Uint8Array,
  sourceStride = w,
): void {
  const pred = tile.prediction
  if (!pred) return
  const dst = plane === 0 ? pred.y : plane === 1 ? pred.u : pred.v
  const src = source ?? (plane === 0 ? tile.y : plane === 1 ? tile.u : tile.v).data
  const srcStride = source ? sourceStride : (plane === 0 ? tile.y : plane === 1 ? tile.u : tile.v).stride
  for (let row = 0; row < h; row++) {
    const dy = y + row
    if (dy < 0 || dy >= dst.height) continue
    const dx0 = Math.max(0, x)
    const dx1 = Math.min(dst.width, x + w)
    if (dx1 <= dx0) continue
    // A block-local source (intra prediction) starts at the clipped
    // offset; a full plane source (inter prediction) starts at the
    // destination coordinate — both x and y. The old code used the
    // block's local row and a left-edge x for every inter block, so
    // every prediction after the first row/column sampled the frame's
    // top-left corner (and the residual view inherited the error).
    const srcX = source ? dx0 - x : dx0
    const srcY = source ? row : dy
    dst.data.set(src.subarray(srcY * srcStride + srcX, srcY * srcStride + srcX + (dx1 - dx0)), dy * dst.stride + dx0)
    dst.decoded.fill(1, dy * dst.width + dx0, dy * dst.width + dx1)
  }
}

/** Build the UI prediction picture. Coded pixels use the captured
 *  zero-residual prediction; everything else keeps the reconstruction,
 *  so the residual is zero wherever no prediction was recorded. */
function assemblePrediction(
  preFilter: Av1PlaneData,
  captured: { y: Av1Plane; u: Av1Plane; v: Av1Plane } | null | undefined,
): Av1PlaneData {
  if (!captured) {
    return {
      y: preFilter.y.slice(),
      u: preFilter.u.slice(),
      v: preFilter.v.slice(),
    }
  }
  const build = (base: Uint8Array, plane: Av1Plane): Uint8Array => {
    const out = base.slice()
    const data = cropPlane(plane)
    const mask = cropMask(plane)
    for (let i = 0; i < out.length; i++) if (mask[i]) out[i] = data[i]!
    return out
  }
  return {
    y: build(preFilter.y, captured.y),
    u: build(preFilter.u, captured.u),
    v: build(preFilter.v, captured.v),
  }
}

export interface Av1TileGroupInput {
  /** Absolute byte range of the tile-group OBU payload. */
  start: number
  end: number
  /** True for the implicit tile group that follows a frame header inside
   *  an OBU_FRAME (the decoder knows where the header ends). */
  framePayload?: boolean
}

interface Av1TileSpan {
  tileIndex: number
  tileRow: number
  tileCol: number
  start: number
  end: number
}

/** Split the frame's tile-group payloads into per-tile byte ranges.
 *  Tile sizes are little-endian (libaom's mem_get_varsize) and the last
 *  tile in a group consumes the rest of the group; every other size is
 *  stored minus AV1_MIN_TILE_SIZE_BYTES (1). */
function resolveTileSpans(
  bytes: Uint8Array,
  header: Av1FrameHeader,
  payloadStart: number,
  payloadEnd: number,
  groups: Av1TileGroupInput[] | undefined,
): Av1TileSpan[] {
  const tileCols = header.tileInfo.tileCols
  const tileRows = header.tileInfo.tileRows
  const numTiles = tileCols * tileRows
  const inputs = groups ?? [{ start: payloadStart, end: payloadEnd, framePayload: true }]
  const spans: Av1TileSpan[] = []
  let expectedTile = 0
  for (const group of inputs) {
    const start = group.framePayload ? payloadStart + header.headerBytes : group.start
    const end = group.end
    if (start > end || end > bytes.length) throw new Error('AV1 tile group range is out of bounds')
    let firstTile = 0
    let lastTile = numTiles - 1
    let dataStart = start
    if (numTiles > 1) {
      if (start >= end) throw new Error('AV1 tile group has no header byte')
      const reader = new MsbBitReader(bytes, start, end, 'AV1 tile group header')
      const present = reader.readBit() === 1
      if (present) {
        if (group.framePayload) {
          throw new Error('AV1 OBU_FRAME tile groups must cover all tiles (named rejection)')
        }
        const tileBits = header.tileInfo.tileRowsLog2 + header.tileInfo.tileColsLog2
        firstTile = reader.readBits(tileBits)
        lastTile = reader.readBits(tileBits)
      }
      const headerBytes = Math.ceil(reader.position / 8) - start
      dataStart = start + headerBytes
    }
    if (firstTile !== expectedTile) {
      throw new Error(`AV1 tile group starts at tile ${firstTile}, expected ${expectedTile}`)
    }
    if (firstTile > lastTile || lastTile >= numTiles) {
      throw new Error(`AV1 tile group range ${firstTile}..${lastTile} is invalid`)
    }
    let at = dataStart
    for (let tile = firstTile; tile <= lastTile; tile++) {
      let tileEnd: number
      if (tile === lastTile) {
        tileEnd = end
      } else {
        const sizeBytes = header.tileInfo.tileSizeBytes
        if (at + sizeBytes > end) throw new Error('AV1 tile size field is truncated')
        let size = 0
        for (let i = 0; i < sizeBytes; i++) size |= bytes[at + i]! << (8 * i)
        size += 1
        at += sizeBytes
        tileEnd = at + size
        if (tileEnd > end) throw new Error('AV1 tile size extends past the tile group')
      }
      if (tileEnd <= at) throw new Error('AV1 tile has no data')
      spans.push({
        tileIndex: tile,
        tileRow: Math.floor(tile / tileCols),
        tileCol: tile % tileCols,
        start: at,
        end: tileEnd,
      })
      at = tileEnd
    }
    expectedTile = lastTile === numTiles - 1 ? 0 : lastTile + 1
  }
  if (expectedTile !== 0) {
    throw new Error('AV1 tile groups do not cover every tile of the frame (named rejection)')
  }
  return spans
}

export interface Av1DecodeOptions {
  /** Capture the extra planes, references and token steps the UI needs.
   *  The ordinary sequential/oracle path stays lean. */
  captureUi?: boolean
  /** Separate OBU_TILE_GROUP payloads. Omitted for the normal case where
   *  the tile group is the part of the OBU_FRAME after the frame header. */
  tileGroups?: Av1TileGroupInput[]
  /** Replay-only full-CDF trace for one block (the EC tab). */
  traceSymbols?: {
    blockIndex: number
    fromStep?: number
    toStep?: number
    sink: (record: Av1SymbolTrace) => void
  }
  /** Syntax-only replay (no prediction/reconstruction/post-filters). */
  syntaxOnly?: boolean
  /** Internal AVIF auxiliary-alpha path: allow the monochrome stream
   *  the container has already identified as an alpha plane. Standalone
   *  monochrome stays rejected. */
  allowMonochrome?: boolean
}

export function decodeAv1FrameWithState(
  bytes: Uint8Array,
  payloadStart: number,
  payloadEnd: number,
  seq: Av1SequenceHeader,
  state: Av1DecoderState,
  options: Av1DecodeOptions = {},
): Av1FrameDecode {
  const refFrames = state.refs.map((ref) =>
    ref
      ? {
          width: ref.width,
          height: ref.height,
          renderWidth: ref.renderWidth,
          renderHeight: ref.renderHeight,
          orderHint: ref.orderHint,
          filmGrain: ref.filmGrain,
        }
      : undefined,
  )
  const refFrameOptions = {
    refFrames: refFrames as {
      width: number
      height: number
      renderWidth: number
      renderHeight: number
      orderHint?: number
      filmGrain?: Av1FilmGrainParams | null
    }[],
  }
  // Global-motion parameters are entropy-decoded against the primary
  // reference's models. The primary ref is named early in the header,
  // so parse once for that index, then re-parse with the right previous
  // parameters (the first parse is side-effect free).
  const firstHeader = parseAv1FrameHeader(bytes, payloadStart, payloadEnd, seq, refFrameOptions).header
  const primarySlot = firstHeader.primaryRefFrame === 7
    ? undefined
    : firstHeader.refFrameIdx[firstHeader.primaryRefFrame]
  const primaryRef = primarySlot === undefined ? null : state.refs[primarySlot]
  const previousSegmentation = primaryRef?.segmentation ?? null
  const parsed = parseAv1FrameHeader(bytes, payloadStart, payloadEnd, seq, {
    ...refFrameOptions,
    prevGmParams: primaryRef?.gmParams ?? undefined,
    previousSegmentation,
  })
  const header = parsed.header
  validateFrameSupport(header, seq, true, options.allowMonochrome === true)
  const frameIsIntra = header.frameType === 'key' || header.frameType === 'intra-only'
  const cdf = initialFrameContext(header, state)
  // A frame with disable_frame_end_update_cdf keeps the context it
  // started with as its reference context; only the backward-adapted
  // case saves the tile's adapted CDFs. The counters are reset either
  // way (libaom's av1_reset_cdf_symbol_counters).
  const initialCdf = cloneAv1FrameCdf(cdf)

  const width = header.frameWidth
  const height = header.frameHeight
  const yDim = planeDimensions(width, height, 0, seq)
  const uDim = planeDimensions(width, height, 1, seq)
  const vDim = planeDimensions(width, height, 2, seq)
  const makePlane = (w: number, h: number, plane: number): Av1Plane => {
    // libaom reconstructs into an 8-pixel-aligned frame buffer and crops
    // the visible picture later. Keeping the aligned dimensions here lets
    // intra prediction and the superres upscale read the same right/bottom
    // edge samples as the reference. `width`/`height` stay the visible
    // crop used by the UI and post-filter unit counts.
    const { ssX, ssY } = planeSubsampling(seq, plane)
    const alignedW = Math.max(w, miCols * (4 >> ssX))
    const alignedH = Math.max(h, miRows * (4 >> ssY))
    const stride = w + 128
    return {
      data: new Uint8Array(stride * (h + 128)), width: w, height: h, stride,
      decoded: new Uint8Array(alignedW * alignedH),
      alignedWidth: alignedW, alignedHeight: alignedH,
    }
  }
  const steps: DecodeStep[] = [...parsed.steps]
  const syntaxOnly = options.syntaxOnly === true
  // Token steps are part of the UI timeline, so a syntax-only replay
  // emits them too; plane/reference capture stays off in that mode.
  const captureUi = options.captureUi === true || syntaxOnly
  const capturePlanes = options.captureUi === true && !syntaxOnly
  const miRows = 2 * ((height + 7) >> 3)
  const miCols = 2 * ((width + 7) >> 3)
  // libaom's cm->prev_frame is the PRIMARY REFERENCE buffer, not the
  // previous frame in decode order. Its segment map is the temporal
  // predictor source when the current header copies the map.
  const previousSegMap = primaryRef &&
    primaryRef.segMapRows === miRows &&
    primaryRef.segMapCols === miCols
    ? primaryRef.segMap
    : null
  // The reference slots are captured before this frame refreshes any of
  // them; the codec entry adds the source sample/frame identities.
  const uiReferences: Av1ReferenceView[] = capturePlanes
    ? state.refs.flatMap((ref, slot) =>
        ref
          ? [{
              slot,
              orderHint: ref.orderHint,
              frameType: ref.frameType,
              width: ref.width,
              height: ref.height,
              y: ref.y,
              u: ref.u,
              v: ref.v,
            }]
          : [],
      )
    : []
  const motion = buildMotionField(seq, header, state, miRows, miCols)
  const globalWarp: (Av1WarpModel | null)[] = [null]
  for (let ref = 1; ref <= 7; ref++) {
    if ((header.gmType[ref] ?? 0) >= 2) {
      const model = warpModelFromGlobalParams(header.gmParams[ref]!)
      globalWarp.push(model.invalid ? null : model)
    } else {
      globalWarp.push(null)
    }
  }
  const refFrameSignBias: boolean[] = [false]
  for (let refType = 1; refType <= 7; refType++) {
    const slot = header.refFrameIdx[refType - 1]
    const ref = slot === undefined ? null : state.refs[slot]
    refFrameSignBias[refType] = ref
      ? getRelativeDist(seq, ref.orderHint, header.orderHint) > 0
      : false
  }
  const tileSpans = resolveTileSpans(bytes, header, payloadStart, payloadEnd, options.tileGroups)
  if (tileSpans.length === 0) throw new Error('the AV1 frame has no tile data')
  const firstSpan = tileSpans[0]!
  const tile: TileDecoder = {
    bytes, header, seq, cdf: cloneAv1FrameCdf(initialCdf),
    sink: {
      steps,
      decoder: new Av1ArithmeticDecoder(bytes, firstSpan.start, firstSpan.end),
      tileStartByte: firstSpan.start,
      tileEndByte: firstSpan.end,
      tileIndex: firstSpan.tileIndex,
      blockIndex: 0,
      disableCdfUpdate: header.disableCdfUpdate,
      trace: options.traceSymbols?.sink,
      traceBlockIndex: options.traceSymbols?.blockIndex,
      traceStepStart: options.traceSymbols?.fromStep,
      traceStepEnd: options.traceSymbols?.toStep,
    },
    steps, blocks: [], miRows, miCols,
    segMap: new Uint8Array(miRows * miCols),
    prevSegMap: previousSegMap,
    motion,
    globalWarp,
    miGrid: new Array(miRows * miCols).fill(null),
    y: makePlane(yDim.width, yDim.height, 0),
    u: makePlane(uDim.width, uDim.height, 1),
    v: makePlane(vDim.width, vDim.height, 2),
    prediction: capturePlanes
      ? {
          y: makePlane(yDim.width, yDim.height, 0),
          u: makePlane(uDim.width, uDim.height, 1),
          v: makePlane(vDim.width, vDim.height, 2),
        }
      : null,
    captureUi,
    syntaxOnly,
    aboveEntropy: [
      new Uint8Array(miCols + 64),
      new Uint8Array(planeDimension(miCols, seq.color.subsamplingX) + 64),
      new Uint8Array(planeDimension(miCols, seq.color.subsamplingX) + 64),
    ],
    leftEntropy: [
      new Uint8Array(miRows + 64),
      new Uint8Array(planeDimension(miRows, seq.color.subsamplingY) + 64),
      new Uint8Array(planeDimension(miRows, seq.color.subsamplingY) + 64),
    ],
    aboveTxfm: new Uint8Array(miCols + 64).fill(av1TxSizeWide[4]!),
    leftTxfm: new Uint8Array(MAX_MIB_MASK + 1).fill(av1TxSizeHigh[4]!),
    abovePartition: new Uint8Array(miCols + 64), leftPartition: new Uint8Array(MAX_MIB_MASK + 1),
    tileMiRowStart: 0, tileMiRowEnd: miRows, tileMiColStart: 0, tileMiColEnd: miCols,
    state, frameIsIntra, refFrameSignBias,
    currentBaseQIndex: header.quant.baseQIdx,
    deltaLfFromBase: 0,
    deltaLf: [0, 0, 0, 0],
    cdefStrength: new Map(),
    cdefTransmitted: [false, false, false, false],
    restorationUnits: [new Map(), new Map(), new Map()],
    restorationRead: [new Set(), new Set(), new Set()],
    restorationRefs: makeRestorationRefs(),
  }
  const sbBsize = seq.use128x128Superblock ? BLOCK_128X128 : BLOCK_64X64
  const sbSize = seq.use128x128Superblock ? 32 : 16
  const tileCdfs = new Map<number, Av1FrameCdf>()
  for (const span of tileSpans) {
    // Each tile starts from the frame context, exactly like libaom's
    // tile_data->tctx = *cm->fc. Adaptation is independent per tile.
    tile.cdf = cloneAv1FrameCdf(initialCdf)
    tile.sink = {
      steps,
      decoder: new Av1ArithmeticDecoder(bytes, span.start, span.end),
      tileStartByte: span.start,
      tileEndByte: span.end,
      tileIndex: span.tileIndex,
      blockIndex: tile.blocks.length,
      disableCdfUpdate: header.disableCdfUpdate,
      trace: options.traceSymbols?.sink,
      traceBlockIndex: options.traceSymbols?.blockIndex,
      traceStepStart: options.traceSymbols?.fromStep,
      traceStepEnd: options.traceSymbols?.toStep,
    }
    tile.tileMiRowStart = header.tileInfo.miRowStarts[span.tileRow]!
    tile.tileMiRowEnd = header.tileInfo.miRowStarts[span.tileRow + 1]!
    tile.tileMiColStart = header.tileInfo.miColStarts[span.tileCol]!
    tile.tileMiColEnd = header.tileInfo.miColStarts[span.tileCol + 1]!
    // libaom's av1_zero_above_context at every tile: the above context
    // arrays belong to the tile row and are cleared for exactly this
    // tile's aligned column span. The left contexts are zeroed per
    // superblock row below; the CDF context was reset above.
    const alignedWidth = Math.ceil((tile.tileMiColEnd - tile.tileMiColStart) / sbSize) * sbSize
    for (let i = 0; i < alignedWidth; i++) {
      tile.aboveEntropy[0]![tile.tileMiColStart + i] = 0
      tile.abovePartition[tile.tileMiColStart + i] = 0
      tile.aboveTxfm[tile.tileMiColStart + i] = av1TxSizeWide[4]!
    }
    const uvStart = tile.tileMiColStart >> seq.color.subsamplingX
    const uvWidth = alignedWidth >> seq.color.subsamplingX
    for (let i = 0; i < uvWidth; i++) {
      tile.aboveEntropy[1]![uvStart + i] = 0
      tile.aboveEntropy[2]![uvStart + i] = 0
    }
    tile.currentBaseQIndex = header.quant.baseQIdx
    tile.deltaLfFromBase = 0
    tile.deltaLf = [0, 0, 0, 0]
    tile.cdefTransmitted = [false, false, false, false]
    tile.restorationRefs = makeRestorationRefs()
    steps.push({
      type: 'av1:tile', category: 'av1',
      bitStart: span.start * 8, bitEnd: span.end * 8,
      tileRow: span.tileRow, tileCol: span.tileCol,
      miRowStart: tile.tileMiRowStart, miRowEnd: tile.tileMiRowEnd,
      miColStart: tile.tileMiColStart, miColEnd: tile.tileMiColEnd,
    })
    for (let miRow = tile.tileMiRowStart; miRow < tile.tileMiRowEnd; miRow += sbSize) {
      // libaom's av1_zero_left_context at every superblock row: the
      // left context arrays are indexed modulo MAX_MIB_MASK, so without
      // this the first superblock of a row inherits the previous row's
      // left edge (and at miRow 128 the aliased row 0 values).
      for (const left of tile.leftEntropy) left.fill(0)
      tile.leftPartition.fill(0)
      tile.leftTxfm.fill(av1TxSizeHigh[4]!)
      for (let miCol = tile.tileMiColStart; miCol < tile.tileMiColEnd; miCol += sbSize) {
        decodePartition(tile, miRow, miCol, sbBsize)
      }
      steps.push({
        type: 'av1:row', category: 'av1',
        bitStart: span.start * 8, bitEnd: span.end * 8, miRow,
        sbSize: seq.use128x128Superblock ? 128 : 64,
      })
    }
    tileCdfs.set(span.tileIndex, cloneAv1FrameCdf(tile.cdf))
  }
  const finalCdf = tileCdfs.get(header.tileInfo.contextUpdateTileId) ?? tile.cdf
  if (syntaxOnly) {
    // EC replay only needs the symbol/step stream; pixel reconstruction
    // and post filters are irrelevant and are skipped for speed.
    const frame: Av1IntraFrame = {
      width,
      height,
      y: new Uint8Array(0),
      u: new Uint8Array(0),
      v: new Uint8Array(0),
      header,
      steps,
      blocks: tile.blocks,
    }
    return { frame, state }
  }
  // Capture the reconstruction before any loop filter. The UI's
  // prediction/residual views are relative to this exact picture.
  const preFilter = captureUi
    ? { y: cropPlane(tile.y), u: cropPlane(tile.u), v: cropPlane(tile.v) }
    : null
  applyAv1LoopFilter({
    header,
    miRows,
    miCols,
    miGrid: tile.miGrid,
    y: tile.y,
    u: tile.u,
    v: tile.v,
    subsamplingX: seq.color.subsamplingX,
    subsamplingY: seq.color.subsamplingY,
  })
  // Loop restoration needs the deblocked pixels at internal stripe
  // boundaries, so snapshot them before CDEF replaces the frame. The
  // UI also shows this stage when restoration is off.
  const deblocked = captureUi || header.restoration.type.some((type) => type !== LR_TYPE_NONE)
    ? {
        y: cloneAv1Plane(tile.y),
        u: cloneAv1Plane(tile.u),
        v: cloneAv1Plane(tile.v),
      }
    : null
  applyAv1Cdef({
    header,
    miRows,
    miCols,
    miGrid: tile.miGrid,
    cdefStrength: tile.cdefStrength,
    y: tile.y,
    u: tile.u,
    v: tile.v,
    subsamplingX: seq.color.subsamplingX,
    subsamplingY: seq.color.subsamplingY,
  })
  const cdefPlanes = captureUi
    ? { y: cropPlane(tile.y), u: cropPlane(tile.u), v: cropPlane(tile.v) }
    : null
  const chromaHeight = planeDimension(height, seq.color.subsamplingY)
  const alignedY = miCols * 4
  const alignedUv = miCols * (4 >> seq.color.subsamplingX)
  const upscale = (planes: { y: Uint8Array; u: Uint8Array; v: Uint8Array }) =>
    header.superresDenominator === 8
      ? { ...planes, width, height }
      : av1SuperresUpscaleFrameVisible(
          planes, width, height, header.upscaledWidth,
          header.superresDenominator,
          seq.color.subsamplingX,
          seq.color.subsamplingY,
        )
  let finalPlanes: { y: Uint8Array; u: Uint8Array; v: Uint8Array; width: number; height: number }
  if (header.superresDenominator === 8) {
    // Without superres, loop restoration runs on the coded-resolution
    // deblocked/CDEF picture, exactly where the reference runs it.
    applyAv1Restoration({
      header,
      y: tile.y,
      u: tile.u,
      v: tile.v,
      deblocked: deblocked ?? { y: tile.y, u: tile.u, v: tile.v },
      units: tile.restorationUnits,
      subsamplingX: seq.color.subsamplingX,
      subsamplingY: seq.color.subsamplingY,
    })
    finalPlanes = {
      y: cropPlane(tile.y), u: cropPlane(tile.u), v: cropPlane(tile.v),
      width, height,
    }
  } else {
    // libaom's order is loop filter -> CDEF -> normative superres
    // upscale -> loop restoration. Restoration therefore runs on the
    // UPSCALED picture, with the deblocked boundary context upscaled by
    // the same normative filter (av1_upscale_normative_rows in
    // save_deblock_boundary_lines).
    const cdefUp = av1SuperresUpscaleFrame(
      {
        y: cropPlaneRegion(tile.y, alignedY, height),
        u: cropPlaneRegion(tile.u, alignedUv, chromaHeight),
        v: cropPlaneRegion(tile.v, alignedUv, chromaHeight),
      },
      width, height, header.upscaledWidth, header.tileInfo,
      header.superresDenominator,
      seq.color.subsamplingX,
      seq.color.subsamplingY,
    )
    const upW = cdefUp.width
    const upH = cdefUp.height
    const upChromaW = planeDimension(upW, seq.color.subsamplingX)
    const upChromaH = planeDimension(upH, seq.color.subsamplingY)
    const asPlane = (data: Uint8Array, planeW: number, planeH: number): Av1Plane => ({
      data, width: planeW, height: planeH, stride: planeW,
      decoded: new Uint8Array(planeW * planeH),
      alignedWidth: planeW, alignedHeight: planeH,
    })
    const restoredY = asPlane(cdefUp.y, upW, upH)
    const restoredU = asPlane(cdefUp.u, upChromaW, upChromaH)
    const restoredV = asPlane(cdefUp.v, upChromaW, upChromaH)
    const deblockedSource = deblocked ?? { y: tile.y, u: tile.u, v: tile.v }
    const deblockedUp = av1SuperresUpscaleFrame(
      {
        y: cropPlaneRegion(deblockedSource.y, alignedY, height),
        u: cropPlaneRegion(deblockedSource.u, alignedUv, chromaHeight),
        v: cropPlaneRegion(deblockedSource.v, alignedUv, chromaHeight),
      },
      width, height, header.upscaledWidth, header.tileInfo,
      header.superresDenominator,
      seq.color.subsamplingX,
      seq.color.subsamplingY,
    )
    applyAv1Restoration({
      header,
      y: restoredY,
      u: restoredU,
      v: restoredV,
      deblocked: {
        y: asPlane(deblockedUp.y, upW, upH),
        u: asPlane(deblockedUp.u, upChromaW, upChromaH),
        v: asPlane(deblockedUp.v, upChromaW, upChromaH),
      },
      units: tile.restorationUnits,
      subsamplingX: seq.color.subsamplingX,
      subsamplingY: seq.color.subsamplingY,
    })
    finalPlanes = {
      y: cropPlane(restoredY), u: cropPlane(restoredU), v: cropPlane(restoredV),
      width: upW, height: upH,
    }
  }
  // Film grain is display metadata. The reference buffer keeps the clean
  // reconstruction; the picture returned for display gets the grain.
  const displayPlanes = header.filmGrainApply
    ? applyAv1FilmGrain(
        header.filmGrain, finalPlanes.y, finalPlanes.u, finalPlanes.v,
        finalPlanes.width, finalPlanes.height,
        seq.color.matrixCoefficients === 0,
      )
    : finalPlanes
  const frame: Av1IntraFrame = {
    width: finalPlanes.width,
    height: finalPlanes.height,
    y: displayPlanes.y, u: displayPlanes.u, v: displayPlanes.v,
    header, steps, blocks: tile.blocks,
  }
  if (captureUi && preFilter && deblocked && cdefPlanes) {
    const predictionCoded = assemblePrediction(preFilter, tile.prediction)
    const preFilterUp = upscale(preFilter)
    const deblockedUp = upscale({
      y: cropPlane(deblocked.y),
      u: cropPlane(deblocked.u),
      v: cropPlane(deblocked.v),
    })
    const cdefUp = upscale(cdefPlanes)
    const prediction = upscale(predictionCoded)
    frame.ui = {
      preFilter: preFilterUp,
      deblocked: deblockedUp,
      cdef: cdefUp,
      prediction,
      references: uiReferences,
    }
  }
  const currentRef: Av1ReferenceFrame = {
    width: frame.width,
    height: frame.height,
    miRows,
    miCols,
    renderWidth: header.renderWidth,
    renderHeight: header.renderHeight,
    y: finalPlanes.y,
    u: finalPlanes.u,
    v: finalPlanes.v,
    orderHint: header.orderHint,
    frameType: header.frameType,
    context: (() => {
      const saved = header.disableFrameEndUpdateCdf ? initialCdf : cloneAv1FrameCdf(finalCdf)
      resetAv1FrameCdfCounters(saved)
      return saved
    })(),
    refOrderHints: referenceOrderHints(header, state),
    gmParams: header.gmParams.map((params) => params.slice()),
    segmentation: header.segmentation,
    filmGrain: header.filmGrain,
    segMap: tile.segMap,
    segMapRows: miRows,
    segMapCols: miCols,
    mvField: !frameIsIntra && seq.enableRefFrameMvs
      ? buildReferenceMvField(
          tile.blocks,
          miRows,
          miCols,
          referenceFrameSides(seq, header, state),
        )
      : null,
  }
  const refs = state.refs.slice()
  for (let slot = 0; slot < 8; slot++) {
    if ((header.refreshFrameFlags >> slot) & 1) refs[slot] = currentRef
  }
  return { frame, state: { refs } }
}

export function decodeAv1IntraFrame(
  bytes: Uint8Array,
  payloadStart: number,
  payloadEnd: number,
  seq: Av1SequenceHeader,
): Av1IntraFrame {
  const parsed = parseAv1FrameHeader(bytes, payloadStart, payloadEnd, seq)
  if (parsed.header.frameType !== 'key' && parsed.header.frameType !== 'intra-only') {
    throw new Error(
      `AV1 frame type ${parsed.header.frameType} is not an intra frame (named rejection: inter decoding is not implemented yet)`,
    )
  }
  return decodeAv1FrameWithState(bytes, payloadStart, payloadEnd, seq, createAv1DecoderState()).frame
}
