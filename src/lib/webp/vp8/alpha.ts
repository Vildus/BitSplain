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
import { decodeImageStream } from '../decode-vp8l'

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

/** The decode's outcome: the plane plus the pixel-loop width (the
 *  space the alpha sub-image's webp:pixel steps' x/y live in —
 *  packed when its color-indexing transform bundles columns). */
export interface AlphaChunkResult {
  plane: Uint8Array
  residualWidth: number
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
    return {
      plane: unfilterAlpha(filter, bytes.subarray(dataStart, dataStart + needed), width, height),
      residualWidth: width,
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
  }
}
