/**
 * The FLAC decoder (RFC 9639).
 *
 * FLAC files are too large to decode into one step log, so decoding is
 * split like ZIP entries: the container (signature, metadata blocks, a
 * frame index built by a sync scan) parses eagerly and step-free; a
 * *segment* of frames then decodes lazily into its own step log.
 *
 * Every decoding step is recorded: frame header fields (with CRC-8),
 * subframe headers, LPC coefficients, Rice partitions, and one step per
 * audio sample carrying the full story — the Rice code (quotient,
 * remainder, parameter), the zigzag unfolding, the prediction, and the
 * reconstructed sample. The interleaved PCM output is rebuilt purely
 * from the steps (single source of truth), in the MD5 layout: signed,
 * little-endian, byte-aligned samples.
 */
import type { DecodeStep } from '../steps'
import { MsbBitReader } from './bit-reader'
import { parseFrameHeader } from './frame-header'

export const FLAC_SIGNATURE = [0x66, 0x4c, 0x61, 0x43] as const // "fLaC"

export interface FlacStreamInfo {
  minBlockSize: number
  maxBlockSize: number
  minFrameSize: number
  maxFrameSize: number
  sampleRate: number
  channels: number
  bitDepth: number
  totalSamples: number
  md5: Uint8Array
}

export interface FlacSeekPoint {
  sampleNumber: number | null
  byteOffset: number
  frameSamples: number
}

export interface FlacMetadataBlock {
  type: number
  name: string
  byteStart: number
  byteEnd: number
  isLast: boolean
}

export interface FlacFrameIndexEntry {
  byteOffset: number
  blockSize: number
  /** Frame number (fixed blocking) or first sample number (variable). */
  codedNumber: number
  /** Byte length, known once the next entry exists (last frame: to EOF). */
  byteLength: number
}

export interface FlacContainer {
  streamInfo: FlacStreamInfo
  metadataBlocks: FlacMetadataBlock[]
  seekPoints: FlacSeekPoint[]
  vorbisComments: { vendor: string; fields: [string, string][] }
  frames: FlacFrameIndexEntry[]
  audioStart: number
}

const BLOCK_NAMES: Record<number, string> = {
  0: 'STREAMINFO',
  1: 'PADDING',
  2: 'APPLICATION',
  3: 'SEEKTABLE',
  4: 'VORBIS_COMMENT',
  5: 'CUESHEET',
  6: 'PICTURE',
}

/** Bytes per sample in the MD5/PCM layout (sign-extended to whole bytes). */
export function flacBytesPerSample(bitDepth: number): number {
  return Math.ceil(bitDepth / 8)
}

function readBE(reader: MsbBitReader, n: number): number {
  return reader.readBits(n)
}

/** Parse the container eagerly: signature, metadata, frame index. Steps only. */
export function* parseFlacContainer(
  bytes: Uint8Array,
): Generator<DecodeStep, FlacContainer> {
  if (bytes.length < 8 + 4 + 34 + 4) {
    throw new Error('file too short to be FLAC')
  }
  for (let i = 0; i < 4; i++) {
    if (bytes[i] !== FLAC_SIGNATURE[i]) throw new Error('fLaC signature missing')
  }
  yield {
    type: 'flac:signature',
    category: 'flacContainer',
    bitStart: 0,
    bitEnd: 32,
    description: 'The fLaC stream marker ("fLaC")',
  }

  // ---- metadata blocks ----
  const streamInfo: FlacStreamInfo = {
    minBlockSize: 0,
    maxBlockSize: 0,
    minFrameSize: 0,
    maxFrameSize: 0,
    sampleRate: 0,
    channels: 0,
    bitDepth: 0,
    totalSamples: 0,
    md5: new Uint8Array(16),
  }
  const metadataBlocks: FlacMetadataBlock[] = []
  const seekPoints: FlacSeekPoint[] = []
  const vorbisComments = { vendor: '', fields: [] as [string, string][] }

  let cursor = 4
  let isLast = false
  while (!isLast) {
    if (cursor + 4 > bytes.length) throw new Error('truncated metadata block header')
    const headerByte = bytes[cursor]!
    isLast = (headerByte & 0x80) !== 0
    const blockType = headerByte & 0x7f
    if (blockType === 127) throw new Error('metadata block type 127 is forbidden')
    const length = (bytes[cursor + 1]! << 16) | (bytes[cursor + 2]! << 8) | bytes[cursor + 3]!
    const dataStart = cursor + 4
    const dataEnd = dataStart + length
    if (dataEnd > bytes.length) throw new Error('metadata block overruns the file')
    const name = BLOCK_NAMES[blockType] ?? `UNKNOWN (${blockType})`

    yield {
      type: 'flac:metadata-block',
      category: 'flacContainer',
      bitStart: cursor * 8,
      bitEnd: dataStart * 8,
      blockType,
      blockName: name,
      length,
      isLast,
      description: `Metadata block ${name}${length ? ` (${length.toLocaleString()} bytes)` : ''}${isLast ? ' — the last one' : ''}`,
    }
    metadataBlocks.push({ type: blockType, name, byteStart: cursor, byteEnd: dataEnd, isLast })

    if (blockType === 0 && length >= 34) {
      const reader = new MsbBitReader(bytes, dataStart, dataEnd, 'FLAC')
      const field = function* (name: string, bits: number, meaning: (v: number) => string) {
        const from = reader.position
        const value = readBE(reader, bits)
        yield {
          type: 'flac:streaminfo-field',
          category: 'flacContainer',
          bitStart: from,
          bitEnd: reader.position,
          field: name,
          raw: [],
          value,
          meaning: meaning(value),
          description: `STREAMINFO ${name}: ${meaning(value)}`,
        } as DecodeStep
        return value
      }
      streamInfo.minBlockSize = yield* field('min block size', 16, (v) => `${v} samples`)
      streamInfo.maxBlockSize = yield* field('max block size', 16, (v) => `${v} samples`)
      streamInfo.minFrameSize = yield* field('min frame size', 24, (v) => (v ? `${v} bytes` : 'unknown'))
      streamInfo.maxFrameSize = yield* field('max frame size', 24, (v) => (v ? `${v} bytes` : 'unknown'))
      const rateChannelsDepth = yield* field('sample rate', 20, (v) => `${v} Hz`)
      const channelsMinus1 = yield* field('channels−1', 3, (v) => `${v + 1} channels`)
      const depthMinus1 = yield* field('bits per sample−1', 5, (v) => `${v + 1} bits`)
      streamInfo.sampleRate = rateChannelsDepth
      streamInfo.channels = channelsMinus1 + 1
      streamInfo.bitDepth = depthMinus1 + 1
      // Total samples: 36 bits — read as two halves (reader is 32-bit safe).
      const totalHigh = yield* field('total samples (high)', 4, () => '')
      const totalLow = yield* field('total samples (low)', 32, () => '')
      streamInfo.totalSamples = totalHigh * 2 ** 32 + totalLow
      const md5Start = reader.position >> 3
      streamInfo.md5 = bytes.slice(md5Start, md5Start + 16)
      yield {
        type: 'flac:streaminfo-field',
        category: 'flacContainer',
        bitStart: reader.position,
        bitEnd: (md5Start + 16) * 8,
        field: 'MD5 signature',
        raw: [...streamInfo.md5],
        value: [...streamInfo.md5].map((b) => b.toString(16).padStart(2, '0')).join(''),
        meaning: 'MD5 of the unencoded audio data',
        description: 'STREAMINFO MD5 signature of the unencoded audio data',
      }
    }

    if (blockType === 3) {
      const readBE64 = (at: number): number => {
        let value = 0
        for (let i = 0; i < 8; i++) value = value * 256 + bytes[at + i]!
        return value
      }
      const count = Math.floor(length / 18)
      for (let i = 0; i < count; i++) {
        const at = dataStart + i * 18
        const sampleNumberRaw = readBE64(at)
        const placeholder = sampleNumberRaw === 0xffffffffffffffff
        const sampleNumber = placeholder ? null : sampleNumberRaw
        const byteOffset = readBE64(at + 8)
        const frameSamples = (bytes[at + 16]! << 8) | bytes[at + 17]!
        seekPoints.push({ sampleNumber, byteOffset, frameSamples })
        yield {
          type: 'flac:seekpoint',
          category: 'flacContainer',
          bitStart: at * 8,
          bitEnd: (at + 18) * 8,
          sampleNumber,
          byteOffset,
          frameSamples,
          description: placeholder
            ? 'Placeholder seek point (space reserved for future insertion)'
            : `Seek point: sample ${sampleNumber!.toLocaleString()} at frame byte offset ${byteOffset.toLocaleString()}`,
        }
      }
    }

    if (blockType === 4 && length >= 8) {
      const view = bytes
      const readLE32 = (at: number) =>
        view[at]! | (view[at + 1]! << 8) | (view[at + 2]! << 16) | (view[at + 3]! << 24)
      let at = dataStart
      const vendorLength = readLE32(at)
      at += 4
      vorbisComments.vendor = new TextDecoder().decode(view.subarray(at, at + vendorLength))
      yield {
        type: 'flac:vorbis-comment',
        category: 'flacContainer',
        bitStart: dataStart * 8,
        bitEnd: (at + vendorLength) * 8,
        kind: 'vendor',
        name: 'vendor',
        value: vorbisComments.vendor,
        description: `Vorbis comment vendor: ${vorbisComments.vendor || '(empty)'}`,
      }
      at += vendorLength
      const fieldCount = readLE32(at)
      at += 4
      for (let i = 0; i < fieldCount && at + 4 <= dataEnd; i++) {
        const fieldLength = readLE32(at)
        at += 4
        const text = new TextDecoder().decode(view.subarray(at, at + fieldLength))
        at += fieldLength
        const eq = text.indexOf('=')
        const name = eq >= 0 ? text.slice(0, eq) : text
        const value = eq >= 0 ? text.slice(eq + 1) : ''
        vorbisComments.fields.push([name, value])
        yield {
          type: 'flac:vorbis-comment',
          category: 'flacContainer',
          bitStart: (at - fieldLength - 4) * 8,
          bitEnd: at * 8,
          kind: 'field',
          name,
          value,
          description: `Tag ${name} = ${value}`,
        }
      }
    }

    cursor = dataEnd
  }

  // ---- frame index: scan for sync codes, validate headers by CRC-8 ----
  const frames: FlacFrameIndexEntry[] = []
  const audioStart = cursor
  let scan = cursor
  while (scan < bytes.length - 2) {
    if (bytes[scan] === 0xff && (bytes[scan + 1]! & 0xfc) === 0xf8) {
      try {
        const header = parseFrameHeader(bytes, scan, bytes.length, {
          sampleRate: streamInfo.sampleRate,
          bitDepth: streamInfo.bitDepth,
          channels: streamInfo.channels,
          maxBlockSize: streamInfo.maxBlockSize,
        })
        if (header.crc8Ok) {
          if (frames.length > 0) {
            frames[frames.length - 1]!.byteLength = scan - frames[frames.length - 1]!.byteOffset
          }
          frames.push({
            byteOffset: scan,
            blockSize: header.blockSize,
            codedNumber: header.codedNumber,
            byteLength: bytes.length - scan,
          })
          scan = header.headerEnd
          continue
        }
      } catch {
        // false sync candidate — keep scanning
      }
    }
    scan++
  }

  return { streamInfo, metadataBlocks, seekPoints, vorbisComments, frames, audioStart }
}
