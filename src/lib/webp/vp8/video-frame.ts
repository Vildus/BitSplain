/**
 * VP8 as a VIDEO codec (the Matroska track): one frame at a time.
 *
 * Stage A of the VP8 epic: KEYFRAMES (intra frames) decode — the same
 * `decodeVp8Keyframe` the WebP container runs, over the track's frame
 * byte range. An inter frame is rejected with a named error (the next
 * stage decodes it); the frame tag's bit 0 is the truth the sidebar's
 * I/P letters key on.
 */
import type { DecodeStep } from '../../steps'
import { vp8ModelFromSteps, type WebpVp8MbModel } from '../webp-model'
import { decodeVp8Keyframe, type Vp8KeyframeResult } from './mb-modes'

/** One video frame's decoded view — the same shape the WebP lossy
 *  panels consume (`WebpVp8Model`'s fields) plus the RGBA pixels and
 *  geometry the Image tab needs. */
export interface Vp8VideoSampleModel {
  header: Vp8KeyframeResult['header']
  mbW: number
  mbH: number
  mbs: WebpVp8MbModel[]
  residuals: Vp8KeyframeResult['residuals']
  planes: Vp8KeyframeResult['planes']
  preFilter: Vp8KeyframeResult['preFilter']
  rowSnapshots: Vp8KeyframeResult['rowSnapshots']
  width: number
  height: number
  /** The final RGBA pixels (fancy-upsamples chroma like dwebp). */
  pixels: Uint8Array
}

export interface Vp8VideoSampleResult {
  steps: DecodeStep[]
  sample: Vp8VideoSampleModel
}

/** Decode one frame of a Matroska VP8 track. A keyframe returns the
 *  full view; an inter frame throws the named stage error (the open
 *  surfaces it in the sidebar's rose box). */
export function decodeVp8VideoFrame(
  bytes: Uint8Array,
  frameStart: number,
  frameEnd: number,
): Vp8VideoSampleResult {
  if (frameEnd - frameStart < 3) {
    throw new Error('VP8 frame too small for the 3-byte frame tag')
  }
  const tag = bytes[frameStart]! | (bytes[frameStart + 1]! << 8) | (bytes[frameStart + 2]! << 16)
  const keyFrame = (tag & 1) === 0
  if (!keyFrame) {
    throw new Error(
      'an inter frame — VP8 inter decoding is the next stage (keyframes decode; open one of those)',
    )
  }
  const steps: DecodeStep[] = []
  const gen = decodeVp8Keyframe(bytes, frameStart, frameEnd)
  let r = gen.next()
  while (!r.done) {
    steps.push(r.value)
    r = gen.next()
  }
  const kf = r.value
  const view = vp8ModelFromSteps(steps, kf)
  return {
    steps,
    sample: {
      ...view,
      width: kf.header.width,
      height: kf.header.height,
      // The keyframe result already carries the final RGBA (cropped
      // to the PICTURE size, fancy-upsamples chroma like dwebp) —
      // a first cut re-ran planesToRgba with MACROBLOCK dimensions
      // here and produced a (mbW×mbH) buffer the canvas read
      // straight past (the final view went black and the hover's
      // RGBA read undefined).
      pixels: kf.pixels,
    },
  }
}
