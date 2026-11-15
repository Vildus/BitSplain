/**
 * The .lzma (LZMA-alone) container: 13-byte header + one range-coded stream.
 *
 *   byte 0      properties (lc, lp, pb packed as (pb·5 + lp)·9 + lc)
 *   bytes 1-4    dictionary size, little endian
 *   bytes 5-12   uncompressed size, little endian (all 0xFF = unknown;
 *               then the stream ends with the end-of-stream marker)
 */
import type { DecodeStep } from '../steps'
import { OutputBuffer } from '../output-buffer'
import { decodeLzmaRun, decodePropsByte, LzmaState } from './lzma-decoder'

export interface LzmaHeaderInfo {
  lc: number
  lp: number
  pb: number
  dictSize: number
  /** null = unknown, the stream ends with an end-of-stream marker. */
  uncompressedSize: number | null
}

export interface LzmaDecodeResult {
  header: LzmaHeaderInfo
  endedWithMarker: boolean
}

function readLE(bytes: Uint8Array, offset: number, count: number): bigint {
  let value = 0n
  for (let i = count - 1; i >= 0; i--) {
    value = (value << 8n) | BigInt(bytes[offset + i]!)
  }
  return value
}

/** Decode a .lzma stream from the whole file, yielding steps. */
export function* decodeLzmaSteps(bytes: Uint8Array): Generator<DecodeStep, LzmaDecodeResult> {
  if (bytes.length < 13 + 5) {
    throw new Error(`file too short for an .lzma header (${bytes.length} bytes)`)
  }

  const propsByte = bytes[0]!
  const props = decodePropsByte(propsByte)
  const dictSize = Number(readLE(bytes, 1, 4))
  const sizeLE = readLE(bytes, 5, 8)
  const knownSize = sizeLE === 0xffffffffffffffffn ? null : Number(sizeLE)

  yield {
    type: 'lzma:header-field',
    category: 'lzmaHeader',
    bitStart: 0,
    bitEnd: 8,
    field: 'properties',
    raw: [propsByte],
    value: propsByte,
    meaning: `lc ${props.lc}, lp ${props.lp}, pb ${props.pb}`,
    description: `Properties byte 0x${propsByte.toString(16)}: lc ${props.lc}, lp ${props.lp}, pb ${props.pb}`,
  }
  yield {
    type: 'lzma:header-field',
    category: 'lzmaHeader',
    bitStart: 8,
    bitEnd: 40,
    field: 'dict-size',
    raw: [...bytes.subarray(1, 5)],
    value: dictSize,
    meaning: `${dictSize.toLocaleString()} byte dictionary${dictSize < 4096 ? ' (below the 4096 minimum — clamped)' : ''}`,
    description: `Dictionary size: ${dictSize.toLocaleString()} bytes`,
  }
  yield {
    type: 'lzma:header-field',
    category: 'lzmaHeader',
    bitStart: 40,
    bitEnd: 104,
    field: 'uncompressed-size',
    raw: [...bytes.subarray(5, 13)],
    value: knownSize === null ? 'unknown' : knownSize,
    meaning:
      knownSize === null
        ? 'unknown — the stream ends with an end-of-stream marker'
        : `${knownSize.toLocaleString()} bytes`,
    description: `Uncompressed size: ${knownSize === null ? 'unknown (end-marker terminated)' : `${knownSize.toLocaleString()} bytes`}`,
  }

  const out = new OutputBuffer()
  const state = new LzmaState(props)
  const endedWithMarker = yield* decodeLzmaRun({
    bytes,
    startByte: 13,
    endByte: bytes.length,
    out,
    state,
    size: knownSize,
    endMarkerAllowed: knownSize === null,
    outputStart: 0,
  })

  if (knownSize !== null && !endedWithMarker && out.length !== knownSize) {
    throw new Error(`stream produced ${out.length} bytes, header promised ${knownSize}`)
  }

  return { header: { ...props, dictSize, uncompressedSize: knownSize }, endedWithMarker }
}
