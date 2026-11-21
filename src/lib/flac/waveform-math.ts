/**
 * Pure view math for the waveform canvas — unit-tested without a DOM.
 * "Screen" space is CSS pixels; the view is a window into the segment's
 * interchannel sample axis.
 */

export const MIN_SAMPLES_VISIBLE = 16
export const ZOOM_STEP = 1.25

export interface WaveView {
  /** First visible interchannel sample. */
  start: number
  /** How many interchannel samples are visible. */
  visible: number
}

export function clampView(view: WaveView, sampleCount: number, minVisible = MIN_SAMPLES_VISIBLE): WaveView {
  const visible = Math.max(minVisible, Math.min(sampleCount, view.visible))
  const maxStart = Math.max(0, sampleCount - visible)
  return { start: Math.max(0, Math.min(maxStart, view.start)), visible }
}

/** The fit view: the whole segment. */
export function fitView(sampleCount: number): WaveView {
  return { start: 0, visible: Math.max(MIN_SAMPLES_VISIBLE, sampleCount) }
}

/** Zoom by one step around a screen fraction of the canvas (0..1).
 *  direction > 0 zooms IN (fewer samples visible), < 0 zooms out. */
export function zoomAt(
  view: WaveView,
  fraction: number,
  direction: number,
  sampleCount: number,
  minVisible = MIN_SAMPLES_VISIBLE,
): WaveView {
  const anchor = view.start + fraction * view.visible
  const factor = direction >= 0 ? 1 / ZOOM_STEP : ZOOM_STEP
  const visible = Math.max(minVisible, Math.min(sampleCount, view.visible * factor))
  return clampView({ start: anchor - fraction * visible, visible }, sampleCount, minVisible)
}

/** Pan by a delta in samples. */
export function pan(view: WaveView, deltaSamples: number, sampleCount: number): WaveView {
  return clampView({ ...view, start: view.start + deltaSamples }, sampleCount)
}

/** The interchannel sample at a horizontal pixel position (canvas width). */
export function sampleAtPixel(view: WaveView, x: number, width: number): number {
  return view.start + (x / Math.max(1, width)) * view.visible
}

/** The x pixel of an interchannel sample. */
export function pixelOfSample(view: WaveView, sample: number, width: number): number {
  return ((sample - view.start) / Math.max(1, view.visible)) * width
}

/** Interchannel samples per screen pixel — drives the render mode. */
export function samplesPerPixel(view: WaveView, width: number): number {
  return view.visible / Math.max(1, width)
}

/**
 * Per-channel decoded sample count at a timeline position — the
 * progressive-paint progress. Sample steps carry the index WITHIN THEIR
 * FRAME, so this must be a running counter (+1 per sample step, +count per
 * constant step); a max over in-frame indices would pin at the first
 * frame's block size and never paint the rest of the segment.
 */
export function decodedPerChannel(
  steps: { type: string; channel?: number; count?: number }[],
  from: number,
  to: number,
  channels: number,
): Int32Array {
  const result = new Int32Array(channels)
  const end = Math.min(to, steps.length)
  for (let i = from; i < end; i++) {
    const step = steps[i]
    if (step?.type === 'flac:sample') {
      result[step.channel!] = result[step.channel!]! + 1
    } else if (step?.type === 'flac:constant') {
      result[step.channel!] = result[step.channel!]! + step.count!
    }
  }
  return result
}

// ---------------------------------------------------------------------------
// Prediction overlay (RFC 9639 4.3): what the predictor guessed vs. what
// the sample turned out to be, and the history it guessed from.
// ---------------------------------------------------------------------------

/** Fixed-predictor tap weights per order (RFC 9639 9.2.5). */
export function fixedTaps(order: number): number[] {
  switch (order) {
    case 0:
      return []
    case 1:
      return [1]
    case 2:
      return [2, -1]
    case 3:
      return [3, -3, 1]
    default:
      return [4, -6, 4, -1]
  }
}

export interface PredictionHistoryItem {
  /** Interchannel position of the history sample. */
  interchannel: number
  /** |tap weight|, normalized to the strongest tap (0..1). */
  weight: number
}

export interface PredictionOverlay {
  /** The owning subframe's channel (lane). */
  channel: number
  /** Interchannel position of the predicted sample. */
  interchannel: number
  /** The prediction, converted into the lane's (output) space. */
  predictedOutput: number
  /** The actual value in output space. */
  actualOutput: number
  /** The history positions the predictor read, with tap weights. */
  history: PredictionHistoryItem[]
}

/**
 * Convert a channel-space prediction into the lane's output space. For
 * independent channels they coincide; side-channel modes reconstruct
 * L/R from the channel pair, so the partner's ACTUAL value at the same
 * position (available - segments decode fully before display) is used:
 *   left/side: R = L - side      right/side: L = R + side
 *   mid/side:  m2 = 2*mid + (side & 1); L = (m2 + side) >> 1; R = (m2 - side) >> 1
 */
export function predictedOutputValue(
  step: { channel: number; predicted: number },
  partnerValue: number | null,
  channelMode: number,
): number {
  if (channelMode <= 7 || partnerValue === null) return step.predicted
  if (channelMode === 0b1000 && step.channel === 1) {
    return partnerValue - step.predicted
  }
  if (channelMode === 0b1001 && step.channel === 0) {
    return partnerValue + step.predicted
  }
  if (channelMode === 0b1010 && step.channel === 0) {
    const side = partnerValue
    return (step.predicted * 2 + (side & 1) + side) >> 1
  }
  if (channelMode === 0b1010 && step.channel === 1) {
    const mid = partnerValue
    return (mid * 2 + (step.predicted & 1) - step.predicted) >> 1
  }
  return step.predicted
}

/**
 * Build the overlay data for a residual sample step. `frameOffset` is the
 * frame's first interchannel position; `order` and `taps` come from the
 * subframe model (fixed taps or |LPC coefficients|).
 */
export function buildPredictionOverlay(
  step: { channel: number; index: number; predicted?: number; outputValue: number; kind: string },
  frameOffset: number,
  order: number,
  taps: number[],
  partnerValue: number | null,
  channelMode: number,
): PredictionOverlay | null {
  if (step.kind !== 'residual' || step.predicted === undefined) return null
  const maxTap = Math.max(1, ...taps.map((t) => Math.abs(t)))
  const history: PredictionHistoryItem[] = []
  for (let k = 1; k <= order; k++) {
    const position = frameOffset + step.index - k
    if (position < frameOffset) continue // before the block start
    history.push({
      interchannel: position,
      weight: Math.abs(taps[k - 1] ?? 1) / maxTap,
    })
  }
  return {
    channel: step.channel,
    interchannel: frameOffset + step.index,
    predictedOutput: predictedOutputValue({ channel: step.channel, predicted: step.predicted }, partnerValue, channelMode),
    actualOutput: step.outputValue,
    history,
  }
}
