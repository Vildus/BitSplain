/** VP9 reconstruction: prediction + inverse transform + residual
 *  add, in the same block/TU order the syntax walk used. The output
 *  is tight-packed YUV 4:2:0 planes; the loop filter (when enabled)
 *  runs as a separate pass once the picture is complete.
 */
import type { Vp9UncompressedHeader } from './uncompressed-header'
import type { Vp9FrameWalkResult, Vp9DecodedBlock } from './block-walk'
import type { Vp9DecoderState, Vp9Planes } from './state'
import { createVp9Planes, predictIntraIntoPlane } from './predict'
import { predictInterBlock } from './inter-predict'
import { inverseTransformAdd, iwht4x4Add } from './transforms'
import { intraModeToTxType, uvTxSize } from './constants'

function planeDims(planes: Vp9Planes, plane: number): { width: number; height: number } {
  if (plane === 0) return { width: planes.width, height: planes.height }
  return {
    width: (planes.width + 1) >> 1,
    height: (planes.height + 1) >> 1,
  }
}

function tuMode(block: Vp9DecodedBlock, plane: number, col: number, row: number): number {
  if (plane > 0) return block.uvMode ?? 0
  if (block.bsize < 3) return block.bmiModes[(row << 1) + col] ?? block.mode
  return block.mode
}

function tileLeftEdge(block: Vp9DecodedBlock, header: Vp9UncompressedHeader): number {
  const info = header.tileInfo
  for (let c = 0; c < info.tileCols; c++) {
    if (block.miCol >= info.miColStarts[c]! && block.miCol < info.miColEnds[c]!) {
      return info.miColStarts[c]!
    }
  }
  return 0
}

/** Reconstruct an intra-only frame (keyframe or intra-only). The
 *  block walk already decoded the coefficients; this pass replays
 *  prediction/transform in decode order. */
export function reconstructVp9IntraFrame(
  header: Vp9UncompressedHeader,
  walk: Vp9FrameWalkResult,
): Vp9Planes {
  const planes = createVp9Planes(header.width, header.height)
  for (const block of walk.blocks) {
    let residualIndex = 0
    for (let plane = 0; plane < 3; plane++) {
      const ssX = plane > 0 ? 1 : 0
      const ssY = plane > 0 ? 1 : 0
      const n4w = (block.bw << 1) >> ssX
      const n4h = (block.bh << 1) >> ssY
      const txSize = plane > 0 ? uvTxSize(block.bsize, block.txSize, ssX, ssY) : block.txSize
      const step = 1 << txSize
      const { width: planeWidth, height: planeHeight } = planeDims(planes, plane)
      const planeData = plane === 0 ? planes.y : plane === 1 ? planes.u : planes.v
      for (let row = 0; row < n4h; row += step) {
        for (let col = 0; col < n4w; col += step) {
          const x = ((block.miCol * 8) >> ssX) + col * 4
          const y = ((block.miRow * 8) >> ssY) + row * 4
          if (x >= planeWidth || y >= planeHeight) continue
          const mode = tuMode(block, plane, col, row)
          const rightAvailable = col + step < n4w
          predictIntraIntoPlane({
            planes,
            plane,
            x,
            y,
            bs: 4 << txSize,
            mode,
            rightAvailable,
            edgeWidth: (header.width + 7) & ~7,
            edgeHeight: (header.height + 7) & ~7,
            leftAvailable: x > 0 && (col > 0 || block.miCol > tileLeftEdge(block, header)),
          })
          if (block.skip) continue
          const residual = block.residuals[residualIndex++]
          if (!residual || residual.eob === 0) continue
          const txType = plane > 0 || header.quant.lossless
            ? 0
            : intraModeToTxType(mode)
          const destOffset = y * planeWidth + x
          if (header.quant.lossless) {
            iwht4x4Add(residual.coeffs, planeData, planeWidth, destOffset)
          } else {
            inverseTransformAdd(
              txType as 0 | 1 | 2 | 3,
              txSize,
              residual.coeffs,
              planeData,
              planeWidth,
              destOffset,
            )
          }
        }
      }
    }
    // A skipped block has no residual records; anything left is a
    // bug in the walk/reconstruct TU accounting.
    if (!block.skip && residualIndex !== block.residuals.length) {
      throw new Error(
        `VP9 reconstruction consumed ${residualIndex} of ${block.residuals.length} transform units in block ${block.blockIndex}`,
      )
    }
  }
  return planes
}
/** Reconstruct any VP9 frame: intra blocks use spatial prediction,
 *  inter blocks use motion compensation (single or compound), then
 *  the residual transform units add in decode order. */
export function reconstructVp9Frame(
  header: Vp9UncompressedHeader,
  walk: Vp9FrameWalkResult,
  state: Vp9DecoderState,
  target?: Vp9Planes,
  options: { predictionOnly?: boolean } = {},
): Vp9Planes {
  const planes = target ?? createVp9Planes(header.width, header.height)
  const predictionOnly = options.predictionOnly === true
  for (const block of walk.blocks) {
    if (block.isInter) {
      predictInterBlock(planes, block, header, state)
      if (block.skip || predictionOnly) continue
      let residualIndex = 0
      for (let plane = 0; plane < 3; plane++) {
        const ssX = plane > 0 ? 1 : 0
        const ssY = plane > 0 ? 1 : 0
        const n4w = (block.bw << 1) >> ssX
        const n4h = (block.bh << 1) >> ssY
        const txSize = plane > 0 ? uvTxSize(block.bsize, block.txSize, ssX, ssY) : block.txSize
        const step = 1 << txSize
        const { width: planeWidth, height: planeHeight } = planeDims(planes, plane)
        const planeData = plane === 0 ? planes.y : plane === 1 ? planes.u : planes.v
        for (let row = 0; row < n4h; row += step) {
          for (let col = 0; col < n4w; col += step) {
            const x = ((block.miCol * 8) >> ssX) + col * 4
            const y = ((block.miRow * 8) >> ssY) + row * 4
            if (x >= planeWidth || y >= planeHeight) continue
            const residual = block.residuals[residualIndex++]
            if (!residual || residual.eob === 0) continue
            const destOffset = y * planeWidth + x
            if (header.quant.lossless) {
              iwht4x4Add(residual.coeffs, planeData, planeWidth, destOffset)
            } else {
              inverseTransformAdd(0, txSize, residual.coeffs, planeData, planeWidth, destOffset)
            }
          }
        }
      }
      if (!predictionOnly && residualIndex !== block.residuals.length) {
        throw new Error(
          `VP9 inter reconstruction consumed ${residualIndex} of ${block.residuals.length} transform units in block ${block.blockIndex}`,
        )
      }
      continue
    }

    // Intra block (keyframe or intra-only/intra-in-inter): spatial
    // prediction per TU, then residual.
    let residualIndex = 0
    for (let plane = 0; plane < 3; plane++) {
      const ssX = plane > 0 ? 1 : 0
      const ssY = plane > 0 ? 1 : 0
      const n4w = (block.bw << 1) >> ssX
      const n4h = (block.bh << 1) >> ssY
      const txSize = plane > 0 ? uvTxSize(block.bsize, block.txSize, ssX, ssY) : block.txSize
      const step = 1 << txSize
      const { width: planeWidth, height: planeHeight } = planeDims(planes, plane)
      const planeData = plane === 0 ? planes.y : plane === 1 ? planes.u : planes.v
      for (let row = 0; row < n4h; row += step) {
        for (let col = 0; col < n4w; col += step) {
          const x = ((block.miCol * 8) >> ssX) + col * 4
          const y = ((block.miRow * 8) >> ssY) + row * 4
          if (x >= planeWidth || y >= planeHeight) continue
          const mode = tuMode(block, plane, col, row)
          const rightAvailable = col + step < n4w
          predictIntraIntoPlane({
            planes,
            plane,
            x,
            y,
            bs: 4 << txSize,
            mode,
            rightAvailable,
            edgeWidth: (header.width + 7) & ~7,
            edgeHeight: (header.height + 7) & ~7,
            leftAvailable: x > 0 && (col > 0 || block.miCol > tileLeftEdge(block, header)),
          })
          if (block.skip || predictionOnly) continue
          const residual = block.residuals[residualIndex++]
          if (!residual || residual.eob === 0) continue
          const txType = plane > 0 || header.quant.lossless
            ? 0
            : intraModeToTxType(mode)
          const destOffset = y * planeWidth + x
          if (header.quant.lossless) {
            iwht4x4Add(residual.coeffs, planeData, planeWidth, destOffset)
          } else {
            inverseTransformAdd(
              txType as 0 | 1 | 2 | 3,
              txSize,
              residual.coeffs,
              planeData,
              planeWidth,
              destOffset,
            )
          }
        }
      }
    }
    if (!block.skip && !predictionOnly && residualIndex !== block.residuals.length) {
      throw new Error(
        `VP9 reconstruction consumed ${residualIndex} of ${block.residuals.length} transform units in block ${block.blockIndex}`,
      )
    }
  }
  return planes
}
