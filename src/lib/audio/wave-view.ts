/**
 * Pure view math for waveform canvases — unit-tested without a DOM.
 * "Screen" space is CSS pixels; the view is a window into a PCM stream's
 * interchannel sample axis. Shared by the FLAC and Opus audio panels.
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
