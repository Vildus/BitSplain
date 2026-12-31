/** AV1 display conversion — a UI-chunk helper, deliberately outside
 *  the decoder. The decoder returns the visible Y/U/V planes and the
 *  sequence color metadata; turning those samples into RGBA for a
 *  canvas is presentation work, so it lives here and is fetched with
 *  the AV1 UI chunk. */
import type { Av1ColorConfig } from './sequence-header'
import type { Av1VideoSampleModel } from './model'

/** YUV (4:2:0 or 4:4:4) → display RGBA, nearest chroma. The
 *  subsampling and matrix/range come from the sequence header. MC_IDENTITY
 *  is full-range GBR (G=Y, B=Cb, R=Cr); otherwise the SDR BT.601/BT.709
 *  matrices apply (unspecified coefficients use the AV1 default). */
export function av1PlanesToRgba(
  y: Uint8Array,
  u: Uint8Array,
  v: Uint8Array,
  width: number,
  height: number,
  color?: Pick<
    Av1ColorConfig,
    'matrixCoefficients' | 'colorRange' | 'subsamplingX' | 'subsamplingY'
  > & { monoChrome?: boolean },
): Uint8Array {
  const out = new Uint8Array(width * height * 4)
  // Monochrome (the internal AVIF alpha path) has no chroma samples.
  // Display the luma plane as grayscale; callers that composite the
  // alpha auxiliary apply its Y values as the alpha channel.
  if (color?.monoChrome) {
    for (let i = 0; i < width * height; i++) {
      const value = y[i] ?? 0
      const o = i * 4
      out[o] = value
      out[o + 1] = value
      out[o + 2] = value
      out[o + 3] = 255
    }
    return out
  }
  const ssX = color?.subsamplingX ?? 1
  const ssY = color?.subsamplingY ?? 1
  const cw = (width + (1 << ssX) - 1) >> ssX
  const full = color?.colorRange === 1
  const identity = color?.matrixCoefficients === 0
  const bt709 = color?.matrixCoefficients === 1
  for (let row = 0; row < height; row++) {
    for (let col = 0; col < width; col++) {
      const ySample = y[row * width + col]!
      const uSample = u[(row >> ssY) * cw + (col >> ssX)]!
      const vSample = v[(row >> ssY) * cw + (col >> ssX)]!
      let r: number
      let g: number
      let b: number
      if (identity) {
        // MC_IDENTITY is full-range GBR: the AV1 planes are G, B, R.
        g = ySample
        b = uSample
        r = vSample
      } else {
        const yv = full ? ySample : ySample - 16
        const uv = uSample - 128
        const vv = vSample - 128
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

/** Apply a straight (non-premultiplied) alpha plane to an RGBA buffer.
 *  When the AVIF color item declares a `prem` reference to its alpha,
 *  the coded RGB is premultiplied: undo that in RGB space after the
 *  YUV→RGB conversion. `a === 0` has no recoverable color. */
export function applyAlphaPlane(
  rgba: Uint8Array,
  alpha: Uint8Array,
  premultiplied = false,
): Uint8Array {
  const out = rgba.slice()
  const count = Math.min(alpha.length, Math.floor(out.length / 4))
  for (let i = 0; i < count; i++) {
    const a = alpha[i]!
    const o = i * 4
    out[o + 3] = a
    if (!premultiplied) continue
    if (a === 0) {
      out[o] = 0
      out[o + 1] = 0
      out[o + 2] = 0
    } else {
      out[o] = Math.min(255, Math.round((out[o]! * 255) / a))
      out[o + 1] = Math.min(255, Math.round((out[o + 1]! * 255) / a))
      out[o + 2] = Math.min(255, Math.round((out[o + 2]! * 255) / a))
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
