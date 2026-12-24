/**
 * VP8 as a VIDEO codec (the Matroska track): one frame at a time.
 *
 * Stage A: KEYFRAMES (the WebP lossy frame decoder over the track's
 * frame byte range). Stage B: INTER frames — a keyframe's decode
 * creates the decoder state (dimensions, the three reference
 * buffers, the carried probabilities), and a silent forward walk
 * from the nearest keyframe reconstructs the state any target frame
 * decodes against; the target itself decodes with steps.
 */
import type { DecodeStep } from '../../steps'
import { vp8ModelFromSteps, type WebpVp8MbModel } from '../webp-model'
import { decodeVp8Keyframe, type Vp8KeyframeResult, type Vp8RowSnapshot } from './mb-modes'
import type { Vp8DecoderState } from './state'
import { decodeVp8InterFrame, type Vp8InterMb } from './inter-frame'
import type { Vp8FrameHeader } from './frame-header'
import type { Vp8MbData } from './tokens'
import type { Vp8Planes } from './reconstruct'
import type { Vp8RefFrame } from './inter-predict'

/** One video frame's decoded view — the same shape the WebP lossy
 *  panels consume (`WebpVp8Model`'s fields) plus the RGBA pixels and
 *  geometry the Image tab needs. */
export interface Vp8VideoSampleModel {
  header: Vp8FrameHeader
  mbW: number
  mbH: number
  mbs: WebpVp8MbModel[]
  residuals: (Vp8MbData | null)[]
  planes: Vp8Planes
  preFilter: Vp8Planes
  rowSnapshots: Vp8RowSnapshot[]
  width: number
  height: number
  /** Inter frames: the three reference pictures THIS frame predicted
   *  from (the pre-frame buffers — the references are frozen once
   *  decoded, so sharing them is safe). A keyframe references
   *  nothing; the field is absent there. */
  referencePlanes?: { last: Vp8Planes; golden: Vp8Planes; altref: Vp8Planes }
  /** Inter frames: which samples those references are (null when the
   *  caller did not thread sample indices). */
  referenceSamples?: { last: number | null; golden: number | null; altref: number | null }
  /** The final RGBA pixels (fancy-upsamples chroma like dwebp). */
  pixels: Uint8Array
}

export interface Vp8VideoSampleResult {
  steps: DecodeStep[]
  sample: Vp8VideoSampleModel
  /** The decoder state AFTER this frame — the next frame of a
   *  video scope continues from it (inter frames are not
   *  self-contained). */
  state: Vp8DecoderState
}

/** The decoder state a keyframe starts: dimensions + the keyframe's
 *  planes as every reference buffer (a keyframe refreshes all
 *  three), the carried probabilities from its own header, and a
 *  zeroed segment map/feature data (libvpx's keyframe init). */
function stateFromKeyframe(kf: Vp8KeyframeResult, sampleIndex?: number): Vp8DecoderState {
  const { header, planes } = kf
  return {
    width: header.width,
    height: header.height,
    tokenProbs: header.tokenProbs,
    mvProbs: header.mvProbs,
    yModeProbs: header.yModeProbs,
    uvModeProbs: header.uvModeProbs,
    quantDeltas: {
      yDc: header.quant.yDc,
      y2Ac: header.quant.y2Ac,
      y2Dc: header.quant.y2Dc,
      uvDc: header.quant.uvDc,
      uvAc: header.quant.uvAc,
    },
    lfRefDeltas: [...header.filter.refDeltas],
    lfModeDeltas: [...header.filter.modeDeltas],
    segmentMap: new Uint8Array(((header.width + 15) >> 4) * ((header.height + 15) >> 4)),
    segTreeProbs: [...header.segmentation.treeProbs],
    // A keyframe's feature data is the header's own updates (and
    // zeros when it did not update): the next inter frame inherits
    // it until it updates again.
    segQuant: header.segmentation.updateFeatures ? [...header.segmentation.quant] : [0, 0, 0, 0],
    segFilter: header.segmentation.updateFeatures ? [...header.segmentation.filter] : [0, 0, 0, 0],
    segFeatureMode: header.segmentation.updateFeatures ? header.segmentation.featureMode : 0,
    segEnabled: header.segmentation.enabled,
    last: planes,
    golden: planes,
    altref: planes,
    lastSample: sampleIndex ?? null,
    goldenSample: sampleIndex ?? null,
    altrefSample: sampleIndex ?? null,
  }
}

/** Decode one frame of a Matroska VP8 track. With no state the frame
 *  MUST be a keyframe (it starts the stream); with state it decodes
 *  against the references the state carries. */
export function decodeVp8VideoFrame(
  bytes: Uint8Array,
  frameStart: number,
  frameEnd: number,
  state?: Vp8DecoderState,
  sampleIndex?: number,
): Vp8VideoSampleResult {
  if (!state) {
    // ---- The keyframe path (stage A). ----
    if (frameEnd - frameStart < 3) {
      throw new Error('VP8 frame too small for the 3-byte frame tag')
    }
    const tag = bytes[frameStart]! | (bytes[frameStart + 1]! << 8) | (bytes[frameStart + 2]! << 16)
    if ((tag & 1) !== 0) {
      throw new Error(
        'an inter frame — VP8 inter decoding needs the stream state (open the keyframe first)',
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
        // to the PICTURE size, fancy-upsamples chroma like dwebp) — a
        // first cut re-ran planesToRgba with MACROBLOCK dimensions
        // here and the final view went black.
        pixels: kf.pixels,
      },
      state: stateFromKeyframe(kf, sampleIndex),
    }
  }

  // ---- The inter path (stage B). ----
  const steps: DecodeStep[] = []
  const gen = decodeVp8InterFrame(bytes, frameStart, frameEnd, state, sampleIndex)
  let r = gen.next()
  while (!r.done) {
    steps.push(r.value)
    r = gen.next()
  }
  const decoded = r.value
  const kfLike: Vp8KeyframeResult = {
    header: decoded.frame.header,
    mbs: decoded.frame.mbs,
    partition0BytesConsumed: decoded.frame.partition0BytesConsumed,
    residuals: decoded.frame.residuals,
    tokenBytesConsumed: decoded.frame.tokenBytesConsumed,
    planes: decoded.frame.planes,
    preFilter: decoded.frame.preFilter,
    pixels: decoded.frame.pixels,
    rowSnapshots: decoded.frame.rowSnapshots,
  }
  const view = vp8ModelFromSteps(steps, kfLike)
  return {
    steps,
    sample: {
      ...view,
      width: decoded.frame.header.width,
      height: decoded.frame.header.height,
      // The references this frame PREDICTED from (the state passed
      // in, before the decode's refresh/copy updates).
      referencePlanes: { last: state.last, golden: state.golden, altref: state.altref },
      referenceSamples: {
        last: state.lastSample ?? null,
        golden: state.goldenSample ?? null,
        altref: state.altrefSample ?? null,
      },
      pixels: decoded.frame.pixels,
    },
    state: decoded.state,
  }
}

/** The frame's pre-frame reference pictures in the shape the
 *  prediction views consume (absent for a keyframe — it references
 *  nothing). */
export function vp8ReferenceFrames(
  sample: Pick<Vp8VideoSampleModel, 'referencePlanes' | 'width' | 'height'>,
): Record<number, Vp8RefFrame> | null {
  const refs = sample.referencePlanes
  if (!refs) return null
  return {
    1: { planes: refs.last, width: sample.width, height: sample.height },
    2: { planes: refs.golden, width: sample.width, height: sample.height },
    3: { planes: refs.altref, width: sample.width, height: sample.height },
  }
}

/** Re-export for the store's silent frame walk. */
export type { Vp8InterMb, Vp8DecoderState }
