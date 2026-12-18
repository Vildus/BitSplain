/**
 * The Image tab's lossy pipeline views: the full-frame PREDICTION
 * ("the image if every residual were zero"), the pre-filter
 * reconstruction (the iDCT output, before deblocking), and the luma
 * RESIDUAL (pre-filter − prediction, mod-256 delta bytes for the
 * error-tint machinery). Computed lazily on first use and cached —
 * a full-frame prediction pass over every block.
 */
import type { Vp8Planes } from './reconstruct'
import { planesToRgba } from './reconstruct'
import { predictLuma4, predictSquare } from './predict-view'

/** The per-MB data the prediction pass needs. */
export interface Vp8PipelineMb {
  mbRow: number
  mbCol: number
  ymode: number
  uvmode: number
  bmodes: number[]
}

export interface Vp8PipelineViews {
  /** The prediction as RGBA. */
  predictionRgba: Uint8Array
  /** The pre-filter reconstruction (the iDCT output) as RGBA. */
  idctRgba: Uint8Array
  /** The luma residual (pre-filter − prediction) as mod-256 delta
   *  bytes in R=G=B — the error-tint view's input. */
  residualRgba: Uint8Array
}

const B_PRED = 4

export function computeVp8PipelineViews(
  preFilter: Vp8Planes,
  mbs: readonly Vp8PipelineMb[],
  mbW: number,
  width: number,
  height: number,
): Vp8PipelineViews {
  // The prediction planes, MB-aligned like the reconstruction's.
  const mk = (): Vp8Planes => ({
    y: new Uint8Array(preFilter.y.length),
    u: new Uint8Array(preFilter.u.length),
    v: new Uint8Array(preFilter.v.length),
    yStride: preFilter.yStride,
    uvStride: preFilter.uvStride,
  })
  const pred = mk()

  for (const mb of mbs) {
    const x0 = mb.mbCol * 16
    const y0 = mb.mbRow * 16
    if (mb.ymode === B_PRED) {
      for (let n = 0; n < 16; n++) {
        const bx = x0 + (n % 4) * 4
        const by = y0 + Math.floor(n / 4) * 4
        const values = predictLuma4(preFilter, mb.mbCol, mb.mbRow, n, mb.bmodes[n] ?? 0, mb.mbCol === mbW - 1)
        for (let i = 0; i < 16; i++) {
          pred.y[(by + Math.floor(i / 4)) * pred.yStride + bx + (i % 4)] = values[i]!
        }
      }
    } else {
      const values = predictSquare(preFilter, 0, x0, y0, 16, mb.ymode)
      for (let i = 0; i < 256; i++) {
        pred.y[(y0 + Math.floor(i / 16)) * pred.yStride + x0 + (i % 16)] = values[i]!
      }
    }
    for (const plane of [1, 2] as const) {
      const values = predictSquare(preFilter, plane, mb.mbCol * 8, mb.mbRow * 8, 8, mb.uvmode)
      const buf = plane === 1 ? pred.u : pred.v
      for (let i = 0; i < 64; i++) {
        buf[(mb.mbRow * 8 + Math.floor(i / 8)) * pred.uvStride + mb.mbCol * 8 + (i % 8)] = values[i]!
      }
    }
  }

  // The residual: the luma delta as mod-256 bytes (R=G=B → the
  // tint machinery's lumaDelta recovers it exactly). The planes are
  // MB-aligned (stride ≠ width) — index them properly.
  const residualRgba = new Uint8Array(width * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const d =
        (preFilter.y[y * preFilter.yStride + x]! - pred.y[y * pred.yStride + x]!) & 0xff
      const o = (y * width + x) * 4
      residualRgba[o] = d
      residualRgba[o + 1] = d
      residualRgba[o + 2] = d
      residualRgba[o + 3] = 255
    }
  }

  return {
    predictionRgba: planesToRgba(pred, width, height),
    idctRgba: planesToRgba(preFilter, width, height),
    residualRgba,
  }
}
