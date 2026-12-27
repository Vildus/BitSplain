/** VP9 inter prediction (motion compensation): 1/8-pel MVs, the
 *  four interpolation filters (8-tap, smooth, sharp, bilinear), the
 *  sub-8×8 split-MV averaging, chroma MV derivation, UMV-border
 *  clamping and compound-reference averaging.
 *
 * The convolution is the reference's two-pass 8-tap (horizontal
 * intermediate clipped to 8 bits before the vertical pass), with
 * edge-clamped sampling for motion outside the visible frame.
 */
import type { Vp9UncompressedHeader } from './uncompressed-header'
import type { Vp9DecodedBlock } from './block-walk'
import type { Vp9DecoderState, Vp9Planes } from './state'
import { VP9_FILTER_KERNELS } from './tables'

const SUBPEL_BITS = 4

function clip8(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v
}
function round7(v: number): number {
  return (v + 64) >> 7
}
function avg2Rounded(a: number, b: number): number {
  return (a + b + 1) >> 1
}

function sampleClamped(
  plane: Uint8Array,
  stride: number,
  width: number,
  height: number,
  x: number,
  y: number,
): number {
  const cx = x < 0 ? 0 : x >= width ? width - 1 : x
  const cy = y < 0 ? 0 : y >= height ? height - 1 : y
  return plane[cy * stride + cx]!
}

function kernelFor(filter: number): readonly (readonly number[])[] {
  return VP9_FILTER_KERNELS[filter] ?? VP9_FILTER_KERNELS[0]
}

/** One reference's prediction for a w×h block at plane coords
 *  (destX,destY), source top-left (srcX,srcY), subpel phase
 *  (subX,subY) in 1/16 units. Returns clipped samples. */
function predictReference(
  ref: Uint8Array,
  refStride: number,
  refWidth: number,
  refHeight: number,
  srcX: number,
  srcY: number,
  w: number,
  h: number,
  subX: number,
  subY: number,
  filter: number,
): Uint8Array {
  const out = new Uint8Array(w * h)
  const kernel = kernelFor(filter)
  if (subX === 0 && subY === 0) {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) out[y * w + x] = sampleClamped(ref, refStride, refWidth, refHeight, srcX + x, srcY + y)
    }
    return out
  }
  if (subY === 0) {
    const k = kernel[subX]!
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sum = 0
        for (let t = 0; t < 8; t++) {
          sum += sampleClamped(ref, refStride, refWidth, refHeight, srcX + x + t - 3, srcY + y) * k[t]!
        }
        out[y * w + x] = clip8(round7(sum))
      }
    }
    return out
  }
  if (subX === 0) {
    const k = kernel[subY]!
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sum = 0
        for (let t = 0; t < 8; t++) {
          sum += sampleClamped(ref, refStride, refWidth, refHeight, srcX + x, srcY + y + t - 3) * k[t]!
        }
        out[y * w + x] = clip8(round7(sum))
      }
    }
    return out
  }
  const kx = kernel[subX]!
  const ky = kernel[subY]!
  const intermediate = new Int16Array(8)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      for (let t = 0; t < 8; t++) {
        let hsum = 0
        for (let u = 0; u < 8; u++) {
          hsum += sampleClamped(ref, refStride, refWidth, refHeight, srcX + x + u - 3, srcY + y + t - 3) * kx[u]!
        }
        intermediate[t] = clip8(round7(hsum))
      }
      let vsum = 0
      for (let t = 0; t < 8; t++) vsum += intermediate[t]! * ky[t]!
      out[y * w + x] = clip8(round7(vsum))
    }
  }
  return out
}


interface ScaleFactors {
  xScaleFp: number
  yScaleFp: number
  xStepQ4: number
  yStepQ4: number
  scaled: boolean
}

function scaleValue(value: number, scaleFp: number): number {
  return Math.floor((value * scaleFp) / 16384)
}

function scaleFactorsFor(refWidth: number, refHeight: number, width: number, height: number): ScaleFactors {
  // libvpx's valid_ref_frame_size: the reference may be at most 2×
  // larger and at most 16× smaller in each dimension.
  if (
    2 * width < refWidth || 2 * height < refHeight ||
    width > 16 * refWidth || height > 16 * refHeight
  ) {
    throw new Error(`VP9 reference ${refWidth}×${refHeight} cannot scale to ${width}×${height}`)
  }
  const xScaleFp = Math.floor((refWidth * 16384) / width)
  const yScaleFp = Math.floor((refHeight * 16384) / height)
  return {
    xScaleFp,
    yScaleFp,
    xStepQ4: scaleValue(16, xScaleFp),
    yStepQ4: scaleValue(16, yScaleFp),
    scaled: xScaleFp !== 16384 || yScaleFp !== 16384,
  }
}

/** Scaled reference prediction: the same separable 8-tap convolution
 *  with the reference-frame step (x_step_q4/y_step_q4), including the
 *  clipped 8-bit horizontal intermediate of the 2D path. */
function predictReferenceScaled(
  ref: Uint8Array,
  refStride: number,
  refWidth: number,
  refHeight: number,
  x0Q16: number,
  y0Q16: number,
  xs: number,
  ys: number,
  w: number,
  h: number,
  filter: number,
): Uint8Array {
  const out = new Uint8Array(w * h)
  const kernel = kernelFor(filter)
  const subX = x0Q16 & 15
  const subY = y0Q16 & 15
  const horizontalOnly = ys === 16 && subY === 0
  const verticalOnly = xs === 16 && subX === 0
  for (let y = 0; y < h; y++) {
    const yQ16 = y0Q16 + y * ys
    const baseY = Math.floor(yQ16 / 16)
    const ky = kernel[yQ16 & 15]!
    for (let x = 0; x < w; x++) {
      const xQ16 = x0Q16 + x * xs
      const baseX = Math.floor(xQ16 / 16)
      const kx = kernel[xQ16 & 15]!
      if (horizontalOnly) {
        let sum = 0
        for (let t = 0; t < 8; t++) {
          sum += sampleClamped(ref, refStride, refWidth, refHeight, baseX + t - 3, baseY) * kx[t]!
        }
        out[y * w + x] = clip8(round7(sum))
      } else if (verticalOnly) {
        let sum = 0
        for (let t = 0; t < 8; t++) {
          sum += sampleClamped(ref, refStride, refWidth, refHeight, baseX, baseY + t - 3) * ky[t]!
        }
        out[y * w + x] = clip8(round7(sum))
      } else {
        const intermediate = new Int16Array(8)
        for (let t = 0; t < 8; t++) {
          let hsum = 0
          for (let u = 0; u < 8; u++) {
            hsum += sampleClamped(ref, refStride, refWidth, refHeight, baseX + u - 3, baseY + t - 3) * kx[u]!
          }
          intermediate[t] = clip8(round7(hsum))
        }
        let vsum = 0
        for (let t = 0; t < 8; t++) vsum += intermediate[t]! * ky[t]!
        out[y * w + x] = clip8(round7(vsum))
      }
    }
  }
  return out
}

function roundDiv4(value: number): number {
  return Math.trunc((value + (value < 0 ? -2 : 2)) / 4)
}

function averageSplitMv(mvs: { row: number; col: number }[]): { row: number; col: number } {
  let row = 0
  let col = 0
  for (const mv of mvs) {
    row += mv.row
    col += mv.col
  }
  return { row: roundDiv4(row), col: roundDiv4(col) }
}

/** libvpx's clamp_mv_to_umv_border_sb, returning a Q4 (1/16-plane-pixel)
 *  vector clamped to the allowed UMV border. */
function clampMvToUmv(
  mv: { row: number; col: number },
  bw: number,
  bh: number,
  ssX: number,
  ssY: number,
  miRows: number,
  miCols: number,
  miRow: number,
  miCol: number,
  blockBw: number,
  blockBh: number,
): { row: number; col: number } {
  const scaleX = 1 << (1 - ssX)
  const scaleY = 1 << (1 - ssY)
  const spelLeft = (4 + bw) << 4
  const spelRight = spelLeft - 16
  const spelTop = (4 + bh) << 4
  const spelBottom = spelTop - 16
  const mbLeft = -miCol * 64
  const mbRight = (miCols - blockBw - miCol) * 64
  const mbTop = -miRow * 64
  const mbBottom = (miRows - blockBh - miRow) * 64
  const row = mv.row * scaleY
  const col = mv.col * scaleX
  return {
    row: Math.max(mbTop * scaleY - spelTop, Math.min(mbBottom * scaleY + spelBottom, row)),
    col: Math.max(mbLeft * scaleX - spelLeft, Math.min(mbRight * scaleX + spelRight, col)),
  }
}

export function predictInterBlock(
  planes: Vp9Planes,
  block: Vp9DecodedBlock,
  header: Vp9UncompressedHeader,
  state: Vp9DecoderState,
): void {
  const refFrames = [block.refFrame, block.refFrame2 ?? -1]
  const isCompound = refFrames[1]! > 0
  const refCount = isCompound ? 2 : 1
  const miRows = (header.height + 7) >> 3
  const miCols = (header.width + 7) >> 3
  for (let plane = 0; plane < 3; plane++) {
    const ssX = plane > 0 ? 1 : 0
    const ssY = plane > 0 ? 1 : 0
    const planeWidth = plane === 0 ? planes.width : (planes.width + 1) >> 1
    const planeHeight = plane === 0 ? planes.height : (planes.height + 1) >> 1
    const planeData = plane === 0 ? planes.y : plane === 1 ? planes.u : planes.v
    const num4x4w = (block.bw << 1) >> ssX
    const num4x4h = (block.bh << 1) >> ssY
    const blockX = (block.miCol * 8) >> ssX
    const blockY = (block.miRow * 8) >> ssY
    for (let by = 0; by < num4x4h; by++) {
      for (let bx = 0; bx < num4x4w; bx++) {
        const destX = blockX + bx * 4
        const destY = blockY + by * 4
        if (destX >= planeWidth || destY >= planeHeight) continue
        const w = Math.min(4, planeWidth - destX)
        const h = Math.min(4, planeHeight - destY)
        const predictions: Uint8Array[] = []
        for (let r = 0; r < refCount; r++) {
          const refFrame = refFrames[r]!
          let mv: { row: number; col: number }
          if (block.bsize < 3) {
            if (plane === 0) {
              mv = (r === 0 ? block.bmiMvs : block.bmiMvs2)[by * num4x4w + bx] ?? { row: 0, col: 0 }
            } else {
              mv = averageSplitMv(r === 0 ? block.bmiMvs : block.bmiMvs2)
            }
          } else {
            mv = r === 0 ? block.mv : (block.mv2 ?? { row: 0, col: 0 })
          }
          const q4 = clampMvToUmv(
            mv,
            num4x4w * 4,
            num4x4h * 4,
            ssX,
            ssY,
            miRows,
            miCols,
            block.miRow,
            block.miCol,
            block.bw,
            block.bh,
          )
          const slot = state.refs[header.refIndices[refFrame - 1]!]!
          if (!slot) throw new Error(`VP9 inter block references empty slot ${header.refIndices[refFrame - 1]}`)
          const refPlane = plane === 0 ? slot.planes.y : plane === 1 ? slot.planes.u : slot.planes.v
          const refStride = plane === 0 ? slot.planes.width : (slot.planes.width + 1) >> 1
          const refPlaneWidth = plane === 0 ? slot.width : (slot.width + 1) >> 1
          const refPlaneHeight = plane === 0 ? slot.height : (slot.height + 1) >> 1
          const sf = scaleFactorsFor(slot.width, slot.height, header.width, header.height)
          if (!sf.scaled) {
            const srcX = destX + (q4.col >> SUBPEL_BITS)
            const srcY = destY + (q4.row >> SUBPEL_BITS)
            predictions.push(predictReference(
              refPlane,
              refStride,
              refPlaneWidth,
              refPlaneHeight,
              srcX,
              srcY,
              w,
              h,
              q4.col & 15,
              q4.row & 15,
              block.interpolationFilter,
            ))
          } else {
            // libvpx's scaled path starts the reference pointer at the
            // containing block's scaled origin, then adds the scaled MV
            // plus the Q4 phase of the *luma* block coordinate (this
            // odd-looking detail is vp9_scale_mv's x/y argument). The
            // base and the phase share the Q4 fraction, so the pointer
            // integer part is the high bits of the scaled plane
            // coordinate and the low bits come from the luma coordinate.
            const baseCoordX = ((block.miCol * 8) >> ssX) + bx * 4
            const baseCoordY = ((block.miRow * 8) >> ssY) + by * 4
            const mvCoordX = block.miCol * 8 + bx * 4
            const mvCoordY = block.miRow * 8 + by * 4
            const baseQ16X = scaleValue(baseCoordX << 4, sf.xScaleFp)
            const baseQ16Y = scaleValue(baseCoordY << 4, sf.yScaleFp)
            const mvPhaseX = scaleValue(mvCoordX << 4, sf.xScaleFp) & 15
            const mvPhaseY = scaleValue(mvCoordY << 4, sf.yScaleFp) & 15
            const scaledMvCol = scaleValue(q4.col, sf.xScaleFp)
            const scaledMvRow = scaleValue(q4.row, sf.yScaleFp)
            const x0Q16 = baseQ16X - (baseQ16X & 15) + mvPhaseX + scaledMvCol
            const y0Q16 = baseQ16Y - (baseQ16Y & 15) + mvPhaseY + scaledMvRow
            predictions.push(predictReferenceScaled(
              refPlane,
              refStride,
              refPlaneWidth,
              refPlaneHeight,
              x0Q16,
              y0Q16,
              sf.xStepQ4,
              sf.yStepQ4,
              w,
              h,
              block.interpolationFilter,
            ))
          }
        }
        for (let y = 0; y < h; y++) {
          for (let x = 0; x < w; x++) {
            const at = (destY + y) * planeWidth + destX + x
            if (predictions.length === 1) {
              planeData[at] = predictions[0]![y * w + x]!
            } else {
              planeData[at] = avg2Rounded(predictions[0]![y * w + x]!, predictions[1]![y * w + x]!)
            }
          }
        }
      }
    }
  }
}

// ------------------------------------------------------------------
// Interpolation trace (the Motion tab's derivation view). It mirrors
// the exact sample math above for ONE output luma sample, exposing
// the taps, weights and intermediate rounding so the UI can show the
// calculation instead of only naming the filter.
// ------------------------------------------------------------------

export interface Vp9Tap {
  x: number
  y: number
  value: number
  weight: number
}

export interface Vp9TapRow {
  taps: Vp9Tap[]
  weighted: number
  value: number
}

export interface Vp9ReferenceInterpolation {
  refFrame: number
  filter: number
  kind: 'copy' | 'horizontal' | 'vertical' | '2d'
  /** Integer source coordinate of the top-left tap anchor. */
  refX: number
  refY: number
  phaseX: number
  phaseY: number
  /** copy: one tap; horizontal/vertical: the 1-D taps. */
  taps: Vp9Tap[]
  /** 2-D: the eight horizontal rows (8 taps each). */
  rows: Vp9TapRow[]
  /** 2-D: the vertical pass over the clipped intermediates. */
  vertical?: { taps: Vp9Tap[]; weighted: number }
  result: number
}

export interface Vp9InterpolationTrace {
  references: Vp9ReferenceInterpolation[]
  result: number
}

function traceReferenceSample(
  refPlane: Uint8Array,
  refStride: number,
  refWidth: number,
  refHeight: number,
  refFrame: number,
  filter: number,
  srcX: number,
  srcY: number,
  phaseX: number,
  phaseY: number,
): Vp9ReferenceInterpolation {
  const kernel = kernelFor(filter)
  if (phaseX === 0 && phaseY === 0) {
    const value = sampleClamped(refPlane, refStride, refWidth, refHeight, srcX, srcY)
    return {
      refFrame,
      filter,
      kind: 'copy',
      refX: srcX,
      refY: srcY,
      phaseX,
      phaseY,
      taps: [{ x: srcX, y: srcY, value, weight: 1 }],
      rows: [],
      result: value,
    }
  }
  if (phaseY === 0) {
    const k = kernel[phaseX]!
    const taps: Vp9Tap[] = []
    let sum = 0
    for (let t = 0; t < 8; t++) {
      const x = srcX + t - 3
      const value = sampleClamped(refPlane, refStride, refWidth, refHeight, x, srcY)
      taps.push({ x, y: srcY, value, weight: k[t]! })
      sum += value * k[t]!
    }
    const result = clip8(round7(sum))
    return {
      refFrame, filter, kind: 'horizontal', refX: srcX, refY: srcY,
      phaseX, phaseY, taps, rows: [], result,
    }
  }
  if (phaseX === 0) {
    const k = kernel[phaseY]!
    const taps: Vp9Tap[] = []
    let sum = 0
    for (let t = 0; t < 8; t++) {
      const y = srcY + t - 3
      const value = sampleClamped(refPlane, refStride, refWidth, refHeight, srcX, y)
      taps.push({ x: srcX, y, value, weight: k[t]! })
      sum += value * k[t]!
    }
    const result = clip8(round7(sum))
    return {
      refFrame, filter, kind: 'vertical', refX: srcX, refY: srcY,
      phaseX, phaseY, taps, rows: [], result,
    }
  }
  const kx = kernel[phaseX]!
  const ky = kernel[phaseY]!
  const rows: Vp9TapRow[] = []
  const intermediate: number[] = []
  for (let t = 0; t < 8; t++) {
    const taps: Vp9Tap[] = []
    let hsum = 0
    for (let u = 0; u < 8; u++) {
      const x = srcX + u - 3
      const y = srcY + t - 3
      const value = sampleClamped(refPlane, refStride, refWidth, refHeight, x, y)
      taps.push({ x, y, value, weight: kx[u]! })
      hsum += value * kx[u]!
    }
    const value = clip8(round7(hsum))
    intermediate.push(value)
    rows.push({ taps, weighted: hsum, value })
  }
  const verticalTaps: Vp9Tap[] = []
  let vsum = 0
  for (let t = 0; t < 8; t++) {
    const value = intermediate[t]!
    verticalTaps.push({ x: srcX, y: srcY + t - 3, value, weight: ky[t]! })
    vsum += value * ky[t]!
  }
  return {
    refFrame,
    filter,
    kind: '2d',
    refX: srcX,
    refY: srcY,
    phaseX,
    phaseY,
    taps: [],
    rows,
    vertical: { taps: verticalTaps, weighted: vsum },
    result: clip8(round7(vsum)),
  }
}

function traceScaledReferenceSample(
  refPlane: Uint8Array,
  refStride: number,
  refWidth: number,
  refHeight: number,
  refFrame: number,
  filter: number,
  x0Q16: number,
  y0Q16: number,
  xStepQ4: number,
  yStepQ4: number,
): Vp9ReferenceInterpolation {
  const kernel = kernelFor(filter)
  const subX = x0Q16 & 15
  const subY = y0Q16 & 15
  const horizontalOnly = yStepQ4 === 16 && subY === 0
  const verticalOnly = xStepQ4 === 16 && subX === 0
  const baseX = Math.floor(x0Q16 / 16)
  const baseY = Math.floor(y0Q16 / 16)
  if (horizontalOnly && verticalOnly) {
    const value = sampleClamped(refPlane, refStride, refWidth, refHeight, baseX, baseY)
    return {
      refFrame, filter, kind: 'copy', refX: baseX, refY: baseY,
      phaseX: subX, phaseY: subY,
      taps: [{ x: baseX, y: baseY, value, weight: 1 }], rows: [], result: value,
    }
  }
  if (horizontalOnly) {
    const k = kernel[subX]!
    const taps: Vp9Tap[] = []
    let sum = 0
    for (let t = 0; t < 8; t++) {
      const x = baseX + t - 3
      const value = sampleClamped(refPlane, refStride, refWidth, refHeight, x, baseY)
      taps.push({ x, y: baseY, value, weight: k[t]! })
      sum += value * k[t]!
    }
    return {
      refFrame, filter, kind: 'horizontal', refX: baseX, refY: baseY,
      phaseX: subX, phaseY: subY, taps, rows: [], result: clip8(round7(sum)),
    }
  }
  if (verticalOnly) {
    const k = kernel[subY]!
    const taps: Vp9Tap[] = []
    let sum = 0
    for (let t = 0; t < 8; t++) {
      const y = baseY + t - 3
      const value = sampleClamped(refPlane, refStride, refWidth, refHeight, baseX, y)
      taps.push({ x: baseX, y, value, weight: k[t]! })
      sum += value * k[t]!
    }
    return {
      refFrame, filter, kind: 'vertical', refX: baseX, refY: baseY,
      phaseX: subX, phaseY: subY, taps, rows: [], result: clip8(round7(sum)),
    }
  }
  const kx = kernel[subX]!
  const ky = kernel[subY]!
  const rows: Vp9TapRow[] = []
  const intermediate: number[] = []
  for (let t = 0; t < 8; t++) {
    const taps: Vp9Tap[] = []
    let hsum = 0
    for (let u = 0; u < 8; u++) {
      const x = baseX + u - 3
      const y = baseY + t - 3
      const value = sampleClamped(refPlane, refStride, refWidth, refHeight, x, y)
      taps.push({ x, y, value, weight: kx[u]! })
      hsum += value * kx[u]!
    }
    const value = clip8(round7(hsum))
    intermediate.push(value)
    rows.push({ taps, weighted: hsum, value })
  }
  const verticalTaps: Vp9Tap[] = []
  let vsum = 0
  for (let t = 0; t < 8; t++) {
    const value = intermediate[t]!
    verticalTaps.push({ x: baseX, y: baseY + t - 3, value, weight: ky[t]! })
    vsum += value * ky[t]!
  }
  return {
    refFrame,
    filter,
    kind: '2d',
    refX: baseX,
    refY: baseY,
    phaseX: subX,
    phaseY: subY,
    taps: [],
    rows,
    vertical: { taps: verticalTaps, weighted: vsum },
    result: clip8(round7(vsum)),
  }
}

/** Trace the top-left luma sample of a block (or of one 4×4
 *  sub-block for sub-8×8 blocks) through the exact inter-prediction
 *  math the reconstructor uses. Returns null for intra blocks. */
export function traceVp9InterLumaSample(
  block: Vp9DecodedBlock,
  header: Vp9UncompressedHeader,
  state: Vp9DecoderState,
  subBlock = 0,
): Vp9InterpolationTrace | null {
  if (!block.isInter) return null
  const miRows = (header.height + 7) >> 3
  const miCols = (header.width + 7) >> 3
  const num4x4w = block.bw << 1
  const num4x4h = block.bh << 1
  const bx = block.bsize < 3 ? subBlock & 1 : 0
  const by = block.bsize < 3 ? (subBlock >> 1) & 1 : 0
  const destX = block.miCol * 8 + bx * 4
  const destY = block.miRow * 8 + by * 4
  const refFrames = [block.refFrame, block.refFrame2 ?? -1]
  const isCompound = refFrames[1]! > 0
  const refCount = isCompound ? 2 : 1
  const references: Vp9ReferenceInterpolation[] = []
  for (let r = 0; r < refCount; r++) {
    const refFrame = refFrames[r]!
    const mv = block.bsize < 3
      ? ((r === 0 ? block.bmiMvs : block.bmiMvs2)[by * num4x4w + bx] ?? { row: 0, col: 0 })
      : (r === 0 ? block.mv : (block.mv2 ?? { row: 0, col: 0 }))
    const q4 = clampMvToUmv(
      mv,
      num4x4w * 4,
      num4x4h * 4,
      0,
      0,
      miRows,
      miCols,
      block.miRow,
      block.miCol,
      block.bw,
      block.bh,
    )
    const slot = state.refs[header.refIndices[refFrame - 1]!]
    if (!slot) return null
    const refPlane = slot.planes.y
    const refStride = slot.planes.width
    const refPlaneWidth = slot.width
    const refPlaneHeight = slot.height
    const sf = scaleFactorsFor(slot.width, slot.height, header.width, header.height)
    if (!sf.scaled) {
      const srcX = destX + (q4.col >> SUBPEL_BITS)
      const srcY = destY + (q4.row >> SUBPEL_BITS)
      references.push(traceReferenceSample(
        refPlane, refStride, refPlaneWidth, refPlaneHeight, refFrame,
        block.interpolationFilter, srcX, srcY, q4.col & 15, q4.row & 15,
      ))
    } else {
      const baseCoordX = destX
      const baseCoordY = destY
      const mvCoordX = block.miCol * 8 + bx * 4
      const mvCoordY = block.miRow * 8 + by * 4
      const baseQ16X = scaleValue(baseCoordX << 4, sf.xScaleFp)
      const baseQ16Y = scaleValue(baseCoordY << 4, sf.yScaleFp)
      const mvPhaseX = scaleValue(mvCoordX << 4, sf.xScaleFp) & 15
      const mvPhaseY = scaleValue(mvCoordY << 4, sf.yScaleFp) & 15
      const scaledMvCol = scaleValue(q4.col, sf.xScaleFp)
      const scaledMvRow = scaleValue(q4.row, sf.yScaleFp)
      const x0Q16 = baseQ16X - (baseQ16X & 15) + mvPhaseX + scaledMvCol
      const y0Q16 = baseQ16Y - (baseQ16Y & 15) + mvPhaseY + scaledMvRow
      references.push(traceScaledReferenceSample(
        refPlane, refStride, refPlaneWidth, refPlaneHeight, refFrame,
        block.interpolationFilter, x0Q16, y0Q16, sf.xStepQ4, sf.yStepQ4,
      ))
    }
  }
  const result = references.length === 1
    ? references[0]!.result
    : avg2Rounded(references[0]!.result, references[1]!.result)
  return { references, result }
}
