/**
 * ZIP method 14 (LZMA) — APPNOTE 5.8.8.
 *
 * The entry's compressed data is not a raw .lzma stream: it carries a
 * small container header
 *
 *   bytes 0-1   LZMA encoder version (major, minor)
 *   bytes 2-3   property size, little endian (usually 5)
 *   bytes 4+    that many property bytes (props byte + dict size, LE)
 *
 * and then the range-coded stream itself. The uncompressed size comes
 * from the zip directory, so no end-of-stream marker is required — but
 * encoders that emit one (Python's zipfile does) are tolerated.
 */
import { DecodeError } from '../deflate/decode-deflate'
import { decodeLzmaRun, decodePropsByte, LzmaState } from '../lzma/lzma-decoder'
import { OutputBuffer } from '../output-buffer'
import type { DecodeStep, ZipLzmaHeaderField } from '../steps'

export interface ZipLzmaHeader {
  versionMajor: number
  versionMinor: number
  lc: number
  lp: number
  pb: number
  dictSize: number
  endedWithMarker: boolean
}

function readUInt16LE(b: Uint8Array, offset: number): number {
  return (b[offset]! | (b[offset + 1]! << 8)) >>> 0
}

function readUInt32LE(b: Uint8Array, offset: number): number {
  return (b[offset]! | (b[offset + 1]! << 8) | (b[offset + 2]! << 16) | (b[offset + 3]! << 24)) >>> 0
}

/**
 * Decode one LZMA-compressed zip entry. `startByte`/`endByte` are absolute
 * offsets into the whole zip file, bounding the entry's compressed data —
 * the LZMA steps therefore come out positioned absolutely, like every
 * other step in a zip entry's log.
 */
export function* decodeZipLzmaEntry(
  bytes: Uint8Array,
  startByte: number,
  endByte: number,
  entryIndex: number,
  uncompressedSize: number,
  out: OutputBuffer,
): Generator<DecodeStep, ZipLzmaHeader> {
  if (startByte + 4 > endByte) {
    throw new DecodeError(
      `LZMA data too short for its header (${endByte - startByte} bytes, need at least 4)`,
      startByte * 8,
    )
  }

  const field = (
    fld: ZipLzmaHeaderField,
    raw: number[],
    value: number | string,
    meaning: string,
    at: number,
  ): DecodeStep => ({
    type: 'zip:lzma-header-field',
    category: 'lzmaHeader',
    bitStart: at * 8,
    bitEnd: (at + raw.length) * 8,
    entryIndex,
    field: fld,
    raw,
    value,
    meaning,
    description: `LZMA data header: ${meaning}`,
  })

  // ---- version (2 bytes) + property size (2 bytes, LE) ----
  const versionMajor = bytes[startByte]!
  const versionMinor = bytes[startByte + 1]!
  yield field(
    'version',
    [...bytes.subarray(startByte, startByte + 2)],
    `${versionMajor}.${versionMinor}`,
    `encoder version ${versionMajor}.${versionMinor}`,
    startByte,
  )
  const propSize = readUInt16LE(bytes, startByte + 2)
  yield field(
    'prop-size',
    [...bytes.subarray(startByte + 2, startByte + 4)],
    propSize,
    `${propSize} bytes of properties follow`,
    startByte + 2,
  )
  if (propSize !== 5) {
    throw new DecodeError(
      `unexpected LZMA property size ${propSize} (the 5-byte lc/lp/pb + dict-size layout is the only one defined)`,
      (startByte + 2) * 8,
    )
  }
  if (startByte + 4 + propSize > endByte) {
    throw new DecodeError(
      `LZMA data truncated in its properties (${endByte - startByte} bytes, need ${4 + propSize})`,
      startByte * 8,
    )
  }

  // ---- properties: props byte (lc/lp/pb) + dict size (4 bytes, LE) ----
  const propsByte = bytes[startByte + 4]!
  const props = decodePropsByte(propsByte)
  yield field(
    'properties',
    [propsByte],
    propsByte,
    `lc ${props.lc}, lp ${props.lp}, pb ${props.pb}`,
    startByte + 4,
  )
  const dictSize = readUInt32LE(bytes, startByte + 5)
  yield field(
    'dict-size',
    [...bytes.subarray(startByte + 5, startByte + 9)],
    dictSize,
    `${dictSize.toLocaleString()} byte dictionary`,
    startByte + 5,
  )

  // ---- the range-coded stream itself (size known from the directory) ----
  const state = new LzmaState(props)
  const endedWithMarker = yield* decodeLzmaRun({
    bytes,
    startByte: startByte + 4 + propSize,
    endByte,
    out,
    state,
    size: uncompressedSize,
    endMarkerAllowed: true,
    outputStart: 0,
  })

  if (out.length !== uncompressedSize) {
    throw new DecodeError(
      `LZMA stream produced ${out.length} bytes, the zip directory promised ${uncompressedSize}`,
      startByte * 8,
    )
  }

  return { versionMajor, versionMinor, ...props, dictSize, endedWithMarker }
}
