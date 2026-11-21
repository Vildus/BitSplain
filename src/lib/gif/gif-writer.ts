/**
 * A deterministic GIF file writer — the test/sample counterpart of the
 * decoder. It emits files PIL can read (mutual oracle) and, unlike any
 * real encoder, gives full control over the quirks: interlace, local
 * color tables, mid-stream LZW clears, per-frame disposal and
 * transparency, and the loop-count extension.
 */
import { encodeGifLzw } from './lzw'
import { interlaceSource } from './interlace'

export interface GifWriterFrame {
  /** Raster-order palette indices. */
  pixels: Uint8Array
  width: number
  height: number
  left?: number
  top?: number
  /** Local color table (RGB triples); omit to use the global one. */
  palette?: Uint8Array
  interlaced?: boolean
  delayCs?: number
  disposal?: number
  transparentIndex?: number
  /** LZW minimum code size (default: derived from the palette). */
  minCodeSize?: number
  /** Force a dictionary clear every N additions (quirk fixtures). */
  clearEvery?: number
}

export interface GifWriterOptions {
  screenWidth?: number
  screenHeight?: number
  backgroundIndex?: number
  loopCount?: number
  comment?: string
}

function paletteBits(entries: number): number {
  // Smallest 2^(n+1) ≥ entries, as the 3-bit size field.
  let n = 0
  while (2 * (1 << n) < entries) n++
  return n
}

export function writeGif(
  frames: GifWriterFrame[],
  globalPalette: Uint8Array,
  options: GifWriterOptions = {},
): Uint8Array {
  if (frames.length === 0) throw new Error('a GIF needs at least one frame')
  const out: number[] = []
  const push = (...bs: number[]) => out.push(...bs)
  const pushU16 = (v: number) => push(v & 0xff, (v >> 8) & 0xff)

  const w0 = frames[0]!
  const screenWidth = options.screenWidth ?? w0.width
  const screenHeight = options.screenHeight ?? w0.height

  // Header + logical screen descriptor.
  for (const ch of 'GIF89a') push(ch.charCodeAt(0))
  pushU16(screenWidth)
  pushU16(screenHeight)
  const gctBits = paletteBits(globalPalette.length / 3)
  push(0x80 | (gctBits & 7)) // GCT flag | size
  push(options.backgroundIndex ?? 0)
  push(0) // pixel aspect ratio
  for (const b of globalPalette) push(b)

  if (options.comment !== undefined) {
    push(0x21, 0xfe)
    const text = [...options.comment].map((ch) => ch.charCodeAt(0) & 0xff)
    for (let at = 0; at < text.length; at += 255) {
      const chunk = text.slice(at, Math.min(at + 255, text.length))
      push(chunk.length, ...chunk)
    }
    push(0)
  }

  if (options.loopCount !== undefined) {
    push(0x21, 0xff, 0x0b) // introducer, label, identifier block size (11)
    for (const ch of 'NETSCAPE2.0') push(ch.charCodeAt(0))
    push(3, 1) // sub-block: length 3, sub-block ID 1 (loop count)
    pushU16(options.loopCount)
    push(0)
  }

  for (const frame of frames) {
    // Graphics control when any animation field is set.
    if (frame.delayCs !== undefined || frame.disposal !== undefined || frame.transparentIndex !== undefined) {
      const disposal = frame.disposal ?? 0
      const transparent = frame.transparentIndex !== undefined && frame.transparentIndex !== null
      const packed = (disposal << 2) | (transparent ? 0x01 : 0x00)
      push(0x21, 0xf9, 0x04, packed)
      pushU16(frame.delayCs ?? 0)
      push(frame.transparentIndex ?? 0)
      push(0x00)
    }

    push(0x2c)
    pushU16(frame.left ?? 0)
    pushU16(frame.top ?? 0)
    pushU16(frame.width)
    pushU16(frame.height)
    if (frame.palette) {
      const lctBits = paletteBits(frame.palette.length / 3)
      push(0x80 | ((frame.interlaced ?? false) ? 0x40 : 0x00) | (lctBits & 7))
      for (const b of frame.palette) push(b)
    } else {
      push((frame.interlaced ?? false) ? 0x40 : 0x00)
    }

    const maxIndex = frame.pixels.reduce((m, p) => Math.max(m, p), 0)
    const minCodeSize = frame.minCodeSize ?? Math.max(2, Math.ceil(Math.log2(maxIndex + 1)))
    push(minCodeSize)

    // Interlace: reorder raster → decode order before encoding.
    let stream = frame.pixels
    if (frame.interlaced) {
      const source = interlaceSource(frame.width, frame.height)
      stream = new Uint8Array(frame.pixels.length)
      for (let raster = 0; raster < frame.pixels.length; raster++) {
        stream[source[raster]!] = frame.pixels[raster]!
      }
    }
    const payload = encodeGifLzw(stream, minCodeSize, frame.clearEvery)
    for (let at = 0; at < payload.length; at += 255) {
      const chunk = payload.subarray(at, Math.min(at + 255, payload.length))
      push(chunk.length, ...chunk)
    }
    push(0x00)
  }

  push(0x3b) // trailer
  return Uint8Array.from(out)
}
