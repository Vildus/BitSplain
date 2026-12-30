/** AV1 super-resolution and reference scaling (decoder chunk).
 *
 * The normative superres filter is horizontal only: the coded width is
 * upscaled to the frame's original width with an 8-tap, 64-phase filter
 * while the height is unchanged. Reference pictures are stored at that
 * upscaled size, and inter prediction scales their sample coordinates
 * through the Q14 reference scale factors (libaom scale.c). */
import { av1ResizeFilterNormative } from './tables'
import type { Av1TileInfo } from './frame-header'

const SCALE_NUMERATOR = 8
const REF_SCALE_SHIFT = 14
const REF_NO_SCALE = 1 << REF_SCALE_SHIFT
const SCALE_SUBPEL_BITS = 10
const SCALE_EXTRA_BITS = 6
const RS_SCALE_SUBPEL_BITS = 14
const RS_SCALE_SUBPEL_MASK = (1 << RS_SCALE_SUBPEL_BITS) - 1
const RS_SCALE_EXTRA_BITS = 8
const UPSCALE_NORMATIVE_TAPS = 8
const FILTER_BITS = 7
const MI_SIZE_LOG2 = 2

export interface Av1ScaleFactors {
  xScaleFp: number
  yScaleFp: number
  xStepQ4: number
  yStepQ4: number
  scaled: boolean
}

function fixedPointScale(otherSize: number, thisSize: number): number {
  return Math.floor(((otherSize << REF_SCALE_SHIFT) + Math.floor(thisSize / 2)) / thisSize)
}

function coarseStep(scaleFp: number): number {
  return Math.floor((scaleFp + (1 << (REF_SCALE_SHIFT - SCALE_SUBPEL_BITS - 1))) /
    (1 << (REF_SCALE_SHIFT - SCALE_SUBPEL_BITS)))
}

function validRefSize(otherW: number, otherH: number, thisW: number, thisH: number): boolean {
  return 2 * thisW >= otherW && 2 * thisH >= otherH &&
    thisW <= 16 * otherW && thisH <= 16 * otherH
}

/** libaom's av1_setup_scale_factors_for_frame. `other` is the reference
 *  (upscaled) size, `this` is the current coded frame size. */
export function av1ScaleFactorsFor(otherW: number, otherH: number, thisW: number, thisH: number): Av1ScaleFactors {
  if (!validRefSize(otherW, otherH, thisW, thisH)) {
    throw new Error(`AV1 reference size ${otherW}x${otherH} is not scalable to ${thisW}x${thisH} (named rejection)`)
  }
  const xScaleFp = fixedPointScale(otherW, thisW)
  const yScaleFp = fixedPointScale(otherH, thisH)
  return {
    xScaleFp,
    yScaleFp,
    xStepQ4: coarseStep(xScaleFp),
    yStepQ4: coarseStep(yScaleFp),
    scaled: xScaleFp !== REF_NO_SCALE || yScaleFp !== REF_NO_SCALE,
  }
}

function roundSigned(value: number, bits: number): number {
  const add = 1 << (bits - 1)
  return value < 0 ? -Math.floor((-value + add) / (1 << bits)) : Math.floor((value + add) / (1 << bits))
}

/** av1_scaled_x/y: Q4 source coordinate -> Q10 destination coordinate. */
export function av1ScaledCoord(valueQ4: number, scaleFp: number): number {
  const off = (scaleFp - REF_NO_SCALE) * (1 << (4 - 1))
  return roundSigned(valueQ4 * scaleFp + off, REF_SCALE_SHIFT - SCALE_EXTRA_BITS)
}

function upscaleXStep(inLength: number, outLength: number): number {
  return Math.floor(((inLength << RS_SCALE_SUBPEL_BITS) + Math.floor(outLength / 2)) / outLength)
}

function upscaleX0(inLength: number, outLength: number, step: number): number {
  const err = outLength * step - (inLength << RS_SCALE_SUBPEL_BITS)
  const x0 = Math.floor(
    (-((outLength - inLength) << (RS_SCALE_SUBPEL_BITS - 1)) + Math.floor(outLength / 2)) /
      outLength,
  ) + (1 << (RS_SCALE_EXTRA_BITS - 1)) - Math.floor(err / 2)
  return ((x0 % (1 << RS_SCALE_SUBPEL_BITS)) + (1 << RS_SCALE_SUBPEL_BITS)) & RS_SCALE_SUBPEL_MASK
}

function clip(value: number): number {
  return value < 0 ? 0 : value > 255 ? 255 : value
}

/** One plane of av1_upscale_normative_rows. `src` is the tight coded
 *  plane; the returned plane is tight at `upscaledWidth`. */
export function av1SuperresUpscalePlane(
  src: Uint8Array,
  srcStride: number,
  downW: number,
  downH: number,
  upW: number,
  tileInfo: Av1TileInfo,
  ssX: number,
  denominator: number,
  alignedW: number,
): Uint8Array {
  if (denominator === SCALE_NUMERATOR) {
    const out = new Uint8Array(upW * downH)
    for (let y = 0; y < downH; y++) {
      out.set(src.subarray(y * srcStride, y * srcStride + upW), y * upW)
    }
    return out
  }
  const out = new Uint8Array(upW * downH)
  const step = upscaleXStep(downW, upW)
  let x0Qn = upscaleX0(downW, upW, step)
  for (let tileCol = 0; tileCol < tileInfo.tileCols; tileCol++) {
    const downX0 = tileInfo.miColStarts[tileCol]! << (MI_SIZE_LOG2 - ssX)
    const downX1 = tileInfo.miColStarts[tileCol + 1]! << (MI_SIZE_LOG2 - ssX)
    const srcWidth = downX1 - downX0
    const upX0 = Math.floor((downX0 * denominator) / SCALE_NUMERATOR)
    const upX1 = tileCol === tileInfo.tileCols - 1
      ? upW
      : Math.floor((downX1 * denominator) / SCALE_NUMERATOR)
    const dstWidth = upX1 - upX0
    const minX = Math.min(tileCol === 0 ? downX0 : 0, srcStride - 1)
    const maxX = Math.min(
      tileCol === tileInfo.tileCols - 1 ? downX1 - 1 : alignedW - 1,
      srcStride - 1,
    )
    for (let y = 0; y < downH; y++) {
      let xQn = x0Qn
      for (let x = 0; x < dstWidth; x++, xQn += step) {
        const srcInt = Math.floor(xQn / (1 << RS_SCALE_SUBPEL_BITS))
        const phase = ((xQn % (1 << RS_SCALE_SUBPEL_BITS)) + (1 << RS_SCALE_SUBPEL_BITS)) &
          RS_SCALE_SUBPEL_MASK
        const filter = av1ResizeFilterNormative[phase >> RS_SCALE_EXTRA_BITS]!
        let sum = 0
        for (let k = 0; k < UPSCALE_NORMATIVE_TAPS; k++) {
          let sx = downX0 + srcInt - UPSCALE_NORMATIVE_TAPS / 2 + k
          if (sx < minX) sx = minX
          else if (sx > maxX) sx = maxX
          sum += src[y * srcStride + sx]! * filter[k]!
        }
        out[y * upW + upX0 + x] = clip((sum + (1 << (FILTER_BITS - 1))) >> FILTER_BITS)
      }
    }
    x0Qn += dstWidth * step - (srcWidth << RS_SCALE_SUBPEL_BITS)
  }
  return out
}

/** Upscale all three planes with their per-plane tile/subsampling geometry. */
export function av1SuperresUpscaleFrame(
  planes: { y: Uint8Array; u: Uint8Array; v: Uint8Array },
  frameWidth: number,
  frameHeight: number,
  upscaledWidth: number,
  tileInfo: Av1TileInfo,
  denominator: number,
  subsamplingX: number,
  subsamplingY: number,
): { y: Uint8Array; u: Uint8Array; v: Uint8Array; width: number; height: number } {
  const chromaW = (frameWidth + (1 << subsamplingX) - 1) >> subsamplingX
  const chromaH = (frameHeight + (1 << subsamplingY) - 1) >> subsamplingY
  const upChromaW = (upscaledWidth + (1 << subsamplingX) - 1) >> subsamplingX
  const alignedY = tileInfo.miColStarts[tileInfo.tileCols]! * 4
  const alignedUv = tileInfo.miColStarts[tileInfo.tileCols]! * (4 >> subsamplingX)
  return {
    y: av1SuperresUpscalePlane(planes.y, alignedY, frameWidth, frameHeight, upscaledWidth, tileInfo, 0, denominator, alignedY),
    u: av1SuperresUpscalePlane(planes.u, alignedUv, chromaW, chromaH, upChromaW, tileInfo, subsamplingX, denominator, alignedUv),
    v: av1SuperresUpscalePlane(planes.v, alignedUv, chromaW, chromaH, upChromaW, tileInfo, subsamplingX, denominator, alignedUv),
    width: upscaledWidth,
    height: frameHeight,
  }
}

/** UI-stage variant: the stage planes are tightly cropped visible
 *  pictures (no MI-aligned reconstruction padding), so use a single
 *  synthetic tile whose right edge clamps to the visible plane. The
 *  final reference picture uses av1SuperresUpscaleFrame with the real
 *  aligned reconstruction surface. */
export function av1SuperresUpscaleFrameVisible(
  planes: { y: Uint8Array; u: Uint8Array; v: Uint8Array },
  frameWidth: number,
  frameHeight: number,
  upscaledWidth: number,
  denominator: number,
  subsamplingX: number,
  subsamplingY: number,
): { y: Uint8Array; u: Uint8Array; v: Uint8Array; width: number; height: number } {
  if (denominator === SCALE_NUMERATOR) return { ...planes, width: frameWidth, height: frameHeight }
  const chromaW = (frameWidth + (1 << subsamplingX) - 1) >> subsamplingX
  const chromaH = (frameHeight + (1 << subsamplingY) - 1) >> subsamplingY
  const upChromaW = (upscaledWidth + (1 << subsamplingX) - 1) >> subsamplingX
  const synthetic: Av1TileInfo = {
    tileCols: 1,
    tileRows: 1,
    tileColsLog2: 0,
    tileRowsLog2: 0,
    miColStarts: [0, (frameWidth + 7) >> 3],
    miRowStarts: [0, (frameHeight + 7) >> 3],
    contextUpdateTileId: 0,
    tileSizeBytes: 4,
  }
  return {
    y: av1SuperresUpscalePlane(
      planes.y, frameWidth, frameWidth, frameHeight, upscaledWidth,
      synthetic, 0, denominator, frameWidth,
    ),
    u: av1SuperresUpscalePlane(
      planes.u, chromaW, chromaW, chromaH, upChromaW,
      synthetic, subsamplingX, denominator, chromaW,
    ),
    v: av1SuperresUpscalePlane(
      planes.v, chromaW, chromaW, chromaH, upChromaW,
      synthetic, subsamplingX, denominator, chromaW,
    ),
    width: upscaledWidth,
    height: frameHeight,
  }
}
