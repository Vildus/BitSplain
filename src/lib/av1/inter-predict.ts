/** AV1 motion compensation (decoder chunk): translational prediction
 *  through the selected interpolation filter, compound accumulators,
 *  and the sub-8×8/rectangular helpers. Warp and OBMC live in warp.ts;
 *  scaled references use the Q14 reference scale factors in superres.ts. */
import {
  av1BilinearFilters,
  av1SubPelFilters4,
  av1SubPelFilters4smooth,
  av1SubPelFilters8,
  av1SubPelFilters8sharp,
  av1SubPelFilters8smooth,
} from './tables'
import type { Mv } from './mv-refs'
import { av1ScaledCoord, type Av1ScaleFactors } from './superres'

const SUBPEL_BITS = 4
const SUBPEL_MASK = (1 << SUBPEL_BITS) - 1
const FILTER_BITS = 7
const ROUND0_BITS = 3
const ROUND1_BITS = 2 * FILTER_BITS - ROUND0_BITS
const AOM_INTERP_EXTEND = 4
const SCALE_SUBPEL_BITS = 10
const SCALE_SUBPEL_MASK = (1 << SCALE_SUBPEL_BITS) - 1
const SCALE_EXTRA_BITS = 6
const SCALE_EXTRA_OFF = 1 << (SCALE_EXTRA_BITS - 1)
const AOM_BORDER_IN_PIXELS = 288

const FILTERS_8 = [
  av1SubPelFilters8,
  av1SubPelFilters8smooth,
  av1SubPelFilters8sharp,
  av1BilinearFilters,
]
const FILTERS_4 = [
  av1SubPelFilters4,
  av1SubPelFilters4smooth,
  av1SubPelFilters4,
  av1BilinearFilters,
]

function roundPow2(value: number, bits: number): number {
  if (bits <= 0) return value
  return (value + (1 << (bits - 1))) >> bits
}

function clip(value: number): number {
  return value < 0 ? 0 : value > 255 ? 255 : value
}

function filterFor(interpFilter: number, width: number): number[][] {
  const bank = width <= 4 ? FILTERS_4 : FILTERS_8
  return bank[Math.min(interpFilter, 3)]!
}

function scaledAxis(pos: number): { base: number; subpel: number } {
  return { base: pos >> SCALE_SUBPEL_BITS, subpel: pos & SCALE_SUBPEL_MASK }
}

function clampSample(value: number, size: number): number {
  return value < 0 ? 0 : value >= size ? size - 1 : value
}

/** The scaled-reference form of libaom's av1_convolve_2d_scale_c. The
 *  horizontal pass uses the per-output-x Q10 step, then the vertical
 *  pass uses the per-output-y step; both keep the normative rounding. */
function predictInterPlaneScaled(
  ref: Uint8Array,
  refWidth: number,
  refHeight: number,
  dst: Uint8Array,
  dstStride: number,
  dstX: number,
  dstY: number,
  blockWidth: number,
  blockHeight: number,
  mv: Mv,
  ssX: number,
  ssY: number,
  interpFilter: number,
  interpFilterY: number,
  scale: Av1ScaleFactors,
  writeX: number,
  writeY: number,
  refStride: number,
  compound: boolean,
): Int32Array | null {
  const origX = (dstX << SUBPEL_BITS) + mv.col * (1 << (1 - ssX))
  const origY = (dstY << SUBPEL_BITS) + mv.row * (1 << (1 - ssY))
  let posX = av1ScaledCoord(origX, scale.xScaleFp) + SCALE_EXTRA_OFF
  let posY = av1ScaledCoord(origY, scale.yScaleFp) + SCALE_EXTRA_OFF
  const left = -(((AOM_BORDER_IN_PIXELS >> ssX) - AOM_INTERP_EXTEND) << SCALE_SUBPEL_BITS)
  const top = -(((AOM_BORDER_IN_PIXELS >> ssY) - AOM_INTERP_EXTEND) << SCALE_SUBPEL_BITS)
  const right = (refWidth + AOM_INTERP_EXTEND) << SCALE_SUBPEL_BITS
  const bottom = (refHeight + AOM_INTERP_EXTEND) << SCALE_SUBPEL_BITS
  posX = Math.max(left, Math.min(right, posX))
  posY = Math.max(top, Math.min(bottom, posY))
  const { base: baseX, subpel: subX } = scaledAxis(posX)
  const { base: baseY, subpel: subY } = scaledAxis(posY)
  void baseX; void baseY
  const filterX = filterFor(interpFilter, blockWidth)
  const filterY = filterFor(interpFilterY, blockHeight)
  const imH = (((blockHeight - 1) * scale.yStepQ4 + subY) >> SCALE_SUBPEL_BITS) + 8
  const im = new Int16Array(imH * blockWidth)
  for (let iy = 0; iy < imH; iy++) {
    const srcY = clampSample(baseY - 3 + iy, refHeight)
    let xQn = subX
    for (let x = 0; x < blockWidth; x++, xQn += scale.xStepQ4) {
      const srcInt = xQn >> SCALE_SUBPEL_BITS
      const phase = (xQn & SCALE_SUBPEL_MASK) >> SCALE_EXTRA_BITS
      const filter = filterX[phase]!
      let sum = 1 << (8 + FILTER_BITS - 1)
      for (let k = 0; k < 8; k++) {
        const srcX = clampSample(baseX + srcInt - 3 + k, refWidth)
        sum += filter[k]! * ref[srcY * refStride + srcX]!
      }
      im[iy * blockWidth + x] = roundPow2(sum, ROUND0_BITS)
    }
  }
  const out = compound ? new Int32Array(blockWidth * blockHeight) : null
  const round1 = compound ? 7 : 11
  const offset = (1 << (8 + 2 * FILTER_BITS - ROUND0_BITS - round1)) +
    (1 << (8 + 2 * FILTER_BITS - ROUND0_BITS - round1 - 1))
  for (let y = 0; y < blockHeight; y++) {
    const yQn = subY + y * scale.yStepQ4
    const yIndex = yQn >> SCALE_SUBPEL_BITS
    const phaseY = (yQn & SCALE_SUBPEL_MASK) >> SCALE_EXTRA_BITS
    const filter = filterY[phaseY]!
    for (let x = 0; x < blockWidth; x++) {
      let sum = 1 << (8 + 2 * FILTER_BITS - ROUND0_BITS)
      for (let k = 0; k < 8; k++) sum += filter[k]! * im[(yIndex + k) * blockWidth + x]!
      const res = roundPow2(sum, round1)
      if (out) {
        out[y * blockWidth + x] = res
      } else {
        dst[(writeY + y) * dstStride + writeX + x] = clip(res - offset)
      }
    }
  }
  return out
}

/** One compound predictor in libaom's pre-average representation.
 *  For compound prediction the convolution keeps round0=3/round1=7
 *  precision; the two predictors are averaged before the final rounding
 *  (av1_dist_wtd_convolve_* with do_average). This returns the value the
 *  first predictor would store into the compound temp buffer. */
export function predictInterPlaneCompoundAccum(
  ref: Uint8Array,
  refWidth: number,
  refHeight: number,
  dstX: number,
  dstY: number,
  blockWidth: number,
  blockHeight: number,
  mv: Mv,
  ssX: number,
  ssY: number,
  interpFilter: number,
  interpFilterY: number = interpFilter,
  scale?: Av1ScaleFactors | null,
): Int32Array {
  if (interpFilter < 0 || interpFilter > 3 || interpFilterY < 0 || interpFilterY > 3) {
    throw new Error(`AV1 interpolation filter ${interpFilter}/${interpFilterY} is not supported (named rejection)`)
  }
  if (scale?.scaled) {
    return predictInterPlaneScaled(
      ref, refWidth, refHeight, new Uint8Array(0), 0,
      dstX, dstY, blockWidth, blockHeight, mv, ssX, ssY,
      interpFilter, interpFilterY, scale, 0, 0, refWidth, true,
    )!
  }
  const mvPlane = {
    row: mv.row * (1 << (1 - ssY)),
    col: mv.col * (1 << (1 - ssX)),
  }
  const spelLeft = (AOM_INTERP_EXTEND + blockWidth) << SUBPEL_BITS
  const spelRight = spelLeft - (1 << SUBPEL_BITS)
  const spelTop = (AOM_INTERP_EXTEND + blockHeight) << SUBPEL_BITS
  const spelBottom = spelTop - (1 << SUBPEL_BITS)
  const left = -dstX * 16 - spelLeft
  const right = (refWidth - dstX - blockWidth) * 16 + spelRight
  const top = -dstY * 16 - spelTop
  const bottom = (refHeight - dstY - blockHeight) * 16 + spelBottom
  const mvX = Math.max(left, Math.min(right, mvPlane.col))
  const mvY = Math.max(top, Math.min(bottom, mvPlane.row))
  const posX = (dstX << SUBPEL_BITS) + mvX
  const posY = (dstY << SUBPEL_BITS) + mvY
  const refX = posX >> SUBPEL_BITS
  const refY = posY >> SUBPEL_BITS
  const subX = posX & SUBPEL_MASK
  const subY = posY & SUBPEL_MASK
  const filterX = filterFor(interpFilter, blockWidth)[subX]!
  const filterY = filterFor(interpFilterY, blockHeight)[subY]!
  const sample = (x: number, y: number): number => {
    const cx = x < 0 ? 0 : x >= refWidth ? refWidth - 1 : x
    const cy = y < 0 ? 0 : y >= refHeight ? refHeight - 1 : y
    return ref[cy * refWidth + cx]!
  }
  const out = new Int32Array(blockWidth * blockHeight)
  const roundOffset = (1 << (8 + 2 * FILTER_BITS - ROUND0_BITS - 7)) +
    (1 << (8 + 2 * FILTER_BITS - ROUND0_BITS - 7 - 1))
  if (subX === 0 && subY === 0) {
    for (let y = 0; y < blockHeight; y++) {
      for (let x = 0; x < blockWidth; x++) {
        out[y * blockWidth + x] = (sample(refX + x, refY + y) << 4) + roundOffset
      }
    }
    return out
  }
  if (subY === 0) {
    for (let y = 0; y < blockHeight; y++) {
      for (let x = 0; x < blockWidth; x++) {
        let sum = 0
        for (let k = 0; k < 8; k++) sum += filterX[k]! * sample(refX + x - 3 + k, refY + y)
        out[y * blockWidth + x] = roundPow2(sum, ROUND0_BITS) + roundOffset
      }
    }
    return out
  }
  if (subX === 0) {
    for (let y = 0; y < blockHeight; y++) {
      for (let x = 0; x < blockWidth; x++) {
        let sum = 0
        for (let k = 0; k < 8; k++) sum += filterY[k]! * sample(refX + x, refY + y - 3 + k)
        out[y * blockWidth + x] = roundPow2(sum, ROUND0_BITS) + roundOffset
      }
    }
    return out
  }
  const imStride = blockWidth
  const im = new Int16Array((blockHeight + 7) * imStride)
  for (let y = 0; y < blockHeight + 7; y++) {
    for (let x = 0; x < blockWidth; x++) {
      let sum = 1 << (8 + FILTER_BITS - 1)
      for (let k = 0; k < 8; k++) sum += filterX[k]! * sample(refX + x - 3 + k, refY + y - 3)
      im[y * imStride + x] = roundPow2(sum, ROUND0_BITS)
    }
  }
  const offsetBits = 8 + 2 * FILTER_BITS - ROUND0_BITS
  for (let y = 0; y < blockHeight; y++) {
    for (let x = 0; x < blockWidth; x++) {
      let sum = 1 << offsetBits
      for (let k = 0; k < 8; k++) sum += filterY[k]! * im[(y + k) * imStride + x]!
      out[y * blockWidth + x] = roundPow2(sum, 7)
    }
  }
  return out
}

/** Predict one plane of one inter block. `mv` is the luma 1/8-pel
 *  vector; plane coordinates/dimensions are in plane samples. */
export function predictInterPlane(
  ref: Uint8Array,
  refWidth: number,
  refHeight: number,
  dst: Uint8Array,
  dstStride: number,
  dstX: number,
  dstY: number,
  blockWidth: number,
  blockHeight: number,
  mv: Mv,
  ssX: number,
  ssY: number,
  interpFilter: number,
  interpFilterY: number = interpFilter,
  writeX: number = dstX,
  writeY: number = dstY,
  refStride: number = refWidth,
  scale?: Av1ScaleFactors | null,
): void {
  if (interpFilter < 0 || interpFilter > 3 || interpFilterY < 0 || interpFilterY > 3) {
    throw new Error(`AV1 interpolation filter ${interpFilter}/${interpFilterY} is not supported (named rejection)`)
  }
  if (scale?.scaled) {
    predictInterPlaneScaled(
      ref, refWidth, refHeight, dst, dstStride,
      dstX, dstY, blockWidth, blockHeight, mv, ssX, ssY,
      interpFilter, interpFilterY, scale, writeX, writeY, refStride, false,
    )
    return
  }
  // Convert the luma 1/8-pel MV to this plane's 1/16-sample units.
  const mvPlane = {
    row: mv.row * (1 << (1 - ssY)),
    col: mv.col * (1 << (1 - ssX)),
  }
  const spelLeft = (AOM_INTERP_EXTEND + blockWidth) << SUBPEL_BITS
  const spelRight = spelLeft - (1 << SUBPEL_BITS)
  const spelTop = (AOM_INTERP_EXTEND + blockHeight) << SUBPEL_BITS
  const spelBottom = spelTop - (1 << SUBPEL_BITS)
  const left = -dstX * 16 - spelLeft
  const right = (refWidth - dstX - blockWidth) * 16 + spelRight
  const top = -dstY * 16 - spelTop
  const bottom = (refHeight - dstY - blockHeight) * 16 + spelBottom
  const mvX = Math.max(left, Math.min(right, mvPlane.col))
  const mvY = Math.max(top, Math.min(bottom, mvPlane.row))

  const posX = (dstX << SUBPEL_BITS) + mvX
  const posY = (dstY << SUBPEL_BITS) + mvY
  const refX = posX >> SUBPEL_BITS
  const refY = posY >> SUBPEL_BITS
  const subX = posX & SUBPEL_MASK
  const subY = posY & SUBPEL_MASK
  const filterX = filterFor(interpFilter, blockWidth)[subX]!
  const filterY = filterFor(interpFilterY, blockHeight)[subY]!
  const sample = (x: number, y: number): number => {
    const cx = x < 0 ? 0 : x >= refWidth ? refWidth - 1 : x
    const cy = y < 0 ? 0 : y >= refHeight ? refHeight - 1 : y
    return ref[cy * refStride + cx]!
  }

  if (subX === 0 && subY === 0) {
    for (let y = 0; y < blockHeight; y++) {
      for (let x = 0; x < blockWidth; x++) {
        dst[(writeY + y) * dstStride + writeX + x] = sample(refX + x, refY + y)
      }
    }
    return
  }
  if (subX !== 0 && subY === 0) {
    for (let y = 0; y < blockHeight; y++) {
      for (let x = 0; x < blockWidth; x++) {
        let sum = 0
        for (let k = 0; k < 8; k++) {
          sum += filterX[k]! * sample(refX + x - 3 + k, refY + y)
        }
        const res = roundPow2(sum, ROUND0_BITS)
        dst[(writeY + y) * dstStride + writeX + x] = clip(roundPow2(res, FILTER_BITS - ROUND0_BITS))
      }
    }
    return
  }
  if (subX === 0 && subY !== 0) {
    for (let y = 0; y < blockHeight; y++) {
      for (let x = 0; x < blockWidth; x++) {
        let sum = 0
        for (let k = 0; k < 8; k++) {
          sum += filterY[k]! * sample(refX + x, refY + y - 3 + k)
        }
        dst[(writeY + y) * dstStride + writeX + x] = clip(roundPow2(sum, FILTER_BITS))
      }
    }
    return
  }

  const imStride = blockWidth
  const im = new Int16Array((blockHeight + 7) * imStride)
  for (let y = 0; y < blockHeight + 7; y++) {
    for (let x = 0; x < blockWidth; x++) {
      let sum = 1 << (8 + FILTER_BITS - 1)
      for (let k = 0; k < 8; k++) {
        sum += filterX[k]! * sample(refX + x - 3 + k, refY + y - 3)
      }
      im[y * imStride + x] = roundPow2(sum, ROUND0_BITS)
    }
  }
  const offsetBits = 8 + 2 * FILTER_BITS - ROUND0_BITS
  for (let y = 0; y < blockHeight; y++) {
    for (let x = 0; x < blockWidth; x++) {
      let sum = 1 << offsetBits
      for (let k = 0; k < 8; k++) {
        sum += filterY[k]! * im[(y + k) * imStride + x]!
      }
      const res = roundPow2(sum, ROUND1_BITS) -
        ((1 << (offsetBits - ROUND1_BITS)) + (1 << (offsetBits - ROUND1_BITS - 1)))
      dst[(writeY + y) * dstStride + writeX + x] = clip(roundPow2(res, 0))
    }
  }
}

export interface Av1InterpTap {
  x: number
  y: number
  value: number
  weight: number
}

export interface Av1InterpRow {
  taps: Av1InterpTap[]
  weighted: number
  value: number
}

export interface Av1InterpTrace {
  refFrame: number
  filterX: number
  filterY: number
  phaseX: number
  phaseY: number
  /** Integer anchor of the selected sample in the reference. */
  anchorX: number
  anchorY: number
  kind: 'copy' | 'horizontal' | 'vertical' | '2d'
  /** 1D support (horizontal/vertical). */
  taps: Av1InterpTap[]
  /** 2D: the eight horizontal rows and their vertical combination. */
  rows: Av1InterpRow[]
  verticalTaps: { rowIndex: number; value: number; weight: number }[]
  result: number
}

/** Derive one luma prediction sample exactly as predictInterPlane does
 *  for its containing block. The block dimensions matter: libaom clamps
 *  the MV against the whole block's extent, so a 1×1 trace must use the
 *  same clamp before picking the sample's filter support. */
export function traceAv1InterSample(args: {
  ref: Uint8Array
  refWidth: number
  refHeight: number
  refFrame: number
  dstX: number
  dstY: number
  blockWidth: number
  blockHeight: number
  sampleX: number
  sampleY: number
  mv: Mv
  ssX: number
  ssY: number
  interpFilter: number
  interpFilterY: number
}): Av1InterpTrace {
  const {
    ref, refWidth, refHeight, refFrame, dstX, dstY, blockWidth, blockHeight,
    sampleX, sampleY, mv, ssX, ssY, interpFilter, interpFilterY,
  } = args
  const mvPlane = {
    row: mv.row * (1 << (1 - ssY)),
    col: mv.col * (1 << (1 - ssX)),
  }
  const spelLeft = (AOM_INTERP_EXTEND + blockWidth) << SUBPEL_BITS
  const spelRight = spelLeft - (1 << SUBPEL_BITS)
  const spelTop = (AOM_INTERP_EXTEND + blockHeight) << SUBPEL_BITS
  const spelBottom = spelTop - (1 << SUBPEL_BITS)
  const left = -dstX * 16 - spelLeft
  const right = (refWidth - dstX - blockWidth) * 16 + spelRight
  const top = -dstY * 16 - spelTop
  const bottom = (refHeight - dstY - blockHeight) * 16 + spelBottom
  const mvX = Math.max(left, Math.min(right, mvPlane.col))
  const mvY = Math.max(top, Math.min(bottom, mvPlane.row))
  const posX = ((dstX + sampleX) << SUBPEL_BITS) + mvX
  const posY = ((dstY + sampleY) << SUBPEL_BITS) + mvY
  const refX = posX >> SUBPEL_BITS
  const refY = posY >> SUBPEL_BITS
  const subX = posX & SUBPEL_MASK
  const subY = posY & SUBPEL_MASK
  const filterX = filterFor(interpFilter, blockWidth)[subX]!
  const filterY = filterFor(interpFilterY, blockHeight)[subY]!
  const sample = (x: number, y: number): number => {
    const cx = x < 0 ? 0 : x >= refWidth ? refWidth - 1 : x
    const cy = y < 0 ? 0 : y >= refHeight ? refHeight - 1 : y
    return ref[cy * refWidth + cx]!
  }
  const base = {
    refFrame,
    filterX: interpFilter,
    filterY: interpFilterY,
    phaseX: subX,
    phaseY: subY,
    anchorX: refX,
    anchorY: refY,
  }
  if (subX === 0 && subY === 0) {
    return {
      ...base,
      kind: 'copy',
      taps: [],
      rows: [],
      verticalTaps: [],
      result: sample(refX, refY),
    }
  }
  if (subY === 0) {
    const taps: Av1InterpTap[] = []
    let sum = 0
    for (let k = 0; k < 8; k++) {
      const x = refX - 3 + k
      const value = sample(x, refY)
      taps.push({ x, y: refY + sampleY, value, weight: filterX[k]! })
      sum += filterX[k]! * value
    }
    const res = roundPow2(sum, ROUND0_BITS)
    return {
      ...base,
      kind: 'horizontal',
      taps,
      rows: [],
      verticalTaps: [],
      result: clip(roundPow2(res, FILTER_BITS - ROUND0_BITS)),
    }
  }
  if (subX === 0) {
    const taps: Av1InterpTap[] = []
    let sum = 0
    for (let k = 0; k < 8; k++) {
      const y = refY - 3 + k
      const value = sample(refX, y)
      taps.push({ x: refX + sampleX, y, value, weight: filterY[k]! })
      sum += filterY[k]! * value
    }
    return {
      ...base,
      kind: 'vertical',
      taps,
      rows: [],
      verticalTaps: [],
      result: clip(roundPow2(sum, FILTER_BITS)),
    }
  }
  const rows: Av1InterpRow[] = []
  const im = new Int16Array(8)
  for (let y = 0; y < 8; y++) {
    const taps: Av1InterpTap[] = []
    let sum = 1 << (8 + FILTER_BITS - 1)
    for (let k = 0; k < 8; k++) {
      const x = refX - 3 + k
      const value = sample(x, refY - 3 + y)
      taps.push({ x, y: refY + sampleY - 3 + y, value, weight: filterX[k]! })
      sum += filterX[k]! * value
    }
    const value = roundPow2(sum, ROUND0_BITS)
    im[y] = value
    rows.push({ taps, weighted: sum, value })
  }
  const verticalTaps: { rowIndex: number; value: number; weight: number }[] = []
  let sum = 1 << (8 + 2 * FILTER_BITS - ROUND0_BITS)
  for (let k = 0; k < 8; k++) {
    verticalTaps.push({ rowIndex: k, value: im[k]!, weight: filterY[k]! })
    sum += filterY[k]! * im[k]!
  }
  const offsetBits = 8 + 2 * FILTER_BITS - ROUND0_BITS
  const result = clip(
    roundPow2(sum, ROUND1_BITS) -
      ((1 << (offsetBits - ROUND1_BITS)) + (1 << (offsetBits - ROUND1_BITS - 1))),
  )
  return {
    ...base,
    kind: '2d',
    taps: [],
    rows,
    verticalTaps,
    result,
  }
}
