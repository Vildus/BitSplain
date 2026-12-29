/** AV1 reference-frame state (decoder chunk). The eight reference
 *  slots hold previously decoded pictures plus the frame context that
 *  was active for them; inter prediction reads the pictures and the
 *  primary-reference mechanism restores the context. */
import type { Av1FrameCdf } from './decoder-cdf'
import type { Av1FrameKind } from './peek'
import type { Mv } from './mv-refs'

export interface Av1ReferenceMvField {
  rows: number
  cols: number
  stride: number
  /** One entry per 8x8 cell: the frame's first past reference/MV. */
  values: { refFrame: number; mv: Mv }[]
}

export interface Av1ReferenceFrame {
  width: number
  height: number
  renderWidth: number
  renderHeight: number
  y: Uint8Array
  u: Uint8Array
  v: Uint8Array
  orderHint: number
  frameType: Av1FrameKind
  /** The adapted CDF context saved with this reference. */
  context: Av1FrameCdf
  /** Order hints of this frame's seven reference types at decode time. */
  refOrderHints: number[]
  /** Per-8x8 motion field, saved when the sequence enables ref-frame MVs. */
  mvField: Av1ReferenceMvField | null
  /** Global-motion models signaled for this frame (8 refs × 6 params). */
  gmParams: number[][]
}

export interface Av1DecoderState {
  /** Reference slots 0..7; null until a decoded frame refreshes one. */
  refs: (Av1ReferenceFrame | null)[]
}

export function createAv1DecoderState(): Av1DecoderState {
  return { refs: Array(8).fill(null) }
}
