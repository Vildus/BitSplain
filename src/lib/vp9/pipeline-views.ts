/** Lazy Image-tab pipeline views for a VP9 frame. Prediction is a
 *  second reconstruction pass that skips the residual, using the SAME
 *  inter/intra predictors the decoder used; the residual is the
 *  pre-filter reconstruction minus that prediction. Views are
 *  computed once per frame and cached by the caller. */
import type { Vp9VideoSampleModel } from './model'
import { vp9PlanesToRgba } from './model'
import { createVp9PaddedPlanes } from './predict'
import { reconstructVp9Frame } from './reconstruct'
import { cropVp9Planes, type Vp9Planes } from './state'

export type Vp9PipelineView =
  | 'final'
  | 'prefilter'
  | 'prediction'
  | 'residual'
  | 'y'
  | 'cb'
  | 'cr'

export const VP9_PIPELINE_VIEWS: readonly Vp9PipelineView[] = [
  'final',
  'prefilter',
  'prediction',
  'residual',
  'y',
  'cb',
  'cr',
]

export const VP9_PIPELINE_VIEW_LABELS: Record<Vp9PipelineView, string> = {
  final: 'final',
  prefilter: 'pre-filter',
  prediction: 'prediction',
  residual: 'residual',
  y: 'Y',
  cb: 'Cb',
  cr: 'Cr',
}

export const VP9_PIPELINE_VIEW_TITLES: Record<Vp9PipelineView, string> = {
  final: 'The final picture after the VP9 loop filter (what a decoder outputs)',
  prefilter: 'Reconstruction before the loop filter (prediction + inverse transforms)',
  prediction: 'What the blocks predict with zero residual — intra neighbors or motion-compensated references',
  residual: 'The luma prediction error (amber + / sky −), or the raw delta bytes',
  y: 'The luma plane as grayscale — the real pre-filter Y samples',
  cb: 'The Cb plane at its real half resolution, nearest-upsampled for display',
  cr: 'The Cr plane at its real half resolution, nearest-upsampled for display',
}

export interface Vp9PipelineViews {
  predictionPlanes: Vp9Planes
  predictionRgba: Uint8Array
  preFilterRgba: Uint8Array
  residualRgba: Uint8Array
}

export interface Vp9PlaneViews {
  y: Uint8Array
  cb: Uint8Array
  cr: Uint8Array
}

export function computeVp9Prediction(model: Vp9VideoSampleModel): Vp9Planes {
  if (!model.walk) return model.preFilterPlanes
  // Intra prediction reads already-RECONSTRUCTED neighbours, not the
  // zero-residual prediction of those neighbours. Rebuild the padded
  // pre-filter picture as the neighbour source, then write the
  // zero-residual prediction into a separate surface. Feeding the
  // prediction back into itself made I frames collapse toward flat
  // gray (the prediction view's residual then showed almost the whole
  // picture).
  const source = reconstructVp9Frame(
    model.header,
    model.walk,
    model.decodeState,
    createVp9PaddedPlanes(model.width, model.height),
  )
  const padded = createVp9PaddedPlanes(model.width, model.height)
  reconstructVp9Frame(model.header, model.walk, model.decodeState, padded, {
    predictionOnly: true,
    predictionSource: source,
  })
  return cropVp9Planes(padded, model.width, model.height)
}

function grayPlane(
  planes: Vp9Planes,
  width: number,
  height: number,
  which: 'y' | 'u' | 'v',
): Uint8Array {
  const out = new Uint8Array(width * height * 4)
  const stride = which === 'y' ? planes.width : (planes.width + 1) >> 1
  const data = which === 'y' ? planes.y : which === 'u' ? planes.u : planes.v
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const sx = which === 'y' ? x : x >> 1
      const sy = which === 'y' ? y : y >> 1
      const v = data[sy * stride + sx]!
      const o = (y * width + x) * 4
      out[o] = v
      out[o + 1] = v
      out[o + 2] = v
      out[o + 3] = 255
    }
  }
  return out
}

export function computeVp9PlaneViews(model: Vp9VideoSampleModel): Vp9PlaneViews {
  const p = model.preFilterPlanes
  return {
    y: grayPlane(p, model.width, model.height, 'y'),
    cb: grayPlane(p, model.width, model.height, 'u'),
    cr: grayPlane(p, model.width, model.height, 'v'),
  }
}

const pipelineCache = new WeakMap<Vp9VideoSampleModel, Vp9PipelineViews>()

/** The lazy pipeline views, computed once per decoded frame and
 *  shared by the Image and DCT tabs. */
export function vp9PipelineViewsFor(model: Vp9VideoSampleModel): Vp9PipelineViews {
  const cached = pipelineCache.get(model)
  if (cached) return cached
  const views = computeVp9PipelineViews(model)
  pipelineCache.set(model, views)
  return views
}

export function computeVp9PipelineViews(model: Vp9VideoSampleModel): Vp9PipelineViews {
  const predictionPlanes = computeVp9Prediction(model)
  const residualRgba = new Uint8Array(model.width * model.height * 4)
  for (let y = 0; y < model.height; y++) {
    for (let x = 0; x < model.width; x++) {
      const d = (model.preFilterPlanes.y[y * model.width + x]! -
        predictionPlanes.y[y * model.width + x]!) & 0xff
      const o = (y * model.width + x) * 4
      residualRgba[o] = d
      residualRgba[o + 1] = d
      residualRgba[o + 2] = d
      residualRgba[o + 3] = 255
    }
  }
  return {
    predictionPlanes,
    predictionRgba: vp9PlanesToRgba(predictionPlanes, model.width, model.height),
    preFilterRgba: vp9PlanesToRgba(model.preFilterPlanes, model.width, model.height),
    residualRgba,
  }
}
