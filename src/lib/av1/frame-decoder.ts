/**
 * AV1 keyframe tile walk — the first real decoder stage.
 *
 * Scope (named, never silent): profile 0, 8-bit 4:2:0, one tile,
 * intra-only frames, DCT_DCT transforms and the non-CFL intra modes.
 * The arithmetic syntax and reconstruction are transliterated from
 * libaom's decoder; the oracle is aomdec's I420 output.
 */
import type { DecodeStep } from '../steps'
import { av1InverseTransformAdd } from './inverse-transform'
import { markAv1Decoded, predictAv1Intra, type Av1Plane } from './intra-predict'
import { Av1ArithmeticDecoder } from './entropy'
import { av1ReadSymbol, cloneAv1FrameCdf, makeAv1FrameCdf, resetAv1FrameCdfCounters, type Av1FrameCdf, type Cdf } from './decoder-cdf'
import { av1SymbolFieldId } from './field-names'
import { findSingleRefMvRefs, lowerMvPrecision, readDrlIndex, readInterMode, type Mv } from './mv-refs'
import { predictInterPlane } from './inter-predict'
import { createAv1DecoderState, type Av1DecoderState, type Av1ReferenceFrame } from './reference'
import { parseAv1FrameHeader, type Av1FrameHeader } from './frame-header'
import type { Av1SequenceHeader } from './sequence-header'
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
  av1MiSizeWide,
  av1NumPelsLog2Lookup,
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
  paletteY: number
  paletteUv: number
  cflAlphaIdx: number
  cflSigns: number
  isInter: boolean
  /** 0 = INTRA_FRAME, 1..7 = LAST..ALTREF, -1 = NONE. */
  refFrame: number
  mv: Mv
  partition: number
  skipMode: boolean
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
}

function planeDimensions(width: number, height: number, plane: number): { width: number; height: number } {
  if (plane === 0) return { width, height }
  return { width: (width + 1) >> 1, height: (height + 1) >> 1 }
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

function isChromaRef(miRow: number, miCol: number, bsize: number): boolean {
  const bw = av1MiSizeWide[bsize]!
  const bh = av1MiSizeHigh[bsize]!
  return ((miRow & 1) !== 0 || (bh & 1) === 0) && ((miCol & 1) !== 0 || (bw & 1) === 0)
}

function entropyOrigin(
  miRow: number,
  miCol: number,
  bsize: number,
  plane: number,
): { row: number; col: number } {
  if (plane === 0) return { row: miRow, col: miCol }
  let rowOffset = miRow
  let colOffset = miCol
  if ((miRow & 1) !== 0 && av1MiSizeHigh[bsize] === 1) rowOffset = miRow - 1
  if ((miCol & 1) !== 0 && av1MiSizeWide[bsize] === 1) colOffset = miCol - 1
  return { row: rowOffset >> 1, col: colOffset >> 1 }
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
  const value = sink.decoder.decodeCdf(cdf, 2)
  const fieldId = av1SymbolFieldId(field)
  const startBit = sink.tileStartByte * 8 + Math.max(0, Math.floor(beforeTell))
  const endBit = Math.max(startBit + 1, sink.tileStartByte * 8 + Math.ceil(sink.decoder.tell()))
  sink.steps.push({
    type: 'av1:symbol', category: 'av1',
    bitStart: startBit, bitEnd: Math.min(endBit, sink.tileEndByte * 8),
    field: fieldId, value, context: 0, cdf: cdfElementProb(cdf, value),
    range: sink.decoder.range, count: 0, tileIndex: sink.tileIndex,
    blockIndex: sink.blockIndex,
  })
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
    c < w && r < h ? Math.min(levels[c * h + r]!, MAX_BASE_BR_RANGE) : 0
  let mag = at(col + 1, row) + at(col, row + 1)
  if (txClass === 0) mag += at(col + 1, row + 1)
  else if (txClass === 1) mag += at(col, row + 2)
  else mag += at(col + 2, row)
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
    const mag = txClass === 1
      ? at(col, row + 1) + at(col + 1, row) + at(col, row + 2) + at(col, row + 3) + at(col, row + 4)
      : at(col, row + 1) + at(col + 1, row) + at(col + 2, row) + at(col + 3, row) + at(col + 4, row)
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
  frameIsIntra: boolean
  /** Per reference type (1..7): true when the reference is in the future. */
  refFrameSignBias: boolean[]
}

function neighborInfo(tile: TileDecoder, miRow: number, miCol: number): {
  above: Av1BlockInfo | null
  left: Av1BlockInfo | null
} {
  const above = miRow > 0 ? tile.miGrid[(miRow - 1) * tile.miCols + miCol] ?? null : null
  const left = miCol > 0 ? tile.miGrid[miRow * tile.miCols + miCol - 1] ?? null : null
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
  void above
  void left
  const hasAbove = miRow > 0
  const hasLeft = miCol > 0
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
  // grids are ceil(mi/2) in 4:2:0.
  const contextCols = plane === 0 ? tile.miCols : (tile.miCols + 1) >> 1
  const contextRows = plane === 0 ? tile.miRows : (tile.miRows + 1) >> 1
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

function decodeCoefficients(
  tile: TileDecoder,
  block: Av1BlockInfo,
  plane: number,
  planeBsize: number,
  txSize: number,
  entropyRow: number,
  entropyCol: number,
  blockIndex: number,
  opts: { txType?: number; isInter?: boolean } = {},
): Coefficients {
  const coeffTxSize = getAdjustedTxSize(txSize)
  const w = av1TxSizeWide[coeffTxSize]!
  const h = av1TxSizeHigh[coeffTxSize]!
  const bhl = av1TxSizeHighLog2[coeffTxSize]!
  const txsCtx = txSizeEntropyCtx(txSize)
  const planeType = plane === 0 ? PLANE_TYPE_Y : PLANE_TYPE_UV
  const txb = txbContext(tile, plane, planeBsize, txSize, entropyRow, entropyCol)
  const allZero = av1ReadSymbol(tile.sink, tile.cdf.txbSkip[txsCtx]![txb.skip]!, 2, 'txb_skip', txb.skip)
  if (allZero) {
    writeEntropyContext(tile, plane, txSize, 0, entropyRow, entropyCol)
    return { culLevel: 0, eob: 0, txType: 0, values: new Int32Array(w * h) }
  }

  const txType = opts.txType !== undefined
    ? opts.txType
    : plane === 0
      ? opts.isInter
        ? readInterTxType(tile, txSize)
        : readLumaTxType(tile, txSize, block.mode)
      : opts.isInter
        ? interChromaTxType(0, txSize, tile.header.reducedTxSet)
        : chromaTxType(block.uvMode, txSize)
  if (opts.isInter && txType !== TX_TYPE_DCT_DCT) {
    throw new Error('AV1 non-DCT inter transforms are not implemented yet (named rejection)')
  }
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

  const scan = av1ScanOrders[txSize]![txType]!
  const levels = new Uint8Array(w * h)
  const last = eob - 1
  const lastPos = scan[last]!
  const lastCtx = getLowerLevelsCtxEob(bhl, w, last)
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

  const readBaseLevel = (c: number, ctx: number): void => {
    const pos = scan[c]!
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
  const dequant = tile.header.quant.baseQIdx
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
      culLevel += lev
      const isDc = pos === 0
      const q = isDc ? tile.header.quant.baseQIdx : tile.header.quant.baseQIdx
      void q
      let dq = 0
      if (plane === 0) {
        const qindex = tile.header.quant.baseQIdx + (isDc ? tile.header.quant.deltaQYDc : 0)
        dq = isDc ? dcQuant(qindex) : acQuant(qindex)
      } else {
        const dcDelta = plane === 1 ? tile.header.quant.deltaQUDc : tile.header.quant.deltaQVDc
        const acDelta = plane === 1 ? tile.header.quant.deltaQUAc : tile.header.quant.deltaQVAc
        const qindex = tile.header.quant.baseQIdx + (isDc ? dcDelta : acDelta)
        dq = isDc ? dcQuant(qindex) : acQuant(qindex)
      }
      let dqCoeff = (lev * dq) & 0xffffff
      const shift = w * h > 1024 ? 2 : w * h > 256 ? 1 : 0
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

function readIntraBlockMode(
  tile: TileDecoder,
  bsize: number,
  miRow: number,
  miCol: number,
  opts: { skip?: boolean; interFrame?: boolean; partition?: number } = {},
): Av1BlockInfo {
  const { above, left } = neighborInfo(tile, miRow, miCol)
  const skipCtx = (above?.skip ? 1 : 0) + (left?.skip ? 1 : 0)
  const skip = opts.skip ?? (av1ReadSymbol(tile.sink, tile.cdf.skipTxfm[skipCtx]!, 2, 'skip_txfm', skipCtx) !== 0)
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
  const chromaRef = isChromaRef(miRow, miCol, bsize)
  let uvMode = 0
  let angleUv = 0
  let cflAlphaIdx = 0
  let cflSigns = 0
  if (chromaRef) {
    const cflAllowed = av1BlockWidth(bsize) <= 32 && av1BlockHeight(bsize) <= 32 ? 1 : 0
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
  if (tile.header.allowScreenContentTools && av1BlockWidth(bsize) <= 64 && av1BlockHeight(bsize) <= 64 && bsize >= BLOCK_8X8) {
    const bsizeCtx = av1NumPelsLog2Lookup[bsize]! - av1NumPelsLog2Lookup[BLOCK_8X8]!
    if (mode === 0) {
      const pctx = (above?.paletteY ? 1 : 0) + (left?.paletteY ? 1 : 0)
      const hasPalette = av1ReadSymbol(tile.sink, tile.cdf.paletteYMode[bsizeCtx]![pctx]!, 2, 'palette_y_mode', pctx)
      if (hasPalette) throw new Error('AV1 palette prediction is not implemented yet (named rejection)')
    }
    if (chromaRef && uvMode === 0) {
      const pctx = 0
      const hasPalette = av1ReadSymbol(tile.sink, tile.cdf.paletteUvMode[pctx]!, 2, 'palette_uv_mode', pctx)
      if (hasPalette) throw new Error('AV1 palette chroma prediction is not implemented yet (named rejection)')
    }
  }
  const txSize = tile.header.txMode === 2
    ? readTxSize(tile, bsize, miRow, miCol)
    : txSizeFromTxMode(bsize, tile.header.txMode)
  updateTxfmContexts(tile, txSize, bsize, miRow, miCol)
  return {
    miRow, miCol, bsize, mode, uvMode, angleY, angleUv, skip, txSize,
    x: miCol * 4, y: miRow * 4,
    width: av1BlockWidth(bsize), height: av1BlockHeight(bsize),
    widthMi: av1MiSizeWide[bsize]!, heightMi: av1MiSizeHigh[bsize]!,
    stepIndex: 0,
    paletteY: 0, paletteUv: 0, cflAlphaIdx, cflSigns,
    isInter: false, refFrame: 0, mv: { row: 0, col: 0 },
    partition: opts.partition ?? 0, skipMode: false,
  }
}

import { av1IntraModeContext } from './tables'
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

function readSkipTxfm(tile: TileDecoder, miRow: number, miCol: number): boolean {
  const hasAbove = miRow > tile.tileMiRowStart
  const hasLeft = miCol > tile.tileMiColStart
  const above = hasAbove ? tile.miGrid[(miRow - 1) * tile.miCols + miCol] : null
  const left = hasLeft ? tile.miGrid[miRow * tile.miCols + miCol - 1] : null
  const ctx = (above?.skip ? 1 : 0) + (left?.skip ? 1 : 0)
  return av1ReadSymbol(tile.sink, tile.cdf.skipTxfm[ctx]!, 2, 'skip_txfm', ctx) !== 0
}

function readIsInInter(tile: TileDecoder, miRow: number, miCol: number): boolean {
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

function refCountContext(a: number, b: number): number {
  return a === b ? 1 : a < b ? 0 : 2
}

/** The single-reference tree (libaom read_ref_frames for
 *  SINGLE_REFERENCE): six binary decisions select one of the seven
 *  non-intra reference types. */
function readSingleRefFrame(tile: TileDecoder, miRow: number, miCol: number): number {
  const counts = new Array<number>(8).fill(0)
  const hasAbove = miRow > tile.tileMiRowStart
  const hasLeft = miCol > tile.tileMiColStart
  const above = hasAbove ? tile.miGrid[(miRow - 1) * tile.miCols + miCol] : null
  const left = hasLeft ? tile.miGrid[miRow * tile.miCols + miCol - 1] : null
  if (above?.isInter) counts[above.refFrame]!++
  if (left?.isInter) counts[left.refFrame]!++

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

function readMvComponent(
  tile: TileDecoder,
  component: number,
  precision: number,
): number {
  const comp = tile.cdf.nmv.comps[component]!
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

function readMv(tile: TileDecoder, ref: Mv, precision: number): Mv {
  const read = (cdf: Cdf, n: number, field: string, ctx: number) =>
    av1ReadSymbol(tile.sink, cdf, n, field, ctx)
  const joint = read(tile.cdf.nmv.joints, 4, 'mv_joint', 0)
  let row = 0
  let col = 0
  if (joint === 2 || joint === 3) row = readMvComponent(tile, 0, precision)
  if (joint === 1 || joint === 3) col = readMvComponent(tile, 1, precision)
  return { row: ref.row + row, col: ref.col + col }
}

function readInterBlockModeInfo(
  tile: TileDecoder,
  bsize: number,
  miRow: number,
  miCol: number,
  partition: number,
  skip: boolean,
): Av1BlockInfo {
  if (av1MiSizeWide[bsize]! < 2 || av1MiSizeHigh[bsize]! < 2) {
    throw new Error('AV1 sub-8×8 inter blocks (sub-8×8 chroma) are not implemented yet (named rejection)')
  }
  if (av1MiSizeWide[bsize] !== av1MiSizeHigh[bsize]) {
    throw new Error('AV1 rectangular inter partitions are not implemented yet (named rejection)')
  }
  const refFrame = readSingleRefFrame(tile, miRow, miCol)
  const mvCtx = {
    miRows: tile.miRows,
    miCols: tile.miCols,
    tileMiRowStart: tile.tileMiRowStart,
    tileMiRowEnd: tile.tileMiRowEnd,
    tileMiColStart: tile.tileMiColStart,
    tileMiColEnd: tile.tileMiColEnd,
    sbMiSize: tile.seq.use128x128Superblock ? 32 : 16,
    miGrid: tile.miGrid,
    refFrameSignBias: tile.refFrameSignBias,
  }
  const widthMi = av1MiSizeWide[bsize]!
  const heightMi = av1MiSizeHigh[bsize]!
  const refs = findSingleRefMvRefs(
    mvCtx,
    { miRow, miCol, bsize, widthMi, heightMi, partition },
    refFrame,
  )
  const read = (cdf: Cdf, n: number, field: string, ctx: number) =>
    av1ReadSymbol(tile.sink, cdf, n, field, ctx)
  const mode = readInterMode(refs.modeContext, read, tile.cdf)
  if (mode === 15) {
    throw new Error('AV1 GLOBALMV inter prediction is not implemented yet (named rejection)')
  }
  const refMvIdx = readDrlIndex(mode, refs.refMvCount, refs.weights, read, tile.cdf.drl)
  const allowHp = tile.header.allowHighPrecisionMv && !tile.header.forceIntegerMv
  const forceInteger = tile.header.forceIntegerMv
  const nearest = lowerMvPrecision(refs.mvRefList[0], allowHp, forceInteger)
  let near = lowerMvPrecision(refs.mvRefList[1], allowHp, forceInteger)
  if (mode === 14 && refMvIdx > 0) {
    const candidate = refs.stack[1 + refMvIdx]
    if (candidate) near = { row: candidate.row, col: candidate.col }
  }
  let mv: Mv
  if (mode === 13) {
    mv = nearest
  } else if (mode === 14) {
    mv = near
  } else {
    const refMv = refs.refMvCount > 1 ? refs.stack[refMvIdx]! : nearest
    const precision = forceInteger ? -1 : allowHp ? 1 : 0
    mv = readMv(tile, refMv, precision)
  }

  let txSize: number
  if (tile.header.txMode === 2 && !skip) {
    throw new Error('AV1 inter TX_MODE_SELECT is not implemented yet (named rejection)')
  }
  txSize = txSizeFromTxMode(bsize, tile.header.txMode)
  updateTxfmContexts(tile, txSize, bsize, miRow, miCol, skip, true)

  return {
    miRow, miCol, bsize, mode, uvMode: 0, angleY: 0, angleUv: 0,
    skip, txSize,
    x: miCol * 4, y: miRow * 4,
    width: av1BlockWidth(bsize), height: av1BlockHeight(bsize),
    widthMi: av1MiSizeWide[bsize]!, heightMi: av1MiSizeHigh[bsize]!,
    stepIndex: 0,
    paletteY: 0, paletteUv: 0, cflAlphaIdx: 0, cflSigns: 0,
    isInter: true, refFrame, mv, partition, skipMode: false,
  }
}

function readInterFrameModeInfo(
  tile: TileDecoder,
  bsize: number,
  miRow: number,
  miCol: number,
  partition: number,
): Av1BlockInfo {
  const skip = readSkipTxfm(tile, miRow, miCol)
  const isInter = readIsInInter(tile, miRow, miCol)
  if (isInter) return readInterBlockModeInfo(tile, bsize, miRow, miCol, partition, skip)
  return readIntraBlockMode(tile, bsize, miRow, miCol, { skip, interFrame: true, partition })
}

function decodeLeafBlock(
  tile: TileDecoder,
  bsize: number,
  miRow: number,
  miCol: number,
  partition: number,
): void {
  const block = tile.frameIsIntra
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
    miRow, miCol, bsize, segmentId: 0, skip: block.skip, txSize: block.txSize,
    txType: TX_TYPE_DCT_DCT, isInter: block.isInter, refFrame: block.refFrame,
    mode: block.mode, uvMode: block.uvMode,
    mv: block.isInter ? block.mv : undefined,
  })
  if (block.skip) {
    for (let plane = 0; plane < 3; plane++) {
      if (plane > 0 && !isChromaRef(miRow, miCol, bsize)) break
      const ssX = plane === 0 ? 0 : 1
      const ssY = plane === 0 ? 0 : 1
      const planeBsize = plane === 0 ? bsize : av1SsSizeLookup[bsize]![ssX]![ssY]!
      const origin = entropyOrigin(miRow, miCol, bsize, plane)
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
  for (let r = 0; r < h; r++) {
    for (let c = 0; c < w; c++) {
      const lx = txX * 2 + c * 2
      const ly = txY * 2 + r * 2
      const at = (x: number, y: number): number => {
        if (x >= tile.y.width) x = tile.y.width - 1
        if (y >= tile.y.height) y = tile.y.height - 1
        return tile.y.data[y * tile.y.stride + x]!
      }
      const q3 = (at(lx, ly) + at(lx + 1, ly) + at(lx, ly + 1) + at(lx + 1, ly + 1)) << 1
      samples[r * w + c] = q3
      sum += q3
    }
  }
  const avg = sum >> (Math.log2(w * h))
  for (let i = 0; i < w * h; i++) {
    ac[i] = samples[i]! - avg
    const scaled = Math.floor((alpha * ac[i]! + 32) / 64)
    pred[i] = Math.max(0, Math.min(255, pred[i]! + scaled))
  }
}

function reconstructBlock(tile: TileDecoder, block: Av1BlockInfo, bsize: number, miRow: number, miCol: number): void {
  const maxBlocksWide = Math.min(av1MiSizeWide[bsize]!, tile.miCols - miCol)
  const maxBlocksHigh = Math.min(av1MiSizeHigh[bsize]!, tile.miRows - miRow)
  const muW = Math.min(maxBlocksWide, av1MiSizeWide[BLOCK_64X64]!)
  const muH = Math.min(maxBlocksHigh, av1MiSizeHigh[BLOCK_64X64]!)
  const chromaRef = isChromaRef(miRow, miCol, bsize)
  for (let row = 0; row < maxBlocksHigh; row += muH) {
    for (let col = 0; col < maxBlocksWide; col += muW) {
      for (let plane = 0; plane < 3; plane++) {
        if (plane > 0 && !chromaRef) break
        const ssX = plane === 0 ? 0 : 1
        const ssY = plane === 0 ? 0 : 1
        const planeBsize = plane === 0 ? bsize : av1SsSizeLookup[bsize]![ssX]![ssY]!
        if (planeBsize === 255) throw new Error(`AV1 block size ${bsize} has no plane ${plane} size`)
        const txSize = plane === 0 ? block.txSize : maxUvTxSize(planeBsize)
        const stepR = av1TxSizeHighUnit[txSize]!
        const stepC = av1TxSizeWideUnit[txSize]!
        const unitH = roundPow2(Math.min(muH + row, maxBlocksHigh), ssY)
        const unitW = roundPow2(Math.min(muW + col, maxBlocksWide), ssX)
        const origin = entropyOrigin(miRow, miCol, bsize, plane)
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
            const pred = new Uint8Array(av1TxSizeWide[txSize]! * av1TxSizeHigh[txSize]!)
            predictAv1Intra(planeRef, pred, txX, txY, txSize, mode === 13 ? 0 : mode, angle * 3)
            if (plane > 0 && mode === 13) predictCflChroma(tile, block, plane, txSize, txX, txY, pred)
            // predictAv1Intra writes a tightly packed block, so copy it
            // into the plane at the right stride.
            const w = av1TxSizeWide[txSize]!
            const h = av1TxSizeHigh[txSize]!
            for (let r = 0; r < h; r++) {
              planeRef.data.set(pred.subarray(r * w, (r + 1) * w), (txY + r) * planeRef.stride + txX)
            }
            let coeffs: Coefficients | null = null
            if (!block.skip) {
              coeffs = decodeCoefficients(
                tile, block, plane, planeBsize, txSize,
                origin.row + blkRow, origin.col + blkCol,
                tile.blocks.length - 1,
              )
              if (coeffs.eob > 0) {
                av1InverseTransformAdd(coeffs.values, txSize, coeffs.txType, planeRef.data, planeRef.stride, txX, txY)
              }
            }
            markAv1Decoded(planeRef, txX, txY, w, h)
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

function reconstructInterBlock(tile: TileDecoder, block: Av1BlockInfo): void {
  const { bsize, miRow, miCol } = block
  const ref = referenceFor(tile, block.refFrame)
  if (ref.width !== tile.header.frameWidth || ref.height !== tile.header.frameHeight) {
    throw new Error('AV1 scaled reference frames are not implemented yet (named rejection)')
  }
  const chromaRef = isChromaRef(miRow, miCol, bsize)
  const txTypeMap = new Map<number, number>()
  const key = (row: number, col: number) => row * 64 + col

  // Prediction is whole-block per plane; residual TUs are then added.
  for (let plane = 0; plane < 3; plane++) {
    if (plane > 0 && !chromaRef) break
    const ssX = plane === 0 ? 0 : 1
    const ssY = plane === 0 ? 0 : 1
    const planeBsize = plane === 0 ? bsize : av1SsSizeLookup[bsize]![ssX]![ssY]!
    if (planeBsize === 255) throw new Error(`AV1 block size ${bsize} has no plane ${plane} size`)
    const planeWidth = av1BlockWidth(planeBsize)
    const planeHeight = av1BlockHeight(planeBsize)
    const planeX = (miCol * 4) >> ssX
    const planeY = (miRow * 4) >> ssY
    const refPlane = plane === 0 ? ref.y : plane === 1 ? ref.u : ref.v
    const outPlane = plane === 0 ? tile.y : plane === 1 ? tile.u : tile.v
    predictInterPlane(
      refPlane,
      plane === 0 ? ref.width : (ref.width + 1) >> 1,
      plane === 0 ? ref.height : (ref.height + 1) >> 1,
      outPlane.data,
      outPlane.stride,
      planeX,
      planeY,
      planeWidth,
      planeHeight,
      block.mv,
      ssX,
      ssY,
      tile.header.interpFilter,
    )
    if (block.skip) {
      // Skip blocks have no residual TUs, but their prediction is
      // still reconstructed and available to later intra predictors.
      markAv1Decoded(outPlane, planeX, planeY, planeWidth, planeHeight)
      continue
    }

    const txSize = plane === 0 ? block.txSize : maxUvTxSize(planeBsize)
    const stepR = av1TxSizeHighUnit[txSize]!
    const stepC = av1TxSizeWideUnit[txSize]!
    const origin = entropyOrigin(miRow, miCol, bsize, plane)
    const maxBlocksWide = Math.min(av1MiSizeWide[bsize]!, tile.miCols - miCol)
    const maxBlocksHigh = Math.min(av1MiSizeHigh[bsize]!, tile.miRows - miRow)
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
            { isInter: true },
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
            { txType, isInter: true },
          )
        }
        if (coeffs.eob > 0) {
          av1InverseTransformAdd(coeffs.values, txSize, txType, outPlane.data, outPlane.stride, txX, txY)
        }
        markAv1Decoded(outPlane, txX, txY, av1TxSizeWide[txSize]!, av1TxSizeHigh[txSize]!)
      }
    }
  }
  if (block.skip) {
    for (let plane = 0; plane < 3; plane++) {
      if (plane > 0 && !chromaRef) break
      const ssX = plane === 0 ? 0 : 1
      const ssY = plane === 0 ? 0 : 1
      const planeBsize = plane === 0 ? bsize : av1SsSizeLookup[bsize]![ssX]![ssY]!
      const origin = entropyOrigin(miRow, miCol, bsize, plane)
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

function decodePartition(tile: TileDecoder, miRow: number, miCol: number, bsize: number): void {
  if (miRow >= tile.miRows || miCol >= tile.miCols) return
  const bw = av1MiSizeWide[bsize]!
  const hbs = bw >> 1
  const hasRows = miRow + hbs < tile.miRows
  const hasCols = miCol + hbs < tile.miCols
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

function validateFrameSupport(header: Av1FrameHeader, seq: Av1SequenceHeader, allowInter: boolean): void {
  if (header.showExistingFrame) {
    throw new Error(
      `AV1 show_existing_frame displays reference slot ${header.frameToShowMapIdx} ` +
        '(a display event, not a coded picture); it is not implemented yet (named rejection)',
    )
  }
  const frameIsIntra = header.frameType === 'key' || header.frameType === 'intra-only'
  if (!allowInter && !frameIsIntra) {
    throw new Error(
      `AV1 frame type ${header.frameType} is not an intra frame (named rejection: inter decoding is not implemented yet)`,
    )
  }
  if (header.filmGrainApply) throw new Error('AV1 film grain is not implemented (named rejection)')
  if (header.tileInfo.tileCols !== 1 || header.tileInfo.tileRows !== 1) {
    throw new Error('AV1 multi-tile decoding is not implemented yet (named rejection)')
  }
  if (header.upscaledWidth !== header.frameWidth) {
    throw new Error('AV1 super-resolution is not implemented yet (named rejection)')
  }
  if (header.allowIntrabc) {
    throw new Error('AV1 intra block copy is not implemented yet (named rejection)')
  }
  if (header.segmentation.enabled) {
    throw new Error('AV1 segmentation is not implemented yet (named rejection)')
  }
  if (header.quant.usingQmatrix) {
    throw new Error('AV1 quantization matrices are not implemented yet (named rejection)')
  }
  if (header.deltaQPresent || header.deltaLfPresent) {
    throw new Error('AV1 per-block quantizer/loop-filter deltas are not implemented yet (named rejection)')
  }
  if (header.codedLossless || header.losslessSegments.some(Boolean)) {
    throw new Error('AV1 lossless (WHT) decoding is not implemented yet (named rejection)')
  }
  if (header.loopFilter.level.some((level) => level !== 0)) {
    throw new Error('AV1 deblocking loop filter is not implemented yet (named rejection)')
  }
  if (header.cdef.bits !== 0 ||
      header.cdef.yPriStrength.some((v) => v !== 0) || header.cdef.ySecStrength.some((v) => v !== 0) ||
      header.cdef.uvPriStrength.some((v) => v !== 0) || header.cdef.uvSecStrength.some((v) => v !== 0)) {
    throw new Error('AV1 CDEF is not implemented yet (named rejection)')
  }
  if (header.restoration.type.some((type) => type !== 0)) {
    throw new Error('AV1 loop restoration is not implemented yet (named rejection)')
  }
  if (seq.enableFilterIntra || seq.enableIntraEdgeFilter) {
    throw new Error('AV1 filter-intra / intra-edge filtering is not implemented yet (named rejection)')
  }
  if (seq.enableInterintraCompound) {
    throw new Error('AV1 inter-intra compound prediction is not implemented yet (named rejection)')
  }
  if (seq.enableDualFilter) {
    throw new Error('AV1 per-block dual interpolation filters are not implemented yet (named rejection)')
  }
  if (seq.seqProfile !== 0) {
    throw new Error(`AV1 profile ${seq.seqProfile} is not implemented yet (named rejection: profile 0 only)`)
  }
  if (seq.operatingPointsCount !== 1 || (seq.operatingPointIdc[0] ?? 0) !== 0) {
    throw new Error('AV1 scalability / multiple operating points are not implemented yet (named rejection)')
  }
  if (
    seq.color.colorPrimaries === 9 ||
    seq.color.transferCharacteristics === 16 ||
    seq.color.transferCharacteristics === 18 ||
    seq.color.matrixCoefficients === 9
  ) {
    throw new Error('AV1 HDR / BT.2020 color is not implemented yet (named rejection)')
  }
  if (seq.color.bitDepth !== 8 || seq.color.monoChrome || seq.color.subsamplingX !== 1 || seq.color.subsamplingY !== 1) {
    throw new Error('AV1 decoder currently requires 8-bit 4:2:0 color (named rejection)')
  }
  if (!frameIsIntra) {
    if (header.referenceSelect) {
      throw new Error('AV1 compound-reference inter prediction is not implemented yet (named rejection)')
    }
    if (header.skipModePresent) {
      throw new Error('AV1 skip-mode inter prediction is not implemented yet (named rejection)')
    }
    if (header.frameRefsShortSignaling) {
      throw new Error('AV1 frame_refs_short_signaling is not implemented yet (named rejection)')
    }
    if (header.isFilterSwitchable) {
      throw new Error('AV1 switchable interpolation filters are not implemented yet (named rejection)')
    }
    if (header.isMotionModeSwitchable) {
      throw new Error('AV1 switchable motion modes are not implemented yet (named rejection)')
    }
    if (header.useRefFrameMvs) {
      throw new Error('AV1 reference-frame motion vectors are not implemented yet (named rejection)')
    }
    if (header.allowWarpedMotion) {
      throw new Error('AV1 warped motion is not implemented yet (named rejection)')
    }
    if (header.gmType.some((type) => type !== 0)) {
      throw new Error('AV1 global-motion models are not implemented yet (named rejection)')
    }
    if (header.txMode !== 1) {
      throw new Error('AV1 inter tx mode is not TX_MODE_LARGEST (named rejection)')
    }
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

/** Decode one coded frame and return the updated reference state. The
 *  keyframe path is the original decoder; the inter path is the
 *  restricted single-reference/simple-translation subset. */
export function decodeAv1FrameWithState(
  bytes: Uint8Array,
  payloadStart: number,
  payloadEnd: number,
  seq: Av1SequenceHeader,
  state: Av1DecoderState,
): Av1FrameDecode {
  const refFrames = state.refs.map((ref) =>
    ref
      ? {
          width: ref.width,
          height: ref.height,
          renderWidth: ref.renderWidth,
          renderHeight: ref.renderHeight,
        }
      : undefined,
  )
  const parsed = parseAv1FrameHeader(bytes, payloadStart, payloadEnd, seq, {
    refFrames: refFrames as { width: number; height: number; renderWidth: number; renderHeight: number }[],
  })
  const header = parsed.header
  validateFrameSupport(header, seq, true)
  const frameIsIntra = header.frameType === 'key' || header.frameType === 'intra-only'
  const cdf = initialFrameContext(header, state)
  // A frame with disable_frame_end_update_cdf keeps the context it
  // started with as its reference context; only the backward-adapted
  // case saves the tile's adapted CDFs. The counters are reset either
  // way (libaom's av1_reset_cdf_symbol_counters).
  const initialCdf = cloneAv1FrameCdf(cdf)

  const tileStart = payloadStart + header.headerBytes
  const tileEnd = payloadEnd
  if (tileStart >= tileEnd) throw new Error('the AV1 frame has no tile data')
  const width = header.frameWidth
  const height = header.frameHeight
  const yDim = planeDimensions(width, height, 0)
  const uDim = planeDimensions(width, height, 1)
  const vDim = planeDimensions(width, height, 2)
  const makePlane = (w: number, h: number): Av1Plane => {
    const stride = w + 128
    return {
      data: new Uint8Array(stride * (h + 128)), width: w, height: h, stride,
      decoded: new Uint8Array(w * h),
    }
  }
  const decoder = new Av1ArithmeticDecoder(bytes, tileStart, tileEnd)
  const steps: DecodeStep[] = [...parsed.steps]
  const miRows = 2 * ((height + 7) >> 3)
  const miCols = 2 * ((width + 7) >> 3)
  const refFrameSignBias: boolean[] = [false]
  for (let refType = 1; refType <= 7; refType++) {
    const slot = header.refFrameIdx[refType - 1]
    const ref = slot === undefined ? null : state.refs[slot]
    refFrameSignBias[refType] = ref
      ? getRelativeDist(seq, ref.orderHint, header.orderHint) > 0
      : false
  }
  const tile: TileDecoder = {
    bytes, header, seq, cdf,
    sink: {
      steps, decoder, tileStartByte: tileStart, tileEndByte: tileEnd,
      tileIndex: 0, blockIndex: 0, disableCdfUpdate: header.disableCdfUpdate,
    },
    steps, blocks: [], miRows, miCols,
    miGrid: new Array(miRows * miCols).fill(null),
    y: makePlane(yDim.width, yDim.height),
    u: makePlane(uDim.width, uDim.height),
    v: makePlane(vDim.width, vDim.height),
    aboveEntropy: [
      new Uint8Array(miCols + 64),
      new Uint8Array(((miCols + 1) >> 1) + 64),
      new Uint8Array(((miCols + 1) >> 1) + 64),
    ],
    leftEntropy: [
      new Uint8Array(miRows + 64),
      new Uint8Array(((miRows + 1) >> 1) + 64),
      new Uint8Array(((miRows + 1) >> 1) + 64),
    ],
    aboveTxfm: new Uint8Array(miCols + 64).fill(av1TxSizeWide[4]!),
    leftTxfm: new Uint8Array(MAX_MIB_MASK + 1).fill(av1TxSizeHigh[4]!),
    abovePartition: new Uint8Array(miCols + 64), leftPartition: new Uint8Array(MAX_MIB_MASK + 1),
    tileMiRowStart: 0, tileMiRowEnd: miRows, tileMiColStart: 0, tileMiColEnd: miCols,
    state, frameIsIntra, refFrameSignBias,
  }
  steps.push({
    type: 'av1:tile', category: 'av1', bitStart: tileStart * 8, bitEnd: tileEnd * 8,
    tileRow: 0, tileCol: 0, miRowStart: 0, miRowEnd: miRows,
    miColStart: 0, miColEnd: miCols,
  })
  const sbBsize = seq.use128x128Superblock ? BLOCK_128X128 : BLOCK_64X64
  const sbSize = seq.use128x128Superblock ? 32 : 16
  for (let miRow = 0; miRow < miRows; miRow += sbSize) {
    for (let miCol = 0; miCol < miCols; miCol += sbSize) {
      decodePartition(tile, miRow, miCol, sbBsize)
    }
    steps.push({
      type: 'av1:row', category: 'av1',
      bitStart: tileStart * 8, bitEnd: tileEnd * 8, miRow,
      sbSize: seq.use128x128Superblock ? 128 : 64,
    })
  }
  const crop = (plane: Av1Plane): Uint8Array => {
    const out = new Uint8Array(plane.width * plane.height)
    for (let y = 0; y < plane.height; y++) {
      out.set(plane.data.subarray(y * plane.stride, y * plane.stride + plane.width), y * plane.width)
    }
    return out
  }
  const frame: Av1IntraFrame = {
    width, height,
    y: crop(tile.y), u: crop(tile.u), v: crop(tile.v),
    header, steps, blocks: tile.blocks,
  }
  const currentRef: Av1ReferenceFrame = {
    width,
    height,
    renderWidth: header.renderWidth,
    renderHeight: header.renderHeight,
    y: frame.y,
    u: frame.u,
    v: frame.v,
    orderHint: header.orderHint,
    frameType: header.frameType,
    context: (() => {
      const saved = header.disableFrameEndUpdateCdf ? initialCdf : cloneAv1FrameCdf(cdf)
      resetAv1FrameCdfCounters(saved)
      return saved
    })(),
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
