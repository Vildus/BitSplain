/**
 * The entropy-coded scan (T.81 F.2): MCUs of 8×8 DCT blocks, DC as
 * differential category codes, AC as run-length + category, EOB/ZRL.
 * Restart markers reset DC prediction. Every coefficient becomes a
 * step carrying its position in the serialized coefficient planes —
 * the scan's output replays from the step log alone.
 *
 * Truncated scans zero-fill from the cutoff (libjpeg's behavior — the
 * classic half-decoded JPEG) and are flagged, not failed.
 */
import type { DecodeStep } from '../steps'
import { JpegBitReader } from './bit-reader'
import { decodeHuffmanSymbol, huffExtend, type JpegHuffmanTable } from './huffman'
import { ZIGZAG, type JpegContainer } from './markers'

export interface JpegScanResult {
  /** Coefficient planes per component index (padded block grid). */
  planes: Map<number, Int16Array>
  /** Serialized size of all planes (bytes, Int16 LE per coefficient). */
  planeBytes: number
  mcuCount: number
  truncated: boolean
}

/** Serialized byte offsets of each component's coefficient plane. */
export function serializeOffsets(container: JpegContainer): Map<number, { base: number; stride: number }> {
  const offsets = new Map<number, { base: number; stride: number }>()
  let at = 0
  for (const comp of container.components) {
    const stride = comp.blocksWide * comp.blocksHigh * 64 * 2
    offsets.set(comp.index, { base: at, stride })
    at += stride
  }
  return offsets
}

export function* decodeJpegScanSteps(
  bytes: Uint8Array,
  container: JpegContainer,
  scanIndex: number,
): Generator<DecodeStep, JpegScanResult> {
  const scan = container.scans[scanIndex]!
  const offsets = serializeOffsets(container)
  const planes = new Map<number, Int16Array>()
  for (const comp of container.components) {
    planes.set(comp.index, new Int16Array(comp.blocksWide * comp.blocksHigh * 64))
  }
  const reader = new JpegBitReader(bytes, scan.dataStart, scan.endOffset)
  // DC prediction starts fresh each time the scan decodes.
  for (const comp of scan.components) comp.dcPred = 0

  const coeffAt = (compIndex: number, block: number, naturalIndex: number): number =>
    offsets.get(compIndex)!.base + (block * 64 + naturalIndex) * 2

  /** Decode one block, yielding one step per coefficient. */
  const decodeBlock = function* (
    compIndex: number,
    block: number,
    dcTable: JpegHuffmanTable,
    acTable: JpegHuffmanTable,
    comp: { dcPred: number },
  ): Generator<DecodeStep, void> {
    const plane = planes.get(compIndex)!

    // ---- DC ----
    const dcStart = reader.bitPosition
    const { symbol: category } = decodeHuffmanSymbol(dcTable, () => reader.readBit())
    const bits = category > 0 ? reader.readBits(category) : 0
    const diff = huffExtend(bits, category)
    comp.dcPred += diff
    plane[block * 64] = comp.dcPred
    yield {
      type: 'jpeg:dc',
      category: 'literal',
      bitStart: dcStart,
      bitEnd: reader.bitPosition,
      scanIndex,
      componentIndex: compIndex,
      block,
      magnitudeCategory: category,
      bits,
      diff,
      value: comp.dcPred,
      coefficientAt: coeffAt(compIndex, block, 0),
      description: `DC: category ${category}${category ? `, bits ${bits.toString(2).padStart(category, '0')}` : ''} → diff ${diff} → level ${comp.dcPred}`,
    }

    // ---- AC ----
    let k = 1
    let written = 1
    while (k < 64) {
      const acStart = reader.bitPosition
      const { symbol } = decodeHuffmanSymbol(acTable, () => reader.readBit())
      if (symbol === 0x00) {
        yield {
          type: 'jpeg:eob',
          category: 'structure',
          bitStart: acStart,
          bitEnd: reader.bitPosition,
          scanIndex,
          componentIndex: compIndex,
          block,
          coefficientCount: written,
          description: `EOB: the remaining ${64 - k} coefficients are zero (${written} total)`,
        }
        return
      }
      if (symbol === 0xf0) {
        // ZRL — sixteen zeros.
        k += 16
        yield {
          type: 'jpeg:ac',
          category: 'sequence',
          bitStart: acStart,
          bitEnd: reader.bitPosition,
          scanIndex,
          componentIndex: compIndex,
          block,
          run: 16,
          size: 0,
          bits: 0,
          value: 0,
          coefficientAt: -1,
          natural: -1,
          description: 'ZRL: sixteen zero coefficients in a row',
        }
        continue
      }
      const run = symbol >> 4
      const size = symbol & 0x0f
      k += run
      if (k > 63) {
        throw new Error(`AC run overruns the block (position ${k})`)
      }
      const amplitudeBits = reader.readBits(size)
      const value = huffExtend(amplitudeBits, size)
      const natural = ZIGZAG[k]!
      plane[block * 64 + natural] = value
      written++
      yield {
        type: 'jpeg:ac',
        category: 'sequence',
        bitStart: acStart,
        bitEnd: reader.bitPosition,
        scanIndex,
        componentIndex: compIndex,
        block,
        run,
        size,
        bits: amplitudeBits,
        value,
        coefficientAt: coeffAt(compIndex, block, natural),
        natural,
        description: `AC: ${run} zero${run === 1 ? '' : 's'}, category ${size}, bits ${amplitudeBits.toString(2).padStart(size, '0')} → ${value} (zigzag ${k})`,
      }
      k++
    }
  }

  const decodeMcu = function* (mcu: number): Generator<DecodeStep, void> {
    if (scan.interleaved) {
      const mcuRow = Math.floor(mcu / scan.mcusPerRow)
      const mcuCol = mcu % scan.mcusPerRow
      for (const comp of scan.components) {
        const dcTable = container.huffmanTables.get(`0/${comp.dcTable}`)
        const acTable = container.huffmanTables.get(`1/${comp.acTable}`)
        if (!dcTable || !acTable) {
          throw new Error(`missing Huffman tables 0/${comp.dcTable} or 1/${comp.acTable}`)
        }
        for (let by = 0; by < comp.v; by++) {
          for (let bx = 0; bx < comp.h; bx++) {
            const blockRow = mcuRow * comp.v + by
            const blockCol = mcuCol * comp.h + bx
            yield* decodeBlock(comp.index, blockRow * comp.blocksWide + blockCol, dcTable, acTable, comp)
          }
        }
      }
    } else {
      const comp = scan.components[0]!
      const dcTable = container.huffmanTables.get(`0/${comp.dcTable}`)
      const acTable = container.huffmanTables.get(`1/${comp.acTable}`)
      if (!dcTable || !acTable) {
        throw new Error(`missing Huffman tables 0/${comp.dcTable} or 1/${comp.acTable}`)
      }
      yield* decodeBlock(comp.index, mcu, dcTable, acTable, comp)
    }
  }

  let restartsSeen = 0
  let mcusDecoded = 0
  for (let mcu = 0; mcu < scan.mcuCount; mcu++) {
    if (scan.restartInterval > 0 && mcu > 0 && mcu % scan.restartInterval === 0) {
      // Byte-align, consume FFD0+n, reset DC prediction.
      reader.alignToByte()
      const rst = reader.peekRestart()
      if (rst >= 0) {
        const markerAt = reader.byteAt
        reader.consumeRestart()
        restartsSeen++
        for (const comp of scan.components) comp.dcPred = 0
        yield {
          type: 'jpeg:restart',
          category: 'structure',
          bitStart: markerAt * 8,
          bitEnd: (markerAt + 2) * 8,
          scanIndex,
          number: rst,
          mcuIndex: mcu,
          description: `RST${rst}: DC prediction reset at MCU ${mcu.toLocaleString()}`,
        }
      } else if (reader.byteAt >= scan.endOffset) {
        break // truncated exactly at a restart boundary
      }
      // A missing/late restart: continue decoding (the stream resyncs).
    }
    yield* decodeMcu(mcu)
    mcusDecoded = mcu + 1
    if (reader.truncated) break
  }

  let planeBytes = 0
  for (const { stride } of offsets.values()) planeBytes += stride

  return { planes, planeBytes, mcuCount: mcusDecoded, truncated: reader.truncated }
}
