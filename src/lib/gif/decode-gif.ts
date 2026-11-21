/**
 * The GIF decoder (CompuServe GIF87a/89a).
 *
 * GIFs follow the FLAC pattern: the container — header, logical screen,
 * color tables, extensions, and every image descriptor plus a sub-block
 * walk that locates each frame's LZW payload — parses eagerly and
 * cheaply; the LZW codes of a frame decode lazily, one step per code,
 * when that frame is opened. No checksums exist in GIF, so corruption
 * can only surface structurally (bad blocks, truncated sub-block chains,
 * LZW codes referencing undefined dictionary entries).
 *
 * Every step anchors to exact file bits; code steps anchor exactly via
 * the payload→file bit map built during the sub-block walk.
 */
import type { DecodeStep } from '../steps'
import { BitReader } from '../bit-reader'
import { decodeGifLzw } from './lzw'
import { interlaceDest } from './interlace'

export const GIF_SIGNATURE = [0x47, 0x49, 0x46] as const // "GIF"

export interface GifGce {
  disposal: number
  userInput: boolean
  transparency: boolean
  transparentIndex: number | null
  /** Delay in centiseconds (1/100 s). */
  delayCs: number
  byteStart: number
  byteEnd: number
}

export interface GifFrameEntry {
  index: number
  /** Offset of the image descriptor (0x2C) in the file. */
  byteStart: number
  /** Offset just past the data sub-block terminator (0x00). */
  byteEnd: number
  left: number
  top: number
  width: number
  height: number
  interlaced: boolean
  minCodeSize: number
  /** The frame's LZW payload: all sub-block data, concatenated. */
  payload: Uint8Array
  /** Absolute file bit of each payload byte's first bit (step anchoring). */
  payloadFileBit: Int32Array
  localColorTable: Uint8Array | null
  gce: GifGce | null
}

export interface GifContainer {
  version: string
  width: number
  height: number
  backgroundIndex: number
  globalColorTable: Uint8Array | null
  frames: GifFrameEntry[]
  loopCount: number | null
  comments: { text: string; byteStart: number }[]
  trailerOffset: number
}

const DISPOSAL_NAMES = [
  'none (keep)',
  'do not dispose (keep)',
  'restore to background',
  'restore to previous',
]

function readU16(bytes: Uint8Array, at: number): number {
  return bytes[at]! | (bytes[at + 1]! << 8)
}

/** Parse the container eagerly: screen, color tables, extensions, frame index. */
export function* parseGifContainer(bytes: Uint8Array): Generator<DecodeStep, GifContainer> {
  if (bytes.length < 13) throw new Error('file too short to be GIF')
  for (let i = 0; i < 3; i++) {
    if (bytes[i] !== GIF_SIGNATURE[i]) throw new Error('GIF signature missing')
  }
  const version = String.fromCharCode(bytes[3]!, bytes[4]!, bytes[5]!)
  if (version !== '87a' && version !== '89a') {
    throw new Error(`unsupported GIF version "${version}" (expected 87a or 89a)`)
  }
  yield {
    type: 'gif:signature',
    category: 'gifContainer',
    bitStart: 0,
    bitEnd: 48,
    version,
    description: `Signature "GIF${version}" — ${version === '87a' ? 'the original 1987 format (no extensions)' : 'the 1989 revision (extensions: animation control, transparency)'}`,
  }

  const width = readU16(bytes, 6)
  const height = readU16(bytes, 8)
  if (width === 0 || height === 0) throw new Error('logical screen has zero size')
  const packed = bytes[10]!
  const gctSize = packed & 0x80 ? 3 * (2 << (packed & 7)) : 0
  const backgroundIndex = bytes[11]!
  yield {
    type: 'gif:screen-field',
    category: 'gifContainer',
    bitStart: 48,
    bitEnd: 64,
    field: 'screen-size',
    raw: [...bytes.slice(6, 10)],
    value: `${width}×${height}`,
    meaning: 'the logical screen every frame composites onto',
    description: `Logical screen: ${width}×${height} pixels`,
  }
  yield {
    type: 'gif:screen-field',
    category: 'gifContainer',
    bitStart: 80,
    bitEnd: 88,
    field: 'background-color',
    raw: [backgroundIndex],
    value: backgroundIndex,
    meaning: `palette index ${backgroundIndex} — shown only where nothing was drawn (most renderers ignore it)`,
    description: `Background color index: ${backgroundIndex}`,
  }

  let at = 13
  let globalColorTable: Uint8Array | null = null
  if (gctSize > 0) {
    globalColorTable = bytes.slice(13, 13 + gctSize)
    yield {
      type: 'gif:color-table',
      category: 'gifContainer',
      bitStart: 13 * 8,
      bitEnd: (13 + gctSize) * 8,
      which: 'global',
      frameIndex: -1,
      colorCount: gctSize / 3,
      description: `Global color table: ${gctSize / 3} RGB entries (shared by every frame without its own table)`,
    }
    at += gctSize
  }

  const frames: GifFrameEntry[] = []
  const comments: { text: string; byteStart: number }[] = []
  let loopCount: number | null = null
  let pendingGce: GifGce | null = null
  let trailerOffset = -1

  while (at < bytes.length) {
    const blockByte = bytes[at]!
    if (blockByte === 0x3b) {
      trailerOffset = at
      yield {
        type: 'gif:trailer',
        category: 'gifContainer',
        bitStart: at * 8,
        bitEnd: (at + 1) * 8,
        description: 'Trailer (0x3B) — end of the GIF data stream',
      }
      at++
      break
    }
    if (blockByte === 0x2c) {
      // ---- image descriptor ----
      const frameStart = at
      const left = readU16(bytes, at + 1)
      const top = readU16(bytes, at + 3)
      const widthF = readU16(bytes, at + 5)
      const heightF = readU16(bytes, at + 7)
      const ipacked = bytes[at + 9]!
      const interlaced = (ipacked & 0x40) !== 0
      const frameIndex = frames.length
      yield {
        type: 'gif:image-field',
        category: 'gifContainer',
        bitStart: at * 8 + 8,
        bitEnd: at * 8 + 8 + 64,
        frameIndex,
        field: 'position',
        value: `${left},${top} ${widthF}×${heightF}`,
        meaning: `frame rect on the ${width}×${height} screen${interlaced ? ' (interlaced)' : ''}`,
        description: `Image descriptor: ${widthF}×${heightF} at (${left},${top})`,
      }
      yield {
        type: 'gif:image-field',
        category: 'gifContainer',
        bitStart: at * 8 + 8 + 64,
        bitEnd: at * 8 + 8 + 72,
        frameIndex,
        field: 'flags',
        value: interlaced ? 'interlaced' : 'sequential',
        meaning: `local color table: ${(ipacked & 0x80) !== 0 ? 'yes' : 'no (uses the global one)'}; interlace: ${interlaced ? 'four passes' : 'no'}`,
        description: interlaced
          ? 'Interlaced: rows arrive in four passes (0,8,16… / 4,12… / 2,6… / 1,3,5…)'
          : 'Sequential (non-interlaced) pixel order',
      }
      at += 10
      let localColorTable: Uint8Array | null = null
      if (ipacked & 0x80) {
        const lctSize = 3 * (2 << (ipacked & 7))
        localColorTable = bytes.slice(at, at + lctSize)
        yield {
          type: 'gif:color-table',
          category: 'gifContainer',
          bitStart: at * 8,
          bitEnd: (at + lctSize) * 8,
          which: 'local',
          frameIndex,
          colorCount: lctSize / 3,
          description: `Local color table: ${lctSize / 3} RGB entries (overrides the global one for this frame)`,
        }
        at += lctSize
      }
      const minCodeSize = bytes[at]!
      if (minCodeSize < 2 || minCodeSize > 8) {
        throw new Error(`invalid LZW minimum code size ${minCodeSize}`)
      }
      yield {
        type: 'gif:image-field',
        category: 'gifContainer',
        bitStart: at * 8,
        bitEnd: at * 8 + 8,
        frameIndex,
        field: 'min-code-size',
        value: minCodeSize,
        meaning: `LZW codes start at ${minCodeSize + 1} bits and grow to 12`,
        description: `LZW minimum code size: ${minCodeSize} (initial code width ${minCodeSize + 1} bits)`,
      }
      at++

      // Sub-block walk: collect the LZW payload and its file-bit map.
      const payloadParts: Uint8Array[] = []
      const payloadBits: number[] = []
      let payloadLen = 0
      let subBlockCount = 0
      while (true) {
        if (at >= bytes.length) throw new Error('truncated sub-block chain (missing 0x00 terminator)')
        const len = bytes[at]!
        if (len === 0) break
        const dataStart = at + 1
        if (dataStart + len > bytes.length) throw new Error('truncated sub-block')
        payloadParts.push(bytes.slice(dataStart, dataStart + len))
        for (let i = 0; i < len; i++) payloadBits.push((dataStart + i) * 8)
        payloadLen += len
        subBlockCount++
        at += 1 + len
      }
      const payload = new Uint8Array(payloadLen)
      let w = 0
      for (const part of payloadParts) {
        payload.set(part, w)
        w += part.length
      }
      yield {
        type: 'gif:sub-blocks',
        category: 'gifContainer',
        bitStart: frameStart * 8,
        bitEnd: at * 8,
        frameIndex,
        count: subBlockCount,
        byteCount: payloadLen,
        description: `Image data: ${subBlockCount} sub-block${subBlockCount === 1 ? '' : 's'}, ${payloadLen.toLocaleString()} bytes of LZW (decoded on demand)`,
      }
      at++ // past the 0x00 terminator

      frames.push({
        index: frameIndex,
        byteStart: frameStart,
        byteEnd: at,
        left,
        top,
        width: widthF,
        height: heightF,
        interlaced,
        minCodeSize,
        payload,
        payloadFileBit: Int32Array.from(payloadBits),
        localColorTable,
        gce: pendingGce,
      })
      pendingGce = null
      continue
    }
    if (blockByte === 0x21) {
      // ---- extension ----
      const extStart = at
      const label = bytes[at + 1]!
      if (label === 0xf9) {
        // Graphics Control Extension — applies to the NEXT image.
        if (at + 8 > bytes.length) throw new Error('truncated graphics control extension')
        const packed = bytes[at + 3]!
        const disposal = (packed >> 2) & 0x07
        const userInput = (packed & 0x02) !== 0
        const transparency = (packed & 0x01) !== 0
        const delayCs = readU16(bytes, at + 4)
        const transparentIndex = transparency ? bytes[at + 6]! : null
        // Structure: 21 F9 04 packed delay(2) transparent 00
        let end = at + 8
        if (bytes[at + 7] !== 0x00) throw new Error('graphics control extension not terminated')
        const frameIndex = frames.length
        pendingGce = {
          disposal,
          userInput,
          transparency,
          transparentIndex,
          delayCs,
          byteStart: extStart,
          byteEnd: end,
        }
        yield {
          type: 'gif:gce-field',
          category: 'gifContainer',
          bitStart: extStart * 8,
          bitEnd: extStart * 8 + 32,
          frameIndex,
          field: 'disposal',
          value: disposal,
          meaning: DISPOSAL_NAMES[disposal] ?? `unknown (${disposal})`,
          description: `Graphics control: disposal ${disposal} (${DISPOSAL_NAMES[disposal] ?? 'unknown'})`,
        }
        yield {
          type: 'gif:gce-field',
          category: 'gifContainer',
          bitStart: extStart * 8 + 32,
          bitEnd: extStart * 8 + 48,
          frameIndex,
          field: 'delay',
          value: delayCs,
          meaning: `${delayCs} centisecond${delayCs === 1 ? '' : 's'} (${(delayCs / 100).toFixed(2)} s)`,
          description: `Frame delay: ${delayCs} cs`,
        }
        yield {
          type: 'gif:gce-field',
          category: 'gifContainer',
          bitStart: extStart * 8 + 48,
          bitEnd: extStart * 8 + 64,
          frameIndex,
          field: 'transparent-index',
          value: transparentIndex,
          meaning:
            transparentIndex === null
              ? 'no transparency'
              : `palette index ${transparentIndex} is skipped when drawing`,
          description:
            transparentIndex === null
              ? 'Transparency: none'
              : `Transparent palette index: ${transparentIndex}`,
        }
        at = end
        continue
      }
      // Generic extension: skip its sub-block chain.
      const name =
        label === 0xfe
          ? 'Comment'
          : label === 0xff
            ? 'Application'
            : label === 0x01
              ? 'Plain text'
              : `Unknown (0x${label.toString(16)})`
      at += 2
      if (label === 0xff && at + 12 <= bytes.length) {
        // Application extension: 1-byte identifier block size (always
        // 11), then the identifier, then sub-blocks.
        const idSize = bytes[at]!
        at++
        const appId = String.fromCharCode(...bytes.slice(at, at + idSize))
        at += idSize
        // Walk the extension's sub-blocks (the first one may carry the
        // NETSCAPE animation loop count).
        const firstBlock: number[] = []
        let totalBytes = 0
        while (at < bytes.length && bytes[at] !== 0) {
          const len = bytes[at]!
          if (at + 1 + len > bytes.length) throw new Error('truncated extension sub-block')
          if (firstBlock.length === 0) firstBlock.push(...bytes.slice(at + 1, at + 1 + len))
          totalBytes += len
          at += 1 + len
        }
        if (appId === 'NETSCAPE2.0' && firstBlock.length >= 3 && firstBlock[0] === 1) {
          loopCount = firstBlock[1]! | (firstBlock[2]! << 8)
        }
        yield {
          type: 'gif:extension',
          category: 'gifContainer',
          bitStart: extStart * 8,
          bitEnd: at * 8,
          name: `Application: ${appId}`,
          label,
          text: null,
          description: `Application extension "${appId}"${loopCount !== null ? ` — loop count ${loopCount}` : ''} (${totalBytes} B)`,
        }
      } else {
        let text: string | null = null
        const parts: number[] = []
        while (at < bytes.length && bytes[at] !== 0) {
          const len = bytes[at]!
          if (at + 1 + len > bytes.length) throw new Error('truncated extension sub-block')
          parts.push(...bytes.slice(at + 1, at + 1 + len))
          at += 1 + len
        }
        if (label === 0xfe) {
          text = String.fromCharCode(...parts)
          comments.push({ text, byteStart: extStart })
        }
        yield {
          type: 'gif:extension',
          category: 'gifContainer',
          bitStart: extStart * 8,
          bitEnd: at * 8,
          name,
          label,
          text,
          description:
            text !== null ? `${name} extension: "${text}"` : `${name} extension (${parts.length} bytes)`,
        }
      }
      if (at < bytes.length && bytes[at] === 0) at++
      continue
    }
    throw new Error(`unknown block byte 0x${blockByte.toString(16)} at offset ${at}`)
  }

  if (trailerOffset < 0) throw new Error('missing trailer (0x3B)')
  // Trailing bytes after the trailer are tolerated (common in the wild:
  // concatenated files, padding, newline-appenders).

  return {
    version,
    width,
    height,
    backgroundIndex,
    globalColorTable,
    frames,
    loopCount,
    comments,
    trailerOffset,
  }
}

export interface GifFrameDecodeResult {
  /** Palette indices in RASTER order (interlaced order undone). */
  indices: Uint8Array
  codeCount: number
}

/** Decode one frame's LZW payload into indices, WITHOUT steps (lightweight compositing path). */
export function decodeGifFrameIndices(container: GifContainer, frameIndex: number): Uint8Array {
  const entry = container.frames[frameIndex]!
  const n = entry.width * entry.height
  const indices = new Uint8Array(n)
  let at = 0
  const dest = entry.interlaced
    ? interlaceDestCached(entry.width, entry.height)
    : null
  for (const code of decodeGifLzw(entry.payload, entry.minCodeSize, n)) {
    if (code.kind !== 'code') continue
    for (let i = 0; i < code.pixels.length; i++) {
      const rasterPos = dest ? dest[at]! : at
      indices[rasterPos] = code.pixels[i]!
      at++
    }
    if (at >= n) break
  }
  if (at < n) throw new Error(`frame ${frameIndex} LZW data ended after ${at} of ${n} pixels`)
  return indices
}

const interlaceCache = new Map<string, Int32Array>()
function interlaceDestCached(width: number, height: number): Int32Array {
  const key = `${width}x${height}`
  let map = interlaceCache.get(key)
  if (!map) {
    map = interlaceDest(width, height)
    interlaceCache.set(key, map)
  }
  return map
}

/**
 * Decode one frame with a full step log: one step per LZW code, plus
 * code-size transitions and the EOD marker. Bit ranges anchor exactly
 * into the file via the payload bit map.
 */
export function* decodeGifFrameSteps(
  container: GifContainer,
  frameIndex: number,
): Generator<DecodeStep, GifFrameDecodeResult> {
  const entry = container.frames[frameIndex]!
  const n = entry.width * entry.height
  yield {
    type: 'gif:frame-start',
    category: 'gifContainer',
    bitStart: entry.byteStart * 8,
    bitEnd: entry.byteStart * 8 + 80,
    frameIndex,
    width: entry.width,
    height: entry.height,
    interlaced: entry.interlaced,
    minCodeSize: entry.minCodeSize,
    description: `Frame ${frameIndex}: ${entry.width}×${entry.height} at (${entry.left},${entry.top})${entry.interlaced ? ', interlaced (four passes)' : ''} — ${n.toLocaleString()} pixels`,
  }

  const reader = new BitReader(entry.payload)
  const fileBitOf = (payloadBit: number): number =>
    entry.payloadFileBit[payloadBit >>> 3]! + (payloadBit & 7)

  const dest = entry.interlaced ? interlaceDestCached(entry.width, entry.height) : null
  const indices = new Uint8Array(n)
  let at = 0
  let codeCount = 0
  let lastWidth = entry.minCodeSize + 1

  for (const code of decodeGifLzw(entry.payload, entry.minCodeSize, n)) {
    const bitStart = fileBitOf(reader.bitPosition - code.width)
    const bitEnd = fileBitOf(reader.bitPosition - 1) + 1
    if (code.width !== lastWidth) {
      yield {
        type: 'gif:code-size',
        category: 'table',
        bitStart,
        bitEnd: bitStart,
        frameIndex,
        width: code.width,
        reason: code.width > lastWidth ? 'grow' : 'reset',
        description:
          code.width > lastWidth
            ? `Code width ${lastWidth} → ${code.width} bits (dictionary filled past 2^${code.width - 1})`
            : `Code width resets to ${code.width} bits (dictionary was cleared)`,
      }
      lastWidth = code.width
    }
    if (code.kind === 'clear') {
      yield {
        type: 'gif:clear',
        category: 'structure',
        bitStart,
        bitEnd,
        frameIndex,
        nextCode: (1 << entry.minCodeSize) + 2,
        description: 'Clear code: dictionary reset',
      }
      continue
    }
    if (code.kind === 'eod') {
      yield {
        type: 'gif:eod',
        category: 'structure',
        bitStart,
        bitEnd,
        frameIndex,
        codeCount,
        pixelCount: at,
        description: `End of data after ${codeCount.toLocaleString()} codes (${at.toLocaleString()} pixels)`,
      }
      break
    }
    const decodeStart = at
    for (let i = 0; i < code.pixels.length; i++) {
      const rasterPos = dest ? dest[at]! : at
      indices[rasterPos] = code.pixels[i]!
      at++
    }
    codeCount++
    yield {
      type: 'gif:code',
      category: 'token',
      bitStart,
      bitEnd,
      frameIndex,
      code: code.code,
      width: code.width,
      pixels: code.pixels,
      decodeStart,
      entry: code.entry,
      description: `Code ${code.code} (${code.width} bits) → ${code.pixels.length.toLocaleString()} pixel${code.pixels.length === 1 ? '' : 's'}${code.entry ? `, adds dictionary entry ${code.entry.code}` : ''}`,
    }
    if (at >= n) break
  }

  if (at < n) {
    throw new Error(`frame ${frameIndex} LZW data ended after ${at} of ${n} pixels`)
  }

  return { indices, codeCount }
}
