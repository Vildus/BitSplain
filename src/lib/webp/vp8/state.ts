/**
 * The VP8 decoder STATE a video scope carries across frames (inter
 * frames are not self-contained):
 *
 *  - dimensions (from the keyframe)
 *  - token probabilities (the frame header updates them in place;
 *    `refreshEntropy=false` restores the previous frame's values)
 *  - the y/uv mode probabilities and MV probabilities (updated in
 *    place by the frame header; a keyframe resets them)
 *  - the per-MB segment map and segment feature data (an inter frame
 *    may inherit both when its update flags are clear)
 *  - the three reference picture buffers (last / golden / alt-ref)
 *
 * A keyframe initializes everything; a silent forward decode from the
 * last keyframe reconstructs the state for any target frame.
 */
import type { Vp8Planes } from './reconstruct'

export interface Vp8DecoderState {
  width: number
  height: number
  /** [4][8][3][12] after the frame's updates (or the previous
   *  frame's when refreshEntropy was false). */
  tokenProbs: number[][][][]
  /** [2][19] MV decoding probabilities (frame-header updates). */
  mvProbs: number[][]
  /** The quantizer deltas (VP8_COMMON's y1dc/y2dc/y2ac/uvdc/uvac
   *  delta_q — they persist until a header updates them). */
  quantDeltas: { yDc: number; y2Ac: number; y2Dc: number; uvDc: number; uvAc: number }
  /** The loop-filter ref/mode deltas (MACROBLOCKD's ref_lf_deltas
   *  and mode_lf_deltas — persistent across frames too). */
  lfRefDeltas: number[]
  lfModeDeltas: number[]
  /** The inter frame y/uv mode probabilities (frame-header updates;
   *  intra MBs in inter frames read these). */
  yModeProbs: number[]
  uvModeProbs: number[]
  /** The per-MB segment ids (inherited when the frame does not update
   *  the map). */
  segmentMap: Uint8Array
  /** The segment-tree probabilities (inherited when the frame does
   *  not update them — a keyframe's own or the previous frame's). */
  segTreeProbs: number[]
  /** The segment feature data (inherited when the frame does not
   *  update it): quantizer values/deltas and loop-filter values. */
  segQuant: number[]
  segFilter: number[]
  segFeatureMode: number
  segEnabled: boolean
  last: Vp8Planes
  golden: Vp8Planes
  altref: Vp8Planes
  /** Which sample each reference buffer holds (the UI's provenance:
   *  "golden · sample 12"). Null when the caller did not thread an
   *  index (a bare single-frame decode). */
  lastSample?: number | null
  goldenSample?: number | null
  altrefSample?: number | null
}
