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

/**
 * The MPEG audio CRC-16 (polynomial 0x8005, init 0xFFFF, MSB-first,
 * no reflection): when the header's protection bit says "protected",
 * a 16-bit checksum follows the header and covers the header's last
 * two bytes plus the side information.
 */
export function mp3Crc16(bytes: Uint8Array, from: number, to: number, init = 0xffff): number {
  let crc = init
  for (let i = from; i < to; i++) {
    crc ^= bytes[i]! << 8
    for (let k = 0; k < 8; k++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x8005) & 0xffff : (crc << 1) & 0xffff
    }
  }
  return crc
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
  const sampleRateHz = (HZ[sampleRateIdx]! >> ((h1 & 0x8) !== 0 ? 0 : 1)) >> ((h1 & 0x10) !== 0 ? 0 : 1)
  const tableKbps = 2 * HALFRATE[(h1 & 0x8) !== 0 ? 1 : 0]![((h1 >> 1) & 3) - 1]![bitrateIdx]!
  // Free format: the header's bitrate index is 0 — the real bitrate
  // comes from the frame length the scan derived (frameBytes over
  // the frame's samples at its sample rate).
  const bitrateKbps =
    bitrateIdx === 0 && freeFormatBytes > 0
      ? Math.round((freeFormatBytes * 8 * sampleRateHz) / frameSamples / 1000)
      : tableKbps
  let frameBytes = (frameSamples * tableKbps * 125) / sampleRateHz
  if (((h1 >> 1) & 3) === 3) frameBytes &= ~3 // Layer I slot align
  // The padding slot is part of the frame (Layer III: +1 byte).
  const paddedBytes = Math.floor(frameBytes) + ((h2 & 0x2) !== 0 ? 1 : 0)
  // Free format: the measured length IS the frame (a recomputation
  // from the derived bitrate could round differently by a byte).
  const resolvedBytes =
    bitrateIdx === 0 ? freeFormatBytes + ((h2 & 0x2) !== 0 ? 1 : 0) : paddedBytes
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
    frameBytes: bitrateIdx === 0 ? resolvedBytes : Math.floor(frameBytes) ? paddedBytes : freeFormatBytes,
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

function syncsafe(bytes: Uint8Array, at: number): number {
  return (
    ((bytes[at]! & 0x7f) << 21) | ((bytes[at + 1]! & 0x7f) << 14) | ((bytes[at + 2]! & 0x7f) << 7) | (bytes[at + 3]! & 0x7f)
  )
}

/** One frame of an ID3v2 tag. `byteStart`/`byteEnd` are the payload's
 *  position in the FILE (for bit-anchored steps) — for
 *  unsynchronized tags the raw span can be longer than `size`, since
 *  every folded FF 00 pair re-expands. */
export interface Id3FrameInfo {
  frameId: string
  size: number
  byteStart: number
  byteEnd: number
  text?: string
}

export interface Id3Info {
  version: number
  size: number
  frames: Id3FrameInfo[]
}

/** Undo unsynchronization in place: every FF 00 pair is FF. Returns
 *  the shortened view and a map from logical indices to the source
 *  offsets (so file positions stay true). */
function deUnsync(src: Uint8Array): { data: Uint8Array; map: number[] } {
  const out = new Uint8Array(src.length)
  const map: number[] = []
  let n = 0
  for (let i = 0; i < src.length; i++) {
    out[n] = src[i]!
    map[n] = i
    n++
    if (src[i] === 0xff && i + 1 < src.length && src[i + 1] === 0x00) i++
  }
  return { data: out.subarray(0, n), map }
}

/** Decode a text payload (the encoding byte is the first payload
 *  byte: 0 = ISO-8859-1, 1 = UTF-16 with BOM, 2 = UTF-16BE, 3 = UTF-8). */
function decodeId3Text(payload: Uint8Array): string {
  const enc = payload[0] ?? 0
  const body = payload.subarray(1)
  let text: string
  try {
    if (enc === 3) {
      text = new TextDecoder('utf-8').decode(body)
    } else if (enc === 2) {
      text = new TextDecoder('utf-16be').decode(body)
    } else if (enc === 1) {
      // UTF-16 with a BOM: FF FE = little-endian, FE FF = big-endian.
      if (body[0] === 0xfe && body[1] === 0xff) {
        text = new TextDecoder('utf-16be').decode(body.subarray(2))
      } else if (body[0] === 0xff && body[1] === 0xfe) {
        text = new TextDecoder('utf-16le').decode(body.subarray(2))
      } else {
        text = new TextDecoder('utf-16le').decode(body)
      }
    } else {
      text = new TextDecoder('latin1').decode(body)
    }
  } catch {
    return ''
  }
  return text.replace(/\0+$/g, '').replace(/^\uFEFF/, '')
}

export function parseId3v2(bytes: Uint8Array): Id3Info | null {
  if (bytes.length < 10 || bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) {
    return null
  }
  const version = bytes[3]! // 2, 3 or 4
  const flags = bytes[5]!
  const size = syncsafe(bytes, 6)
  const end = Math.min(bytes.length, 10 + size)

  // The tag body in "logical" (desynchronized) coordinates, plus the
  // map back to file offsets when unsynchronization folded FF 00 pairs
  // away (v2.3 whole-tag unsync; v2.4 folds per frame instead).
  let body: Uint8Array
  let rawMap: number[] | null = null
  if (version === 3 && (flags & 0x80) !== 0) {
    const { data, map } = deUnsync(bytes.subarray(10, end))
    body = data
    rawMap = map
  } else {
    body = bytes.subarray(10, end)
  }
  /** File offset of a logical body position. */
  const fileOf = (at: number): number =>
    rawMap ? 10 + (rawMap[at] ?? (rawMap[rawMap.length - 1]! + 1)) : 10 + at

  let at = 0
  // The extended header (v2.3/v2.4, flag 0x40) precedes the frames.
  if (version >= 3 && (flags & 0x40) !== 0 && body.length >= 4) {
    let extSize: number
    if (version === 4) {
      // v2.4: syncsafe, counts itself.
      extSize = syncsafe(body, 0)
    } else {
      // v2.3: a plain 32-bit size that excludes the size field itself.
      extSize = (((body[0]! << 24) | (body[1]! << 16) | (body[2]! << 8) | body[3]!) >>> 0) + 4
    }
    at += extSize
  }

  const idLen = version === 2 ? 3 : 4
  const headerLen = version === 2 ? 6 : 10
  const frames: Id3FrameInfo[] = []
  while (at + headerLen <= body.length) {
    let frameId = ''
    for (let c = 0; c < idLen; c++) frameId += String.fromCharCode(body[at + c]!)
    if (frameId.includes('\0') || !/^[A-Z0-9]+$/.test(frameId)) break
    let frameSize: number
    let frameFlags = 0
    if (version === 2) {
      frameSize = (body[at + 3]! << 16) | (body[at + 4]! << 8) | body[at + 5]!
    } else if (version === 4) {
      frameSize = syncsafe(body, at + 4)
      frameFlags = (body[at + 8]! << 8) | body[at + 9]!
    } else {
      frameSize = (((body[at + 4]! << 24) | (body[at + 5]! << 16) | (body[at + 6]! << 8) | body[at + 7]!) >>> 0)
      frameFlags = (body[at + 8]! << 8) | body[at + 9]!
    }
    const payloadStart = at + headerLen
    if (payloadStart + frameSize > body.length) break
    let payload = body.subarray(payloadStart, payloadStart + frameSize)
    // v2.4 per-frame unsynchronization (flag 0x02): fold FF 00 pairs.
    if (version === 4 && (frameFlags & 0x02) !== 0 && frameSize > 0) {
      payload = deUnsync(payload).data
    }
    const frame: Id3FrameInfo = {
      frameId,
      size: frameSize,
      byteStart: fileOf(payloadStart),
      byteEnd: fileOf(payloadStart + frameSize),
      // (For unsynced payloads the raw span grows past byteEnd by one
      // byte per folded pair — the step anchor stays approximate.)
    }
    if (frameId.startsWith('T') && frameSize > 0 && !frameId.startsWith('TX')) {
      frame.text = decodeId3Text(payload)
    }
    frames.push(frame)
    at = payloadStart + frameSize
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
        bitEnd: frame.byteEnd * 8,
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
    let header = parseHeader(bytes, at, freeFormatBytes)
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
      if (!found) {
        // The stream's LAST frame has no next header to measure
        // against — free format is constant-bitrate by construction,
        // so the established frame length carries it. (Without any
        // known length there is nothing to do — reject the frame.)
        if (freeFormatBytes > 0 && at + freeFormatBytes + hdrPadding(bytes, at) <= scanEnd) {
          frameBytes = freeFormatBytes + hdrPadding(bytes, at)
        } else break
      }
      // Re-parse with the now-known length so the derived bitrate
      // and frame size land in the header (the first frame of the
      // stream was parsed before the length existed).
      header = parseHeader(bytes, at, freeFormatBytes)
      frameBytes = header.frameBytes
    }
    if (frameBytes < 4 || at + frameBytes > scanEnd) break
    // The next frame must agree — but only when the next position
    // actually holds a header: a valid FINAL frame followed by junk
    // (trailing garbage, a metadata blob) must not be rejected.
    if (
      at + frameBytes + 4 <= scanEnd &&
      hdrValid(bytes, at + frameBytes) &&
      !hdrCompare(at, at + frameBytes, bytes)
    ) {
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
