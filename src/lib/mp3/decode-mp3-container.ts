/**
 * MP3 container layer: ID3v2/v1 tags, the MPEG frame sync scan, header
 * parsing and Xing/Info detection. Everything the eager container pass
 * needs; the per-frame decode lives in decode-mp3-core.ts.
 */
import type { DecodeStep, Mp3Version, Mp3ChannelMode } from '../steps'

// ---------------------------------------------------------------------------
// The 32-bit MPEG audio frame header
// ---------------------------------------------------------------------------

export interface FrameHeader {
  version: Mp3Version
  /** 1, 2 or 3 (Layer III = 3). */
  layer: number
  bitrateKbps: number
  sampleRateHz: number
  padding: boolean
  channelMode: Mp3ChannelMode
  msStereo: boolean
  intensityStereo: boolean
  protectedByCrc: boolean
  /** Frame length in bytes, padding included. */
  frameBytes: number
  /** PCM samples per channel in the frame (1152 or 576). */
  frameSamples: number
  /** True for free-format streams (bitrate index 0). */
  freeFormat: boolean
  /** Raw header fields (for the per-field bit-stream annotation). */
  bitrateIndex: number
  sampleRateIndex: number
  privateBit: boolean
  copyright: boolean
  original: boolean
  emphasis: number
}

const HALFRATE: readonly number[][][] = [
  [
    [0, 4, 8, 12, 16, 20, 24, 28, 32, 40, 48, 56, 64, 72, 80],
    [0, 4, 8, 12, 16, 20, 24, 28, 32, 40, 48, 56, 64, 72, 80],
    [0, 16, 24, 28, 32, 40, 48, 56, 64, 72, 80, 88, 96, 112, 128],
  ],
  [
    [0, 16, 20, 24, 28, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160],
    [0, 16, 24, 28, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192],
    [0, 16, 32, 48, 64, 80, 96, 112, 128, 144, 160, 176, 192, 208, 224],
  ],
]
const HZ: readonly number[] = [44100, 48000, 32000]

function u8(bytes: Uint8Array, i: number): number {
  return bytes[i] ?? 0
}

export function hdrValid(bytes: Uint8Array, i: number): boolean {
  const h = [u8(bytes, i), u8(bytes, i + 1), u8(bytes, i + 2), u8(bytes, i + 3)]
  return (
    h[0]! === 0xff &&
    ((h[1]! & 0xf0) === 0xf0 || (h[1]! & 0xfe) === 0xe2) &&
    ((h[1]! >> 1) & 3) !== 0 && // layer
    (h[2]! >> 4) !== 15 && // bitrate index
    ((h[2]! >> 2) & 3) !== 3 // sample rate index
  )
}

/** Two headers describe the same stream parameters? */
export function hdrCompare(a: number, b: number, bytes: Uint8Array): boolean {
  const h1 = [u8(bytes, a), u8(bytes, a + 1), u8(bytes, a + 2), u8(bytes, a + 3)]
  const h2 = [u8(bytes, b), u8(bytes, b + 1), u8(bytes, b + 2), u8(bytes, b + 3)]
  return (
    hdrValid(bytes, b) &&
    ((h1[1]! ^ h2[1]!) & 0xfe) === 0 &&
    ((h1[2]! ^ h2[2]!) & 0x0c) === 0 &&
    ((h1[2]! & 0xf0) === 0) === ((h2[2]! & 0xf0) === 0)
  )
}

export function hdrBitrateKbps(bytes: Uint8Array, i: number): number {
  const h = bytes[i + 1]!
  const layer = (h >> 1) & 3
  const idx = bytes[i + 2]! >> 4
  const mpeg1 = (h & 0x8) !== 0
  return 2 * HALFRATE[mpeg1 ? 1 : 0]![layer - 1]![idx]!
}

export function hdrSampleRateHz(bytes: Uint8Array, i: number): number {
  const h1 = bytes[i + 1]!
  const idx = (bytes[i + 2]! >> 2) & 3
  const mpeg1 = (h1 & 0x8) !== 0
  const notMpeg25 = (h1 & 0x10) !== 0
  return (HZ[idx]! >> (mpeg1 ? 0 : 1)) >> (notMpeg25 ? 0 : 1)
}

export function hdrFrameSamples(bytes: Uint8Array, i: number): number {
  const h1 = bytes[i + 1]!
  const isLayer1 = (h1 & 6) === 6
  const isFrame576 = (h1 & 14) === 2
  return isLayer1 ? 384 : 1152 >> (isFrame576 ? 1 : 0)
}

export function hdrPadding(bytes: Uint8Array, i: number): number {
  const h1 = bytes[i + 1]!
  const isLayer1 = (h1 & 6) === 6
  return (bytes[i + 2]! & 0x2) !== 0 ? (isLayer1 ? 4 : 1) : 0
}

/** Parse the full header at byte offset i. */
export function parseHeader(bytes: Uint8Array, i: number, freeFormatBytes: number): FrameHeader {
  const h1 = bytes[i + 1]!
  const h2 = bytes[i + 2]!
  const h3 = bytes[i + 3]!
  const version: Mp3Version =
    (h1 & 0x8) !== 0 ? 'MPEG1' : (h1 & 0x10) !== 0 ? 'MPEG2' : 'MPEG2.5'
  const layer = 4 - ((h1 >> 1) & 3)
  const bitrateIdx = h2 >> 4
  const sampleRateIdx = (h2 >> 2) & 3
  const modeBits = (h3 >> 6) & 3
  const channelMode: Mp3ChannelMode =
    modeBits === 0 ? 'stereo' : modeBits === 1 ? 'joint stereo' : modeBits === 2 ? 'dual channel' : 'mono'
  const frameSamples = hdrFrameSamples(bytes, i)
  const bitrateKbps = 2 * HALFRATE[(h1 & 0x8) !== 0 ? 1 : 0]![((h1 >> 1) & 3) - 1]![bitrateIdx]!
  const sampleRateHz = (HZ[sampleRateIdx]! >> ((h1 & 0x8) !== 0 ? 0 : 1)) >> ((h1 & 0x10) !== 0 ? 0 : 1)
  let frameBytes = (frameSamples * bitrateKbps * 125) / sampleRateHz
  if (((h1 >> 1) & 3) === 3) frameBytes &= ~3 // Layer I slot align
  // The padding slot is part of the frame (Layer III: +1 byte).
  const paddedBytes = Math.floor(frameBytes) + ((h2 & 0x2) !== 0 ? 1 : 0)
  return {
    version,
    layer,
    bitrateKbps,
    sampleRateHz,
    padding: (h2 & 0x2) !== 0,
    channelMode,
    msStereo: (h3 & 0x20) !== 0,
    intensityStereo: (h3 & 0x10) !== 0,
    protectedByCrc: (h1 & 1) === 0,
    frameBytes: Math.floor(frameBytes) ? paddedBytes : freeFormatBytes,
    frameSamples,
    freeFormat: bitrateIdx === 0,
    bitrateIndex: bitrateIdx,
    sampleRateIndex: sampleRateIdx,
    privateBit: (h2 & 0x1) !== 0,
    copyright: (h3 & 0x8) !== 0,
    original: (h3 & 0x4) !== 0,
    emphasis: h3 & 0x3,
  }
}

// ---------------------------------------------------------------------------
// ID3v2 / ID3v1 tags
// ---------------------------------------------------------------------------

export interface Id3FrameInfo {
  frameId: string
  size: number
  byteStart: number
  text?: string
}

export interface Id3Info {
  version: number
  size: number
  frames: Id3FrameInfo[]
}

function syncsafe(bytes: Uint8Array, at: number): number {
  return (
    ((bytes[at]! & 0x7f) << 21) | ((bytes[at + 1]! & 0x7f) << 14) | ((bytes[at + 2]! & 0x7f) << 7) | (bytes[at + 3]! & 0x7f)
  )
}

export function parseId3v2(bytes: Uint8Array): Id3Info | null {
  if (bytes.length < 10 || bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) {
    return null
  }
  const version = bytes[3]!
  const size = syncsafe(bytes, 6)
  const frames: Id3FrameInfo[] = []
  let at = 10
  const end = Math.min(bytes.length, 10 + size)
  while (at + 10 <= end) {
    const frameId = String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!)
    if (!/^[A-Z0-9]{4}$/.test(frameId)) break
    const sizeBytes =
      version >= 4
        ? syncsafe(bytes, at + 4)
        : (bytes[at + 4]! << 24) | (bytes[at + 5]! << 16) | (bytes[at + 6]! << 8) | bytes[at + 7]!
    const payloadStart = at + 10
    if (payloadStart + sizeBytes > end) break
    const frame: Id3FrameInfo = { frameId, size: sizeBytes, byteStart: payloadStart }
    if (frameId.startsWith('T') && sizeBytes > 0) {
      const encoding = bytes[payloadStart]!
      try {
        let text: string
        if (encoding === 0 || encoding === 3) {
          text = new TextDecoder(encoding === 0 ? 'latin1' : 'utf8').decode(
            bytes.subarray(payloadStart + 1, payloadStart + sizeBytes),
          )
        } else {
          text = new TextDecoder('utf-16le').decode(
            bytes.subarray(payloadStart + 1, payloadStart + sizeBytes),
          )
        }
        frame.text = text.replace(/\0+$/g, '').replace(/^\uFEFF/, '')
      } catch {
        /* non-text payload */
      }
    }
    frames.push(frame)
    at = payloadStart + sizeBytes
  }
  return { version, size, frames }
}

export function parseId3v1(bytes: Uint8Array): { title: string; artist: string; album: string } | null {
  if (bytes.length < 128) return null
  const at = bytes.length - 128
  if (bytes[at] !== 0x54 || bytes[at + 1] !== 0x41 || bytes[at + 2] !== 0x47) return null
  const text = (from: number, len: number) =>
    new TextDecoder('latin1')
      .decode(bytes.subarray(at + from, at + from + len))
      .replace(/\0+$/g, '')
      .trim()
  return { title: text(3, 30), artist: text(33, 30), album: text(63, 30) }
}

// ---------------------------------------------------------------------------
// Frame index (the eager sync scan)
// ---------------------------------------------------------------------------

export interface FrameIndexEntry {
  index: number
  byteStart: number
  byteEnd: number
  header: FrameHeader
  /** Xing/Info/Info tag summary, when this frame carries one. */
  xing?: { isVbr: boolean; frames?: number; byteOffset: number }
  /** True when this frame's data did not decode (reservoir underrun). */
  broken?: boolean
}

export interface XingInfo {
  isVbr: boolean
  frames?: number
  bytes?: number
  quality?: number
  byteOffset: number
}

/**
 * The LAME tag's gapless info: encoder delay/padding, at fixed offsets
 * +141..143 from the Xing/Info magic. Players skip `delay` samples of
 * encoder warm-up at the head and `padding` samples of flush at the
 * tail to recover the original PCM.
 */
export function parseLameGapless(
  bytes: Uint8Array,
  xing: XingInfo,
): { delay: number; padding: number } | null {
  const at = xing.byteOffset + 141
  if (at + 3 > bytes.length) return null
  const b0 = bytes[at]!
  const b1 = bytes[at + 1]!
  const b2 = bytes[at + 2]!
  const delay = (b0 << 4) | (b1 >> 4)
  const padding = ((b1 & 0x0f) << 8) | b2
  if (delay === 0 && padding === 0) return null
  return { delay, padding }
}

/** Layer III side info size for a header. */
export function sideInfoSize(header: FrameHeader): number {
  const mono = header.channelMode === 'mono'
  if (header.version === 'MPEG1') return mono ? 17 : 32
  return mono ? 9 : 17
}

/** Look for a Xing/Info/VBRI tag inside a frame's payload. */
export function parseXing(bytes: Uint8Array, entry: FrameIndexEntry): XingInfo | undefined {
  const { header } = entry
  let at = entry.byteStart + 4 + (header.protectedByCrc ? 2 : 0) + sideInfoSize(header)
  if (entry.byteEnd - at < 16) return undefined
  const magic = String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!)
  if (magic === 'Xing' || magic === 'Info') {
    const flags = (bytes[at + 4]! << 24) | (bytes[at + 5]! << 16) | (bytes[at + 6]! << 8) | bytes[at + 7]!
    const info: XingInfo = { isVbr: magic === 'Xing', byteOffset: at }
    let p = at + 8
    if (flags & 1) {
      info.frames = (bytes[p]! * 0x1000000 + bytes[p + 1]! * 0x10000 + bytes[p + 2]! * 0x100 + bytes[p + 3]!) >>> 0
      p += 4
    }
    if (flags & 2) {
      info.bytes = (bytes[p]! * 0x1000000 + bytes[p + 1]! * 0x10000 + bytes[p + 2]! * 0x100 + bytes[p + 3]!) >>> 0
      p += 4
    }
    if (flags & 4) p += 100
    if (flags & 8) {
      info.quality = (bytes[p]! * 0x1000000 + bytes[p + 1]! * 0x10000 + bytes[p + 2]! * 0x100 + bytes[p + 3]!) >>> 0
    }
    return info
  }
  // VBRI (fixed offset 32 after the header)
  at = entry.byteStart + 36
  if (
    entry.byteEnd - at > 14 &&
    bytes[at] === 0x56 &&
    bytes[at + 1] === 0x42 &&
    bytes[at + 2] === 0x52 &&
    bytes[at + 3] === 0x49
  ) {
    const frames = (bytes[at + 14]! << 8) | bytes[at + 15]!
    return { isVbr: true, frames, byteOffset: at }
  }
  return undefined
}

/** Scan the file for Layer III frames, building the eager index. Yields
 *  container steps (ID3 + a summary); per-frame header steps come from
 *  the segment decode so they stay lazy. */
export function* scanFrames(
  bytes: Uint8Array,
): Generator<DecodeStep, { frames: FrameIndexEntry[]; id3: Id3Info | null; id3v1: ReturnType<typeof parseId3v1> }> {
  const id3 = parseId3v2(bytes)
  const id3v1 = parseId3v1(bytes)
  let at = 0
  if (id3) {
    yield {
      type: 'mp3:id3-header',
      category: 'mp3Container',
      bitStart: 0,
      bitEnd: 80,
      version: id3.version,
      size: id3.size,
      description: `ID3v2.${id3.version} tag: ${id3.size.toLocaleString()} B, ${id3.frames.length} frame${id3.frames.length === 1 ? '' : 's'}`,
    }
    for (const frame of id3.frames) {
      yield {
        type: 'mp3:id3-frame',
        category: 'mp3Container',
        bitStart: frame.byteStart * 8,
        bitEnd: (frame.byteStart + frame.size) * 8,
        frameId: frame.frameId,
        size: frame.size,
        text: frame.text,
        description: frame.text
          ? `Tag frame ${frame.frameId}: "${frame.text.slice(0, 60)}"`
          : `Tag frame ${frame.frameId}: ${frame.size} B`,
      }
    }
    at = 10 + id3.size
  }

  const frames: FrameIndexEntry[] = []
  let freeFormatBytes = 0
  const scanEnd = id3v1 ? bytes.length - 128 : bytes.length
  while (at + 4 <= scanEnd) {
    if (!hdrValid(bytes, at)) {
      at++
      continue
    }
    const header = parseHeader(bytes, at, freeFormatBytes)
    if (header.layer !== 3) {
      // Layers I/II: rejected with a clear error at load; stop scanning.
      break
    }
    let frameBytes = header.frameBytes
    if (header.freeFormat) {
      // Free format: derive the length from the next matching header.
      let found = 0
      for (let k = 4; k < 2304 && at + k + 4 <= scanEnd; k++) {
        if (hdrCompare(at, at + k, bytes)) {
          freeFormatBytes = k - hdrPadding(bytes, at)
          frameBytes = k
          found = k
          break
        }
      }
      if (!found) break
    }
    if (frameBytes < 4 || at + frameBytes > scanEnd) break
    // The next frame must agree (guards against garbage that syncs).
    if (at + frameBytes + 4 <= scanEnd && !hdrCompare(at, at + frameBytes, bytes)) {
      at++
      continue
    }
    const entry: FrameIndexEntry = { index: frames.length, byteStart: at, byteEnd: at + frameBytes, header }
    const xing = parseXing(bytes, entry)
    if (xing) {
      entry.xing = xing
      yield {
        type: 'mp3:xing',
        category: 'mp3Container',
        bitStart: xing.byteOffset * 8,
        bitEnd: (xing.byteOffset + 8) * 8,
        isVbr: xing.isVbr,
        frames: xing.frames,
        bytes: xing.bytes,
        quality: xing.quality,
        description: xing.isVbr
          ? `Xing VBR header: ${xing.frames ?? '?'} frames, ${xing.bytes?.toLocaleString() ?? '?'} B${xing.quality !== undefined ? `, quality ${xing.quality}` : ''}`
          : `Info tag (CBR): ${xing.frames ?? '?'} frames, ${xing.bytes?.toLocaleString() ?? '?'} B — carries the LAME gapless fields`,
      }
    }
    frames.push(entry)
    at += frameBytes
  }

  return { frames, id3, id3v1 }
}
