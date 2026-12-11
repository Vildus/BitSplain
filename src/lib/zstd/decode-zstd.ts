/**
 * Instrumented Zstandard (RFC 8878) decoder — a generator yielding one
 * DecodeStep per decoder action, anchored to exact bit/byte ranges.
 *
 * Frame structure → blocks (raw / RLE / compressed). Compressed blocks =
 * literals section (raw / RLE / Huffman with reverse bitstreams) + sequences
 * section (three FSE tables, repeat-offset state machine, sequence
 * execution). Optional xxHash-64 content checksum per frame.
 */
import { OutputBuffer } from '../output-buffer'
import { xxhash64 } from '../xxhash64'
import type { DecodeStep, ZstdFseWhich } from '../steps'
import {
  FseTable,
  LsbForwardReader,
  readNormalizedCounts,
  FseState,
  FseError,
  type FseCountRecord,
  type FseStreamRecord,
  type FseTableInfo,
  type TwoStateInitRecord,
} from './fse'
import {
  decodeHuffmanStream,
  readHuffmanTable,
  ZstdHuffmanTable,
  ZstdHuffmanError,
  type RawWeightRecord,
} from './huffman-zstd'
import { ReverseBitReader } from './reverse-bit-reader'
import {
  BLOCK_RAW,
  BLOCK_RESERVED,
  BLOCK_RLE,
  INITIAL_REPEAT_OFFSETS,
  LL_CODES,
  LL_DEFAULT_ACCURACY,
  LL_DEFAULT_DISTRIBUTION,
  LITERALS_COMPRESSED,
  LITERALS_RAW,
  LITERALS_RLE,
  ML_CODES,
  ML_DEFAULT_ACCURACY,
  ML_DEFAULT_DISTRIBUTION,
  OF_DEFAULT_ACCURACY,
  OF_DEFAULT_DISTRIBUTION,
  TABLE_MODE_FSE,
  TABLE_MODE_PREDEFINED,
  TABLE_MODE_RLE,
  blockTypeName,
  literalsTypeName,
  tableModeName,
} from './constants'

class ZstdDecodeError extends Error {
  constructor(message: string, public readonly byteOffset?: number) {
    super(message)
    this.name = 'ZstdDecodeError'
  }
}

function readLE16(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8)) >>> 0
}

function readLE24(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16)) >>> 0
}

function readLE32(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16) | (bytes[offset + 3]! << 24)) >>> 0
  )
}

function readLE64(bytes: Uint8Array, offset: number): bigint {
  let value = 0n
  for (let i = 7; i >= 0; i--) value = (value << 8n) | BigInt(bytes[offset + i] ?? 0)
  return value
}

function matches(bytes: Uint8Array, offset: number, sig: readonly number[]): boolean {
  return sig.every((b, i) => bytes[offset + i] === b)
}

/**
 * Resolve a sequence's offset (RFC 8878 §3.1.1.5) and update the history.
 * Returns [offset, newHistory].
 */
export function resolveOffset(
  offsetValue: number,
  literalsLength: number,
  rep: readonly [number, number, number],
): [number, [number, number, number]] {
  if (offsetValue > 3) {
    const offset = offsetValue - 3
    return [offset, [offset, rep[0], rep[1]]]
  }
  // Repeat codes shift by one when the sequence copies no literals.
  const selector = offsetValue + (literalsLength === 0 ? 1 : 0)
  switch (selector) {
    case 1:
      return [rep[0], [rep[0], rep[1], rep[2]]]
    case 2:
      return [rep[1], [rep[1], rep[0], rep[2]]]
    case 3:
      return [rep[2], [rep[2], rep[0], rep[1]]]
    case 4: {
      // offset_value 3 with zero literals: Repeated_Offset1 minus one byte,
      // inserted into the history as a new offset.
      const offset = rep[0] - 1
      return [offset, [offset, rep[0], rep[1]]]
    }
    default:
      throw new ZstdDecodeError(`invalid offset value ${offsetValue}`)
  }
}

export function* decodeZstdSteps(bytes: Uint8Array): Generator<DecodeStep> {
  const out = new OutputBuffer()
  let frameIndex = 0
  let position = 0

  frames: while (position < bytes.length) {
    // ---- frame dispatch by magic number ----
    if (matches(bytes, position, [0x50, 0x2a, 0x4d, 0x18])) {
      // Skippable frame: 50 2A 4D 18 is 0x184D2A5? little-endian.
      const variant = bytes[position + 3]!
      const frameSize = readLE32(bytes, position + 4)
      yield {
        type: 'zstd:skippable-frame',
        category: 'zstdContainer',
        bitStart: position * 8,
        bitEnd: (position + 8 + frameSize) * 8,
        frameSize,
        magicVariant: variant,
        description: `Skippable frame (magic variant 0x184D2A5${variant.toString(16)}): ${frameSize} bytes of user data ignored`,
      }
      position += 8 + frameSize
      continue
    }
    if (matches(bytes, position, [0x21, 0xb5, 0x2f, 0xfd])) {
      yield {
        type: 'decode:error',
        category: 'error',
        bitStart: position * 8,
        bitEnd: (position + 4) * 8,
        stage: 'zstd container',
        message: 'legacy zstd frame (v0.x) — not supported',
        description: 'Legacy zstd frame (v0.x magic 21 B5 2F FD) — not supported',
      }
      return
    }
    if (!matches(bytes, position, [0x28, 0xb5, 0x2f, 0xfd])) {
      yield {
        type: 'decode:error',
        category: 'error',
        bitStart: position * 8,
        bitEnd: bytes.length * 8,
        stage: 'zstd container',
        message: `expected a zstd frame magic number (28 B5 2F FD) at byte ${position}`,
        description: `Trailing data at byte ${position} is not a zstd or skippable frame`,
      }
      return
    }

    yield {
      type: 'zstd:frame-start',
      category: 'structure',
      bitStart: position * 8,
      bitEnd: (position + 4) * 8,
      frameIndex,
      byteOffset: position,
      description: `Frame #${frameIndex}: zstd magic number 28 B5 2F FD at byte ${position}`,
    }

    const frameOutputStart = out.length
    const frameStartByte = position
    let windowSize = 0
    let contentSize: bigint | null = null
    let checksumFlag = false

    try {
      // ---- frame header (RFC 8878 §3.1.1.1) ----
      const headerStart = position + 4
      const fhd = bytes[headerStart]!
      const fcsFlag = fhd >>> 6
      const singleSegment = !!(fhd & 0x20)
      const dictFlag = fhd & 0x03

      if ((fhd & 0x10) !== 0 || fhd & 0x08) {
        throw new ZstdDecodeError('reserved bits set in the frame header descriptor', headerStart)
      }
      checksumFlag = !!(fhd & 0x04)
      const fcsSize = fcsFlag === 0 ? (singleSegment ? 1 : 0) : fcsFlag === 1 ? 2 : fcsFlag === 2 ? 4 : 8
      const didSize = dictFlag === 0 ? 0 : dictFlag === 1 ? 1 : dictFlag === 2 ? 2 : 4

      yield {
        type: 'zstd:frame-header-field',
        category: 'zstdContainer',
        bitStart: headerStart * 8,
        bitEnd: (headerStart + 1) * 8,
        frameIndex,
        field: 'descriptor',
        raw: [fhd],
        value: fhd,
        meaning: `Frame_Header_Descriptor 0x${fhd.toString(16).padStart(2, '0')}: FCS flag ${fcsFlag} (${fcsSize} bytes)${singleSegment ? ', single-segment' : ''}${checksumFlag ? ', content checksum' : ''}, dictionary-ID flag ${dictFlag} (${didSize} bytes)`,
        description: `Frame header: descriptor 0x${fhd.toString(16).padStart(2, '0')} — FCS ${fcsSize} bytes${singleSegment ? ', single segment' : ''}${checksumFlag ? ', content checksum present' : ''}`,
      }

      let cursor = headerStart + 1
      if (!singleSegment) {
        const wd = bytes[cursor]!
        const exponent = wd >>> 3
        const mantissa = wd & 7
        const windowLog = 10 + exponent
        windowSize = (1 << windowLog) + ((1 << windowLog) / 8) * mantissa
        yield {
          type: 'zstd:frame-header-field',
          category: 'zstdContainer',
          bitStart: cursor * 8,
          bitEnd: (cursor + 1) * 8,
          frameIndex,
          field: 'window',
          raw: [wd],
          value: windowSize,
          meaning: `Window_Descriptor: exponent ${exponent}, mantissa ${mantissa} → Window_Size ${windowSize.toLocaleString()} bytes`,
          description: `Frame header: window size ${windowSize.toLocaleString()} bytes (exponent ${exponent}, mantissa ${mantissa})`,
        }
        cursor++
      }
      if (didSize > 0) {
        const dictId = Number(readLE64(bytes, cursor) & ((1n << BigInt(didSize * 8)) - 1n))
        if (dictId !== 0) {
          throw new ZstdDecodeError(
            `frame requires dictionary ID ${dictId} — dictionaries are not supported`,
            cursor,
          )
        }
        cursor += didSize
      }
      if (fcsSize > 0) {
        let fcs: bigint
        if (fcsSize === 2) {
          fcs = BigInt(readLE16(bytes, cursor) + 256)
        } else {
          fcs = readLE64(bytes, cursor) & ((1n << BigInt(fcsSize * 8)) - 1n)
        }
        contentSize = fcs
        yield {
          type: 'zstd:frame-header-field',
          category: 'zstdContainer',
          bitStart: cursor * 8,
          bitEnd: (cursor + fcsSize) * 8,
          frameIndex,
          field: 'content-size',
          raw: [...bytes.subarray(cursor, cursor + fcsSize)],
          value: Number(fcs),
          meaning: `Frame_Content_Size: ${fcs} bytes of decompressed content`,
          description: `Frame header: content size ${fcs} bytes`,
        }
        cursor += fcsSize
      }
      if (singleSegment) {
        windowSize = Number(contentSize ?? 0)
      }
      position = cursor

      // ---- blocks (RFC 8878 §3.1.1.2) ----
      // State carried across compressed blocks of this frame:
      let huffmanTable: ZstdHuffmanTable | null = null
      let seqTables: { LL: FseTable | null; OF: FseTable | null; ML: FseTable | null } = {
        LL: null,
        OF: null,
        ML: null,
      }
      let rep: [number, number, number] = [...INITIAL_REPEAT_OFFSETS]

      let blockIndex = 0
      let lastBlock = false
      while (!lastBlock) {
        const blockHeaderStart = position
        if (blockHeaderStart + 3 > bytes.length) {
          throw new ZstdDecodeError('truncated block header', blockHeaderStart)
        }
        const header = readLE24(bytes, blockHeaderStart)
        lastBlock = (header & 1) === 1
        const blockType = (header >>> 1) & 3
        const blockSize = header >>> 3
        position += 3
        const blockStart = position

        yield {
          type: 'zstd:block-header',
          category: 'zstdContainer',
          bitStart: blockHeaderStart * 8,
          bitEnd: (blockHeaderStart + 3) * 8,
          frameIndex,
          blockIndex,
          last: lastBlock,
          blockType,
          size: blockSize,
          localFieldColors: true,
          // The 24-bit header is read LSB-first: Last_Block (1 bit),
          // Block_Type (2 bits), then Block_Size (21 bits). Colored
          // locally — the colors only need to separate these meanings
          // within this step.
          bitFields: [
            { group: 'last-block', role: 'structure', bitStart: blockHeaderStart * 8, bitEnd: blockHeaderStart * 8 + 1, label: `Last_Block = ${lastBlock ? 1 : 0} (${lastBlock ? 'the last block' : 'more blocks follow'})` },
            { group: 'block-type', role: 'structure', bitStart: blockHeaderStart * 8 + 1, bitEnd: blockHeaderStart * 8 + 3, label: `Block_Type = ${blockType} (${blockTypeName(blockType)})` },
            { group: 'block-size', role: 'argument', bitStart: blockHeaderStart * 8 + 3, bitEnd: (blockHeaderStart + 3) * 8, label: `Block_Size = ${blockSize.toLocaleString()} bytes` },
          ],
          description: `Block #${blockIndex}: Last_Block=${lastBlock ? 1 : 0}, Block_Type=${blockTypeName(blockType)} (${blockType}), Block_Size=${blockSize.toLocaleString()}`,
        }

        if (blockType === BLOCK_RESERVED) {
          throw new ZstdDecodeError('reserved block type 3', blockHeaderStart)
        }

        const blockOutputStart = out.length

        if (blockType === BLOCK_RAW) {
          if (blockStart + blockSize > bytes.length) {
            throw new ZstdDecodeError('raw block extends past the end of the file', blockStart)
          }
          out.pushBytes(bytes.subarray(blockStart, blockStart + blockSize))
          yield {
            type: 'zstd:raw-block',
            category: 'token',
            bitStart: blockStart * 8,
            bitEnd: (blockStart + blockSize) * 8,
            frameIndex,
            blockIndex,
            byteOffset: blockStart,
            length: blockSize,
            outputStart: blockOutputStart,
            description: `Raw block: copy ${blockSize.toLocaleString()} bytes verbatim into the output`,
          }
          position = blockStart + blockSize
        } else if (blockType === BLOCK_RLE) {
          const byte = bytes[blockStart]!
          out.pushRepeating(1, blockSize)
          yield {
            type: 'zstd:rle-block',
            category: 'token',
            bitStart: blockStart * 8,
            bitEnd: (blockStart + 1) * 8,
            frameIndex,
            blockIndex,
            byte,
            count: blockSize,
            outputStart: blockOutputStart,
            description: `RLE block: repeat byte 0x${byte.toString(16).padStart(2, '0')} ${blockSize.toLocaleString()} times`,
          }
          position = blockStart + 1
        } else {
          // ---- compressed block: literals + sequences ----
          const blockEnd = blockStart + blockSize
          if (blockEnd > bytes.length) {
            throw new ZstdDecodeError('compressed block extends past the end of the file', blockStart)
          }

          // ===== literals section (RFC 8878 §3.1.1.3.1) =====
          const lsh0 = bytes[blockStart]!
          const literalsType = lsh0 & 3
          const sizeFormat = (lsh0 >>> 2) & 3
          let regeneratedSize: number
          let compressedSize: number | undefined
          let headerSize: number
          let streamCount = 1

          if (literalsType === LITERALS_RAW || literalsType === LITERALS_RLE) {
            if (sizeFormat === 0 || sizeFormat === 2) {
              regeneratedSize = lsh0 >>> 3
              headerSize = 1
            } else if (sizeFormat === 1) {
              regeneratedSize = (lsh0 >>> 4) + (bytes[blockStart + 1]! << 4)
              headerSize = 2
            } else {
              regeneratedSize =
                (lsh0 >>> 4) + (bytes[blockStart + 1]! << 4) + (bytes[blockStart + 2]! << 12)
              headerSize = 3
            }
          } else {
            switch (sizeFormat) {
              case 0:
                streamCount = 1
                headerSize = 3
                break
              case 1:
                streamCount = 4
                headerSize = 3
                break
              case 2:
                streamCount = 4
                headerSize = 4
                break
              default:
                streamCount = 4
                headerSize = 5
                break
            }
            // The sizes span the whole header (minus the 4 type/format
            // bits), split evenly: 10/14/18 bits per field. Byte 4 can push
            // the value past 32 bits, so use plain arithmetic.
            const sizeBits = (headerSize * 8 - 4) / 2
            let bitsValue = lsh0 >>> 4
            for (let i = 1; i < headerSize; i++) {
              bitsValue += bytes[blockStart + i]! * 2 ** (8 * i - 4)
            }
            const mask = 2 ** sizeBits - 1
            regeneratedSize = bitsValue % (mask + 1)
            compressedSize = Math.floor(bitsValue / (mask + 1)) % (mask + 1)
          }

          let literals: Uint8Array
          let literalsSectionEnd: number
          let huffmanStep: {
            table: ZstdHuffmanTable
            bytes: number
            weights?: FseStreamRecord[]
            weightsFseTable?: FseTableInfo
            reused: boolean
            headerByte?: number
            countRecords?: FseCountRecord[]
            initRecord?: TwoStateInitRecord
            rawWeightRecords?: RawWeightRecord[]
            tableDescSpan?: { start: number; end: number }
            bitstreamSpan?: { start: number; end: number }
          } | null = null
          /** Per-literal decode records (Huffman literals only). */
          const literalRecords: {
            symbol: number
            codeBinary: string
            streamIndex: number
            position: number
            bitStart: number
            bitEnd: number
          }[] = []
          let streamSizes: number[] | undefined
          if (literalsType === LITERALS_RAW) {
            literals = bytes.subarray(blockStart + headerSize, blockStart + headerSize + regeneratedSize)
            literalsSectionEnd = blockStart + headerSize + regeneratedSize
          } else if (literalsType === LITERALS_RLE) {
            const rleByte = bytes[blockStart + headerSize]!
            literals = new Uint8Array(regeneratedSize).fill(rleByte)
            literalsSectionEnd = blockStart + headerSize + 1
          } else {
            // Huffman-compressed (or treeless).
            let tableBytes = 0
            if (literalsType === LITERALS_COMPRESSED) {
              const description = readHuffmanTable(bytes, blockStart + headerSize, blockEnd)
              huffmanTable = description.table
              tableBytes = description.bytesConsumed
              huffmanStep = {
                table: description.table,
                bytes: tableBytes,
                weights: description.weightRecords,
                weightsFseTable: description.weightsFseTable,
                reused: false,
                headerByte: description.headerByte,
                countRecords: description.countRecords,
                initRecord: description.initRecord,
                rawWeightRecords: description.rawWeightRecords,
                tableDescSpan: description.tableDescSpan,
                bitstreamSpan: description.bitstreamSpan,
              }
            } else {
              if (!huffmanTable) {
                throw new ZstdDecodeError(
                  'treeless literals block without a previous Huffman table',
                  blockStart,
                )
              }
              huffmanStep = { table: huffmanTable, bytes: 0, reused: true }
            }
            const table = huffmanTable
            const streamsStart = blockStart + headerSize + tableBytes
            const streamsEnd = blockStart + headerSize + (compressedSize ?? 0)
            if (streamsEnd > blockEnd) {
              throw new ZstdDecodeError('literals streams extend past the block', streamsStart)
            }

            const decoded = new Uint8Array(regeneratedSize)
            if (streamCount === 1) {
              decoded.set(
                decodeHuffmanStream(
                  table,
                  bytes,
                  streamsStart,
                  streamsEnd,
                  regeneratedSize,
                  (record, index) =>
                    literalRecords.push({
                      symbol: record.symbol,
                      codeBinary: record.codeBinary,
                      streamIndex: 0,
                      position: index,
                      bitStart: record.bitStart,
                      bitEnd: record.bitEnd,
                    }),
                ),
                0,
              )
            } else {
              // Jump table: 3 × LE16 stream sizes (RFC 8878 §3.1.1.3.1.6).
              const s1 = readLE16(bytes, streamsStart)
              const s2 = readLE16(bytes, streamsStart + 2)
              const s3 = readLE16(bytes, streamsStart + 4)
              const stream4Size = (streamsEnd - streamsStart) - 6 - s1 - s2 - s3
              if (s1 + s2 + s3 + 6 > streamsEnd - streamsStart) {
                throw new ZstdDecodeError('jump table sizes exceed the literals section', streamsStart)
              }
              streamSizes = [s1, s2, s3, stream4Size]
              const segmentSize = (regeneratedSize + 3) >>> 2
              const counts = [
                Math.min(segmentSize, regeneratedSize),
                Math.min(segmentSize, Math.max(0, regeneratedSize - segmentSize)),
                Math.min(segmentSize, Math.max(0, regeneratedSize - 2 * segmentSize)),
                Math.max(0, regeneratedSize - 3 * segmentSize),
              ]
              const sizes = [s1, s2, s3, stream4Size]
              let offset = streamsStart + 6
              for (let streamIndex = 0; streamIndex < 4; streamIndex++) {
                const base = streamIndex * segmentSize
                decoded.set(
                  decodeHuffmanStream(
                    table,
                    bytes,
                    offset,
                    offset + sizes[streamIndex]!,
                    counts[streamIndex]!,
                    (record, index) =>
                      literalRecords.push({
                        symbol: record.symbol,
                        codeBinary: record.codeBinary,
                        streamIndex,
                        position: base + index,
                        bitStart: record.bitStart,
                        bitEnd: record.bitEnd,
                      }),
                  ),
                  base,
                )
                offset += sizes[streamIndex]!
              }
            }
            literals = decoded
            literalsSectionEnd = streamsEnd
          }

          // The literals-section aggregate step is only emitted where it
          // IS the decode: raw literals (a verbatim copy) and RLE (the
          // expansion). Huffman literals decode symbol by symbol — their
          // zstd:literal steps are the decode, and the aggregate added
          // nothing but a duplicate timeline entry.
          if (literalsType === LITERALS_RAW || literalsType === LITERALS_RLE) {
            yield {
              type: 'zstd:literals-section',
              category: 'zstdContainer',
              bitStart: blockStart * 8,
              bitEnd: literalsSectionEnd * 8,
              frameIndex,
              blockIndex,
              literalsType,
              regeneratedSize,
              compressedSize,
              streamCount,
              streamSizes,
              literals,
              description: `Literals section: ${literalsTypeName(literalsType)}, ${regeneratedSize.toLocaleString()} literals${compressedSize !== undefined ? ` (${compressedSize.toLocaleString()} bytes compressed${streamCount > 1 ? `, ${streamCount} streams` : ''})` : ''}`,
            }
          }

          if (huffmanStep) {
            const headerByte = bytes[blockStart + headerSize]!
            const weightsEncoding: 'raw' | 'fse' | 'reused' = huffmanStep.reused
              ? 'reused'
              : headerByte >= 128
                ? 'raw'
                : 'fse'

            // ---- the tree description, walked read by read ----
            if (!huffmanStep.reused) {
              const headerAt = blockStart + headerSize
              yield {
                type: 'zstd:huffman-header',
                category: 'table',
                bitStart: headerAt * 8,
                bitEnd: (headerAt + 1) * 8,
                frameIndex,
                blockIndex,
                mode: weightsEncoding === 'raw' ? 'raw' : 'fse',
                value: headerByte,
                ...(weightsEncoding === 'raw'
                  ? { weightCount: headerByte - 127 }
                  : { regionSize: headerByte }),
                // The built tables ride here (the aggregate huffman-table
                // step is only emitted for reused tables, where it IS
                // the explanation — a fresh table is fully walked by the
                // header/count/init/weight steps).
                table: huffmanStep.table.toInfo(),
                weightsTable: huffmanStep.weightsFseTable,
                description:
                  weightsEncoding === 'raw'
                    ? `Huffman tree description header: 0x${headerByte.toString(16)} ≥ 128 → raw weights, ${headerByte - 127} 4-bit weights follow`
                    : `Huffman tree description header: 0x${headerByte.toString(16)} < 128 → FSE-compressed weights, the next ${headerByte} bytes are the whole description (table + reverse bitstream)`,
              }
            }

            // The weights table description, read by read (FSE mode).
            for (const record of huffmanStep.countRecords ?? []) {
              if (record.kind === 'accuracy') {
                yield {
                  type: 'zstd:fse-count',
                  category: 'table',
                  bitStart: record.bitStart,
                  bitEnd: record.bitEnd,
                  frameIndex,
                  blockIndex,
                  which: 'HUF',
                  kind: 'accuracy',
                  description: `Weights table description: read 4 bits → accuracy log ${huffmanStep.weightsFseTable?.accuracyLog} = ${huffmanStep.weightsFseTable?.states.length} states`,
                }
              } else if (record.kind === 'zero-run') {
                yield {
                  type: 'zstd:fse-count',
                  category: 'table',
                  bitStart: record.bitStart,
                  bitEnd: record.bitEnd,
                  frameIndex,
                  blockIndex,
                  which: 'HUF',
                  kind: 'zero-run',
                  symbol: record.symbol,
                  runLength: record.runLength,
                  description: `Weights table description: zero run — symbols ${record.symbol}..${record.symbol! + record.runLength! - 1} get probability 0 (2-bit repeat flags)`,
                }
              } else {
                yield {
                  type: 'zstd:fse-count',
                  category: 'table',
                  bitStart: record.bitStart,
                  bitEnd: record.bitEnd,
                  frameIndex,
                  blockIndex,
                  which: 'HUF',
                  kind: 'count',
                  symbol: record.symbol,
                  count: record.count,
                  description: `Weights table description: symbol ${record.symbol} gets probability ${record.count === -1 ? '−1 ("less than one" — a single cell at the end)' : `${record.count}/${huffmanStep.weightsFseTable?.states.length}`}`,
                }
              }
            }

            // The two interleaved states, initialized from the END of the
            // weights bitstream (reverse reading) — FSE mode.
            if (huffmanStep.initRecord) {
              const init = huffmanStep.initRecord
              const state1End = init.bitEnd - init.initBits
              yield {
                type: 'zstd:weights-init',
                category: 'table',
                bitStart: init.bitStart,
                bitEnd: init.bitEnd,
                frameIndex,
                blockIndex,
                state1: init.state1,
                state2: init.state2,
                symbol1: init.symbol1,
                symbol2: init.symbol2,
                localFieldColors: true,
                bitFields: [
                  ...(init.bitEnd > state1End
                    ? [{ group: 'weights-state1', role: 'code' as const, bitStart: state1End, bitEnd: init.bitEnd, label: `state1 init (→ state ${init.state1}, first weight: ${init.symbol1 === 0 ? 'absent' : init.symbol1})` }]
                    : []),
                  ...(state1End > init.bitStart
                    ? [{ group: 'weights-state2', role: 'code' as const, bitStart: init.bitStart, bitEnd: state1End, label: `state2 init (→ state ${init.state2}, weight: ${init.symbol2 === 0 ? 'absent' : init.symbol2})` }]
                    : []),
                ],
                description: `Initialize the two weight-decoding FSE states from the end of the bitstream: state1 = ${init.state1} (first weight: ${init.symbol1 === 0 ? 'absent' : init.symbol1}), state2 = ${init.state2} (weight: ${init.symbol2 === 0 ? 'absent' : init.symbol2})`,
              }
            }

            // Raw mode: one step per 4-bit weight nibble.
            for (const record of huffmanStep.rawWeightRecords ?? []) {
              yield {
                type: 'zstd:huffman-weight-raw',
                category: 'table',
                bitStart: record.bitStart,
                bitEnd: record.bitEnd,
                frameIndex,
                blockIndex,
                weightIndex: record.weightIndex,
                value: record.value,
                description: `Raw weight #${record.weightIndex} (for symbol ${record.weightIndex}): 4 bits = ${record.value}${record.value === 0 ? ' (absent symbol)' : ''}`,
              }
            }

            // The aggregate step only appears for REUSED tables (treeless
            // blocks): there it is the explanation — "no description in
            // the stream". Fresh tables are fully walked by the header /
            // count / init / weight steps.
            if (huffmanStep.reused) {
              yield {
                type: 'zstd:huffman-table',
                category: 'table',
                bitStart: (blockStart + headerSize) * 8,
                bitEnd: (blockStart + headerSize + huffmanStep.bytes) * 8,
                frameIndex,
                blockIndex,
                weightsEncoding,
                table: huffmanStep.table.toInfo(),
                weightsTable: huffmanStep.weightsFseTable,
                description: `Huffman table for literals: reused from the previous compressed block (${huffmanStep.table.maxBits} max bits, ${huffmanStep.table.weights.filter((w) => w > 0).length} symbols) — no tree description in the stream`,
              }
            }

            // Per-weight decode steps (FSE-compressed weights only). The
            // weight index in the stream is the literal symbol it belongs to.
            for (let weightIndex = 0; weightIndex < (huffmanStep.weights ?? []).length; weightIndex++) {
              const record = huffmanStep.weights![weightIndex]!
              yield {
                type: 'zstd:huffman-weight',
                category: 'table',
                bitStart: record.bitStart,
                bitEnd: record.bitEnd,
                frameIndex,
                blockIndex,
                stateIndex: record.stateIndex,
                state: record.state,
                symbol: record.symbol,
                weightIndex,
                nbBits: record.nbBits,
                extraBits: record.extraBits,
                nextState: record.nextState,
                description: `Huffman weight #${weightIndex} (for symbol ${weightIndex}): state${record.stateIndex} = ${record.state} → weight ${record.symbol} (${record.symbol === 0 ? 'absent symbol' : `${huffmanStep.table.maxBits}+1−${record.symbol} = ${huffmanStep.table.maxBits + 1 - record.symbol}-bit code`}), reads ${record.nbBits} bit${record.nbBits === 1 ? '' : 's'} → state ${record.nextState}`,
              }
            }
          }

          // Per-literal decode steps (Huffman literals only).
          for (const record of literalRecords) {
            const printable =
              record.symbol >= 0x20 && record.symbol < 0x7f
                ? `"${String.fromCharCode(record.symbol)}"`
                : `0x${record.symbol.toString(16).padStart(2, '0')}`
            yield {
              type: 'zstd:literal',
              category: 'literal',
              bitStart: record.bitStart,
              bitEnd: record.bitEnd,
              frameIndex,
              blockIndex,
              symbol: record.symbol,
              codeBinary: record.codeBinary,
              streamIndex: record.streamIndex,
              position: record.position,
              description: `Literal ${printable} — Huffman code "${record.codeBinary}"${streamCount > 1 ? ` (stream ${record.streamIndex + 1})` : ''} → literals buffer position ${record.position}`,
            }
          }

          // ===== sequences section (RFC 8878 §3.1.1.3.2) =====
          const seqStart = literalsSectionEnd
          if (seqStart >= blockEnd) {
            throw new ZstdDecodeError('missing sequences section', blockStart)
          }
          const nbByte0 = bytes[seqStart]!
          let nbSeq: number
          let seqHeaderSize: number
          if (nbByte0 === 0) {
            nbSeq = 0
            seqHeaderSize = 1
          } else if (nbByte0 < 128) {
            nbSeq = nbByte0
            seqHeaderSize = 1
          } else if (nbByte0 < 255) {
            nbSeq = ((nbByte0 - 128) << 8) + bytes[seqStart + 1]!
            seqHeaderSize = 2
          } else {
            nbSeq = bytes[seqStart + 1]! + (bytes[seqStart + 2]! << 8) + 0x7f00
            seqHeaderSize = 3
          }

          if (nbSeq === 0) {
            // No sequences: the block is just the literals.
            out.pushBytes(literals)
            yield {
              type: 'zstd:trailing-literals',
              category: 'literal',
              bitStart: seqStart * 8,
              bitEnd: (seqStart + seqHeaderSize) * 8,
              frameIndex,
              blockIndex,
              length: literals.length,
              outputStart: blockOutputStart,
              literalStart: 0,
              description: `No sequences — all ${literals.length.toLocaleString()} literals are the block content`,
            }
            position = blockEnd
          } else {
            const modesByte = bytes[seqStart + seqHeaderSize]!
            const modes: Record<ZstdFseWhich, number> = {
              LL: modesByte >>> 6,
              OF: (modesByte >>> 4) & 3,
              ML: (modesByte >>> 2) & 3,
            }
            if ((modesByte & 3) !== 0) {
              throw new ZstdDecodeError('reserved bits set in Symbol_Compression_Modes', seqStart + seqHeaderSize)
            }

            // Read/build the three tables (in LL, OF, ML order).
            let tableCursor = seqStart + seqHeaderSize + 1
            const built: Partial<Record<ZstdFseWhich, FseTable>> = {}
            /** Per-which normalized-count read records (FSE mode only). */
            const fseCountRecords = new Map<ZstdFseWhich, FseCountRecord[]>()
            for (const which of ['LL', 'OF', 'ML'] as const) {
              const tableStartPos = tableCursor
              const mode = modes[which]
              const maxSymbol = which === 'LL' ? 35 : which === 'ML' ? 52 : 31
              const maxAccuracy = which === 'OF' ? 8 : 9
              if (mode === TABLE_MODE_PREDEFINED) {
                const dist = which === 'LL' ? LL_DEFAULT_DISTRIBUTION : which === 'ML' ? ML_DEFAULT_DISTRIBUTION : OF_DEFAULT_DISTRIBUTION
                const accuracy = which === 'LL' ? LL_DEFAULT_ACCURACY : which === 'ML' ? ML_DEFAULT_ACCURACY : OF_DEFAULT_ACCURACY
                built[which] = FseTable.fromCounts(accuracy, [...dist], maxSymbol)
              } else if (mode === TABLE_MODE_RLE) {
                const symbol = bytes[tableCursor]!
                tableCursor += 1
                built[which] = FseTable.rle(symbol)
              } else if (mode === TABLE_MODE_FSE) {
                const reader = new LsbForwardReader(bytes, tableCursor, blockEnd)
                const countRecords: FseCountRecord[] = []
                const normalized = readNormalizedCounts(
                  reader,
                  maxSymbol,
                  maxAccuracy,
                  (record) => countRecords.push(record),
                )
                tableCursor += reader.bytesConsumed
                built[which] = FseTable.fromCounts(normalized.accuracyLog, normalized.counts, normalized.maxSymbol)
                fseCountRecords.set(which, countRecords)
              } else {
                const previous = seqTables[which]
                if (!previous) {
                  throw new ZstdDecodeError(`${which} table in repeat mode without a previous table`, tableCursor)
                }
                built[which] = previous
              }

              const table = built[which]!
              yield {
                type: 'zstd:fse-table',
                category: 'table',
                bitStart: tableStartPos * 8,
                bitEnd: tableCursor * 8,
                frameIndex,
                blockIndex,
                which,
                mode,
                table: table.toInfo(),
                rleSymbol: mode === TABLE_MODE_RLE ? table.states[0]!.symbol : undefined,
                description: `${which} table: ${tableModeName(mode)} mode${mode === TABLE_MODE_FSE ? ` (accuracy log ${table.accuracyLog}, read from the bitstream)` : mode === TABLE_MODE_RLE ? ` (symbol ${table.states[0]!.symbol} for every sequence)` : mode === TABLE_MODE_PREDEFINED ? ' (fixed distribution from the spec)' : ' (reused from the previous block)'}`,
              }

              // Per-read steps walking the table description (FSE mode).
              for (const record of fseCountRecords.get(which) ?? []) {
                if (record.kind === 'accuracy') {
                  yield {
                    type: 'zstd:fse-count',
                    category: 'table',
                    bitStart: record.bitStart,
                    bitEnd: record.bitEnd,
                    frameIndex,
                    blockIndex,
                    which,
                    kind: 'accuracy',
                    description: `${which} table description: read 4 bits → accuracy log ${table.accuracyLog} = ${table.states.length} states`,
                  }
                } else if (record.kind === 'zero-run') {
                  yield {
                    type: 'zstd:fse-count',
                    category: 'table',
                    bitStart: record.bitStart,
                    bitEnd: record.bitEnd,
                    frameIndex,
                    blockIndex,
                    which,
                    kind: 'zero-run',
                    symbol: record.symbol,
                    runLength: record.runLength,
                    description: `${which} table description: zero run — symbols ${record.symbol}..${record.symbol! + record.runLength! - 1} get probability 0 (2-bit repeat flags)`,
                  }
                } else {
                  const count = record.count!
                  yield {
                    type: 'zstd:fse-count',
                    category: 'table',
                    bitStart: record.bitStart,
                    bitEnd: record.bitEnd,
                    frameIndex,
                    blockIndex,
                    which,
                    kind: 'count',
                    symbol: record.symbol,
                    count,
                    description: `${which} table description: symbol ${record.symbol} gets probability ${count === -1 ? '−1 ("less than one" — a single cell at the end of the table)' : `${count}/${table.states.length}`}`,
                  }
                }
              }
            }
            seqTables = { LL: built.LL!, OF: built.OF!, ML: built.ML! }

            // ---- sequence bitstream: reverse reading ----
            const bitReader = new ReverseBitReader(bytes, tableCursor, blockEnd)
            const initBitEnd = bitReader.absoluteBitPosition
            const stateLL = new FseState(seqTables.LL!, bitReader)
            const llInitEnd = bitReader.absoluteBitPosition
            const stateOF = new FseState(seqTables.OF!, bitReader)
            const ofInitEnd = bitReader.absoluteBitPosition
            const stateML = new FseState(seqTables.ML!, bitReader)
            yield {
              type: 'zstd:fse-init',
              category: 'table',
              bitStart: bitReader.absoluteBitPosition,
              bitEnd: initBitEnd,
              frameIndex,
              blockIndex,
              stateLL: stateLL.state,
              stateOF: stateOF.state,
              stateML: stateML.state,
              localFieldColors: true,
              // The three state initializations are direct reads from
              // the reverse bitstream, in LL → OF → ML order — one field
              // per state machine, colored by its stream.
              bitFields: [
                ...(initBitEnd > llInitEnd
                  ? [{ group: 'literal-length-state', role: 'code' as const, bitStart: llInitEnd, bitEnd: initBitEnd, label: `LL state init (accuracy-log bits → state ${stateLL.state}, code ${stateLL.symbol})` }]
                  : []),
                ...(llInitEnd > ofInitEnd
                  ? [{ group: 'offset-state', role: 'code' as const, bitStart: ofInitEnd, bitEnd: llInitEnd, label: `OF state init (→ state ${stateOF.state}, code ${stateOF.symbol})` }]
                  : []),
                ...(ofInitEnd > bitReader.absoluteBitPosition
                  ? [{ group: 'match-length-state', role: 'code' as const, bitStart: bitReader.absoluteBitPosition, bitEnd: ofInitEnd, label: `ML state init (→ state ${stateML.state}, code ${stateML.symbol})` }]
                  : []),
              ],
              description: `Initialize FSE states from the end of the bitstream: LL=${stateLL.state} (code ${stateLL.symbol}), OF=${stateOF.state} (code ${stateOF.symbol}), ML=${stateML.state} (code ${stateML.symbol})`,
            }

            let literalCursor = 0
            let sequenceIndex = 0
            while (sequenceIndex < nbSeq) {
              const bitEnd = bitReader.absoluteBitPosition
              const stateLLUsed = stateLL.state
              const stateOFUsed = stateOF.state
              const stateMLUsed = stateML.state
              const llCode = stateLL.symbol
              const mlCode = stateML.symbol
              const ofCode = stateOF.symbol

              // Extra bits, in order: offset, match length, literals length.
              const ofExtra = bitReader.readBits(ofCode)
              const offsetValue = (1 << ofCode) + ofExtra
              const mlExtra = bitReader.readBits(ML_CODES[mlCode]![1])
              const matchLength = ML_CODES[mlCode]![0] + mlExtra
              const llExtra = bitReader.readBits(LL_CODES[llCode]![1])
              const literalsLength = LL_CODES[llCode]![0] + llExtra

              const [offset, newRep] = resolveOffset(offsetValue, literalsLength, rep)
              rep = newRep
              if (offset === 0) {
                throw new ZstdDecodeError('repeat offset resolved to 0', blockStart)
              }

              const outputStart = out.length
              if (literalsLength > literals.length - literalCursor) {
                throw new ZstdDecodeError('sequence consumes more literals than available', blockStart)
              }
              out.pushBytes(literals.subarray(literalCursor, literalCursor + literalsLength))
              // The match can only reach back over data that exists at this
              // point — including this sequence's own literals.
              if (offset > out.length - frameOutputStart) {
                throw new ZstdDecodeError(
                  `offset ${offset} reaches before the start of the frame's output (only ${out.length - frameOutputStart} bytes available)`,
                  blockStart,
                )
              }
              out.pushRepeating(offset, matchLength)

              // State updates (LL, ML, OF) — not after the last sequence.
              let nextStateLL: number | undefined
              let nextStateOF: number | undefined
              let nextStateML: number | undefined
              // Where the LL and ML updates ended (the OF update ends at
              // the step's bitStart — it is the last read). The Bit
              // Stream view derives the field layout from these.
              let updateLLBitEnd: number | undefined
              let updateMLBitEnd: number | undefined
              if (sequenceIndex + 1 < nbSeq) {
                stateLL.update(bitReader)
                updateLLBitEnd = bitReader.absoluteBitPosition
                stateML.update(bitReader)
                updateMLBitEnd = bitReader.absoluteBitPosition
                stateOF.update(bitReader)
                nextStateLL = stateLL.state
                nextStateOF = stateOF.state
                nextStateML = stateML.state
              }

              yield {
                type: 'zstd:sequence',
                category: 'sequence',
                bitStart: bitReader.absoluteBitPosition,
                bitEnd,
                frameIndex,
                blockIndex,
                sequenceIndex,
                llCode,
                mlCode,
                ofCode,
                literalsLength,
                matchLength,
                offsetValue,
                offset,
                repeatOffsets: [...rep],
                outputStart,
                literalStart: literalCursor,
                stateLL: stateLLUsed,
                stateOF: stateOFUsed,
                stateML: stateMLUsed,
                nextStateLL,
                nextStateOF,
                nextStateML,
                llExtra,
                mlExtra,
                ofExtra,
                // No materialized bitFields — the view derives the three
                // streams' fields from the stored codes + these two
                // boundaries (materialized fields OOM on big files).
                updateLLBitEnd,
                updateMLBitEnd,
                description: `Sequence #${sequenceIndex}: LL state ${stateLLUsed} → code ${llCode} (+${llExtra} extra = ${literalsLength} literals), OF state ${stateOFUsed} → code ${ofCode} (+${ofExtra} = offset ${offsetValue}), ML state ${stateMLUsed} → code ${mlCode} (+${mlExtra} = ${matchLength}-byte match${offsetValue <= 3 ? `, repeat code ${offsetValue}` : ''})`,
              }

              literalCursor += literalsLength
              sequenceIndex++
            }

            // Trailing literals after the last sequence.
            if (literalCursor < literals.length) {
              const outputStart = out.length
              out.pushBytes(literals.subarray(literalCursor))
              yield {
                type: 'zstd:trailing-literals',
                category: 'literal',
                bitStart: blockEnd * 8 - 8,
                bitEnd: blockEnd * 8,
                frameIndex,
                blockIndex,
                length: literals.length - literalCursor,
                outputStart,
                literalStart: literalCursor,
                description: `Trailing literals: append the remaining ${(literals.length - literalCursor).toLocaleString()} literals`,
              }
            }
            position = blockEnd
          }
        }

        blockIndex++
      }

      // ---- content checksum (xxHash-64, low 32 bits) ----
      if (checksumFlag) {
        const expected = readLE32(bytes, position)
        const frameOutput = out.bytes().subarray(frameOutputStart)
        const actual = Number(xxhash64(frameOutput) & 0xffffffffn)
        yield {
          type: 'zstd:checksum',
          category: 'zstdContainer',
          bitStart: position * 8,
          bitEnd: (position + 4) * 8,
          frameIndex,
          expected,
          actual,
          ok: expected === actual,
          description: `Content checksum: XXH64 low 32 bits ${expected === actual ? 'matches' : 'MISMATCHES'} (stored ${expected.toString(16).padStart(8, '0')}, computed ${actual.toString(16).padStart(8, '0')})`,
        }
        position += 4
      }

      // ---- frame content size check ----
      if (contentSize !== null && BigInt(out.length - frameOutputStart) !== contentSize) {
        yield {
          type: 'decode:error',
          category: 'error',
          bitStart: position * 8,
          bitEnd: position * 8,
          stage: 'zstd container',
          message: `frame content size mismatch: header says ${contentSize}, decoded ${out.length - frameOutputStart}`,
          description: `Frame_Content_Size mismatch: header says ${contentSize}, decoded ${out.length - frameOutputStart}`,
        }
      }

      yield {
        type: 'zstd:frame-end',
        category: 'structure',
        bitStart: frameStartByte * 8,
        bitEnd: position * 8,
        frameIndex,
        outputStart: frameOutputStart,
        outputEnd: out.length,
        byteEnd: position,
        description: `Frame #${frameIndex} complete: bytes up to ${position}, output ${frameOutputStart}..${out.length} (${out.length - frameOutputStart} bytes)`,
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const byteOffset = error instanceof ZstdDecodeError ? error.byteOffset : undefined
      yield {
        type: 'decode:error',
        category: 'error',
        bitStart: (byteOffset ?? position) * 8,
        bitEnd: position * 8,
        stage: 'zstd decode',
        message,
        description: `Zstd decode error in frame #${frameIndex}: ${message}`,
      }
      return
    }

    frameIndex++
  }
}

export { FseError, ZstdHuffmanError }
