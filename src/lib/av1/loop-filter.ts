/** AV1 deblocking loop filter (decoder chunk).
 *
 *  Ported from libaom's av1_loopfilter.c and aom_dsp/loopfilter.c:
 *  per-edge filter-level selection, the 4/6/8/14-tap kernels, and the
 *  vertical-then-horizontal walk over 64-pixel filter units. The
 *  frame is filtered in place before it becomes a reference or is
 *  cropped for display. */
import {
  av1MaxTxsizeRectLookup,
  av1MiSizeHigh,
  av1MiSizeWide,
  av1SsSizeLookup,
  av1TxSizeHigh,
  av1TxSizeHighUnit,
  av1TxSizeHighUnitLog2,
  av1TxSizeWide,
  av1TxSizeWideUnit,
  av1TxSizeWideUnitLog2,
} from './tables'
import type { Av1FrameHeader } from './frame-header'
import type { Av1Plane } from './intra-predict'

export interface LoopFilterBlock {
  bsize: number
  txSize: number
  segmentId: number
  skip: boolean
  isInter: boolean
  mode: number
  refFrame: number
  deltaLfFromBase: number
  deltaLf: number[]
  /** MI geometry and per-MI transform sizes for inter TX_MODE_SELECT. */
  widthMi: number
  heightMi: number
  interTxSizes?: number[]
}

export interface LoopFilterFrame {
  header: Av1FrameHeader
  miRows: number
  miCols: number
  miGrid: (LoopFilterBlock | null)[]
  y: Av1Plane
  u: Av1Plane
  v: Av1Plane
  subsamplingX: number
  subsamplingY: number
}

const MAX_LOOP_FILTER = 63
const MAX_MIB_SIZE = 16
const TX_INVALID = -1
const TX_DIM_TO_FILTER_LENGTH = [4, 8, 14, 14, 14]
const MODE_LF_LUT = [
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  1, 1, 0, 1,
  1, 1, 1, 1, 1, 1, 0, 1,
]

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v)
const signedClamp = (v: number): number => clamp(v, -128, 127)

interface Limits {
  lim: number
  mblim: number
  hev: number
}

function limitsForLevel(level: number, sharpness: number): Limits {
  let blockInside = level >> ((sharpness > 0 ? 1 : 0) + (sharpness > 4 ? 1 : 0))
  if (sharpness > 0) blockInside = Math.min(blockInside, 9 - sharpness)
  blockInside = Math.max(1, blockInside)
  return {
    lim: blockInside,
    mblim: 2 * (level + 2) + blockInside,
    hev: level >> 4,
  }
}

function planeBsize(bsize: number, ssX: number, ssY: number): number {
  const size = av1SsSizeLookup[bsize]?.[ssX]?.[ssY]
  if (size === undefined || size === 255) throw new Error(`AV1 block size ${bsize} has no chroma plane size`)
  return size
}

function maxUvTxSize(bsize: number): number {
  const tx = av1MaxTxsizeRectLookup[bsize]!
  if (tx === 4 || tx === 11 || tx === 12) return 3
  if (tx === 17) return 9
  if (tx === 18) return 10
  return tx
}

function getFilterLevel(
  block: LoopFilterBlock,
  header: Av1FrameHeader,
  plane: number,
  dir: number,
): number {
  const lf = header.loopFilter
  const base = plane === 0 ? lf.level[dir]! : plane === 1 ? lf.level[2]! : lf.level[3]!
  const seg = header.segmentation
  const segFeature = plane === 0
    ? (dir === 0 ? 1 : 2)
    : plane === 1 ? 3 : 4
  const segActive = seg.enabled && seg.featureEnabled[block.segmentId]?.[segFeature] === true
  // A zero base level does not disable the edge when any delta source
  // exists: intra edges can still get ref_deltas[0] (and inter edges a
  // mode delta), and a segment ALT_LF feature can raise the level.
  if (base === 0 && !header.deltaLfPresent && !lf.deltaEnabled && !segActive) return 0
  let level = base
  if (header.deltaLfPresent) {
    const delta = header.deltaLfMulti
      ? block.deltaLf[plane === 0 ? dir : plane + 1]!
      : block.deltaLfFromBase
    level = clamp(base + delta, 0, MAX_LOOP_FILTER)
  }
  // libaom applies the segment loop-filter delta after the frame's
  // delta-LF value and before the reference/mode deltas.
  if (segActive) {
    level = clamp(level + (seg.featureData[block.segmentId]?.[segFeature] ?? 0), 0, MAX_LOOP_FILTER)
  }
  if (lf.deltaEnabled) {
    const scale = 1 << (level >> 5)
    const ref = block.isInter ? block.refFrame : 0
    level += lf.refDeltas[ref]! * scale
    if (block.isInter) level += lf.modeDeltas[MODE_LF_LUT[block.mode]!]! * scale
    level = clamp(level, 0, MAX_LOOP_FILTER)
  }
  return level
}

function txSizeFor(
  block: LoopFilterBlock,
  plane: number,
  miRow: number,
  miCol: number,
  ssX: number,
  ssY: number,
): number {
  if (plane !== 0) {
    const pb = planeBsize(block.bsize, ssX, ssY)
    return maxUvTxSize(pb)
  }
  // libaom's get_transform_size: an inter, non-skipped luma block uses
  // the transform size of the MI cell being filtered, not the block's
  // nominal tx_size (TX_MODE_SELECT can vary it per TU).
  if (block.isInter && !block.skip && block.interTxSizes) {
    const localRow = miRow & (av1MiSizeHigh[block.bsize]! - 1)
    const localCol = miCol & (av1MiSizeWide[block.bsize]! - 1)
    return block.interTxSizes[localRow * block.widthMi + localCol] ?? block.txSize
  }
  return block.txSize
}

function filterMask2(limit: number, blimit: number, p1: number, p0: number, q0: number, q1: number): boolean {
  return !(Math.abs(p1 - p0) > limit || Math.abs(q1 - q0) > limit ||
    Math.abs(p0 - q0) * 2 + Math.floor(Math.abs(p1 - q1) / 2) > blimit)
}
function filterMask(limit: number, blimit: number, p3: number, p2: number, p1: number, p0: number, q0: number, q1: number, q2: number, q3: number): boolean {
  return !(Math.abs(p3 - p2) > limit || Math.abs(p2 - p1) > limit ||
    Math.abs(p1 - p0) > limit || Math.abs(q1 - q0) > limit ||
    Math.abs(q2 - q1) > limit || Math.abs(q3 - q2) > limit ||
    Math.abs(p0 - q0) * 2 + Math.floor(Math.abs(p1 - q1) / 2) > blimit)
}
function filterMask3Chroma(limit: number, blimit: number, p2: number, p1: number, p0: number, q0: number, q1: number, q2: number): boolean {
  return !(Math.abs(p2 - p1) > limit || Math.abs(p1 - p0) > limit ||
    Math.abs(q1 - q0) > limit || Math.abs(q2 - q1) > limit ||
    Math.abs(p0 - q0) * 2 + Math.floor(Math.abs(p1 - q1) / 2) > blimit)
}
function flatMask3Chroma(thresh: number, p2: number, p1: number, p0: number, q0: number, q1: number, q2: number): boolean {
  return !(Math.abs(p1 - p0) > thresh || Math.abs(q1 - q0) > thresh ||
    Math.abs(p2 - p0) > thresh || Math.abs(q2 - q0) > thresh)
}
function flatMask4(thresh: number, p3: number, p2: number, p1: number, p0: number, q0: number, q1: number, q2: number, q3: number): boolean {
  return !(Math.abs(p1 - p0) > thresh || Math.abs(q1 - q0) > thresh ||
    Math.abs(p2 - p0) > thresh || Math.abs(q2 - q0) > thresh ||
    Math.abs(p3 - p0) > thresh || Math.abs(q3 - q0) > thresh)
}
function hevMask(thresh: number, p1: number, p0: number, q0: number, q1: number): boolean {
  return Math.abs(p1 - p0) > thresh || Math.abs(q1 - q0) > thresh
}

function roundPowerOfTwo(value: number, bits: number): number {
  return (value + (1 << (bits - 1))) >> bits
}

/** The 4-tap filter shared by all edge types. */
function filter4(
  mask: boolean,
  thresh: number,
  get: (offset: number) => number,
  set: (offset: number, value: number) => void,
  o1: number,
  o0: number,
  q0: number,
  q1: number,
): void {
  const p1 = get(o1) ^ 0x80
  const p0 = get(o0) ^ 0x80
  const qs0 = get(q0) ^ 0x80
  const qs1 = get(q1) ^ 0x80
  const hev = hevMask(thresh, get(o1), get(o0), get(q0), get(q1))
  let filter = hev ? signedClamp((p1 << 24 >> 24) - (qs1 << 24 >> 24)) : 0
  filter = mask ? signedClamp(filter + 3 * ((qs0 << 24 >> 24) - (p0 << 24 >> 24))) : 0
  const filter1 = signedClamp(filter + 4) >> 3
  const filter2 = signedClamp(filter + 3) >> 3
  set(q0, (signedClamp((qs0 << 24 >> 24) - filter1) & 0xff) ^ 0x80)
  set(o0, (signedClamp((p0 << 24 >> 24) + filter2) & 0xff) ^ 0x80)
  const outer = hev ? 0 : roundPowerOfTwo(filter1, 1)
  set(q1, (signedClamp((qs1 << 24 >> 24) - outer) & 0xff) ^ 0x80)
  set(o1, (signedClamp((p1 << 24 >> 24) + outer) & 0xff) ^ 0x80)
}

function filter6(
  mask: boolean,
  thresh: number,
  flat: boolean,
  get: (offset: number) => number,
  set: (offset: number, value: number) => void,
  o2: number,
  o1: number,
  o0: number,
  q0: number,
  q1: number,
  q2: number,
): void {
  if (flat && mask) {
    const p2 = get(o2), p1 = get(o1), p0 = get(o0)
    const qq0 = get(q0), qq1 = get(q1), qq2 = get(q2)
    set(o1, roundPowerOfTwo(p2 * 3 + p1 * 2 + p0 * 2 + qq0, 3))
    set(o0, roundPowerOfTwo(p2 + p1 * 2 + p0 * 2 + qq0 * 2 + qq1, 3))
    set(q0, roundPowerOfTwo(p1 + p0 * 2 + qq0 * 2 + qq1 * 2 + qq2, 3))
    set(q1, roundPowerOfTwo(p0 + qq0 * 2 + qq1 * 2 + qq2 * 3, 3))
  } else {
    filter4(mask, thresh, get, set, o1, o0, q0, q1)
  }
}

function filter8(
  mask: boolean,
  thresh: number,
  flat: boolean,
  get: (offset: number) => number,
  set: (offset: number, value: number) => void,
  o3: number,
  o2: number,
  o1: number,
  o0: number,
  q0: number,
  q1: number,
  q2: number,
  q3: number,
): void {
  if (flat && mask) {
    const p3 = get(o3), p2 = get(o2), p1 = get(o1), p0 = get(o0)
    const qq0 = get(q0), qq1 = get(q1), qq2 = get(q2), qq3 = get(q3)
    set(o2, roundPowerOfTwo(p3 + p3 + p3 + 2 * p2 + p1 + p0 + qq0, 3))
    set(o1, roundPowerOfTwo(p3 + p3 + p2 + 2 * p1 + p0 + qq0 + qq1, 3))
    set(o0, roundPowerOfTwo(p3 + p2 + p1 + 2 * p0 + qq0 + qq1 + qq2, 3))
    set(q0, roundPowerOfTwo(p2 + p1 + p0 + 2 * qq0 + qq1 + qq2 + qq3, 3))
    set(q1, roundPowerOfTwo(p1 + p0 + qq0 + 2 * qq1 + qq2 + qq3 + qq3, 3))
    set(q2, roundPowerOfTwo(p0 + qq0 + qq1 + 2 * qq2 + qq3 + qq3 + qq3, 3))
  } else {
    filter4(mask, thresh, get, set, o1, o0, q0, q1)
  }
}

function filter14(
  mask: boolean,
  thresh: number,
  flat: boolean,
  flat2: boolean,
  get: (offset: number) => number,
  set: (offset: number, value: number) => void,
  o6: number, o5: number, o4: number, o3: number, o2: number, o1: number, o0: number,
  q0: number, q1: number, q2: number, q3: number, q4: number, q5: number, q6: number,
): void {
  if (flat2 && flat && mask) {
    const p6 = get(o6), p5 = get(o5), p4 = get(o4), p3 = get(o3), p2 = get(o2), p1 = get(o1), p0 = get(o0)
    const qq0 = get(q0), qq1 = get(q1), qq2 = get(q2), qq3 = get(q3), qq4 = get(q4), qq5 = get(q5), qq6 = get(q6)
    set(o5, roundPowerOfTwo(p6 * 7 + p5 * 2 + p4 * 2 + p3 + p2 + p1 + p0 + qq0, 4))
    set(o4, roundPowerOfTwo(p6 * 5 + p5 * 2 + p4 * 2 + p3 * 2 + p2 + p1 + p0 + qq0 + qq1, 4))
    set(o3, roundPowerOfTwo(p6 * 4 + p5 + p4 * 2 + p3 * 2 + p2 * 2 + p1 + p0 + qq0 + qq1 + qq2, 4))
    set(o2, roundPowerOfTwo(p6 * 3 + p5 + p4 + p3 * 2 + p2 * 2 + p1 * 2 + p0 + qq0 + qq1 + qq2 + qq3, 4))
    set(o1, roundPowerOfTwo(p6 * 2 + p5 + p4 + p3 + p2 * 2 + p1 * 2 + p0 * 2 + qq0 + qq1 + qq2 + qq3 + qq4, 4))
    set(o0, roundPowerOfTwo(p6 + p5 + p4 + p3 + p2 + p1 * 2 + p0 * 2 + qq0 * 2 + qq1 + qq2 + qq3 + qq4 + qq5, 4))
    set(q0, roundPowerOfTwo(p5 + p4 + p3 + p2 + p1 + p0 * 2 + qq0 * 2 + qq1 * 2 + qq2 + qq3 + qq4 + qq5 + qq6, 4))
    set(q1, roundPowerOfTwo(p4 + p3 + p2 + p1 + p0 + qq0 * 2 + qq1 * 2 + qq2 * 2 + qq3 + qq4 + qq5 + qq6 * 2, 4))
    set(q2, roundPowerOfTwo(p3 + p2 + p1 + p0 + qq0 + qq1 * 2 + qq2 * 2 + qq3 * 2 + qq4 + qq5 + qq6 * 3, 4))
    set(q3, roundPowerOfTwo(p2 + p1 + p0 + qq0 + qq1 + qq2 * 2 + qq3 * 2 + qq4 * 2 + qq5 + qq6 * 4, 4))
    set(q4, roundPowerOfTwo(p1 + p0 + qq0 + qq1 + qq2 + qq3 * 2 + qq4 * 2 + qq5 * 2 + qq6 * 5, 4))
    set(q5, roundPowerOfTwo(p0 + qq0 + qq1 + qq2 + qq3 + qq4 * 2 + qq5 * 2 + qq6 * 7, 4))
  } else {
    filter8(mask, thresh, flat, get, set, o3, o2, o1, o0, q0, q1, q2, q3)
  }
}

interface EdgeParams {
  txSize: number
  filterLength: number
  limits: Limits | null
}

function setLpfParameters(
  frame: LoopFilterFrame,
  edgeDir: number,
  x: number,
  y: number,
  plane: number,
): EdgeParams {
  const { header, miRows, miCols, miGrid } = frame
  const planeData = plane === 0 ? frame.y : plane === 1 ? frame.u : frame.v
  if (x >= planeData.width || y >= planeData.height) return { txSize: 0, filterLength: 0, limits: null }
  const ssX = plane === 0 ? 0 : frame.subsamplingX
  const ssY = plane === 0 ? 0 : frame.subsamplingY
  const miRow = ssY | ((y << ssY) >> 2)
  const miCol = ssX | ((x << ssX) >> 2)
  if (miRow >= miRows || miCol >= miCols) return { txSize: TX_INVALID, filterLength: 0, limits: null }
  const block = miGrid[miRow * miCols + miCol]
  if (!block) return { txSize: TX_INVALID, filterLength: 0, limits: null }
  const ts = txSizeFor(block, plane, miRow, miCol, frame.subsamplingX, frame.subsamplingY)
  const coord = edgeDir === 0 ? x : y
  const mask = edgeDir === 0 ? av1TxSizeWide[ts]! - 1 : av1TxSizeHigh[ts]! - 1
  if ((coord & mask) !== 0) return { txSize: ts, filterLength: 0, limits: null }

  const currLevel = getFilterLevel(block, header, plane, edgeDir)
  const currSkipped = block.skip && block.isInter
  let level = currLevel
  let filterLength = 0
  if (coord !== 0) {
    const prevRow = edgeDir === 0 ? miRow : miRow - (1 << ssY)
    const prevCol = edgeDir === 0 ? miCol - (1 << ssX) : miCol
    if (prevRow < 0 || prevCol < 0) return { txSize: TX_INVALID, filterLength: 0, limits: null }
    const prev = miGrid[prevRow * miCols + prevCol]
    if (!prev) return { txSize: TX_INVALID, filterLength: 0, limits: null }
    const pvTs = txSizeFor(prev, plane, prevRow, prevCol, frame.subsamplingX, frame.subsamplingY)
    const pvLvl = getFilterLevel(prev, header, plane, edgeDir)
    const pvSkip = prev.skip && prev.isInter
    const pb = planeBsize(block.bsize, ssX, ssY)
    const predictionMask = edgeDir === 0
      ? av1MiSizeWide[pb]! * 4 - 1
      : av1MiSizeHigh[pb]! * 4 - 1
    const puEdge = (coord & predictionMask) === 0
    if ((currLevel !== 0 || pvLvl !== 0) && (!pvSkip || !currSkipped || puEdge)) {
      const dim = edgeDir === 0
        ? Math.min(av1TxSizeWideUnitLog2[ts]!, av1TxSizeWideUnitLog2[pvTs]!)
        : Math.min(av1TxSizeHighUnitLog2[ts]!, av1TxSizeHighUnitLog2[pvTs]!)
      if (plane !== 0) filterLength = dim === 0 ? 4 : 6
      else filterLength = TX_DIM_TO_FILTER_LENGTH[dim]!
      level = currLevel !== 0 ? currLevel : pvLvl
    }
  }
  return {
    txSize: ts,
    filterLength,
    limits: filterLength !== 0 ? limitsForLevel(level, header.loopFilter.sharpness) : null,
  }
}

function filterVert(
  data: Uint8Array,
  stride: number,
  x: number,
  y: number,
  params: EdgeParams,
): void {
  if (!params.limits || params.filterLength === 0) return
  const { lim, mblim, hev } = params.limits
  const base = y * stride + x
  const get = (offset: number): number => data[base + offset]!
  const set = (offset: number, value: number): void => { data[base + offset] = value }
  const row = (r: number): number => r * stride
  if (params.filterLength === 4) {
    for (let i = 0; i < 4; i++) {
      const r = row(i)
      const p1 = get(r - 2), p0 = get(r - 1), q0 = get(r), q1 = get(r + 1)
      const mask = filterMask2(lim, mblim, p1, p0, q0, q1)
      filter4(mask, hev, get, set, r - 2, r - 1, r, r + 1)
    }
  } else if (params.filterLength === 6) {
    for (let i = 0; i < 4; i++) {
      const r = row(i)
      const p2 = get(r - 3), p1 = get(r - 2), p0 = get(r - 1)
      const q0 = get(r), q1 = get(r + 1), q2 = get(r + 2)
      const mask = filterMask3Chroma(lim, mblim, p2, p1, p0, q0, q1, q2)
      const flat = flatMask3Chroma(1, p2, p1, p0, q0, q1, q2)
      filter6(mask, hev, flat, get, set, r - 3, r - 2, r - 1, r, r + 1, r + 2)
    }
  } else if (params.filterLength === 8) {
    for (let i = 0; i < 4; i++) {
      const r = row(i)
      const p3 = get(r - 4), p2 = get(r - 3), p1 = get(r - 2), p0 = get(r - 1)
      const q0 = get(r), q1 = get(r + 1), q2 = get(r + 2), q3 = get(r + 3)
      const mask = filterMask(lim, mblim, p3, p2, p1, p0, q0, q1, q2, q3)
      const flat = flatMask4(1, p3, p2, p1, p0, q0, q1, q2, q3)
      filter8(mask, hev, flat, get, set, r - 4, r - 3, r - 2, r - 1, r, r + 1, r + 2, r + 3)
    }
  } else if (params.filterLength === 14) {
    for (let i = 0; i < 4; i++) {
      const r = row(i)
      const p6 = get(r - 7), p5 = get(r - 6), p4 = get(r - 5), p3 = get(r - 4)
      const p2 = get(r - 3), p1 = get(r - 2), p0 = get(r - 1)
      const q0 = get(r), q1 = get(r + 1), q2 = get(r + 2), q3 = get(r + 3)
      const q4 = get(r + 4), q5 = get(r + 5), q6 = get(r + 6)
      const mask = filterMask(lim, mblim, p3, p2, p1, p0, q0, q1, q2, q3)
      const flat = flatMask4(1, p3, p2, p1, p0, q0, q1, q2, q3)
      const flat2 = flatMask4(1, p6, p5, p4, p0, q0, q4, q5, q6)
      filter14(mask, hev, flat, flat2, get, set,
        r - 7, r - 6, r - 5, r - 4, r - 3, r - 2, r - 1,
        r, r + 1, r + 2, r + 3, r + 4, r + 5, r + 6)
    }
  }
}

function filterHorz(
  data: Uint8Array,
  stride: number,
  x: number,
  y: number,
  params: EdgeParams,
): void {
  if (!params.limits || params.filterLength === 0) return
  const { lim, mblim, hev } = params.limits
  const base = y * stride + x
  const get = (offset: number): number => data[base + offset]!
  const set = (offset: number, value: number): void => { data[base + offset] = value }
  const col = (c: number): number => c
  if (params.filterLength === 4) {
    for (let i = 0; i < 4; i++) {
      const c = col(i)
      const p1 = get(c - 2 * stride), p0 = get(c - stride), q0 = get(c), q1 = get(c + stride)
      const mask = filterMask2(lim, mblim, p1, p0, q0, q1)
      filter4(mask, hev, get, set, c - 2 * stride, c - stride, c, c + stride)
    }
  } else if (params.filterLength === 6) {
    for (let i = 0; i < 4; i++) {
      const c = col(i)
      const p2 = get(c - 3 * stride), p1 = get(c - 2 * stride), p0 = get(c - stride)
      const q0 = get(c), q1 = get(c + stride), q2 = get(c + 2 * stride)
      const mask = filterMask3Chroma(lim, mblim, p2, p1, p0, q0, q1, q2)
      const flat = flatMask3Chroma(1, p2, p1, p0, q0, q1, q2)
      filter6(mask, hev, flat, get, set, c - 3 * stride, c - 2 * stride, c - stride, c, c + stride, c + 2 * stride)
    }
  } else if (params.filterLength === 8) {
    for (let i = 0; i < 4; i++) {
      const c = col(i)
      const p3 = get(c - 4 * stride), p2 = get(c - 3 * stride), p1 = get(c - 2 * stride), p0 = get(c - stride)
      const q0 = get(c), q1 = get(c + stride), q2 = get(c + 2 * stride), q3 = get(c + 3 * stride)
      const mask = filterMask(lim, mblim, p3, p2, p1, p0, q0, q1, q2, q3)
      const flat = flatMask4(1, p3, p2, p1, p0, q0, q1, q2, q3)
      filter8(mask, hev, flat, get, set, c - 4 * stride, c - 3 * stride, c - 2 * stride, c - stride, c, c + stride, c + 2 * stride, c + 3 * stride)
    }
  } else if (params.filterLength === 14) {
    for (let i = 0; i < 4; i++) {
      const c = col(i)
      const p6 = get(c - 7 * stride), p5 = get(c - 6 * stride), p4 = get(c - 5 * stride), p3 = get(c - 4 * stride)
      const p2 = get(c - 3 * stride), p1 = get(c - 2 * stride), p0 = get(c - stride)
      const q0 = get(c), q1 = get(c + stride), q2 = get(c + 2 * stride), q3 = get(c + 3 * stride)
      const q4 = get(c + 4 * stride), q5 = get(c + 5 * stride), q6 = get(c + 6 * stride)
      const mask = filterMask(lim, mblim, p3, p2, p1, p0, q0, q1, q2, q3)
      const flat = flatMask4(1, p3, p2, p1, p0, q0, q1, q2, q3)
      const flat2 = flatMask4(1, p6, p5, p4, p0, q0, q4, q5, q6)
      filter14(mask, hev, flat, flat2, get, set,
        c - 7 * stride, c - 6 * stride, c - 5 * stride, c - 4 * stride, c - 3 * stride, c - 2 * stride, c - stride,
        c, c + stride, c + 2 * stride, c + 3 * stride, c + 4 * stride, c + 5 * stride, c + 6 * stride)
    }
  }
}

function filterBlockPlaneVert(frame: LoopFilterFrame, plane: number, miRow: number, miCol: number): void {
  const planeData = plane === 0 ? frame.y : plane === 1 ? frame.u : frame.v
  const ssX = plane === 0 ? 0 : frame.subsamplingX
  const ssY = plane === 0 ? 0 : frame.subsamplingY
  const planeMiRows = (frame.miRows + (1 << ssY) - 1) >> ssY
  const planeMiCols = (frame.miCols + (1 << ssX) - 1) >> ssX
  const yRange = Math.min(planeMiRows - (miRow >> ssY), MAX_MIB_SIZE >> ssY)
  const xRange = Math.min(planeMiCols - (miCol >> ssX), MAX_MIB_SIZE >> ssX)
  for (let y = 0; y < yRange; y++) {
    for (let x = 0; x < xRange;) {
      const currX = ((miCol * 4) >> ssX) + x * 4
      const currY = ((miRow * 4) >> ssY) + y * 4
      const params = setLpfParameters(frame, 0, currX, currY, plane)
      const txSize = params.txSize === TX_INVALID ? 0 : params.txSize
      if (params.txSize === TX_INVALID) params.filterLength = 0
      filterVert(planeData.data, planeData.stride, currX, currY, params)
      const advance = av1TxSizeWideUnit[txSize]!
      x += advance
    }
  }
}

function filterBlockPlaneHorz(frame: LoopFilterFrame, plane: number, miRow: number, miCol: number): void {
  const planeData = plane === 0 ? frame.y : plane === 1 ? frame.u : frame.v
  const ssX = plane === 0 ? 0 : frame.subsamplingX
  const ssY = plane === 0 ? 0 : frame.subsamplingY
  const planeMiRows = (frame.miRows + (1 << ssY) - 1) >> ssY
  const planeMiCols = (frame.miCols + (1 << ssX) - 1) >> ssX
  const yRange = Math.min(planeMiRows - (miRow >> ssY), MAX_MIB_SIZE >> ssY)
  const xRange = Math.min(planeMiCols - (miCol >> ssX), MAX_MIB_SIZE >> ssX)
  for (let x = 0; x < xRange; x++) {
    for (let y = 0; y < yRange;) {
      const currX = ((miCol * 4) >> ssX) + x * 4
      const currY = ((miRow * 4) >> ssY) + y * 4
      const params = setLpfParameters(frame, 1, currX, currY, plane)
      const txSize = params.txSize === TX_INVALID ? 0 : params.txSize
      if (params.txSize === TX_INVALID) params.filterLength = 0
      filterHorz(planeData.data, planeData.stride, currX, currY, params)
      const advance = av1TxSizeHighUnit[txSize]!
      y += advance
    }
  }
}

/** Apply the AV1 deblocking filter to all three planes, in place. */
export function applyAv1LoopFilter(frame: LoopFilterFrame): void {
  const levels = frame.header.loopFilter.level
  const planeActive = [levels[0] !== 0 || levels[1] !== 0, levels[2] !== 0, levels[3] !== 0]
  if (!planeActive[0] && !planeActive[1] && !planeActive[2]) return
  for (let miRow = 0; miRow < frame.miRows; miRow += MAX_MIB_SIZE) {
    for (let plane = 0; plane < 3; plane++) {
      if (!planeActive[plane]) continue
      for (let dir = 0; dir < 2; dir++) {
        for (let miCol = 0; miCol < frame.miCols; miCol += MAX_MIB_SIZE) {
          if (dir === 0) filterBlockPlaneVert(frame, plane, miRow, miCol)
          else filterBlockPlaneHorz(frame, plane, miRow, miCol)
        }
      }
    }
  }
}
