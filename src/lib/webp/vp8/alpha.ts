/**
 * The ALPH chunk: a lossy WebP's alpha channel (RFC: the WebP
 * container spec). One header byte — method (0 = raw W×H bytes,
 * 1 = lossless/VP8L compressed), filter (the per-pixel prediction
 * the stored values are residuals of), pre-processing (level
 * reduction — parsed and reported; the default decode path ignores
 * it, like dwebp without -alpha_dither) — then the bitstream.
 *
 * The lossless payload is a VP8L image stream WITHOUT the chunk's
 * signature/dimension header (the dimensions come from the outer
 * image), with the alpha values in the GREEN channel. The whole
 * pipeline reuses our VP8L machinery — transforms, meta-huffman,
 * color cache, LZ77 — so the alpha's decode steps land in the step
 * log like any sub-image's.
 */
import type { DecodeStep } from '../../steps'
import { BitReader } from '../../bit-reader'
import { applyInverseTransforms, type TransformRecord } from '../transforms'
import { decodeImageStream, type WebpMetaPrefixInfo, type WebpTransformInfo } from '../decode-vp8l'

/** The spatial filter's prediction for pixel (x, y), reading the
 *  FINAL (unfiltered) plane's neighbors — exactly the value the
 *  unfilter adds the stored byte to. The filter-stage half of the
 *  hover's math; also the identity the unfilter itself implements
 *  (stored + this === the final byte, per pixel). */
export function alphaFilterPrediction(
  filter: number,
  plane: Uint8Array,
  width: number,
  x: number,
  y: number,
): number {
  const i = y * width + x
  if (filter === 0) return 0
  if (y === 0) {
    // Row 0 unfilters horizontally for every filter: a running sum
    // from the left.
    return x > 0 ? plane[i - 1]! : 0
  }
  if (filter === 1) {
    // Horizontal: the byte to the left (the column's first pixel
    // predicts from the byte above).
    return x > 0 ? plane[i - 1]! : plane[i - width]!
  }
  if (filter === 2) {
    // Vertical: the byte above.
    return plane[i - width]!
  }
  // Gradient: clip(left + top − top-left); the column's first pixel
  // predicts from the byte above.
  if (x === 0) return plane[i - width]!
  const g = plane[i - 1]! + plane[i - width]! - plane[i - width - 1]!
  return (g & ~0xff) === 0 ? g : g < 0 ? 0 : 255
}

/** The per-pixel prediction unfilters (libwebp filters.c — the
 *  stored bytes are residuals; the prediction comes from the
 *  already-unfiltered neighbors). */
function unfilterAlpha(
  filter: number,
  data: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  const out = new Uint8Array(width * height)
  const gradientPredictor = (a: number, b: number, c: number): number => {
    const g = a + b - c
    return (g & ~0xff) === 0 ? g : g < 0 ? 0 : 255
  }
  for (let y = 0; y < height; y++) {
    const row = y * width
    const prev = y > 0 ? row - width : -1
    if (filter === 1) {
      // Horizontal: running sum from the left, primed by the pixel
      // above on the first row.
      let pred = y > 0 ? out[prev]! : 0
      for (let x = 0; x < width; x++) {
        pred = (pred + data[row + x]!) & 0xff
        out[row + x] = pred
      }
    } else if (filter === 2) {
      // Vertical: the pixel above (the first row is horizontal).
      if (y === 0) {
        let pred = 0
        for (let x = 0; x < width; x++) {
          pred = (pred + data[x]!) & 0xff
          out[x] = pred
        }
      } else {
        for (let x = 0; x < width; x++) {
          out[row + x] = (out[prev + x]! + data[row + x]!) & 0xff
        }
      }
    } else if (filter === 3) {
      // Gradient: clip(left + top − top-left).
      if (y === 0) {
        let pred = 0
        for (let x = 0; x < width; x++) {
          pred = (pred + data[x]!) & 0xff
          out[x] = pred
        }
      } else {
        let top = out[prev]!
        let topLeft = top
        let left = top
        for (let x = 0; x < width; x++) {
          top = out[prev + x]!
          left = (data[row + x]! + gradientPredictor(left, top, topLeft)) & 0xff
          topLeft = top
          out[row + x] = left
        }
      }
    } else {
      // None: the stored bytes are the values. (Note the target
      // offset — out.set() defaults to 0, which would stamp every
      // row over row 0.)
      out.set(data.subarray(row, row + width), row)
    }
  }
  return out
}

/** The decode's outcome: the plane plus everything the Image tab's
 *  hover needs to explain a pixel — the pixel-loop width (the space
 *  the alpha sub-image's webp:pixel steps' x/y live in — packed when
 *  its color-indexing transform bundles columns), the reconstructed
 *  ARGB (post inverse transforms, pre green-extraction), the
 *  stream's own transform records (the predictor map for the
 *  prediction math), and the header's spatial filter id. */
export interface AlphaChunkResult {
  plane: Uint8Array
  residualWidth: number
  /** The reconstructed ARGB stream (green = the stored, pre-unfilter
   *  alpha bytes; the neighbors feed the predictor math). Empty for
   *  the raw method. */
  argb: Uint32Array
  /** The alpha sub-image's own transforms (bitstream read order). */
  transforms: WebpTransformInfo[]
  /** The ALPH header's spatial filter (0..3). */
  filter: number
  /** The bytes the spatial filter unfilters (for the raw method, the
   *  file's own bytes; for the compressed method, the reconstructed
   *  green channel). The hover's filter-stage math reads them. */
  stored: Uint8Array
  /** The stream's meta-prefix (the entropy image, when present). */
  metaPrefix: WebpMetaPrefixInfo
  /** The PRE-transform residual stream (the entropy decoder's own
   *  output) — the residual and prediction views' input. Empty for
   *  the raw method. */
  residualArgb: Uint32Array
}

/** Decode an ALPH chunk payload into a W×H alpha plane. Emits the
 *  header step and (for the compressed method) the whole VP8L
 *  sub-image's steps. */
export function* decodeAlphaChunk(
  bytes: Uint8Array,
  payloadStart: number,
  payloadEnd: number,
  width: number,
  height: number,
): Generator<DecodeStep, AlphaChunkResult> {
  const header = bytes[payloadStart]!
  const method = header & 0x03
  const filter = (header >> 2) & 0x03
  const preProcessing = (header >> 4) & 0x03
  const reserved = (header >> 6) & 0x03
  if (method > 1) throw new Error(`unsupported ALPH compression method ${method}`)
  if (preProcessing > 1) throw new Error(`unsupported ALPH pre-processing ${preProcessing}`)
  if (reserved !== 0) throw new Error('reserved ALPH header bits set (must be 0)')
  yield {
    type: 'webp:alpha-header',
    category: 'webpContainer',
    bitStart: payloadStart * 8,
    bitEnd: (payloadStart + 1) * 8,
    method,
    filter,
    preProcessing,
    description:
      `ALPH header: ${method === 0 ? 'raw bytes' : 'lossless (VP8L) compressed'}, ` +
      `filter ${['none', 'horizontal', 'vertical', 'gradient'][filter]}` +
      (preProcessing ? `, level-reduced (reported; not applied by the default decode — dwebp without -alpha_dither)` : ''),
  }

  const dataStart = payloadStart + 1
  if (method === 0) {
    // Raw W×H bytes, then the unfilter.
    const needed = width * height
    if (payloadEnd - dataStart < needed) {
      throw new Error(`ALPH raw data too short (${payloadEnd - dataStart} B, need ${needed})`)
    }
    const stored = bytes.slice(dataStart, dataStart + needed)
    return {
      plane: unfilterAlpha(filter, stored, width, height),
      residualWidth: width,
      argb: new Uint32Array(0),
      transforms: [],
      filter,
      stored,
      metaPrefix: { present: false, prefixBits: 0, mapWidth: 0, mapHeight: 0, numGroups: 1 },
      residualArgb: new Uint32Array(0),
    }
  }

  // The lossless method: a VP8L image stream (no signature, no
  // dimensions — they come from the outer image) with the alpha in
  // the green channel.
  const reader = new BitReader(bytes, dataStart * 8, payloadEnd * 8)
  const stream = yield* decodeImageStream(reader, width, height, true, 'alpha')
  const argb = applyInverseTransforms(
    stream.pixels,
    stream.transforms as TransformRecord[],
    height,
  )
  const alpha = new Uint8Array(width * height)
  for (let i = 0; i < alpha.length; i++) alpha[i] = (argb[i]! >>> 8) & 0xff
  return {
    plane: unfilterAlpha(filter, alpha, width, height),
    residualWidth: stream.residualWidth,
    argb,
    transforms: stream.transforms,
    filter,
    stored: alpha,
    metaPrefix: stream.metaPrefix,
    residualArgb: stream.pixels,
  }
}
