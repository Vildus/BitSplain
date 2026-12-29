/** The decoded AV1 sample the panels consume. This module lives in
 *  the decoder chunk (the codec entry builds it); panels import only
 *  its TYPES and use the pixels/planes it already carries. */
import type { DecodeStep } from '../steps'
import type { Av1FrameHeader } from './frame-header'
import type { Av1ColorConfig } from './sequence-header'
import type { Av1BlockInfo, Av1IntraFrame } from './frame-decoder'

export interface Av1VideoSampleModel {
  header: Av1FrameHeader
  width: number
  height: number
  /** Visible 8-bit planes (cropped to the frame, tight strides). */
  y: Uint8Array
  u: Uint8Array
  v: Uint8Array
  /** Sequence color metadata; the UI chunk converts the YUV planes
   *  to display RGBA from it (that conversion is not decoder work). */
  color: Av1ColorConfig
  blocks: Av1BlockInfo[]
  steps: DecodeStep[]
  stepStart: number
  stepEnd: number
  sampleIndex: number
  sbSize: number
}

export function buildAv1VideoSampleModel(
  frame: Av1IntraFrame,
  sampleIndex: number,
  sbSize: number,
  color: Av1ColorConfig,
): Av1VideoSampleModel {
  return {
    header: frame.header,
    width: frame.width,
    height: frame.height,
    y: frame.y,
    u: frame.u,
    v: frame.v,
    color,
    blocks: frame.blocks,
    steps: frame.steps,
    stepStart: 0,
    stepEnd: frame.steps.length,
    sampleIndex,
    sbSize,
  }
}
