/**
 * Instrumented PNG decoder (W3C PNG 3rd edition) — a generator yielding one
 * DecodeStep per decoder action:
 *
 * - signature + chunks (per-chunk CRC-32 verification),
 * - IHDR fields, PLTE/tRNS parsing,
 * - the IDAT zlib stream: zlib header/Adler steps + the shared DEFLATE
 *   decoder's steps, interleaved with per-scanline filter steps as rows
 *   complete (the streaming-truth model — the image paints as you walk),
 * - IEND.
 */
import { crc32 } from '../crc32'
import { DecodeError, decodeDeflateStream } from '../deflate/decode-deflate'
import { adler32 } from '../adler32'
import { OutputBuffer } from '../output-buffer'
import { BitReader } from '../bit-reader'
import type { DecodeStep } from '../steps'
import { unfilterRow, filterName, filterBpp, type FilterType } from './filters'
import {
  ADAM7_PASSES,
  bytesPerPixel,
  expandScanline,
  isValidBitDepth,
  passHeight,
  passWidth,
  scanlineByteLength,
  type ColorType,
  type PngImageInfo,
  type PngPalette,
  type TrnsKey,
} from './pixels'

export const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const

/** Byte offset of a chunk's start within the file. */
export interface ChunkInfo {
  type: string
  byteStart: number
  byteEnd: number
  dataStart: number
  crcOk: boolean
  critical: boolean
  /** Step log index of this chunk's step (assigned by the model builder). */
  stepIndex?: number
}

export interface ScanlineInfo {
  pass: number
  rowIndex: number
  filterType: FilterType
  /** Range in the filtered (deflate output) byte stream. */
  filteredStart: number
  filteredEnd: number
  stepIndex: number
}

export interface PngDecodeResult {
  chunks: ChunkInfo[]
  info: PngImageInfo
  palette: PngPalette | null
  trns: TrnsKey | null
  scanlines: ScanlineInfo[]
  /** RGBA8 pixels (width × height × 4); 16-bit depths downsampled for display. */
  pixels: Uint8Array
  /** The filtered byte stream (deflate output). */
  filtered: Uint8Array
  apng: boolean
  error?: string
}

function readBE32(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>> 0
  )
}

const CRITICAL_CHUNKS = new Set(['IHDR', 'PLTE', 'IDAT', 'IEND'])

export function* decodePngSteps(bytes: Uint8Array): Generator<DecodeStep, PngDecodeResult> {
  // ---- signature ----
  if (bytes.length < 8 || !PNG_SIGNATURE.every((b, i) => bytes[i] === b)) {
    yield {
      type: 'decode:error',
      category: 'error',
      bitStart: 0,
      bitEnd: bytes.length * 8,
      stage: 'png container',
      message: 'not a PNG file (signature 89 50 4E 47 0D 0A 1A 0A not found)',
      description: 'Not a PNG file — the 8-byte signature is missing',
    }
    return emptyResult()
  }

  yield {
    type: 'png:signature',
    category: 'pngContainer',
    bitStart: 0,
    bitEnd: 64,
    description: 'PNG signature: 89 50 4E 47 0D 0A 1A 0A (the byte sequence that survives text-mode transmission)',
  }

  const chunks: ChunkInfo[] = []
  let info: PngImageInfo = { width: 0, height: 0, bitDepth: 0, colorType: 0, interlaced: false }
  let palette: PngPalette | null = null
  let trns: TrnsKey | null = null
  let apng = false
  const idatParts: { data: Uint8Array; dataStart: number }[] = []

  try {
    // ---- chunk loop ----
    let position = 8
    let sawIhdr = false
    let sawIdat = false
    let sawIend = false
    while (position < bytes.length && !sawIend) {
      if (position + 8 > bytes.length) {
        throw new DecodeError(`truncated chunk header at byte ${position}`, position * 8)
      }
      const chunkStart = position
      const length = readBE32(bytes, position)
      const typeBytes = bytes.subarray(position + 4, position + 8)
      const type = String.fromCharCode(...typeBytes)
      const dataStart = position + 8
      const dataEnd = dataStart + length
      if (dataEnd + 4 > bytes.length) {
        throw new DecodeError(
          `chunk ${type} (${length} bytes) extends past the end of the file`,
          chunkStart * 8,
        )
      }
      const storedCrc = readBE32(bytes, dataEnd)
      const computedCrc = crc32(bytes.subarray(position + 4, dataEnd))
      const crcOk = storedCrc === computedCrc
      const critical = (typeBytes[0]! & 0x20) === 0

      chunks.push({
        type,
        byteStart: chunkStart,
        byteEnd: dataEnd + 4,
        dataStart,
        crcOk,
        critical,
      })

      if (!crcOk) {
        yield {
          type: 'png:chunk',
          category: 'pngContainer',
          bitStart: chunkStart * 8,
          bitEnd: (dataEnd + 4) * 8,
          chunkType: type,
          length,
          crcOk,
          critical,
          description: `Chunk ${type} (${length.toLocaleString()} bytes): CRC-32 MISMATCH (stored ${storedCrc.toString(16).padStart(8, '0')}, computed ${computedCrc.toString(16).padStart(8, '0')}) — the chunk is corrupt`,
        }
        throw new DecodeError(`CRC-32 mismatch in chunk ${type}`, chunkStart * 8)
      }

      const data = bytes.subarray(dataStart, dataEnd)

      if (type === 'IHDR') {
        sawIhdr = true
        if (length !== 13) {
          throw new DecodeError(`IHDR must be 13 bytes, got ${length}`, chunkStart * 8)
        }
        yield {
          type: 'png:chunk',
          category: 'pngContainer',
          bitStart: chunkStart * 8,
          bitEnd: (dataEnd + 4) * 8,
          chunkType: type,
          length,
          crcOk,
          critical,
          description: `Chunk IHDR (13 bytes): the image header — width, height, bit depth, color type, interlacing. CRC ✓`,
        }
        yield* yieldIhdrFields(data, chunkStart)
        const width = readBE32(data, 0)
        const height = readBE32(data, 4)
        const bitDepth = data[8]!
        const colorType = data[9]! as ColorType
        const compression = data[10]!
        const filterMethod = data[11]!
        const interlace = data[12]!
        if (width === 0 || height === 0) {
          throw new DecodeError(`invalid image dimensions ${width}×${height}`, chunkStart * 8)
        }
        if (compression !== 0) {
          throw new DecodeError(`unknown compression method ${compression}`, chunkStart * 8)
        }
        if (filterMethod !== 0) {
          throw new DecodeError(`unknown filter method ${filterMethod}`, chunkStart * 8)
        }
        if (interlace > 1) {
          throw new DecodeError(`unknown interlace method ${interlace}`, chunkStart * 8)
        }
        if (!isValidBitDepth(colorType, bitDepth)) {
          throw new DecodeError(
            `invalid bit depth ${bitDepth} for color type ${colorType}`,
            chunkStart * 8,
          )
        }
        info = { width, height, bitDepth, colorType, interlaced: interlace === 1 }
      } else if (type === 'PLTE') {
        if (length === 0 || length % 3 !== 0 || length > 256 * 3) {
          throw new DecodeError(`invalid PLTE length ${length}`, chunkStart * 8)
        }
        palette = { rgb: Uint8Array.from(data) }
        yield {
          type: 'png:chunk',
          category: 'pngContainer',
          bitStart: chunkStart * 8,
          bitEnd: (dataEnd + 4) * 8,
          chunkType: type,
          length,
          crcOk,
          critical,
          description: `Chunk PLTE: palette with ${length / 3} RGB entries`,
        }
      } else if (type === 'tRNS') {
        if (info.colorType === 3) {
          // Alpha table for palette indices.
          palette ??= { rgb: new Uint8Array(0) }
          palette = { ...palette, alpha: Uint8Array.from(data) }
          yield {
            type: 'png:chunk',
            category: 'pngContainer',
            bitStart: chunkStart * 8,
            bitEnd: (dataEnd + 4) * 8,
            chunkType: type,
            length,
            crcOk,
            critical,
            description: `Chunk tRNS: alpha table for ${data.length} palette entries`,
          }
        } else if (info.colorType === 0) {
          trns = { gray: (data[0]! << 8) | data[1]! }
          yield {
            type: 'png:chunk',
            category: 'pngContainer',
            bitStart: chunkStart * 8,
            bitEnd: (dataEnd + 4) * 8,
            chunkType: type,
            length,
            crcOk,
            critical,
            description: `Chunk tRNS: transparent grey key ${trns.gray}`,
          }
        } else if (info.colorType === 2) {
          trns = {
            rgb: [(data[0]! << 8) | data[1]!, (data[2]! << 8) | data[3]!, (data[4]! << 8) | data[5]!],
          }
          yield {
            type: 'png:chunk',
            category: 'pngContainer',
            bitStart: chunkStart * 8,
            bitEnd: (dataEnd + 4) * 8,
            chunkType: type,
            length,
            crcOk,
            critical,
            description: `Chunk tRNS: transparent RGB key (${trns.rgb?.join(', ')})`,
          }
        } else {
          yield {
            type: 'png:chunk',
            category: 'pngContainer',
            bitStart: chunkStart * 8,
            bitEnd: (dataEnd + 4) * 8,
            chunkType: type,
            length,
            crcOk,
            critical,
            description: `Chunk tRNS (${length} bytes) — ignored for color type ${info.colorType}`,
          }
        }
      } else if (type === 'IDAT') {
        sawIdat = true
        idatParts.push({ data, dataStart })
        yield {
          type: 'png:chunk',
          category: 'pngContainer',
          bitStart: chunkStart * 8,
          bitEnd: (dataEnd + 4) * 8,
          chunkType: type,
          length,
          crcOk,
          critical,
          description: `Chunk IDAT #${idatParts.length}: ${length.toLocaleString()} bytes of the zlib stream${idatParts.length > 1 ? ` (concatenated with the previous IDATs — they form one stream)` : ''}`,
        }
      } else if (type === 'IEND') {
        sawIend = true
        yield {
          type: 'png:chunk',
          category: 'pngContainer',
          bitStart: chunkStart * 8,
          bitEnd: (dataEnd + 4) * 8,
          chunkType: type,
          length,
          crcOk,
          critical,
          description: 'Chunk IEND: end of the PNG datastream',
        }
      } else {
        if (type === 'acTL' || type === 'fcTL' || type === 'fdAT') {
          apng = true
        }
        if (critical && !CRITICAL_CHUNKS.has(type)) {
          yield {
            type: 'png:chunk',
            category: 'pngContainer',
            bitStart: chunkStart * 8,
            bitEnd: (dataEnd + 4) * 8,
            chunkType: type,
            length,
            crcOk,
            critical,
            description: `Chunk ${type}: unknown CRITICAL chunk — a decoder must reject this file`,
          }
          throw new DecodeError(`unknown critical chunk ${type}`, chunkStart * 8)
        }
        yield {
          type: 'png:chunk',
          category: 'pngContainer',
          bitStart: chunkStart * 8,
          bitEnd: (dataEnd + 4) * 8,
          chunkType: type,
          length,
          crcOk,
          critical,
          description: `Chunk ${type} (${length.toLocaleString()} bytes): ancillary${apng && (type === 'acTL' || type === 'fcTL' || type === 'fdAT') ? ' (APNG — decoding the static image only)' : ''} — CRC ✓`,
        }
      }

      position = dataEnd + 4
    }

    if (!sawIhdr) throw new DecodeError('missing IHDR chunk', 8 * 8)
    if (!sawIdat) throw new DecodeError('missing IDAT chunk', position * 8)

    // ---- the zlib stream (concatenated IDATs) ----
    const zlibBytes =
      idatParts.length === 1
        ? idatParts[0]!.data
        : concatBytes(idatParts.map((part) => part.data))
    // Steps inside the zlib stream carry offsets relative to the concatenated
    // stream; the app's byte/bit views are file-absolute, so remap every step
    // through the IDAT map (stream offset → file offset). Without this, the
    // zlib header (bit 0 of the stream) highlighted the PNG signature etc.
    const mapIdatBit = buildIdatBitMapper(idatParts)
    let result: PngDecodeResult
    try {
      result = yield* remapIdatBits(decodeIdatStream(zlibBytes, info, palette, trns, chunks), mapIdatBit)
    } catch (error) {
      const bitPos =
        error instanceof DecodeError ? mapIdatBit(error.bitPosition) : 0
      const message = error instanceof Error ? error.message : String(error)
      yield {
        type: 'decode:error',
        category: 'error',
        bitStart: bitPos,
        bitEnd: bitPos,
        stage: 'zlib stream',
        message,
        description: `PNG decode error: ${message}`,
      }
      return emptyResult(chunks, info, palette, trns, apng)
    }
    return { ...result, apng }
  } catch (error) {
    const bitPos =
      error instanceof DecodeError ? error.bitPosition : 0
    const message = error instanceof Error ? error.message : String(error)
    yield {
      type: 'decode:error',
      category: 'error',
      bitStart: bitPos,
      bitEnd: bitPos,
      stage: 'png container',
      message,
      description: `PNG decode error: ${message}`,
    }
    return emptyResult(chunks, info, palette, trns, apng)
  }
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

function* yieldIhdrFields(data: Uint8Array, chunkStart: number): Generator<DecodeStep> {
  const fields: { name: string; offset: number; size: number; meaning: string }[] = [
    { name: 'width', offset: 0, size: 4, meaning: `image width ${readBE32(data, 0).toLocaleString()} pixels` },
    { name: 'height', offset: 4, size: 4, meaning: `image height ${readBE32(data, 4).toLocaleString()} pixels` },
    { name: 'bit depth', offset: 8, size: 1, meaning: `bit depth ${data[8]} bits per sample` },
    { name: 'color type', offset: 9, size: 1, meaning: `color type ${data[9]}` },
    { name: 'compression', offset: 10, size: 1, meaning: `compression method ${data[10]} (0 = deflate)` },
    { name: 'filter method', offset: 11, size: 1, meaning: `filter method ${data[11]} (0 = adaptive)` },
    { name: 'interlace', offset: 12, size: 1, meaning: `interlace method ${data[12]}${data[12] === 1 ? ' (Adam7)' : ''}` },
  ]
  for (const field of fields) {
    yield {
      type: 'png:ihdr-field',
      category: 'pngContainer',
      bitStart: (chunkStart + 8 + field.offset) * 8,
      bitEnd: (chunkStart + 8 + field.offset + field.size) * 8,
      field: field.name,
      raw: [...data.subarray(field.offset, field.offset + field.size)],
      meaning: field.meaning,
      description: `IHDR: ${field.meaning}`,
    }
  }
}

function* decodeIdatStream(
  zlibBytes: Uint8Array,
  info: PngImageInfo,
  palette: PngPalette | null,
  trns: TrnsKey | null,
  chunks: ChunkInfo[],
): Generator<DecodeStep, PngDecodeResult> {
  // --- zlib header (RFC 1950) ---
  if (zlibBytes.length < 6) {
    throw new DecodeError('zlib stream too short for header + Adler-32', 0)
  }
  const cmf = zlibBytes[0]!
  const flg = zlibBytes[1]!
  const cm = cmf & 0x0f
  const cinfo = cmf >>> 4
  const headerOk = (cmf * 256 + flg) % 31 === 0
  const fdict = (flg & 0x20) !== 0

  yield {
    type: 'zlib:header-field',
    category: 'pngContainer',
    bitStart: 0,
    bitEnd: 16,
    field: 'cmf',
    raw: [cmf],
    value: cm,
    meaning: `CM = ${cm}${cm === 8 ? ' ⇒ DEFLATE' : ''}, CINFO = ${cinfo} (window 2^${cinfo + 8})`,
    description: `zlib header: CM ${cm}${cm === 8 ? ' (DEFLATE)' : ''}, CINFO ${cinfo}`,
  }
  if (cm !== 8) throw new DecodeError(`unsupported zlib compression method ${cm}`, 8)
  yield {
    type: 'zlib:header-field',
    category: 'pngContainer',
    bitStart: 8,
    bitEnd: 16,
    field: 'flg',
    raw: [flg],
    value: flg,
    meaning: `FCHECK ${headerOk ? '✓' : '✗'}, FDICT ${fdict ? 1 : 0}, FLEVEL ${(flg >>> 6) & 3}`,
    description: `zlib header: FLG — FCHECK ${headerOk ? 'passes' : 'FAILS'}, FDICT ${fdict ? 1 : 0}`,
  }
  if (!headerOk) throw new DecodeError('zlib header FCHECK failed', 16)
  if (fdict) throw new DecodeError('zlib FDICT (preset dictionary) not supported', 16)

  // --- scanline geometry ---
  const bpp = filterBpp(bytesPerPixel(info.bitDepth, info.colorType), info.bitDepth)
  const pixels = new Uint8Array(info.width * info.height * 4)
  const scanlines: ScanlineInfo[] = []

  // The pass schedule: one entry per pass, or a single null-pass for
  // non-interlaced images.
  const passes = info.interlaced
    ? ADAM7_PASSES.map((geometry, pass) => ({
        pass,
        rows: passHeight(geometry, info.height),
        rowLength: scanlineByteLength(passWidth(geometry, info.width), info.bitDepth, info.colorType) + 1,
        geometry,
      }))
    : [
        {
          pass: 0,
          rows: info.height,
          rowLength: scanlineByteLength(info.width, info.bitDepth, info.colorType) + 1,
          geometry: { xStart: 0, yStart: 0, xStep: 1, yStep: 1 },
        },
      ]

  // --- consume the DEFLATE stream, interleaving scanline steps ---
  const out = new OutputBuffer()
  const reader = new BitReader(zlibBytes, 16, (zlibBytes.length - 4) * 8)
  const deflateSteps = decodeDeflateStream(reader, out, { historyStart: 0, streamIndex: 0 })

  const perRow = passes.map((p) => ({ ...p, row: 0 }))
  let previousRow = new Uint8Array(0)
  let scanlineCursor = 0
  let currentPassIndex = 0
  /** Input bits (stream-relative) consumed so far — delimits each row's span. */
  let rowBitStart = 16

  const tryEmitScanlines = function* (): Generator<DecodeStep> {
    while (currentPassIndex < perRow.length) {
      const state = perRow[currentPassIndex]!
      if (state.row >= state.rows) {
        currentPassIndex++
        previousRow = new Uint8Array(0)
        continue
      }
      const rowStart = scanlineCursor
      const rowEnd = rowStart + state.rowLength
      if (out.length < rowEnd) break
      // This row is complete: filter byte + data.
      const filtered = out.bytes()
      const filterType = filtered[rowStart]! as FilterType
      if (filterType > 4) {
        throw new DecodeError(
          `invalid filter type ${filterType} in pass ${state.pass}, row ${state.row}`,
          reader.bitPosition,
        )
      }
      const row = Uint8Array.from(filtered.subarray(rowStart + 1, rowEnd))
      unfilterRow(filterType, row, state.row === 0 ? null : previousRow, bpp)

      // Pixels for this row land at their Adam7 positions.
      const y = state.geometry.yStart + state.row * state.geometry.yStep
      if (y < info.height) {
        expandScanline(
          row,
          info,
          palette,
          trns,
          pixels,
          state.geometry.xStart,
          state.geometry.xStep,
          y,
        )
      }
      previousRow = row

      scanlines.push({
        pass: state.pass,
        rowIndex: state.row,
        filterType,
        filteredStart: rowStart,
        filteredEnd: rowEnd,
        stepIndex: -1, // assigned by the model builder from the yielded index
      })

      const rowDesc = info.interlaced
        ? `pass ${state.pass + 1}/7, row ${state.row + 1}/${state.rows}`
        : `row ${state.row + 1}/${state.rows}`
      yield {
        type: 'png:scanline',
        category: 'token',
        // The deflate input bits that produced this row (stream-relative;
        // remapped to file offsets by remapIdatBits). filteredStart/End below
        // are OUTPUT positions in the filtered scanline stream, used by the
        // Output tab — a different coordinate space, on purpose.
        bitStart: rowBitStart,
        bitEnd: reader.bitPosition,
        pass: state.pass,
        rowIndex: state.row,
        filterType,
        filteredStart: rowStart,
        filteredEnd: rowEnd,
        description: `Scanline ${rowDesc}: ${filterName(filterType)} filter — unfilter ${rowEnd - rowStart - 1} bytes${info.interlaced ? ` → image row ${y}` : ''}`,
      }
      rowBitStart = reader.bitPosition

      scanlineCursor = rowEnd
      state.row++
    }
  }

  for (const step of deflateSteps) {
    yield step
    yield* tryEmitScanlines()
  }
  // Any trailing rows (stream ended mid-row = corrupt, but flush what's there).
  yield* tryEmitScanlines()

  // --- Adler-32 check ---
  const trailerStart = zlibBytes.length - 4
  const expected =
    ((zlibBytes[trailerStart]! << 24) |
      (zlibBytes[trailerStart + 1]! << 16) |
      (zlibBytes[trailerStart + 2]! << 8) |
      zlibBytes[trailerStart + 3]!) >>> 0
  const actual = adler32(out.bytes())
  const ok = expected === actual
  yield {
    type: 'zlib:adler-check',
    category: 'pngContainer',
    bitStart: trailerStart * 8,
    bitEnd: zlibBytes.length * 8,
    expected,
    actual,
    ok,
    description: `Adler-32 ${ok ? 'matches' : 'MISMATCHES'} (stored ${expected.toString(16).padStart(8, '0')}, computed ${actual.toString(16).padStart(8, '0')})`,
  }

  return {
    chunks,
    info,
    palette,
    trns,
    scanlines,
    pixels,
    filtered: out.bytes(),
    apng: false,
  }
}

// ---------------------------------------------------------------------------
// IDAT stream → file offset mapping
// ---------------------------------------------------------------------------

/**
 * The zlib stream is the concatenation of all IDAT chunk payloads, which are
 * not contiguous in the file. Build a mapper from stream-relative bit offsets
 * to file-absolute ones so steps point at the bytes the bit/hex views show.
 */
export function buildIdatBitMapper(
  parts: { dataStart: number; data: Uint8Array }[],
): (bit: number) => number {
  let streamByte = 0
  const spans = parts.map((part) => {
    const span = { streamStart: streamByte, streamEnd: streamByte + part.data.length, fileStart: part.dataStart }
    streamByte += part.data.length
    return span
  })
  return (bit: number): number => {
    const byte = Math.floor(bit / 8)
    for (const span of spans) {
      if (byte >= span.streamStart && byte < span.streamEnd) {
        return (span.fileStart + byte - span.streamStart) * 8 + (bit % 8)
      }
    }
    // Past the end (or no IDATs): continue past the last part's file range.
    const last = spans[spans.length - 1]
    if (!last) return bit
    return (last.fileStart + byte - last.streamStart) * 8 + (bit % 8)
  }
}

/**
 * Re-tag every step from the zlib stream with file-absolute bit offsets.
 * Preserves the wrapped generator's return value (the decode result).
 */
function* remapIdatBits(
  steps: Generator<DecodeStep, PngDecodeResult>,
  mapBit: (bit: number) => number,
): Generator<DecodeStep, PngDecodeResult> {
  let next = steps.next()
  while (!next.done) {
    const step = next.value
    const length = step.bitEnd - step.bitStart
    const bitStart = mapBit(step.bitStart)
    // bitFields carry the same stream-relative positions — remap them
    // too, or the Bit Stream view would show the legend but color the
    // cells with the plain step highlight (fields never matching a
    // displayed, file-absolute bit).
    const bitFields = step.bitFields?.map((field) => {
      const fieldLength = field.bitEnd - field.bitStart
      const fieldStart = mapBit(field.bitStart)
      return { ...field, bitStart: fieldStart, bitEnd: fieldStart + fieldLength }
    })
    yield { ...step, bitStart, bitEnd: bitStart + length, ...(bitFields ? { bitFields } : {}) }
    next = steps.next()
  }
  return next.value
}

function concatBytes(parts: Uint8Array[]): Uint8Array {  const total = parts.reduce((acc, p) => acc + p.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    out.set(part, offset)
    offset += part.length
  }
  return out
}

function emptyResult(
  chunks: ChunkInfo[] = [],
  info: PngImageInfo = { width: 0, height: 0, bitDepth: 0, colorType: 0, interlaced: false },
  palette: PngPalette | null = null,
  trns: TrnsKey | null = null,
  apng = false,
): PngDecodeResult {
  return {
    chunks,
    info,
    palette,
    trns,
    scanlines: [],
    pixels: new Uint8Array(0),
    filtered: new Uint8Array(0),
    apng,
  }
}
