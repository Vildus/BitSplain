/**
 * The animated WebP compositor (S6) — libwebp's anim_decode.c
 * semantics, byte-exact: frames decode lazily (GIF pattern) and
 * composite onto a canvas-sized RGBA buffer.
 *
 * The rules (mirroring WebPAnimDecoderGetNext):
 * - The canvas starts fully TRANSPARENT (the ANIM background color is
 *   a viewer hint, not composited).
 * - A frame is a KEY FRAME when it is the first, or covers the whole
 *   canvas with no alpha or no-blend, or follows a dispose-to-
 *   background frame that was full-canvas or itself key. Key frames
 *   never blend; a partial key frame first clears the dirty rects
 *   (every frame rect since the last key frame) to transparent.
 * - Non-key frames: apply the previous frame's disposal (zero its
 *   rect), then decode into the frame's rect and alpha-blend the
 *   non-opaque pixels against the backdrop that was there (the
 *   integer source-over of BlendPixelNonPremult), or overwrite when
 *   the flags say no-blend.
 * - Disposal after showing: keep, or zero the frame's rect.
 */
import type { DecodeStep } from '../steps'
import { decodeAlphaChunk, type AlphaChunkResult } from './vp8/alpha'
import { decodeVp8Keyframe } from './vp8/mb-modes'
import {
  decodeVp8lImage,
  type WebpAnimFrameEntry,
  type WebpDecodeResult,
} from './decode-vp8l'
import { applyInverseTransforms, argbToRgba, type TransformRecord } from './transforms'

/** One cached, decoded frame (GIF pattern — bounded cache on the
 * container model). */
export interface WebpFrameData {
  index: number
  /** The frame's own decode steps (spliced after the container's). */
  steps: DecodeStep[]
  /** The frame's still-decode result (frame-sized). */
  result: WebpDecodeResult
  /** The canvas while this frame is shown (canvas-sized RGBA). */
  canvasShown: Uint8Array
  /** The canvas after this frame's disposal. */
  canvasAfter: Uint8Array
  /** The canvas BEFORE this frame composited (the decode-progress
   *  reveal's backdrop — what undecoded rows still show). */
  canvasBefore: Uint8Array
  /** The compositor's key-frame verdict. */
  isKey: boolean
}

/** The exact integer source-over of libwebp's BlendPixelNonPremult
 * (RGBA, not pre-multiplied). */
function blendPixel(src: number, dst: number): number {
  const srcA = (src >>> 24) & 0xff
  if (srcA === 0) return dst
  const dstA = (dst >>> 24) & 0xff
  // dst_factor_a = (dst_a * (256 - src_a)) >> 8.
  const dstFactorA = (dstA * (256 - srcA)) >> 8
  const blendA = srcA + dstFactorA
  // Integer division, exactly as C's (1UL << 24) / blend_a — a float
  // here rounds the blend up by one.
  const scale = Math.floor((1 << 24) / blendA)
  const channel = (shift: number): number => {
    const srcCh = (src >>> shift) & 0xff
    const dstCh = (dst >>> shift) & 0xff
    return (((srcCh * srcA + dstCh * dstFactorA) * scale) >> 24) & 0xff
  }
  return channel(0) | (channel(8) << 8) | (channel(16) << 16) | (blendA << 24)
}

/** Whether the compositor treats frame `i` as a key frame (the
 * libwebp rule — computable from the container records alone). */
export function animIsKeyFrame(
  frames: readonly WebpAnimFrameEntry[],
  i: number,
  canvasW: number,
  canvasH: number,
): boolean {
  const full = (f: WebpAnimFrameEntry): boolean =>
    f.x === 0 && f.y === 0 && f.width === canvasW && f.height === canvasH
  const f = frames[i]!
  if (i === 0) return true
  const prev = frames[i - 1]!
  if ((!f.hasAlpha || f.noBlend) && full(f)) return true
  return prev.disposeBackground && (full(prev) || animIsKeyFrame(frames, i - 1, canvasW, canvasH))
}

/** Decode one frame's image (its own step log, GIF-style lazy). */
export function* decodeFrameSteps(
  bytes: Uint8Array,
  frame: WebpAnimFrameEntry,
): Generator<DecodeStep, WebpDecodeResult> {
  if (frame.format === 'lossless') {
    const result = yield* decodeVp8lImage(bytes, frame.image.byteStart, frame.image.byteEnd)
    if (result.width !== frame.width || result.height !== frame.height) {
      throw new Error(
        `frame ${frame.index}'s image (${result.width}×${result.height}) differs from its ANMF header (${frame.width}×${frame.height})`,
      )
    }
    return result
  }
  // Lossy, in file order: the ALPH alpha (at the frame's own dims)
  // first, then the VP8 keyframe.
  let alpha: AlphaChunkResult | null = null
  if (frame.alph) {
    alpha = yield* decodeAlphaChunk(
      bytes,
      frame.alph.byteStart,
      frame.alph.byteEnd,
      frame.width,
      frame.height,
    )
  }
  const keyframe = yield* decodeVp8Keyframe(bytes, frame.image.byteStart, frame.image.byteEnd)
  if (keyframe.header.width !== frame.width || keyframe.header.height !== frame.height) {
    throw new Error(
      `frame ${frame.index}'s image (${keyframe.header.width}×${keyframe.header.height}) differs from its ANMF header (${frame.width}×${frame.height})`,
    )
  }
  if (!alpha) {
    return {
      width: frame.width,
      height: frame.height,
      alphaIsUsed: false,
      byteStart: frame.image.byteStart,
      byteEnd: frame.image.byteEnd,
      residualWidth: frame.width,
      pixels: new Uint32Array(0),
      transforms: [],
      metaPrefix: { present: false, prefixBits: 0, mapWidth: 0, mapHeight: 0, numGroups: 1 },
      colorCacheBits: 0,
      vp8: keyframe,
      alphaArgb: new Uint32Array(0),
      alphaTransforms: [],
      alphaFilter: 0,
      alphaStored: new Uint8Array(0),
      alphaMetaPrefix: { present: false, prefixBits: 0, mapWidth: 0, mapHeight: 0, numGroups: 1 },
      alphaResidualArgb: new Uint32Array(0),
      alphaResidualWidth: 0,
    }
  }
  const pixels = keyframe.pixels.slice()
  let alphaIsUsed = false
  for (let i = 0; i < alpha.plane.length; i++) {
    pixels[i * 4 + 3] = alpha.plane[i]!
    if (alpha.plane[i]! !== 255) alphaIsUsed = true
  }
  return {
    width: frame.width,
    height: frame.height,
    alphaIsUsed,
    byteStart: frame.image.byteStart,
    byteEnd: frame.image.byteEnd,
    residualWidth: frame.width,
    pixels: new Uint32Array(0),
    transforms: [],
    metaPrefix: { present: false, prefixBits: 0, mapWidth: 0, mapHeight: 0, numGroups: 1 },
    colorCacheBits: 0,
    vp8: keyframe,
    alphaPlane: alpha.plane,
    alphaResidualWidth: alpha.residualWidth,
    alphaArgb: alpha.argb,
    alphaTransforms: alpha.transforms,
    alphaFilter: alpha.filter,
    alphaStored: alpha.stored,
    alphaMetaPrefix: alpha.metaPrefix,
    alphaResidualArgb: alpha.residualArgb,
    pixelsOverride: pixels,
  }
}

/** The frame's decoded RGBA (the still decoders' output; VP8L goes
 * through the inverse transforms, like the model's own pixels). */
export function frameRgba(result: WebpDecodeResult): Uint8Array {
  if (result.pixelsOverride) return result.pixelsOverride
  if (result.vp8) return result.vp8.pixels
  const argb = applyInverseTransforms(
    result.pixels,
    result.transforms as TransformRecord[],
    result.height,
  )
  return argbToRgba(argb, result.width, result.height)
}

/** Composite the frame's pixels onto the canvas (mutating it) and
 * return the canvas states. */
export function compositeFrame(
  canvas: Uint8Array,
  frame: WebpAnimFrameEntry,
  pixels: Uint8Array,
  isKey: boolean,
  frames: readonly WebpAnimFrameEntry[],
  canvasW: number,
  canvasH: number,
): { canvasShown: Uint8Array; canvasAfter: Uint8Array; canvasBefore: Uint8Array } {
  const canvasBefore = canvas.slice()
  if (isKey) {
    // Clear the dirty rects (every frame rect since the last key
    // frame) to transparent — libwebp's ClearDirtyCanvas. Full-canvas
    // key frames skip it (they overwrite everything anyway).
    const full = frame.x === 0 && frame.y === 0 && frame.width === canvasW && frame.height === canvasH
    if (!full) {
      for (let k = frame.index - 1; k >= 0; k--) {
        if (animIsKeyFrame(frames, k, canvasW, canvasH)) break
        zeroRect(canvas, canvasW, frames[k]!.x, frames[k]!.y, frames[k]!.width, frames[k]!.height)
      }
    }
    // Key frames never blend: overwrite.
    blit(canvas, canvasW, frame, pixels, false, null)
  } else {
    const prev = frames[frame.index - 1]!
    if (prev.disposeBackground) {
      zeroRect(canvas, canvasW, prev.x, prev.y, prev.width, prev.height)
    }
    // The backdrop the frame blends against: the canvas in its rect
    // at this moment (post the previous frame's disposal).
    blit(canvas, canvasW, frame, pixels, !frame.noBlend, canvas)
  }
  const canvasShown = canvas.slice()
  if (frame.disposeBackground) {
    zeroRect(canvas, canvasW, frame.x, frame.y, frame.width, frame.height)
  }
  return { canvasShown, canvasAfter: canvas.slice(), canvasBefore }
}

function zeroRect(buf: Uint8Array, canvasW: number, x: number, y: number, w: number, h: number): void {
  for (let row = y; row < y + h; row++) {
    buf.fill(0, (row * canvasW + x) * 4, (row * canvasW + x + w) * 4)
  }
}

/** Write the frame's pixels into the canvas at its rect — plain
 * overwrite, or alpha-blending the non-opaque pixels against the
 * backdrop that preceded them. */
function blit(
  canvas: Uint8Array,
  canvasW: number,
  frame: WebpAnimFrameEntry,
  pixels: Uint8Array,
  blend: boolean,
  backdrop: Uint8Array | null,
): void {
  for (let row = 0; row < frame.height; row++) {
    const canvasRow = (frame.y + row) * canvasW + frame.x
    for (let col = 0; col < frame.width; col++) {
      const o = (canvasRow + col) * 4
      const s = (row * frame.width + col) * 4
      const srcA = pixels[s + 3]!
      if (blend && srcA !== 255 && backdrop) {
        // Pack src/dst, blend, unpack (the integer source-over).
        const src = pixels[s]! | (pixels[s + 1]! << 8) | (pixels[s + 2]! << 16) | (srcA << 24)
        const dst =
          backdrop[o]! | (backdrop[o + 1]! << 8) | (backdrop[o + 2]! << 16) | (backdrop[o + 3]! << 24)
        const out = blendPixel(src, dst)
        canvas[o] = out & 0xff
        canvas[o + 1] = (out >>> 8) & 0xff
        canvas[o + 2] = (out >>> 16) & 0xff
        canvas[o + 3] = (out >>> 24) & 0xff
      } else {
        canvas[o] = pixels[s]!
        canvas[o + 1] = pixels[s + 1]!
        canvas[o + 2] = pixels[s + 2]!
        canvas[o + 3] = pixels[s + 3]!
      }
    }
  }
}
