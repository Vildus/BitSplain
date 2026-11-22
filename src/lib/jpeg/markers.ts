/**
 * The JPEG marker tree (T.81): SOI, APPn, COM, DQT, SOF0 (baseline —
 * other SOFs rejected), DHT, DRI, SOS, EOI. Parsing is a step
 * generator; the scan between SOS and EOI decodes lazily (the scan's
 * entropy data is located but not decoded).
 */
import type { DecodeStep } from '../steps'
import { buildJpegHuffman, type JpegHuffmanTable } from './huffman'

export const ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27,
  20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51, 58,
  59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
] as const

export interface JpegQuantTable {
  id: number
  /** Natural (row-major) order, 64 values. */
  values: Uint16Array
  precision8: boolean
}

export interface JpegComponent {
  index: number
  id: number
  h: number
  v: number
  tq: number
  // ---- per scan ----
  dcTable: number
  acTable: number
  dcPred: number
  /** Padded block grid (interleaved: whole MCUs). */
  blocksWide: number
  blocksHigh: number
  /** Real component dimensions in samples. */
  downsampledWidth: number
  downsampledHeight: number
  planeStride: number
}

export interface JpegScan {
  index: number
  /** File offset of the SOS marker. */
  sosOffset: number
  /** File offset where entropy data starts (after SOS). */
  dataStart: number
  components: JpegComponent[]
  restartInterval: number
  /** Number of MCUs in the scan. */
  mcuCount: number
  mcusPerRow: number
  interleaved: boolean
  /** The EOI/marker that ended the scan (-1 = end of file). */
  endMarker: number
  endOffset: number
  truncated: boolean
}

export interface JpegContainer {
  width: number
  height: number
  precision: number
  components: JpegComponent[]
  quantTables: Map<number, JpegQuantTable>
  huffmanTables: Map<string, JpegHuffmanTable>
  restartInterval: number
  scans: JpegScan[]
  /** JFIF info, when APP0 carries it. */
  jfif: { major: number; minor: number; units: number; xDensity: number; yDensity: number } | null
  comments: string[]
  eoiOffset: number
}

function readU16(bytes: Uint8Array, at: number): number {
  return (bytes[at]! << 8) | bytes[at + 1]!
}

/** Locate the segment's payload and end (length includes the 2 length bytes). */
function segmentBounds(bytes: Uint8Array, markerAt: number): { start: number; end: number } {
  const length = readU16(bytes, markerAt + 2)
  return { start: markerAt + 4, end: markerAt + 2 + length }
}

export function* parseJpegContainer(
  bytes: Uint8Array,
): Generator<DecodeStep, JpegContainer> {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    throw new Error('not a JPEG (SOI marker missing)')
  }
  yield {
    type: 'jpeg:signature',
    category: 'jpegContainer',
    bitStart: 0,
    bitEnd: 16,
    description: 'SOI (Start Of Image) — every JPEG begins with FFD8',
  }

  const quantTables = new Map<number, JpegQuantTable>()
  const huffmanTables = new Map<string, JpegHuffmanTable>()
  const comments: string[] = []
  let jfif: JpegContainer['jfif'] = null
  let restartInterval = 0
  let frame: {
    width: number
    height: number
    precision: number
    components: JpegComponent[]
  } | null = null
  const scans: JpegScan[] = []

  let at = 2
  while (at < bytes.length) {    if (bytes[at] !== 0xff) {
      throw new Error(`expected a marker at byte ${at}, got 0x${bytes[at]!.toString(16)}`)
    }
    const marker = bytes[at + 1]!
    if (marker === 0xd8) throw new Error('nested SOI')
    if (marker === 0xd9) {
      yield {
        type: 'jpeg:eoi',
        category: 'jpegContainer',
        bitStart: at * 8,
        bitEnd: (at + 2) * 8,
        description: 'EOI (End Of Image)',
      }
      if (!frame) throw new Error('EOI before any frame')
      return {
        width: frame.width,
        height: frame.height,
        precision: frame.precision,
        components: frame.components,
        quantTables,
        huffmanTables,
        restartInterval,
        scans,
        jfif,
        comments,
        eoiOffset: at,
      }
    }
    // Standalone markers (no length): RSTn, TEM.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      throw new Error(`stray marker RST${marker - 0xd0} outside a scan (at byte ${at})`)
    }
    const { start, end } = segmentBounds(bytes, at)
    if (end > bytes.length) throw new Error(`truncated segment (marker 0x${marker.toString(16)} at ${at})`)

    if (marker === 0xe0) {
      // APP0 — JFIF.
      const id = String.fromCharCode(...bytes.subarray(start, start + 5))
      if (id === 'JFIF\0') {
        jfif = {
          major: bytes[start + 5]!,
          minor: bytes[start + 6]!,
          units: bytes[start + 7]!,
          xDensity: readU16(bytes, start + 8),
          yDensity: readU16(bytes, start + 10),
        }
        yield {
          type: 'jpeg:segment',
          category: 'jpegContainer',
          bitStart: at * 8,
          bitEnd: end * 8,
          marker: 'APP0',
          summary: `JFIF ${jfif.major}.${jfif.minor}, density ${jfif.xDensity}×${jfif.yDensity}`,
          description: `APP0: JFIF ${jfif.major}.${jfif.minor} (${jfif.units === 0 ? 'aspect ratio' : jfif.units === 1 ? 'dots per inch' : 'dots per cm'} ${jfif.xDensity}×${jfif.yDensity})`,
        }
      } else {
        yield {
          type: 'jpeg:segment',
          category: 'jpegContainer',
          bitStart: at * 8,
          bitEnd: end * 8,
          marker: 'APP0',
          summary: `${end - start} B`,
          description: `APP0: ${end - start} B (not JFIF)`,
        }
      }
    } else if (marker >= 0xe0 && marker <= 0xef) {
      const n = marker - 0xe0
      yield {
        type: 'jpeg:segment',
        category: 'jpegContainer',
        bitStart: at * 8,
        bitEnd: end * 8,
        marker: `APP${n}`,
        summary: `${end - start} B`,
        description: `APP${n}: ${end - start} B${n === 1 ? ' (usually EXIF)' : ''}`,
      }
    } else if (marker === 0xfe) {
      const text = String.fromCharCode(...bytes.subarray(start, end))
      comments.push(text)
      yield {
        type: 'jpeg:segment',
        category: 'jpegContainer',
        bitStart: at * 8,
        bitEnd: end * 8,
        marker: 'COM',
        summary: text.length > 40 ? `${text.slice(0, 40)}…` : text,
        description: `Comment: "${text}"`,
      }
    } else if (marker === 0xdb) {
      // DQT — one or more tables per segment, values in zigzag read
      // order, one step per value (the tables fill in on the timeline).
      let p = start
      while (p < end) {
        const pqTq = bytes[p]!
        const precision8 = (pqTq >> 4) === 0
        const id = pqTq & 0x0f
        const values = new Uint16Array(64)
        const tableHeaderAt = at
        p++
        for (let i = 0; i < 64; i++) {
          const zigIndex = ZIGZAG[i]!
          const valueStart = p
          values[zigIndex] = precision8 ? bytes[p]! : readU16(bytes, p)
          p += precision8 ? 1 : 2
          yield {
            type: 'jpeg:quant-value',
            category: 'table',
            bitStart: valueStart * 8,
            bitEnd: p * 8,
            tableId: id,
            zigzagIndex: i,
            naturalIndex: zigIndex,
            value: values[zigIndex]!,
            description: `DQT ${id}, zigzag ${i} → natural ${zigIndex}: quantizer ${values[zigIndex]!}${values[zigIndex]! > 32 ? ' (heavy)' : ''}`,
          }
        }
        quantTables.set(id, { id, values, precision8 })
        const avg = Math.round(values.reduce((n, v) => n + v, 0) / 64)
        yield {
          type: 'jpeg:quant-table',
          category: 'table',
          bitStart: tableHeaderAt * 8,
          bitEnd: end * 8,
          tableId: id,
          precision8,
          values,
          description: `DQT table ${id} complete: 64 quantization values (avg ${avg}${avg > 100 ? ' — heavy' : avg > 40 ? ' — moderate' : ' — light'} quantization)`,
        }
      }
    } else if (marker === 0xc4) {
      // DHT — one or more tables per segment: 16 length counts, then
      // the symbol list in code order. One step per count and per
      // symbol, carrying the canonical code it receives.
      let p = start
      while (p < end) {
        const tcTh = bytes[p]!
        const tc = tcTh >> 4
        const th = tcTh & 0x0f
        const tableHeaderAt = at
        p++
        const counts: number[] = []
        for (let length = 1; length <= 16; length++) {
          const count = bytes[p + length - 1]!
          counts.push(count)
          yield {
            type: 'jpeg:huffman-count',
            category: 'table',
            bitStart: (p + length - 1) * 8,
            bitEnd: (p + length) * 8,
            tc,
            th,
            length,
            count,
            description: `DHT ${tc === 0 ? 'DC' : 'AC'}${th}: ${count} code${count === 1 ? '' : 's'} of length ${length} bit${length === 1 ? '' : 's'}`,
          }
        }
        p += 16
        const total = counts.reduce((n, c) => n + c, 0)
        const symbols = [...bytes.subarray(p, p + total)]
        p += total
        // Canonical codes: assigned in order, MSB-first.
        let code = 0
        let symbolIndex = 0
        for (let length = 1; length <= 16; length++) {
          for (let i = 0; i < counts[length - 1]!; i++) {
            const symbol = symbols[symbolIndex]!
            yield {
              type: 'jpeg:huffman-symbol',
              category: 'table',
              bitStart: (p - total + symbolIndex) * 8,
              bitEnd: (p - total + symbolIndex + 1) * 8,
              tc,
              th,
              symbolIndex,
              length,
              code,
              symbol,
              description: `DHT ${tc === 0 ? 'DC' : 'AC'}${th}: symbol 0x${symbol.toString(16).padStart(2, '0')} gets the ${length}-bit code ${code.toString(2).padStart(length, '0')}`,
            }
            code++
            symbolIndex++
          }
          code <<= 1
        }
        const table = buildJpegHuffman(tc, th, counts, symbols)
        huffmanTables.set(`${tc}/${th}`, table)
        yield {
          type: 'jpeg:huffman-table',
          category: 'table',
          bitStart: tableHeaderAt * 8,
          bitEnd: end * 8,
          tc,
          th,
          counts,
          symbols,
          description: `DHT ${tc === 0 ? 'DC' : 'AC'} table ${th} complete: ${total} symbols, codes of 1-16 bits`,
        }
      }
    } else if (marker === 0xc0 || marker === 0xc1) {
      // SOF0/1 — baseline/extended sequential Huffman.
      if (frame) throw new Error('multiple frames (multi-scan progressive?) not supported')
      const precision = bytes[start]!
      const height = readU16(bytes, start + 1)
      const width = readU16(bytes, start + 3)
      const nf = bytes[start + 5]!
      if (precision !== 8) throw new Error(`unsupported sample precision ${precision} (only 8)`)
      if (nf !== 1 && nf !== 3) throw new Error(`unsupported component count ${nf} (1 or 3)`)
      const components: JpegComponent[] = []
      for (let c = 0; c < nf; c++) {
        const base = start + 6 + c * 3
        const id = bytes[base]!
        const hv = bytes[base + 1]!
        const h = hv >> 4
        const v = hv & 0x0f
        const tq = bytes[base + 2]!
        if (h < 1 || h > 4 || v < 1 || v > 4) {
          throw new Error(`component ${c}: invalid sampling factors ${h}×${v}`)
        }
        components.push({
          index: c,
          id,
          h,
          v,
          tq,
          dcTable: 0,
          acTable: 0,
          dcPred: 0,
          blocksWide: 0,
          blocksHigh: 0,
          downsampledWidth: 0,
          downsampledHeight: 0,
          planeStride: 0,
        })
      }
      // YCbCr only (component ids 1/2/3, or Adobe-less); reject RGB/CMYK.
      const ids = components.map((c) => c.id)
      if (nf === 3 && !(ids[0] === 1 && ids[1] === 2 && ids[2] === 3)) {
        throw new Error(
          `unsupported colorspace (component ids ${ids.join(',')} — only YCbCr with ids 1,2,3)`,
        )
      }
      frame = { width, height, precision, components }
      yield {
        type: 'jpeg:frame',
        category: 'jpegContainer',
        bitStart: at * 8,
        bitEnd: end * 8,
        width,
        height,
        precision,
        components: components.map((c) => ({ id: c.id, h: c.h, v: c.v, tq: c.tq })),
        description: `SOF0 (baseline): ${width}×${height}, ${nf} component${nf === 1 ? '' : 's'} (${components.map((c) => `${c.h}×${c.v}`).join(', ')} sampling)`,
      }
    } else if (marker >= 0xc2 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      throw new Error(
        `unsupported SOF marker 0x${marker.toString(16)} (only baseline SOF0; progressive/lossless/arithmetic are out of scope)`,
      )
    } else if (marker === 0xdd) {
      restartInterval = readU16(bytes, start)
      yield {
        type: 'jpeg:segment',
        category: 'jpegContainer',
        bitStart: at * 8,
        bitEnd: end * 8,
        marker: 'DRI',
        summary: `${restartInterval} MCUs`,
        description: `DRI: restart interval ${restartInterval} MCUs (FFD0-D7 markers resynchronize DC prediction)`,
      }
    } else if (marker === 0xda) {
      // SOS — locate the entropy data; decode lazily.
      if (!frame) throw new Error('scan before frame')
      const ns = bytes[start]!
      const scanComponents: JpegComponent[] = []
      for (let s = 0; s < ns; s++) {
        const cs = bytes[start + 1 + s * 2]!
        const tdTa = bytes[start + 2 + s * 2]!
        const comp = frame.components.find((c) => c.id === cs)
        if (!comp) throw new Error(`scan references unknown component id ${cs}`)
        scanComponents.push(comp)
        comp.dcTable = tdTa >> 4
        comp.acTable = tdTa & 0x0f
      }
      const ss = bytes[start + 1 + ns * 2]!
      const se = bytes[start + 2 + ns * 2]!
      const a = bytes[start + 3 + ns * 2]!
      if (ss !== 0 || se !== 63 || a !== 0) {
        throw new Error('progressive scan parameters (Ss/Se/Ah) — only baseline supported')
      }

      // Walk the entropy data to its end: markers end the scan.
      const dataStart = start + 4 + ns * 2
      let cursor = dataStart
      let truncated = false
      scan: while (cursor < bytes.length) {
        if (bytes[cursor] === 0xff) {
          const next = bytes[cursor + 1] ?? 0
          if (next === 0x00) {
            cursor += 2
          } else if (next >= 0xd0 && next <= 0xd7) {
            cursor += 2 // restart marker — part of the scan
          } else {
            // End of the scan (EOI or the next real segment).
            break scan
          }
        } else {
          cursor++
        }
      }
      if (cursor >= bytes.length) truncated = true

      // MCU geometry — component sample dimensions first (both scan
      // styles need them).
      const interleaved = ns > 1
      const maxH = Math.max(...frame.components.map((c) => c.h))
      const maxV = Math.max(...frame.components.map((c) => c.v))
      for (const comp of frame.components) {
        comp.downsampledWidth = Math.ceil((frame.width * comp.h) / maxH)
        comp.downsampledHeight = Math.ceil((frame.height * comp.v) / maxV)
      }
      const mcuWidth = maxH * 8
      const mcuHeight = maxV * 8
      let mcusPerRow: number
      let mcuRows: number
      if (interleaved) {
        mcusPerRow = Math.ceil(frame.width / mcuWidth)
        mcuRows = Math.ceil(frame.height / mcuHeight)
        for (const comp of scanComponents) {
          comp.blocksWide = mcusPerRow * comp.h
          comp.blocksHigh = mcuRows * comp.v
        }
      } else {
        const comp = scanComponents[0]!
        mcusPerRow = Math.ceil(comp.downsampledWidth / 8) || 1
        mcuRows = Math.ceil(comp.downsampledHeight / 8) || 1
        comp.blocksWide = mcusPerRow
        comp.blocksHigh = mcuRows
      }
      // Non-scan components still need their block grids (for the
      // pipeline); the dimensions are already set above.
      for (const comp of frame.components) {
        if (!scanComponents.includes(comp)) {
          comp.blocksWide = Math.max(comp.blocksWide, Math.ceil(comp.downsampledWidth / 8))
          comp.blocksHigh = Math.max(comp.blocksHigh, Math.ceil(comp.downsampledHeight / 8))
        }
      }
      for (const comp of frame.components) {
        comp.planeStride = comp.blocksWide * 8
      }

      const scan: JpegScan = {
        index: scans.length,
        sosOffset: at,
        dataStart,
        components: scanComponents,
        restartInterval,
        mcuCount: mcusPerRow * mcuRows,
        mcusPerRow,
        interleaved,
        endMarker: bytes[cursor + 1] ?? -1,
        endOffset: cursor,
        truncated,
      }
      scans.push(scan)
      yield {
        type: 'jpeg:scan',
        category: 'jpegContainer',
        bitStart: at * 8,
        bitEnd: (at + 4) * 8,
        scanIndex: scan.index,
        componentCount: ns,
        restartInterval,
        mcuCount: scan.mcuCount,
        interleaved,
        description: `SOS (scan ${scan.index}): ${ns} component${ns === 1 ? '' : 's'}${interleaved ? ' interleaved' : ''}, ${scan.mcuCount.toLocaleString()} MCUs${restartInterval ? `, restart every ${restartInterval}` : ''}${scan.truncated ? ' — TRUNCATED (no EOI)' : ''}`,
      }

      at = cursor
      continue
    } else {
      // Unknown/skippable segment.
      yield {
        type: 'jpeg:segment',
        category: 'jpegContainer',
        bitStart: at * 8,
        bitEnd: end * 8,
        marker: `0x${marker.toString(16)}`,
        summary: `${end - start} B`,
        description: `Segment 0x${marker.toString(16)}: ${end - start} B (skipped)`,
      }
    }
    at = end
  }

  // File ended without EOI: tolerate it when at least one scan was
  // located (libjpeg's behavior — a truncated file decodes the top
  // portion); fail when nothing decodable exists.
  if (frame && scans.length > 0) {
    yield {
      type: 'jpeg:eoi',
      category: 'jpegContainer',
      bitStart: at * 8,
      bitEnd: at * 8,
      description: 'TRUNCATED: the file ends without EOI — the scan decodes until the data runs out',
    }
    return {
      width: frame.width,
      height: frame.height,
      precision: frame.precision,
      components: frame.components,
      quantTables,
      huffmanTables,
      restartInterval,
      scans,
      jfif,
      comments,
      eoiOffset: at,
    }
  }
  throw new Error('missing EOI (file ends mid-stream)')
}
