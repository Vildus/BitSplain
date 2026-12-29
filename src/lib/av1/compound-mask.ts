/** AV1 compound-prediction masks (decoder chunk).
 *
 *  Wedge masks are regenerated from libaom's master-mask construction on
 *  first use and cached per (block size, wedge index, sign). Difference-
 *  weighted masks are derived from the two compound predictors of the luma
 *  plane, exactly like libaom's d16 mask builder; chroma reuses that luma
 *  mask with the plane subsampling.
 */
import {
  av1WedgeCodebookHgtw,
  av1WedgeCodebookHeqw,
  av1WedgeCodebookHltw,
  av1WedgeMasterObliqueEven,
  av1WedgeMasterObliqueOdd,
  av1WedgeMasterVertical,
  av1WedgeParams,
  av1WedgeSignFlip,
} from './compound-mask-tables'
import { av1BlockSizeHigh, av1BlockSizeWide } from './tables'

const MASK_MASTER_SIZE = 64
const WEDGE_HORIZONTAL = 0
const WEDGE_VERTICAL = 1
const WEDGE_OBLIQUE27 = 2
const WEDGE_OBLIQUE63 = 3
const WEDGE_OBLIQUE117 = 4
const WEDGE_OBLIQUE153 = 5
const WEDGE_DIRECTIONS = 6

let masterMasks: Uint8Array | null = null
const wedgeCache = new Map<number, Uint8Array>()

function shiftCopy(src: number[], dst: Uint8Array, offset: number, shift: number, width: number): void {
  if (shift >= 0) {
    for (let i = 0; i < width - shift; i++) dst[offset + shift + i] = src[i]!
    for (let i = 0; i < shift; i++) dst[offset + i] = src[0]!
  } else {
    const n = -shift
    for (let i = 0; i < width - n; i++) dst[offset + i] = src[n + i]!
    for (let i = 0; i < n; i++) dst[offset + width - n + i] = src[width - 1]!
  }
}

function buildMasterMasks(): Uint8Array {
  const size = MASK_MASTER_SIZE
  const stride = MASK_MASTER_SIZE
  const masks = new Uint8Array(2 * WEDGE_DIRECTIONS * size * size)
  const at = (neg: number, dir: number) => (neg * WEDGE_DIRECTIONS + dir) * size * size
  const obl63 = at(0, WEDGE_OBLIQUE63)
  let shift = size >> 2
  for (let i = 0; i < size; i += 2) {
    shiftCopy(av1WedgeMasterObliqueEven, masks, obl63 + i * stride, shift, size)
    shift -= 1
    shiftCopy(av1WedgeMasterObliqueOdd, masks, obl63 + (i + 1) * stride, shift, size)
    for (let k = 0; k < size; k++) {
      masks[at(0, WEDGE_VERTICAL) + i * stride + k] = av1WedgeMasterVertical[k]!
      masks[at(0, WEDGE_VERTICAL) + (i + 1) * stride + k] = av1WedgeMasterVertical[k]!
    }
  }
  for (let i = 0; i < size; i++) {
    for (let j = 0; j < size; j++) {
      const msk = masks[at(0, WEDGE_OBLIQUE63) + i * stride + j]!
      masks[at(0, WEDGE_OBLIQUE27) + j * stride + i] = msk
      masks[at(0, WEDGE_OBLIQUE117) + i * stride + size - 1 - j] = 64 - msk
      masks[at(0, WEDGE_OBLIQUE153) + (size - 1 - j) * stride + i] = 64 - msk
      masks[at(1, WEDGE_OBLIQUE63) + i * stride + j] = 64 - msk
      masks[at(1, WEDGE_OBLIQUE27) + j * stride + i] = 64 - msk
      masks[at(1, WEDGE_OBLIQUE117) + i * stride + size - 1 - j] = msk
      masks[at(1, WEDGE_OBLIQUE153) + (size - 1 - j) * stride + i] = msk
      const mskx = masks[at(0, WEDGE_VERTICAL) + i * stride + j]!
      masks[at(0, WEDGE_HORIZONTAL) + j * stride + i] = mskx
      masks[at(1, WEDGE_VERTICAL) + i * stride + j] = 64 - mskx
      masks[at(1, WEDGE_HORIZONTAL) + j * stride + i] = 64 - mskx
    }
  }
  return masks
}

function codebookFor(which: number): number[][] {
  if (which === 1) return av1WedgeCodebookHgtw
  if (which === 2) return av1WedgeCodebookHltw
  if (which === 3) return av1WedgeCodebookHeqw
  return []
}

/** The 0..64 luma wedge mask, sized to the luma block. */
export function av1WedgeMask(bsize: number, wedgeIndex: number, wedgeSign: number): Uint8Array {
  const key = (bsize << 6) | (wedgeIndex << 1) | (wedgeSign & 1)
  const cached = wedgeCache.get(key)
  if (cached) return cached
  const params = av1WedgeParams[bsize]
  if (!params || params[1] === 0 || wedgeIndex < 0 || wedgeIndex >= params[1]) {
    throw new Error(`AV1 invalid wedge index ${wedgeIndex} for block size ${bsize}`)
  }
  const codebook = codebookFor(params[2])
  const [direction, xOff, yOff] = codebook[wedgeIndex]!
  const bw = av1BlockSizeWide[bsize]!
  const bh = av1BlockSizeHigh[bsize]!
  const woff = (xOff! * bw) >> 3
  const hoff = (yOff! * bh) >> 3
  const which = (wedgeSign & 1) ^ av1WedgeSignFlip[bsize]![wedgeIndex]!
  const rowOff = (MASK_MASTER_SIZE >> 1) - hoff
  const colOff = (MASK_MASTER_SIZE >> 1) - woff
  if (!masterMasks) masterMasks = buildMasterMasks()
  const src = (which * WEDGE_DIRECTIONS + direction!) * MASK_MASTER_SIZE * MASK_MASTER_SIZE
  const out = new Uint8Array(bw * bh)
  for (let r = 0; r < bh; r++) {
    for (let c = 0; c < bw; c++) {
      out[r * bw + c] = masterMasks[src + (rowOff + r) * MASK_MASTER_SIZE + colOff + c]!
    }
  }
  wedgeCache.set(key, out)
  return out
}

/** Build libaom's d16 difference-weighted mask from the two pre-average
 *  compound predictors. The equal rounding offset in both predictors
 *  cancels in the difference, so the mask is independent of that bias. */
export function av1DiffWeightedMask(
  first: Int32Array,
  second: Int32Array,
  width: number,
  height: number,
  maskType: number,
): Uint8Array {
  const out = new Uint8Array(width * height)
  const inverse = maskType === 1
  for (let i = 0; i < width * height; i++) {
    const diff = roundPow2(Math.abs(first[i]! - second[i]!), 4)
    const m = clamp(38 + Math.floor(diff / 16), 0, 64)
    out[i] = inverse ? 64 - m : m
  }
  return out
}

/** Sample the luma mask for a plane, matching aom_lowbd_blend_a64_d16_mask's
 *  4:2:0/4:2:2/4:4:0 subsampling branches. */
export function av1MaskForPlane(
  lumaMask: Uint8Array,
  lumaWidth: number,
  lumaHeight: number,
  planeWidth: number,
  planeHeight: number,
  ssX: number,
  ssY: number,
): Uint8Array {
  void lumaHeight
  if (ssX === 0 && ssY === 0) return lumaMask
  const out = new Uint8Array(planeWidth * planeHeight)
  for (let y = 0; y < planeHeight; y++) {
    for (let x = 0; x < planeWidth; x++) {
      if (ssX === 1 && ssY === 1) {
        const sum = lumaMask[(2 * y) * lumaWidth + 2 * x]! +
          lumaMask[(2 * y + 1) * lumaWidth + 2 * x]! +
          lumaMask[(2 * y) * lumaWidth + 2 * x + 1]! +
          lumaMask[(2 * y + 1) * lumaWidth + 2 * x + 1]!
        out[y * planeWidth + x] = (sum + 2) >> 2
      } else if (ssX === 1) {
        out[y * planeWidth + x] = (lumaMask[y * lumaWidth + 2 * x]! +
          lumaMask[y * lumaWidth + 2 * x + 1]! + 1) >> 1
      } else if (ssY === 1) {
        out[y * planeWidth + x] = (lumaMask[(2 * y) * lumaWidth + x]! +
          lumaMask[(2 * y + 1) * lumaWidth + x]! + 1) >> 1
      } else {
        out[y * planeWidth + x] = lumaMask[y * lumaWidth + x]!
      }
    }
  }
  return out
}

function roundPow2(value: number, bits: number): number {
  return (value + (1 << (bits - 1))) >> bits
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v
}
