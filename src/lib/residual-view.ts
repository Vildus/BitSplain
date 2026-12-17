/**
 * The residual views' shared mapping (webp pre-transform and PNG
 * pre-filter alike): the filtered/entropy-decoded bytes are SIGNED
 * deltas wrapped modulo 256 — a small positive delta lands at a low
 * byte (near black) and a small negative one at a high byte (near
 * saturated), which as raw RGB is invisible salt-and-pepper. The error
 * view maps them to a diverging tint instead: zero → black ("the
 * prediction was right"), positive → amber, negative → sky (the DCT
 * tab's coefficient convention), intensity = |delta| × gain.
 */

/** The signed value of a delta byte (deltas wrap modulo 256). */
export function signedDelta(b: number): number {
  return b > 127 ? b - 256 : b
}

/** The luma-weighted sum of signed channel deltas — the natural
 *  "how wrong was the prediction" scalar per pixel. */
export function lumaDelta(r: number, g: number, b: number): number {
  return 0.299 * signedDelta(r) + 0.587 * signedDelta(g) + 0.114 * signedDelta(b)
}

/** The diverging tint for a signed delta at a gain. */
export function tintFor(delta: number, gain: number): [number, number, number] {
  const m = Math.min(255, Math.abs(delta) * gain)
  const t = m / 255
  return delta >= 0
    ? [Math.round(245 * t), Math.round(158 * t), Math.round(11 * t)]
    : [Math.round(56 * t), Math.round(189 * t), Math.round(248 * t)]
}

/**
 * The auto-gain from sampled |deltas|: the 99th percentile maps to full
 * intensity. Deterministic (the caller samples at a fixed stride), so
 * the residual "just looks right" without touching the slider.
 * Clamped to ¼–64×.
 */
export function gainFromSamples(samples: number[]): number {
  if (samples.length === 0) return 1
  const sorted = [...samples].sort((a, b) => a - b)
  const p99 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.99))]!
  if (p99 <= 0) return 1
  return Math.min(64, Math.max(0.25, 255 / p99))
}

/** The auto-gain: stride-samples the deltas (no materialized array)
 *  and applies `gainFromSamples`. */
export function residualAutoGain(count: number, deltaAt: (index: number) => number): number {
  if (count <= 0) return 1
  const stride = Math.max(1, Math.floor(count / 100_000))
  const sample: number[] = []
  for (let i = 0; i < count; i += stride) sample.push(Math.abs(deltaAt(i)))
  return gainFromSamples(sample)
}

/** The manual gain slider's log scale: 0 → ¼×, 100 → 64×. */
export function sliderToGain(slider: number): number {
  return 0.25 * 2 ** ((slider / 100) * 8)
}

/** The inverse: the slider position a gain corresponds to (clamped
 *  to the slider's range) — used to sync the thumb to the auto gain. */
export function gainToSlider(gain: number): number {
  return Math.min(100, Math.max(0, (100 * Math.log2(gain / 0.25)) / 8))
}
