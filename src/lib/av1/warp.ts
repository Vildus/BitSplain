/** AV1 local warped-motion model estimation and prediction (decoder
 *  chunk). The local affine model is fit to neighbouring motion samples
 *  exactly as libaom's av1_findSamples/av1_find_projection, and the
 *  prediction is the two-shear 8-tap warp filter. */
import { av1DivLut, av1MiSizeHigh, av1MiSizeWide, av1WarpedFilter } from './tables'
import type { Mv } from './mv-refs'

const MI_SIZE = 4
const LEAST_SQUARES_SAMPLES_MAX = 8
const LS_STEP = 8
const LS_MV_MAX = 256
const WARPEDMODEL_PREC_BITS = 16
const WARPEDMODEL_TRANS_CLAMP = 128 << WARPEDMODEL_PREC_BITS
const WARPEDMODEL_NONDIAGAFFINE_CLAMP = 1 << (WARPEDMODEL_PREC_BITS - 3)
const WARPEDPIXEL_PREC_SHIFTS = 64
const WARP_PARAM_REDUCE_BITS = 6
const WARPEDDIFF_PREC_BITS = WARPEDMODEL_PREC_BITS - 6

export interface Av1WarpModel {
  wmmat: number[]
  alpha: number
  beta: number
  gamma: number
  delta: number
  invalid: boolean
}

export interface WarpSampleSet {
  /** Source points, block-relative 1/8-pel coordinates. */
  pts: number[]
  /** The same points projected by the neighbour's MV. */
  ptsInRef: number[]
  count: number
}

function clamp(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value
}

function roundPow2(value: number, bits: number): number {
  return Math.floor((value + 2 ** (bits - 1)) / 2 ** bits)
}

function roundPow2Signed(value: number, bits: number): number {
  return value < 0 ? -roundPow2(-value, bits) : roundPow2(value, bits)
}

function floorShift(value: number, bits: number): number {
  return Math.floor(value / 2 ** bits)
}

function msb(value: number): number {
  let n = 0
  while (value > 1) { value = Math.floor(value / 2); n++ }
  return n
}

interface WarpBlock {
  miRow: number
  miCol: number
  bsize: number
  widthMi: number
  heightMi: number
  isInter: boolean
  refFrame: number
  refFrame1: number
  mv: Mv
}

interface WarpTile {
  miRows: number
  miCols: number
  tileMiRowStart: number
  tileMiColStart: number
  tileMiRowEnd: number
  tileMiColEnd: number
  miGrid: (WarpBlock | null)[]
}

function at(tile: WarpTile, miRow: number, miCol: number): WarpBlock | null {
  if (miRow < 0 || miCol < 0 || miRow >= tile.miRows || miCol >= tile.miCols) return null
  return tile.miGrid[miRow * tile.miCols + miCol] ?? null
}

function matchesSampleRef(block: WarpBlock | null, refFrame: number): boolean {
  return !!block && block.isInter && block.refFrame === refFrame && block.refFrame1 === -1
}

function recordSample(
  out: WarpSampleSet,
  block: WarpBlock,
  rowOffset: number,
  signR: number,
  colOffset: number,
  signC: number,
): void {
  const bw = av1MiSizeWide[block.bsize]! * MI_SIZE
  const bh = av1MiSizeHigh[block.bsize]! * MI_SIZE
  const x = colOffset * MI_SIZE + signC * (bw / 2) - 1
  const y = rowOffset * MI_SIZE + signR * (bh / 2) - 1
  out.pts.push(x * 8, y * 8)
  out.ptsInRef.push(x * 8 + block.mv.col, y * 8 + block.mv.row)
  out.count++
}

/** libaom's av1_findSamples: collect up to eight neighbour motion samples. */
export function findWarpSamples(
  tile: WarpTile,
  block: WarpBlock,
  hasTopRight: boolean,
): WarpSampleSet {
  const out: WarpSampleSet = { pts: [], ptsInRef: [], count: 0 }
  const miRow = block.miRow
  const miCol = block.miCol
  const width = block.widthMi
  const height = block.heightMi
  const refFrame = block.refFrame
  const up = miRow > tile.tileMiRowStart
  const left = miCol > tile.tileMiColStart
  let doTl = true
  let doTr = true
  const full = (): boolean => out.count >= LEAST_SQUARES_SAMPLES_MAX
  if (up) {
    const above0 = at(tile, miRow - 1, miCol)
    if (!above0) return out
    let superblockWidth = av1MiSizeWide[above0.bsize]!
    if (width <= superblockWidth) {
      const colOffset = -(miCol % superblockWidth)
      if (colOffset < 0) doTl = false
      if (colOffset + superblockWidth > width) doTr = false
      if (matchesSampleRef(above0, refFrame)) {
        recordSample(out, above0, 0, -1, colOffset, 1)
        if (full()) return out
      }
    } else {
      for (let i = 0; i < Math.min(width, tile.miCols - miCol);) {
        const candidate = at(tile, miRow - 1, miCol + i)
        if (!candidate) break
        superblockWidth = av1MiSizeWide[candidate.bsize]!
        if (matchesSampleRef(candidate, refFrame)) {
          recordSample(out, candidate, 0, -1, i, 1)
          if (full()) return out
        }
        i += superblockWidth
      }
    }
  }
  if (left) {
    const left0 = at(tile, miRow, miCol - 1)
    if (!left0) return out
    let superblockHeight = av1MiSizeHigh[left0.bsize]!
    if (height <= superblockHeight) {
      const rowOffset = -(miRow % superblockHeight)
      if (rowOffset < 0) doTl = false
      if (matchesSampleRef(left0, refFrame)) {
        recordSample(out, left0, rowOffset, 1, 0, -1)
        if (full()) return out
      }
    } else {
      for (let i = 0; i < Math.min(height, tile.miRows - miRow);) {
        const candidate = at(tile, miRow + i, miCol - 1)
        if (!candidate) break
        superblockHeight = av1MiSizeHigh[candidate.bsize]!
        if (matchesSampleRef(candidate, refFrame)) {
          recordSample(out, candidate, i, 1, 0, -1)
          if (full()) return out
        }
        i += superblockHeight
      }
    }
  }
  if (doTl && left && up) {
    const corner = at(tile, miRow - 1, miCol - 1)
    if (matchesSampleRef(corner, refFrame)) {
      recordSample(out, corner!, 0, -1, 0, -1)
      if (full()) return out
    }
  }
  if (doTr && hasTopRight && miRow > tile.tileMiRowStart && miCol + width < tile.miCols) {
    const corner = at(tile, miRow - 1, miCol + width)
    if (matchesSampleRef(corner, refFrame)) {
      recordSample(out, corner!, 0, -1, width, 1)
      if (full()) return out
    }
  }
  return out
}

/** libaom's av1_selectSamples. Returns the number kept. */
export function selectWarpSamples(
  mv: Mv,
  samples: WarpSampleSet,
  bsize: number,
): number {
  const bw = av1MiSizeWide[bsize]! * MI_SIZE
  const bh = av1MiSizeHigh[bsize]! * MI_SIZE
  const thresh = clamp(Math.max(bw, bh), 16, 112)
  const pts = samples.pts
  const inRef = samples.ptsInRef
  let kept = 0
  for (let i = 0; i < samples.count; i++) {
    const diff = Math.abs(inRef[i * 2]! - pts[i * 2]! - mv.col) +
      Math.abs(inRef[i * 2 + 1]! - pts[i * 2 + 1]! - mv.row)
    if (diff > thresh) continue
    if (kept !== i) {
      pts[kept * 2] = pts[i * 2]!
      pts[kept * 2 + 1] = pts[i * 2 + 1]!
      inRef[kept * 2] = inRef[i * 2]!
      inRef[kept * 2 + 1] = inRef[i * 2 + 1]!
    }
    kept++
  }
  const result = Math.max(kept, 1)
  samples.count = result
  return result
}

const LS_SQUARE = (a: number): number =>
  Math.floor((a * a * 4 + a * 4 * LS_STEP + LS_STEP * LS_STEP * 2) / 16)
const LS_PRODUCT1 = (a: number, b: number): number =>
  Math.floor((a * b * 4 + (a + b) * 2 * LS_STEP + LS_STEP * LS_STEP) / 16)
const LS_PRODUCT2 = (a: number, b: number): number =>
  Math.floor((a * b * 4 + (a + b) * 2 * LS_STEP + LS_STEP * LS_STEP * 2) / 16)

function resolveDivisor64(d: number): { multiplier: number; shift: number } {
  let shift = msb(d)
  const e = d - 2 ** shift
  const f = shift > 8 ? roundPow2(e, shift - 8) : e * 2 ** (8 - shift)
  shift += 14
  return { multiplier: av1DivLut[f]!, shift }
}

function resolveDivisor32(d: number): { multiplier: number; shift: number } {
  let shift = msb(d)
  const e = d - 2 ** shift
  const f = shift > 8 ? roundPow2(e, shift - 8) : e * 2 ** (8 - shift)
  shift += 14
  return { multiplier: av1DivLut[f]!, shift }
}

function multShift(px: number, iDet: number, shift: number, diagonal: boolean): number {
  const lo = diagonal
    ? (1 << WARPEDMODEL_PREC_BITS) - WARPEDMODEL_NONDIAGAFFINE_CLAMP + 1
    : -WARPEDMODEL_NONDIAGAFFINE_CLAMP + 1
  const hi = diagonal
    ? (1 << WARPEDMODEL_PREC_BITS) + WARPEDMODEL_NONDIAGAFFINE_CLAMP - 1
    : WARPEDMODEL_NONDIAGAFFINE_CLAMP - 1
  return clamp(roundPow2Signed(px * iDet, shift), lo, hi)
}

/** Build a global-motion warp model from the six wmmat parameters. */
export function warpModelFromGlobalParams(wmmat: number[]): Av1WarpModel {
  const wm: Av1WarpModel = {
    wmmat: wmmat.slice(),
    alpha: 0,
    beta: 0,
    gamma: 0,
    delta: 0,
    invalid: false,
  }
  if (!shearParams(wm)) wm.invalid = true
  return wm
}

function shearParams(wm: Av1WarpModel): boolean {
  const mat = wm.wmmat
  if (mat[2]! <= 0) return false
  wm.alpha = clamp(mat[2]! - (1 << WARPEDMODEL_PREC_BITS), -32768, 32767)
  wm.beta = clamp(mat[3]!, -32768, 32767)
  const div = resolveDivisor32(Math.abs(mat[2]!))
  const y = div.multiplier * (mat[2]! < 0 ? -1 : 1)
  let v = mat[4]! * (1 << WARPEDMODEL_PREC_BITS) * y
  wm.gamma = clamp(roundPow2Signed(v, div.shift), -32768, 32767)
  v = mat[3]! * mat[4]! * y
  wm.delta = clamp(mat[5]! - roundPow2Signed(v, div.shift) - (1 << WARPEDMODEL_PREC_BITS), -32768, 32767)
  wm.alpha = roundPow2Signed(wm.alpha, WARP_PARAM_REDUCE_BITS) * (1 << WARP_PARAM_REDUCE_BITS)
  wm.beta = roundPow2Signed(wm.beta, WARP_PARAM_REDUCE_BITS) * (1 << WARP_PARAM_REDUCE_BITS)
  wm.gamma = roundPow2Signed(wm.gamma, WARP_PARAM_REDUCE_BITS) * (1 << WARP_PARAM_REDUCE_BITS)
  wm.delta = roundPow2Signed(wm.delta, WARP_PARAM_REDUCE_BITS) * (1 << WARP_PARAM_REDUCE_BITS)
  return !(4 * Math.abs(wm.alpha) + 7 * Math.abs(wm.beta) >= (1 << WARPEDMODEL_PREC_BITS) ||
    4 * Math.abs(wm.gamma) + 4 * Math.abs(wm.delta) >= (1 << WARPEDMODEL_PREC_BITS))
}

/** libaom's find_affine_int + av1_get_shear_params. */
export function findWarpProjection(
  samples: WarpSampleSet,
  bsize: number,
  mv: Mv,
  miRow: number,
  miCol: number,
): Av1WarpModel | null {
  const np = samples.count
  const bw = av1MiSizeWide[bsize]! * MI_SIZE
  const bh = av1MiSizeHigh[bsize]! * MI_SIZE
  const rsuy = bh / 2 - 1
  const rsux = bw / 2 - 1
  const suy = rsuy * 8
  const sux = rsux * 8
  const duy = suy + mv.row
  const dux = sux + mv.col
  const A = [[0, 0], [0, 0]]
  const Bx = [0, 0]
  const By = [0, 0]
  for (let i = 0; i < np; i++) {
    const dx = samples.ptsInRef[i * 2]! - dux
    const dy = samples.ptsInRef[i * 2 + 1]! - duy
    const sx = samples.pts[i * 2]! - sux
    const sy = samples.pts[i * 2 + 1]! - suy
    if (Math.abs(sx - dx) < LS_MV_MAX && Math.abs(sy - dy) < LS_MV_MAX) {
      A[0]![0]! += LS_SQUARE(sx)
      A[0]![1]! += LS_PRODUCT1(sx, sy)
      A[1]![1]! += LS_SQUARE(sy)
      Bx[0]! += LS_PRODUCT2(sx, dx)
      Bx[1]! += LS_PRODUCT1(sy, dx)
      By[0]! += LS_PRODUCT1(sx, dy)
      By[1]! += LS_PRODUCT2(sy, dy)
    }
  }
  const det = A[0]![0]! * A[1]![1]! - A[0]![1]! * A[0]![1]!
  if (det === 0) return null
  const div = resolveDivisor64(Math.abs(det))
  let iDet = div.multiplier * (det < 0 ? -1 : 1)
  let shift = div.shift - WARPEDMODEL_PREC_BITS
  if (shift < 0) { iDet *= 2 ** (-shift); shift = 0 }
  const Px0 = A[1]![1]! * Bx[0]! - A[0]![1]! * Bx[1]!
  const Px1 = -A[0]![1]! * Bx[0]! + A[0]![0]! * Bx[1]!
  const Py0 = A[1]![1]! * By[0]! - A[0]![1]! * By[1]!
  const Py1 = -A[0]![1]! * By[0]! + A[0]![0]! * By[1]!
  const wmmat = [
    0,
    0,
    multShift(Px0, iDet, shift, true),
    multShift(Px1, iDet, shift, false),
    multShift(Py0, iDet, shift, false),
    multShift(Py1, iDet, shift, true),
  ]
  const isuy = miRow * MI_SIZE + rsuy
  const isux = miCol * MI_SIZE + rsux
  const vx = mv.col * (1 << (WARPEDMODEL_PREC_BITS - 3)) -
    (isux * (wmmat[2]! - (1 << WARPEDMODEL_PREC_BITS)) + isuy * wmmat[3]!)
  const vy = mv.row * (1 << (WARPEDMODEL_PREC_BITS - 3)) -
    (isux * wmmat[4]! + isuy * (wmmat[5]! - (1 << WARPEDMODEL_PREC_BITS)))
  wmmat[0] = clamp(vx, -WARPEDMODEL_TRANS_CLAMP, WARPEDMODEL_TRANS_CLAMP - 1)
  wmmat[1] = clamp(vy, -WARPEDMODEL_TRANS_CLAMP, WARPEDMODEL_TRANS_CLAMP - 1)
  const wm: Av1WarpModel = { wmmat, alpha: 0, beta: 0, gamma: 0, delta: 0, invalid: false }
  if (!shearParams(wm)) return null
  return wm
}

function warpOffsets(
  wm: Av1WarpModel,
  ssX: number,
  ssY: number,
  i: number,
  j: number,
): { ix4: number; iy4: number; sx4: number; sy4: number } {
  const mat = wm.wmmat
  const srcX = (j + 4) << ssX
  const srcY = (i + 4) << ssY
  const dstX = mat[2]! * srcX + mat[3]! * srcY + mat[0]!
  const dstY = mat[4]! * srcX + mat[5]! * srcY + mat[1]!
  const x4 = floorShift(dstX, ssX)
  const y4 = floorShift(dstY, ssY)
  let sx4 = x4 - Math.floor(x4 / 65536) * 65536
  let sy4 = y4 - Math.floor(y4 / 65536) * 65536
  sx4 += wm.alpha * -4 + wm.beta * -4
  sy4 += wm.gamma * -4 + wm.delta * -4
  sx4 = Math.floor(sx4 / 64) * 64
  sy4 = Math.floor(sy4 / 64) * 64
  return {
    ix4: floorShift(x4, WARPEDMODEL_PREC_BITS),
    iy4: floorShift(y4, WARPEDMODEL_PREC_BITS),
    sx4,
    sy4,
  }
}

function warpHorizontal(
  wm: Av1WarpModel,
  ref: Uint8Array,
  refWidth: number,
  refHeight: number,
  ix4: number,
  iy4: number,
  sx4: number,
  sy4: number,
): Int32Array {
  const tmp = new Int32Array(15 * 8)
  for (let k = -7; k < 8; k++) {
    const iy = clamp(iy4 + k, 0, refHeight - 1)
    let sx = sx4 + wm.beta * (k + 4)
    for (let l = -4; l < 4; l++) {
      const ix = ix4 + l - 3
      const offs = roundPow2(sx, WARPEDDIFF_PREC_BITS) + WARPEDPIXEL_PREC_SHIFTS
      const coeffs = av1WarpedFilter[offs]!
      let sum = 1 << 14
      for (let m = 0; m < 8; m++) {
        const sampleX = clamp(ix + m, 0, refWidth - 1)
        sum += ref[iy * refWidth + sampleX]! * coeffs[m]!
      }
      tmp[(k + 7) * 8 + (l + 4)] = roundPow2(sum, 3)
      sx += wm.alpha
    }
  }
  void sy4
  return tmp
}

/** Single-reference warp prediction into a tightly packed block buffer. */
export function predictWarpPlane(
  ref: Uint8Array,
  refWidth: number,
  refHeight: number,
  out: Uint8Array,
  pCol: number,
  pRow: number,
  pWidth: number,
  pHeight: number,
  ssX: number,
  ssY: number,
  wm: Av1WarpModel,
): void {
  for (let i = pRow; i < pRow + pHeight; i += 8) {
    for (let j = pCol; j < pCol + pWidth; j += 8) {
      const { ix4, iy4, sx4, sy4 } = warpOffsets(wm, ssX, ssY, i, j)
      const tmp = warpHorizontal(wm, ref, refWidth, refHeight, ix4, iy4, sx4, sy4)
      for (let k = -4; k < Math.min(4, pRow + pHeight - i - 4); k++) {
        let sy = sy4 + wm.delta * (k + 4)
        for (let l = -4; l < Math.min(4, pCol + pWidth - j - 4); l++) {
          const offs = roundPow2(sy, WARPEDDIFF_PREC_BITS) + WARPEDPIXEL_PREC_SHIFTS
          const coeffs = av1WarpedFilter[offs]!
          let sum = 1 << 19
          for (let m = 0; m < 8; m++) sum += tmp[(k + m + 4) * 8 + (l + 4)]! * coeffs[m]!
          sum = roundPow2(sum, 11)
          const value = clamp(sum - (1 << 7) - (1 << 8), 0, 255)
          out[(i - pRow + k + 4) * pWidth + (j - pCol + l + 4)] = value
          sy += wm.gamma
        }
      }
    }
  }
}

/** One compound predictor's pre-average warp buffer (round1=7). */
export function predictWarpPlaneCompoundAccum(
  ref: Uint8Array,
  refWidth: number,
  refHeight: number,
  pCol: number,
  pRow: number,
  pWidth: number,
  pHeight: number,
  ssX: number,
  ssY: number,
  wm: Av1WarpModel,
): Int32Array {
  const out = new Int32Array(pWidth * pHeight)
  for (let i = pRow; i < pRow + pHeight; i += 8) {
    for (let j = pCol; j < pCol + pWidth; j += 8) {
      const { ix4, iy4, sx4, sy4 } = warpOffsets(wm, ssX, ssY, i, j)
      const tmp = warpHorizontal(wm, ref, refWidth, refHeight, ix4, iy4, sx4, sy4)
      for (let k = -4; k < Math.min(4, pRow + pHeight - i - 4); k++) {
        let sy = sy4 + wm.delta * (k + 4)
        for (let l = -4; l < Math.min(4, pCol + pWidth - j - 4); l++) {
          const offs = roundPow2(sy, WARPEDDIFF_PREC_BITS) + WARPEDPIXEL_PREC_SHIFTS
          const coeffs = av1WarpedFilter[offs]!
          let sum = 1 << 19
          for (let m = 0; m < 8; m++) sum += tmp[(k + m + 4) * 8 + (l + 4)]! * coeffs[m]!
          out[(i - pRow + k + 4) * pWidth + (j - pCol + l + 4)] = roundPow2(sum, 7)
          sy += wm.gamma
        }
      }
    }
  }
  return out
}

export function combineWarpCompound(
  first: Int32Array,
  second: Int32Array,
  out: Uint8Array,
  stride: number,
  x: number,
  y: number,
  width: number,
  height: number,
): void {
  const roundOffset = (1 << 12) + (1 << 11)
  for (let r = 0; r < height; r++) {
    for (let c = 0; c < width; c++) {
      const i = r * width + c
      const value = roundPow2(((first[i]! + second[i]!) >> 1) - roundOffset, 4)
      out[(y + r) * stride + x + c] = clamp(value, 0, 255)
    }
  }
}