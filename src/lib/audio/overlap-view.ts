/** The shared three-lane overlap inspector's view model. Every lane is
 *  a contribution to the frame's output: previous[i] + current[i] =
 *  mixed[i] for every sample. */
export interface OverlapLaneTrace {
  /** Stable chip label (channel / block / granule). */
  label: string
  previous: ArrayLike<number>
  current: ArrayLike<number>
  mixed: ArrayLike<number>
  /** Samples per second, for the duration caption. */
  sampleRate?: number
  /** The region where the previous frame's tail is copied or windowed
   *  into this frame's output at all. */
  leftContextStart?: number
  leftContextEnd?: number
  /** The sub-range where both frames are genuinely windowed together. */
  overlapStart?: number
  overlapEnd?: number
  /** Per-trace note (window sequence, block type, …). */
  note?: string
}