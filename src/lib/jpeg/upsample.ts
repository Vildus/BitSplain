/**
 * libjpeg's upsampling and color conversion, ported faithfully:
 * - h2v1/h2v2 "fancy" triangular upsampling (jdsample.c) — the
 *   default for subsampled chroma. Edge rows/columns use the special
 *   cases from the C code; the row context above/below an image edge
 *   is the duplicated edge row (jdmainct.c's funny pointers).
 * - int_upsample (box replication) for unusual sampling ratios.
 * - YCbCr→RGB (jdcolor.c/jdcolext.c): the fixed-point tables with
 *   SCALEBITS 16 and range-limit clamping.
 */

/** Upsample one component plane to full resolution. */
export function upsamplePlane(
  plane: Uint8Array,
  planeStride: number,
  downsampledWidth: number,
  downsampledHeight: number,
  hExpand: number,
  vExpand: number,
  outputWidth: number,
): Uint8Array {
  const out = new Uint8Array(outputWidth * downsampledHeight * vExpand)
  const row = (r: number): number => Math.max(0, Math.min(downsampledHeight - 1, r))

  if (hExpand === 1 && vExpand === 1) {
    for (let y = 0; y < downsampledHeight; y++) {
      out.set(plane.subarray(y * planeStride, y * planeStride + outputWidth), y * outputWidth)
    }
    return out
  }

  if (hExpand === 2 && vExpand === 1) {
    // h2v1_fancy_upsample (jdsample.c): 3/4 nearer + 1/4 further.
    for (let y = 0; y < downsampledHeight; y++) {
      const src = y * planeStride
      const dst = y * outputWidth
      // Special case: first column.
      let invalue = plane[src]!
      out[dst] = invalue
      out[dst + 1] = (invalue * 3 + plane[src + 1]! + 2) >> 2
      // General case.
      for (let i = 1; i < downsampledWidth - 1; i++) {
        invalue = plane[src + i]! * 3
        out[dst + 2 * i] = (invalue + plane[src + i - 1]! + 1) >> 2
        out[dst + 2 * i + 1] = (invalue + plane[src + i + 1]! + 2) >> 2
      }
      // Special case: last column.
      invalue = plane[src + downsampledWidth - 1]!
      out[dst + 2 * (downsampledWidth - 1)] =
        (invalue * 3 + plane[src + downsampledWidth - 2]! + 1) >> 2
      out[dst + 2 * downsampledWidth - 1] = invalue
    }
    return out
  }

  if (hExpand === 1 && vExpand === 2) {
    // h1v2_fancy_upsample: 3/4 nearer row + 1/4 further row.
    for (let y = 0; y < downsampledHeight; y++) {
      const src = y * planeStride
      for (const [context, bias] of [
        [row(y - 1), 1],
        [row(y + 1), 2],
      ] as const) {
        const dst = (2 * y + (bias === 1 ? 0 : 1)) * outputWidth
        const ctx = context * planeStride
        for (let i = 0; i < downsampledWidth; i++) {
          const sum = plane[src + i]! * 3 + plane[ctx + i]!
          out[dst + i] = (sum + bias) >> 2
        }
      }
    }
    return out
  }

  if (hExpand === 2 && vExpand === 2) {
    // h2v2_fancy_upsample: 9/16, 3/16, 3/16, 1/16 overall.
    for (let y = 0; y < downsampledHeight; y++) {
      const src = y * planeStride
      const above = row(y - 1) * planeStride
      const below = row(y + 1) * planeStride
      for (const v of [0, 1] as const) {
        const ctx = v === 0 ? above : below
        const dst = (2 * y + v) * outputWidth
        // Special case: first column.
        let thisSum = plane[src]! * 3 + plane[ctx]!
        let nextSum = plane[src + 1]! * 3 + plane[ctx + 1]!
        out[dst] = (thisSum * 4 + 8) >> 4
        out[dst + 1] = (thisSum * 3 + nextSum + 7) >> 4
        let lastSum = thisSum
        thisSum = nextSum
        // General case.
        for (let i = 1; i < downsampledWidth - 1; i++) {
          nextSum = plane[src + i + 1]! * 3 + plane[ctx + i + 1]!
          out[dst + 2 * i] = (thisSum * 3 + lastSum + 8) >> 4
          out[dst + 2 * i + 1] = (thisSum * 3 + nextSum + 7) >> 4
          lastSum = thisSum
          thisSum = nextSum
        }
        // Special case: last column.
        out[dst + 2 * (downsampledWidth - 1)] = (thisSum * 3 + lastSum + 8) >> 4
        out[dst + 2 * downsampledWidth - 1] = (thisSum * 4 + 7) >> 4
      }
    }
    return out
  }

  // int_upsample: box replication, to outputWidth.
  for (let y = 0; y < downsampledHeight; y++) {
    const src = y * planeStride
    const dst = y * vExpand * outputWidth
    for (let outRow = 0; outRow < vExpand; outRow++) {
      const d = dst + outRow * outputWidth
      let at = 0
      for (let i = 0; i < downsampledWidth; i++) {
        for (let h = 0; h < hExpand; h++) {
          if (at >= outputWidth) break
          out[d + at++] = plane[src + i]!
        }
      }
      // Pad any remaining columns (outputWidth not a multiple).
      while (at < outputWidth) {
        out[d + at] = out[d + at - 1] ?? 0
        at++
      }
    }
  }
  return out
}

// ---- YCbCr → RGB (jdcolor.c) ----

const SCALEBITS = 16
const ONE_HALF = 1 << (SCALEBITS - 1)
/** C's FIX(x): (JLONG)(x * 65536 + 0.5) — a TRUNCATING cast. */
const fix = (x: number): number => Math.trunc(x * (1 << SCALEBITS) + 0.5)

/** Cr→R offset per Cr value (nearest int to 1.40200 * x). */
const CR_R = new Int32Array(256)
/** Cb→B offset per Cb value (nearest int to 1.77200 * x). */
const CB_B = new Int32Array(256)
/** Cr→G, scaled up -0.71414 * x. */
const CR_G = new Float64Array(256)
/** Cb→G, scaled up -0.34414 * x + ONE_HALF. */
const CB_G = new Float64Array(256)
for (let i = 0; i < 256; i++) {
  const x = i - 128
  CR_R[i] = Math.floor((fix(1.402) * x + ONE_HALF) / (1 << SCALEBITS))
  CB_B[i] = Math.floor((fix(1.772) * x + ONE_HALF) / (1 << SCALEBITS))
  CR_G[i] = -fix(0.71414) * x
  CB_G[i] = -fix(0.34414) * x + ONE_HALF
}

/** libjpeg's sample_range_limit for the color conversion: plain clamp. */
function clamp(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v
}

/**
 * Convert full-resolution Y/Cb/Cr planes to RGBA. Planes are
 * outputWidth × outputHeight each (already upsampled).
 */
export function yccToRgba(
  y: Uint8Array,
  cb: Uint8Array,
  cr: Uint8Array,
  outputWidth: number,
  pixelCount: number,
  out: Uint8Array,
): void {
  for (let i = 0; i < pixelCount; i++) {
    const yy = y[i]!
    const cbb = cb[i]!
    const crr = cr[i]!
    const at = i * 4
    out[at] = clamp(yy + CR_R[crr])
    out[at + 1] = clamp(yy + Math.floor((CB_G[cbb]! + CR_G[crr]!) / (1 << SCALEBITS)))
    out[at + 2] = clamp(yy + CB_B[cbb])
    out[at + 3] = 255
  }
  void outputWidth
}
