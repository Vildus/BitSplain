/**
 * The four VP8L inverse transforms, applied in reverse bitstream order.
 *
 * Everything operates on packed ARGB uint32 pixels (alpha 31..24, red
 * 23..16, green 15..8, blue 7..0). All transforms are row-local (the
 * predictor reads the previous row only), which is what lets the Image
 * tab finalize rows one scanline at a time.
 */
import type { WebpTransformType } from '../steps'
import { divRoundUp } from './constants'

export interface TransformRecord {
  type: WebpTransformType
  /** Block size exponent + 2 (predictor / cross-color): block = 1 << sizeBits. */
  sizeBits?: number
  /** The sub-image (block map / palette deltas), as decoded pixels. */
  map?: Uint32Array
  mapWidth?: number
  mapHeight?: number
  /** color-indexing */
  colorTableSize?: number
  /** Cumulative-summed palette (color-indexing). */
  palette?: Uint32Array
  /** Pixel-bundling width bits (color-indexing; 0 = none). */
  widthBits?: number
  /** Image width BEFORE this transform (color-indexing expands back to it). */
  widthOut: number
  /** Image width AFTER this transform (color-indexing subsamples). */
  widthIn: number
  /** Steps this transform's read consumed (log range). */
  bitStart: number
  bitEnd: number
}

function channel(v: number, shift: number): number {
  return (v >>> shift) & 0xff
}

function packChannels(a: number, r: number, g: number, b: number): number {
  return ((a & 0xff) << 24) | ((r & 0xff) << 16) | ((g & 0xff) << 8) | (b & 0xff)
}

/** Per-channel average, floor((a + b) / 2), as the spec's Average2. */
function average2(a: number, b: number): number {
  return packChannels(
    (channel(a, 24) + channel(b, 24)) >> 1,
    (channel(a, 16) + channel(b, 16)) >> 1,
    (channel(a, 8) + channel(b, 8)) >> 1,
    (channel(a, 0) + channel(b, 0)) >> 1,
  )
}

function clamp255(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v
}

/**
 * The 14 prediction modes. Border rules are handled by the caller: the
 * top-left pixel predicts black, the top row uses L, the leftmost column
 * uses T, and the rightmost column's TR is the row's leftmost pixel.
 */
export function predictWithMode(
  mode: number,
  l: number,
  t: number,
  tr: number,
  tl: number,
): number {
  switch (mode) {
    case 0:
      return 0xff000000
    case 1:
      return l
    case 2:
      return t
    case 3:
      return tr
    case 4:
      return tl
    case 5:
      return average2(average2(l, tr), t)
    case 6:
      return average2(l, tl)
    case 7:
      return average2(l, t)
    case 8:
      return average2(tl, t)
    case 9:
      return average2(t, tr)
    case 10:
      return average2(average2(l, tl), average2(t, tr))
    case 11: {
      // Select: per channel, p = L + T - TL; pick whichever of L/T is
      // closer to p (Manhattan distance summed over the channels).
      let pl = 0
      let pt = 0
      for (let shift = 0; shift <= 24; shift += 8) {
        const lc = channel(l, shift)
        const tc = channel(t, shift)
        const tlc = channel(tl, shift)
        const p = lc + tc - tlc
        pl += Math.abs(p - lc)
        pt += Math.abs(p - tc)
      }
      return pl < pt ? l : t
    }
    case 12: {
      // ClampAddSubtractFull(L, T, TL) per channel.
      let out = 0
      for (let shift = 0; shift <= 24; shift += 8) {
        const c = clamp255(channel(l, shift) + channel(t, shift) - channel(tl, shift))
        out |= c << shift
      }
      return out
    }
    default: {
      // 13: ClampAddSubtractHalf(Average2(L, T), TL) per channel.
      const avg = average2(l, t)
      let out = 0
      for (let shift = 0; shift <= 24; shift += 8) {
        const a = channel(avg, shift)
        const b = channel(tl, shift)
        // C integer division truncates toward zero.
        const c = clamp255(a + Math.trunc((a - b) / 2))
        out |= c << shift
      }
      return out
    }
  }
}

/** residual + pred, per channel, mod 256 (the predictor transform inverse). */
export function addPixels(residual: number, pred: number): number {
  return packChannels(
    channel(residual, 24) + channel(pred, 24),
    channel(residual, 16) + channel(pred, 16),
    channel(residual, 8) + channel(pred, 8),
    channel(residual, 0) + channel(pred, 0),
  )
}

/** ColorTransformDelta: signed 3.5 fixed-point multiply, (t * c) >> 5. */
function colorTransformDelta(t: number, c: number): number {
  return ((t * c) >> 5) | 0
}

function toSigned(v: number): number {
  return v >= 128 ? v - 256 : v
}

export function inversePredictor(
  img: Uint32Array,
  width: number,
  height: number,
  map: Uint32Array,
  mapWidth: number,
  sizeBits: number,
): Uint32Array {
  const out = new Uint32Array(img.length)
  for (let y = 0; y < height; y++) {
    const row = y * width
    for (let x = 0; x < width; x++) {
      const residual = img[row + x]!
      let pred: number
      if (y === 0 && x === 0) pred = 0xff000000
      else if (y === 0) pred = out[x - 1]!
      else if (x === 0) pred = out[row - width]!
      else {
        const block = (y >> sizeBits) * mapWidth + (x >> sizeBits)
        const mode = channel(map[block]!, 8)
        const l = out[row + x - 1]!
        const t = out[row - width + x]!
        // Rightmost column: TR wraps to the row's leftmost pixel.
        const tr = x === width - 1 ? out[row]! : out[row - width + x + 1]!
        const tl = out[row - width + x - 1]!
        pred = predictWithMode(mode, l, t, tr, tl)
      }
      out[row + x] = addPixels(residual, pred)
    }
  }
  return out
}

export function inverseCrossColor(
  img: Uint32Array,
  width: number,
  height: number,
  map: Uint32Array,
  mapWidth: number,
  sizeBits: number,
): Uint32Array {
  const out = img.slice()
  for (let y = 0; y < height; y++) {
    const row = y * width
    for (let x = 0; x < width; x++) {
      const block = (y >> sizeBits) * mapWidth + (x >> sizeBits)
      const cte = map[block]!
      // The element packs as pixel: red = red_to_blue, green =
      // green_to_blue, blue = green_to_red.
      const greenToRed = toSigned(channel(cte, 0))
      const greenToBlue = toSigned(channel(cte, 8))
      const redToBlue = toSigned(channel(cte, 16))
      const px = img[row + x]!
      const green = toSigned(channel(px, 8))
      const red = channel(px, 16)
      const blue = channel(px, 0)
      // new_red = red + delta(g2r, green); new_blue uses the NEW red —
      // passed as int8 (the spec's "uint8 → int8 conversion required",
      // matching libwebp's (int8_t)new_red).
      const newRed = (red + colorTransformDelta(greenToRed, green)) & 0xff
      const newBlue =
        (blue + colorTransformDelta(greenToBlue, green) + colorTransformDelta(redToBlue, toSigned(newRed))) &
        0xff
      out[row + x] = (px & 0xff00ff00) | (newRed << 16) | newBlue
    }
  }
  return out
}

export function inverseSubtractGreen(img: Uint32Array): Uint32Array {
  const out = img.slice()
  for (let i = 0; i < img.length; i++) {
    const px = img[i]!
    const green = channel(px, 8)
    out[i] =
      (px & 0xff00ff00) |
      (((channel(px, 16) + green) & 0xff) << 16) |
      ((channel(px, 0) + green) & 0xff)
  }
  return out
}

/**
 * Color-indexing inverse: each packed pixel's green byte holds
 * 1 << widthBits indices (2, 4 or 8 bits each, first pixel in the least
 * significant bits). Out-of-range indices decode to transparent black.
 */
export function inverseColorIndexing(
  img: Uint32Array,
  packedWidth: number,
  height: number,
  palette: Uint32Array,
  widthBits: number,
  outWidth: number,
): Uint32Array {
  if (widthBits === 0) {
    // One index per pixel, unbundled.
    const out = new Uint32Array(img.length)
    for (let i = 0; i < img.length; i++) {
      const idx = channel(img[i]!, 8)
      out[i] = idx < palette.length ? palette[idx]! : 0
    }
    return out
  }
  const bitDepth = 8 >> widthBits
  const pixelsPerBundle = 1 << widthBits
  const mask = (1 << bitDepth) - 1
  const out = new Uint32Array(outWidth * height)
  for (let y = 0; y < height; y++) {
    const row = y * packedWidth
    for (let x = 0; x < outWidth; x++) {
      const bundle = img[row + (x >> widthBits)]!
      const sub = x & (pixelsPerBundle - 1)
      const idx = (channel(bundle, 8) >> (sub * bitDepth)) & mask
      out[y * outWidth + x] = idx < palette.length ? palette[idx]! : 0
    }
  }
  return out
}

/** The palette is delta-coded: entry i = entry i-1 + raw i, per channel. */
export function paletteFromDeltas(raw: Uint32Array): Uint32Array {
  const palette = new Uint32Array(raw.length)
  let prev = 0
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i]!
    const entry = packChannels(
      channel(prev, 24) + channel(r, 24),
      channel(prev, 16) + channel(r, 16),
      channel(prev, 8) + channel(r, 8),
      channel(prev, 0) + channel(r, 0),
    )
    palette[i] = entry
    prev = entry
  }
  return palette
}

/**
 * Apply the whole inverse chain: transforms were read in bitstream order,
 * so they are undone last-read-first. Widths evolve through the chain
 * (color-indexing subsamples for everything read after it).
 */
export function applyInverseTransforms(
  residual: Uint32Array,
  transforms: TransformRecord[],
  height: number,
): Uint32Array {
  let img = residual
  let width = residual.length / height | 0
  for (let i = transforms.length - 1; i >= 0; i--) {
    const tr = transforms[i]!
    switch (tr.type) {
      case 'predictor':
        img = inversePredictor(img, width, height, tr.map!, tr.mapWidth!, tr.sizeBits!)
        break
      case 'cross-color':
        img = inverseCrossColor(img, width, height, tr.map!, tr.mapWidth!, tr.sizeBits!)
        break
      case 'subtract-green':
        img = inverseSubtractGreen(img)
        break
      case 'color-indexing':
        img = inverseColorIndexing(img, width, height, tr.palette!, tr.widthBits ?? 0, tr.widthOut)
        width = tr.widthOut
        break
    }
  }
  return img
}

/**
 * The PREDICTION image: what the predictor map's modes would predict
 * for every pixel, computed from the RECONSTRUCTED image's real
 * neighbors — the same edge rules the decoder applies (the corner
 * seed, left along row 0, above down column 0, TR wrapping to the
 * row start at the right edge), but reading the completed image
 * instead of the values being reconstructed. This is exactly the
 * per-pixel math the Image tab's hover shows, and the PNG prediction
 * view's semantics: prediction + residual === the image, per pixel,
 * by construction (inversePredictor of (image − this) === image).
 */
export function predictedImage(
  img: Uint32Array,
  width: number,
  height: number,
  map: Uint32Array,
  mapWidth: number,
  sizeBits: number,
): Uint32Array {
  const out = new Uint32Array(img.length)
  for (let y = 0; y < height; y++) {
    const row = y * width
    for (let x = 0; x < width; x++) {
      if (y === 0 && x === 0) {
        out[row] = 0xff000000
      } else if (y === 0) {
        out[row + x] = img[row + x - 1]!
      } else if (x === 0) {
        out[row + x] = img[row - width]!
      } else {
        const block = (y >> sizeBits) * mapWidth + (x >> sizeBits)
        const mode = channel(map[block]!, 8)
        const l = img[row + x - 1]!
        const t = img[row - width + x]!
        // Rightmost column: TR wraps to the row's leftmost pixel.
        const tr = x === width - 1 ? img[row]! : img[row - width + x + 1]!
        const tl = img[row - width + x - 1]!
        out[row + x] = predictWithMode(mode, l, t, tr, tl)
      }
    }
  }
  return out
}

/** The packed width a color-indexing transform reduces `width` to. */
export function packedWidth(width: number, colorTableSize: number): {
  widthBits: number
  packed: number
} {
  const widthBits =
    colorTableSize <= 2 ? 3 : colorTableSize <= 4 ? 2 : colorTableSize <= 16 ? 1 : 0
  return { widthBits, packed: divRoundUp(width, 1 << widthBits) }
}

/** uint32 ARGB pixels → RGBA bytes (r, g, b, a per pixel, canvas order). */
export function argbToRgba(pixels: Uint32Array, width: number, height: number): Uint8Array {
  const out = new Uint8Array(pixels.length * 4)
  for (let i = 0; i < pixels.length; i++) {
    const px = pixels[i]!
    out[i * 4] = channel(px, 16)
    out[i * 4 + 1] = channel(px, 8)
    out[i * 4 + 2] = channel(px, 0)
    out[i * 4 + 3] = channel(px, 24)
  }
  void width
  void height
  return out
}
