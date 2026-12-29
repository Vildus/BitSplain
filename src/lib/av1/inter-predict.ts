/** AV1 single-reference translational motion compensation (decoder
 *  chunk). Identity-scale references only: the reference picture is
 *  sampled through the selected 8-tap interpolation filter at the
 *  block's 1/8-pel motion vector, with edge-clamped border extension.
 *  Scaled references, warped motion, OBMC and compound prediction are
 *  named rejections at the frame/block level. */
import {
  av1BilinearFilters,
  av1SubPelFilters4,
  av1SubPelFilters4smooth,
  av1SubPelFilters8,
  av1SubPelFilters8sharp,
  av1SubPelFilters8smooth,
} from './tables'
import type { Mv } from './mv-refs'

const SUBPEL_BITS = 4
const SUBPEL_MASK = (1 << SUBPEL_BITS) - 1
const FILTER_BITS = 7
const ROUND0_BITS = 3
const ROUND1_BITS = 2 * FILTER_BITS - ROUND0_BITS
const AOM_INTERP_EXTEND = 4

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
): void {
  if (interpFilter < 0 || interpFilter > 3) {
    throw new Error(`AV1 interpolation filter ${interpFilter} is not supported (named rejection)`)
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
  const filterY = filterFor(interpFilter, blockHeight)[subY]!
  const sample = (x: number, y: number): number => {
    const cx = x < 0 ? 0 : x >= refWidth ? refWidth - 1 : x
    const cy = y < 0 ? 0 : y >= refHeight ? refHeight - 1 : y
    return ref[cy * refWidth + cx]!
  }

  if (subX === 0 && subY === 0) {
    for (let y = 0; y < blockHeight; y++) {
      for (let x = 0; x < blockWidth; x++) {
        dst[(dstY + y) * dstStride + dstX + x] = sample(refX + x, refY + y)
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
        dst[(dstY + y) * dstStride + dstX + x] = clip(roundPow2(res, FILTER_BITS - ROUND0_BITS))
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
        dst[(dstY + y) * dstStride + dstX + x] = clip(roundPow2(sum, FILTER_BITS))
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
      dst[(dstY + y) * dstStride + dstX + x] = clip(roundPow2(res, 0))
    }
  }
}
