/** AV1 display conversion — a UI-chunk helper, deliberately outside
 *  the decoder. The decoder returns the visible Y/U/V planes and the
 *  sequence color metadata; turning those samples into RGBA for a
 *  canvas is presentation work, so it lives here and is fetched with
 *  the AV1 UI chunk. */
import type { Av1ColorConfig } from './sequence-header'
import type { Av1VideoSampleModel } from './model'

/** YUV 4:2:0 → display RGBA, nearest chroma. The matrix/range come
 *  from the sequence header; unsupported HDR/BT.2020 combinations are
 *  rejected by the decoder before a frame model exists, so this only
 *  handles the SDR BT.601/BT.709 cases (unspecified coefficients use
 *  BT.601, the AV1 default). */
export function av1PlanesToRgba(
  y: Uint8Array,
  u: Uint8Array,
  v: Uint8Array,
  width: number,
  height: number,
  color?: Pick<Av1ColorConfig, 'matrixCoefficients' | 'colorRange'>,
): Uint8Array {
  const out = new Uint8Array(width * height * 4)
  const cw = (width + 1) >> 1
  const full = color?.colorRange === 1
  const bt709 = color?.matrixCoefficients === 1
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      const ySample = y[row * width + col]!
      const uSample = u[(row >> 1) * cw + (col >> 1)]!
      const vSample = v[(row >> 1) * cw + (col >> 1)]!
      const yv = full ? ySample : ySample - 16
      const uv = uSample - 128
      const vv = vSample - 128
      let r: number
      let g: number
      let b: number
      if (full) {
        if (bt709) {
          r = yv + 1.5748 * vv
          g = yv - 0.1873 * uv - 0.4681 * vv
          b = yv + 1.8556 * uv
        } else {
          r = yv + 1.402 * vv
          g = yv - 0.344136 * uv - 0.714136 * vv
          b = yv + 1.772 * uv
        }
      } else if (bt709) {
        const ys = 1.164384 * yv
        r = ys + 1.792741 * vv
        g = ys - 0.213249 * uv - 0.532909 * vv
        b = ys + 2.112402 * uv
      } else {
        const ys = 1.164384 * yv
        r = ys + 1.596027 * vv
        g = ys - 0.391762 * uv - 0.812968 * vv
        b = ys + 2.017232 * uv
      }
      const o = (row * width + col) * 4
      out[o] = r < 0 ? 0 : r > 255 ? 255 : Math.round(r)
      out[o + 1] = g < 0 ? 0 : g > 255 ? 255 : Math.round(g)
      out[o + 2] = b < 0 ? 0 : b > 255 ? 255 : Math.round(b)
      out[o + 3] = 255
    }
  }
  return out
}

/** One display buffer per decoded sample, cached on the model object
 *  so switching away from and back to `final` never reconverts. */
const displayCache = new WeakMap<Av1VideoSampleModel, Uint8Array>()
export function av1DisplayPixels(model: Av1VideoSampleModel): Uint8Array {
  const cached = displayCache.get(model)
  if (cached) return cached
  const pixels = av1PlanesToRgba(
    model.y,
    model.u,
    model.v,
    model.width,
    model.height,
    model.color,
  )
  displayCache.set(model, pixels)
  return pixels
}
