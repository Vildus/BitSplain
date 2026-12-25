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
import {
  interChromaMv,
  predictInterMbPlanes,
  splitChromaMv,
  type Vp8InterMbInfo,
  type Vp8RefFrame,
} from './inter-predict'

/** The per-MB data the prediction pass needs. */
export interface Vp8PipelineMb {
  mbRow: number
  mbCol: number
  ymode: number
  uvmode: number
  bmodes: number[]
  /** Inter frames: absent/0 = intra; 1 last, 2 golden, 3 alt-ref. */
  refFrame?: number
  /** Inter frames: the inter mode; SPLITMV means mv4 is present. */
  interMode?: number
  mv?: { row: number; col: number }
  mv4?: { row: number; col: number }[]
  uvMvs?: { row: number; col: number }[]
}

/** What an inter frame needs to rebuild its prediction: the three
 *  pre-frame reference pictures + the version-dependent filter rules. */
export interface Vp8InterPipelineRefs {
  refs: Record<number, Vp8RefFrame>
  version: number
  fullPixel: boolean
}

export interface Vp8PipelineViews {
  /** The prediction as RGBA. */
  predictionRgba: Uint8Array
  /** The prediction PLANES (the hover's raw prediction math). */
  predictionPlanes: Vp8Planes
  /** The pre-filter reconstruction (the iDCT output) as RGBA. */
  idctRgba: Uint8Array
  /** The luma residual (pre-filter − prediction) as mod-256 delta
   *  bytes in R=G=B — the error-tint view's input. */
  residualRgba: Uint8Array
}

/** The Image tab's view ids, in the AVC order the VP8 surfaces share:
 *  final → pre-filter → prediction → residual → Y → Cb → Cr. */
export type Vp8PipelineView = 'final' | 'prefilter' | 'prediction' | 'residual' | 'y' | 'cb' | 'cr'

export const VP8_PIPELINE_VIEWS: readonly Vp8PipelineView[] = [
  'final',
  'prefilter',
  'prediction',
  'residual',
  'y',
  'cb',
  'cr',
]

export const VP8_PIPELINE_VIEW_LABELS: Record<Vp8PipelineView, string> = {
  final: 'final',
  prefilter: 'pre-filter',
  prediction: 'prediction',
  residual: 'residual',
  y: 'Y',
  cb: 'Cb',
  cr: 'Cr',
}

export const VP8_PIPELINE_VIEW_TITLES: Record<Vp8PipelineView, string> = {
  final: 'The final picture — after the deblocking filter (what a decoder outputs)',
  prefilter:
    'The reconstructed samples before the deblocking filter — prediction + inverse-transform residuals',
  prediction:
    'What the macroblocks predict with zero residuals — intra neighbors, or the motion-compensated reference for inter MBs',
  residual:
    'How wrong the predictions were — the luma delta (amber +/sky −), or the raw delta bytes',
  y: 'The luma plane as grayscale (the real Y sample values, pre-filter)',
  cb: 'The Cb plane as grayscale, upsampled for display (the real half-resolution samples)',
  cr: 'The Cr plane as grayscale, upsampled for display (the real half-resolution samples)',
}

export interface Vp8PlaneViews {
  y: Uint8Array
  cb: Uint8Array
  cr: Uint8Array
}

const planeCache = new WeakMap<Vp8Planes, Vp8PlaneViews>()

/** The raw Y/Cb/Cr planes as grayscale RGBA. Chroma is shown at its
 *  REAL half resolution (nearest-upsampled for display): the values
 *  are the samples, not a color conversion. Cached per planes object
 *  — a frame/reference's planes never change. */
export function computeVp8PlaneViews(
  planes: Vp8Planes,
  width: number,
  height: number,
): Vp8PlaneViews {
  const cached = planeCache.get(planes)
  if (cached) return cached
  const y = new Uint8Array(width * height * 4)
  const cb = new Uint8Array(width * height * 4)
  const cr = new Uint8Array(width * height * 4)
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      const o = (row * width + col) * 4
      const yv = planes.y[row * planes.yStride + col]!
      const uvRow = row >> 1
      const uvCol = col >> 1
      const cbv = planes.u[uvRow * planes.uvStride + uvCol]!
      const crv = planes.v[uvRow * planes.uvStride + uvCol]!
      y[o] = yv
      y[o + 1] = yv
      y[o + 2] = yv
      y[o + 3] = 255
      cb[o] = cbv
      cb[o + 1] = cbv
      cb[o + 2] = cbv
      cb[o + 3] = 255
      cr[o] = crv
      cr[o + 1] = crv
      cr[o + 2] = crv
      cr[o + 3] = 255
    }
  }
  const out = { y, cb, cr }
  planeCache.set(planes, out)
  return out
}

const B_PRED = 4

export function computeVp8PipelineViews(
  preFilter: Vp8Planes,
  mbs: readonly Vp8PipelineMb[],
  mbW: number,
  width: number,
  height: number,
  inter?: Vp8InterPipelineRefs,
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
    const refFrame = mb.refFrame ?? 0
    if (refFrame !== 0 && inter) {
      // Inter prediction: the reference picture + the motion vector
      // (one per MB, or sixteen for SPLITMV). The reconstructor used
      // the same routine — these are the real predictors.
      const mv = mb.mv ?? { row: 0, col: 0 }
      const mvs =
        mb.interMode === 9 && mb.mv4?.length === 16
          ? mb.mv4
          : new Array(16).fill(null).map(() => ({ row: mv.row, col: mv.col }))
      let uvMvs = mb.uvMvs
      if (!uvMvs || uvMvs.length === 0) {
        if (mb.interMode === 9) {
          uvMvs = []
          for (let i = 0; i < 4; i++) {
            const yoffset = (i >> 1) * 8 + (i & 1) * 2
            uvMvs.push(
              splitChromaMv([
                mvs[yoffset]!,
                mvs[yoffset + 1]!,
                mvs[yoffset + 4]!,
                mvs[yoffset + 5]!,
              ]),
            )
          }
        } else {
          uvMvs = [interChromaMv(mv)]
        }
      }
      const info: Vp8InterMbInfo = { isInter: true, refFrame, mvs, uvMvs, needClamp: false }
      if (!inter.refs[refFrame]) {
        throw new Error(`VP8 prediction references missing reference frame ${refFrame}`)
      }
      predictInterMbPlanes(pred, mb.mbCol, mb.mbRow, info, inter.refs, inter.version, inter.fullPixel)
      continue
    }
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
    predictionPlanes: pred,
    idctRgba: planesToRgba(preFilter, width, height),
    residualRgba,
  }
}
