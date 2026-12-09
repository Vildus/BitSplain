/**
 * Shared DEFLATE stream decoder (RFC 1951) — the block/token machinery used
 * by every container format: gzip members and zip entries alike.
 *
 * Emits only `deflate:*` steps; container-specific steps (headers, trailers,
 * verification) belong to the calling format decoder.
 */
import { BitReader } from '../bit-reader'
import { HuffmanTable } from '../huffman'
import type { OutputBuffer } from '../output-buffer'
import type { BlockStats, DecodeStep } from '../steps'
import {
  CODE_LENGTH_ALPHABET_ORDER,
  DIST_BASE,
  DIST_EXTRA,
  LENGTH_BASE,
  LENGTH_EXTRA,
  blockTypeName,
  fixedDistLengths,
  fixedLitLenLengths,
} from './constants'

/** Error carrying the bit position where decoding failed. */
export class DecodeError extends Error {
  constructor(
    message: string,
    public readonly bitPosition: number,
  ) {
    super(message)
    this.name = 'DecodeError'
  }
}

export interface DeflateStreamOptions {
  /**
   * Output index where this stream's LZ77 window begins. Back-references
   * may not reach before it (a gzip member's window resets per member; a
   * zip entry's window is its own output).
   */
  historyStart: number
  /** Index of the owning stream (gzip member or zip entry) used in step fields. */
  streamIndex: number
}

export interface DeflateStreamResult {
  /** Bit position after the final block's end-of-block symbol. */
  endBit: number
  stats: BlockStats
}

interface DecodedSymbol {
  symbol: number
  /** Canonical code as binary string, MSB first. */
  codeBinary: string
  bitStart: number
  bitEnd: number
}

export function* decodeDeflateStream(
  reader: BitReader,
  out: OutputBuffer,
  options: DeflateStreamOptions,
): Generator<DecodeStep, DeflateStreamResult> {
  const { historyStart, streamIndex } = options

  /** Decode one Huffman symbol from the stream (bit-by-bit canonical walk). */
  const decodeSymbol = function* (table: HuffmanTable): Generator<DecodeStep, DecodedSymbol> {
    const bitStart = reader.bitPosition
    let code = 0
    let first = 0
    let index = 0
    for (let len = 1; len <= table.maxCodeLength; len++) {
      const bit = reader.readBit()
      code |= bit
      const c = table.count[len]!
      if (code - first < c) {
        const symbol = table.symbolsSorted[index + (code - first)]!
        return {
          symbol,
          codeBinary: code.toString(2).padStart(len, '0'),
          bitStart,
          bitEnd: reader.bitPosition,
        }
      }
      index += c
      first = (first + c) << 1
      code <<= 1
    }
    throw new DecodeError('invalid Huffman code (bits match no symbol)', reader.bitPosition)
  }

  const total: BlockStats = { literals: 0, matches: 0, matchBytes: 0, outputBytes: 0 }
  let blockIndex = 0
  let sawFinal = false

  while (!sawFinal) {
    const blockHeaderBitStart = reader.bitPosition
    const final = reader.readBit() === 1
    const bfinalEnd = reader.bitPosition
    const blockType = reader.readBits(2) as 0 | 1 | 2 | 3
    yield {
      type: 'deflate:block-start',
      category: 'blockHeader',
      bitStart: blockHeaderBitStart,
      bitEnd: reader.bitPosition,
      memberIndex: streamIndex,
      blockIndex,
      final,
      blockType,
      localFieldColors: true,
      bitFields: [
        { group: 'bfinal', role: 'structure', bitStart: blockHeaderBitStart, bitEnd: bfinalEnd, label: `BFINAL = ${final ? 1 : 0} (${final ? 'the last block' : 'more blocks follow'})` },
        { group: 'btype', role: 'structure', bitStart: bfinalEnd, bitEnd: reader.bitPosition, label: `BTYPE=${blockType.toString(2).padStart(2, '0')} (${blockTypeName(blockType)})` },
      ],
      description: `Block #${blockIndex}: BFINAL=${final ? 1 : 0}, BTYPE=${blockType.toString(2).padStart(2, '0')} (${blockTypeName(blockType)})`,
    }
    if (blockType === 3) {
      throw new DecodeError('invalid block type BTYPE=11', reader.bitPosition)
    }

    const stats: BlockStats = { literals: 0, matches: 0, matchBytes: 0, outputBytes: 0 }
    const blockStartBit = blockHeaderBitStart

    const finishBlock = function* (): Generator<DecodeStep> {
      yield {
        type: 'deflate:block-end',
        category: 'structure',
        bitStart: blockStartBit,
        bitEnd: reader.bitPosition,
        memberIndex: streamIndex,
        blockIndex,
        stats: { ...stats },
        description: `Block #${blockIndex} complete: ${stats.literals} literal${stats.literals === 1 ? '' : 's'}, ${stats.matches} match${stats.matches === 1 ? '' : 'es'} (${stats.matchBytes} bytes), ${stats.outputBytes} bytes out`,
      }
    }

    if (blockType === 0) {
      // ----- stored (BTYPE=00) -----
      const afterHeaderBit = reader.bitPosition
      reader.alignToByte()
      const lenBytes = reader.readAlignedBytes(4)
      const len = (lenBytes[0]! | (lenBytes[1]! << 8)) >>> 0
      const nlen = (lenBytes[2]! | (lenBytes[3]! << 8)) >>> 0
      const ok = nlen === (~len & 0xffff)
      const lenStart = reader.bitPosition - 32
      yield {
        type: 'deflate:stored-header',
        category: 'blockHeader',
        bitStart: afterHeaderBit,
        bitEnd: reader.bitPosition,
        blockIndex,
        len,
        nlen,
        ok,
        bitFields: [
          // The padding bits between BTYPE and the byte boundary are not
          // "read" — but they are part of this step's range; leave them
          // unannotated so they keep the plain step highlight.
          { group: 'stored-length', role: 'structure', bitStart: lenStart, bitEnd: lenStart + 16, label: `LEN = ${len}` },
          { group: 'stored-check', role: 'structure', bitStart: lenStart + 16, bitEnd: lenStart + 32, label: `NLEN = ${nlen} (~LEN check ${ok ? 'passes' : 'FAILS'})` },
        ],
        description: `Stored block: LEN=${len}, NLEN=${nlen} (${ok ? 'one\u2019s complement check passes' : 'NLEN is NOT the one\u2019s complement of LEN'})`,
      }
      if (!ok) {
        throw new DecodeError('stored block NLEN is not the one\u2019s complement of LEN', reader.bitPosition)
      }
      const dataStart = reader.currentByteIndex
      const data = reader.readAlignedBytes(len)
      const outputStart = out.length
      out.pushBytes(data)
      stats.outputBytes = len
      yield {
        type: 'deflate:stored-copy',
        category: 'token',
        bitStart: dataStart * 8,
        bitEnd: (dataStart + len) * 8,
        blockIndex,
        byteOffset: dataStart,
        length: len,
        outputStart,
        description: `Copy ${len} stored bytes verbatim into the output`,
      }
      yield* finishBlock()
    } else {
      // ----- fixed or dynamic Huffman: build tables, then run tokens -----
      let litTable: HuffmanTable
      let distTable: HuffmanTable

      if (blockType === 1) {
        litTable = HuffmanTable.fromLengths(fixedLitLenLengths())
        distTable = HuffmanTable.fromLengths(fixedDistLengths())
        yield {
          type: 'deflate:fixed-tables',
          category: 'table',
          bitStart: blockHeaderBitStart,
          bitEnd: reader.bitPosition,
          description:
            'Fixed Huffman codes (RFC 1951 3.2.6): literals/lengths use 8/9/7-bit codes, distances use 5-bit codes — no table data in the stream',
        }
      } else {
        // ----- dynamic (BTYPE=10) -----
        let hlit: number
        let hdist: number
        let hclen: number
        const countsBitStart = reader.bitPosition
        hlit = reader.readBits(5) + 257
        const hlitEnd = reader.bitPosition
        hdist = reader.readBits(5) + 1
        const hdistEnd = reader.bitPosition
        hclen = reader.readBits(4) + 4
        yield {
          type: 'deflate:dynamic:counts',
          category: 'blockHeader',
          bitStart: countsBitStart,
          bitEnd: reader.bitPosition,
          blockIndex,
          hlit,
          hdist,
          hclen,
          localFieldColors: true,
          bitFields: [
            { group: 'hlit', role: 'argument', bitStart: countsBitStart, bitEnd: hlitEnd, label: `HLIT = ${hlit} literal/length codes` },
            { group: 'hdist', role: 'argument', bitStart: hlitEnd, bitEnd: hdistEnd, label: `HDIST = ${hdist} distance codes` },
            { group: 'hclen', role: 'argument', bitStart: hdistEnd, bitEnd: reader.bitPosition, label: `HCLEN = ${hclen} code-length codes` },
          ],
          description: `Dynamic block: HLIT=${hlit} literal/length codes, HDIST=${hdist} distance codes, HCLEN=${hclen} code-length codes`,
        }

        const clStart = reader.bitPosition
        const permuted: number[] = []
        const lengthsBySymbol: number[] = new Array(19).fill(0)
        for (let i = 0; i < hclen; i++) {
          const readBitStart = reader.bitPosition
          const value = reader.readBits(3)
          permuted.push(value)
          const symbol = CODE_LENGTH_ALPHABET_ORDER[i]!
          lengthsBySymbol[symbol] = value
          yield {
            type: 'deflate:dynamic:cl-length',
            category: 'table',
            bitStart: readBitStart,
            bitEnd: reader.bitPosition,
            blockIndex,
            readIndex: i,
            symbol,
            value,
            bitFields: [
              { group: 'code-length-alphabet', role: 'argument', bitStart: readBitStart, bitEnd: reader.bitPosition, label: `3 raw bits: symbol ${symbol} gets a ${value}-bit code` },
            ],
            description: `CL length read ${i + 1}/${hclen}: 3 bits → symbol ${symbol} gets a ${value}-bit code (permuted position ${i})`,
          }
        }
        yield {
          type: 'deflate:dynamic:cl-lengths',
          category: 'table',
          bitStart: clStart,
          bitEnd: reader.bitPosition,
          blockIndex,
          permutedLengths: permuted,
          lengthsBySymbol,
          hclen,
          description: `All ${hclen} code lengths for the 19-symbol code-length alphabet read (in the permuted order 16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15)`,
        }

        const clTable = HuffmanTable.fromLengths(lengthsBySymbol)
        yield {
          type: 'deflate:dynamic:cl-table',
          category: 'table',
          bitStart: clStart,
          bitEnd: reader.bitPosition,
          blockIndex,
          table: clTable.toInfo('code-length'),
          description: `Code-length Huffman table built: ${clTable.symbolCount} codes (${clTable.complete ? 'complete' : 'incomplete'})`,
        }

        const total = hlit + hdist
        const lengths: number[] = []
        while (lengths.length < total) {
          const decoded = yield* decodeSymbol(clTable)
          if (decoded.symbol < 16) {
            lengths.push(decoded.symbol)
            yield {
              type: 'deflate:dynamic:code-length',
              category: 'table',
              bitStart: decoded.bitStart,
              bitEnd: decoded.bitEnd,
              blockIndex,
              position: lengths.length - 1,
              symbol: decoded.symbol,
              codeBinary: decoded.codeBinary,
              length: decoded.symbol,
              bitFields: [
                { group: 'code-length-alphabet', role: 'code', bitStart: decoded.bitStart, bitEnd: decoded.bitEnd, label: `Huffman code ${decoded.codeBinary} through the code-length table` },
              ],
              description: `Code length for symbol #${lengths.length - 1}${lengths.length - 1 < hlit ? ` (literal/length)` : ` (distance #${lengths.length - 1 - hlit})`}: ${decoded.symbol} bits`,
            }
          } else {
            let repeat: number
            let extraBitsRaw: number
            let meaning: string
            if (decoded.symbol === 16) {
              if (lengths.length === 0) {
                throw new DecodeError('repeat operator 16 with no previous code length', reader.bitPosition)
              }
              extraBitsRaw = reader.readBits(2)
              repeat = 3 + extraBitsRaw
              meaning = `repeat previous length (${lengths[lengths.length - 1]}) ${repeat} times`
            } else if (decoded.symbol === 17) {
              extraBitsRaw = reader.readBits(3)
              repeat = 3 + extraBitsRaw
              meaning = `repeat zero length ${repeat} times`
            } else {
              extraBitsRaw = reader.readBits(7)
              repeat = 11 + extraBitsRaw
              meaning = `repeat zero length ${repeat} times`
            }
            if (lengths.length + repeat > total) {
              throw new DecodeError(
                `code length repeat overruns HLIT+HDIST (${lengths.length} + ${repeat} > ${total})`,
                reader.bitPosition,
              )
            }
            const prev = lengths[lengths.length - 1] ?? 0
            for (let i = 0; i < repeat; i++) lengths.push(decoded.symbol === 16 ? prev : 0)
            yield {
              type: 'deflate:dynamic:code-length-repeat',
              category: 'table',
              bitStart: decoded.bitStart,
              bitEnd: reader.bitPosition,
              blockIndex,
              position: lengths.length - repeat,
              op: decoded.symbol as 16 | 17 | 18,
              repeat,
              extraBitsRaw,
              bitFields: [
                { group: 'code-length-alphabet', role: 'code', bitStart: decoded.bitStart, bitEnd: decoded.bitEnd, label: `Huffman code ${decoded.codeBinary} (repeat operator ${decoded.symbol})` },
                { group: 'code-length-alphabet', role: 'argument', bitStart: decoded.bitEnd, bitEnd: reader.bitPosition, label: `+ raw bits: repeat count → ${repeat} lengths` },
              ],
              description: `Code-length repeat: symbol ${decoded.symbol} → ${meaning}`,
            }
          }
        }

        const litLengths = lengths.slice(0, hlit)
        const distLengths = lengths.slice(hlit)
        yield {
          type: 'deflate:dynamic:lengths-complete',
          category: 'table',
          bitStart: clStart,
          bitEnd: reader.bitPosition,
          blockIndex,
          litLengths,
          distLengths,
          hlit,
          hdist,
          description: `All ${total} code lengths read: ${hlit} literal/length + ${hdist} distance`,
        }

        litTable = HuffmanTable.fromLengths(litLengths)
        distTable = HuffmanTable.fromLengths(distLengths)
        yield {
          type: 'deflate:table',
          category: 'table',
          bitStart: clStart,
          bitEnd: reader.bitPosition,
          blockIndex,
          which: 'litlen',
          table: litTable.toInfo('literal/length'),
          description: `Literal/length Huffman table built: ${litTable.symbolCount} codes (${litTable.complete ? 'complete' : 'incomplete'})`,
        }
        yield {
          type: 'deflate:table',
          category: 'table',
          bitStart: clStart,
          bitEnd: reader.bitPosition,
          blockIndex,
          which: 'dist',
          table: distTable.toInfo('distance'),
          description: `Distance Huffman table built: ${distTable.symbolCount} codes (${distTable.complete ? 'complete' : 'incomplete'})`,
        }
      }

      // ----- token loop shared by fixed and dynamic blocks -----
      while (true) {
        const lit = yield* decodeSymbol(litTable)
        if (lit.symbol < 256) {
          const outputStart = out.length
          out.pushByte(lit.symbol)
          stats.literals++
          stats.outputBytes++
          const printable =
            lit.symbol >= 0x20 && lit.symbol < 0x7f ? `"${String.fromCharCode(lit.symbol)}"` : `0x${lit.symbol.toString(16).padStart(2, '0')}`
          yield {
            type: 'deflate:token:literal',
            category: 'token',
            bitStart: lit.bitStart,
            bitEnd: lit.bitEnd,
            blockIndex,
            symbol: lit.symbol,
            codeBinary: lit.codeBinary,
            byte: lit.symbol,
            outputStart,
            bitFields: [
              { group: 'length', role: 'code', bitStart: lit.bitStart, bitEnd: lit.bitEnd, label: `literal code ${lit.codeBinary}` },
            ],
            description: `Literal ${printable} — Huffman code "${lit.codeBinary}" → output byte ${outputStart}`,
          }
        } else if (lit.symbol === 256) {
          yield {
            type: 'deflate:eob',
            category: 'structure',
            bitStart: lit.bitStart,
            bitEnd: lit.bitEnd,
            blockIndex,
            codeBinary: lit.codeBinary,
            description: `End of block (symbol 256, code "${lit.codeBinary}")`,
          }
          break
        } else {
          const lenIdx = lit.symbol - 257
          if (lenIdx >= LENGTH_BASE.length) {
            throw new DecodeError(`invalid literal/length symbol ${lit.symbol}`, reader.bitPosition)
          }
          const lengthExtraCount = LENGTH_EXTRA[lenIdx]!
          const lengthExtraStart = reader.bitPosition
          const lengthExtraRaw = lengthExtraCount > 0 ? reader.readBits(lengthExtraCount) : 0
          const lengthExtraEnd = reader.bitPosition
          const length = LENGTH_BASE[lenIdx]! + lengthExtraRaw

          const dist = yield* decodeSymbol(distTable)
          if (dist.symbol >= DIST_BASE.length) {
            throw new DecodeError(`invalid distance symbol ${dist.symbol}`, reader.bitPosition)
          }
          const distExtraCount = DIST_EXTRA[dist.symbol]!
          const distExtraStart = reader.bitPosition
          const distExtraRaw = distExtraCount > 0 ? reader.readBits(distExtraCount) : 0
          const distExtraEnd = reader.bitPosition
          const distance = DIST_BASE[dist.symbol]! + distExtraRaw

          if (distance > out.length - historyStart) {
            throw new DecodeError(
              `distance ${distance} reaches before the start of this stream's output (only ${out.length - historyStart} bytes available)`,
              reader.bitPosition,
            )
          }

          const outputStart = out.length
          out.pushRepeating(distance, length)
          stats.matches++
          stats.matchBytes += length
          stats.outputBytes += length
          yield {
            type: 'deflate:token:match',
            category: 'token',
            bitStart: lit.bitStart,
            bitEnd: reader.bitPosition, // includes length + distance extra bits
            blockIndex,
            lengthSymbol: lit.symbol,
            lengthCodeBinary: lit.codeBinary,
            lengthExtraRaw,
            lengthExtraCount,
            length,
            distSymbol: dist.symbol,
            distCodeBinary: dist.codeBinary,
            distExtraRaw,
            distExtraCount,
            distance,
            outputStart,
            bitFields: [
              { group: 'length', role: 'code', bitStart: lit.bitStart, bitEnd: lit.bitEnd, label: `length code ${lit.codeBinary} (symbol ${lit.symbol})` },
              ...(lengthExtraCount > 0
                ? [{ group: 'length', role: 'argument' as const, bitStart: lengthExtraStart, bitEnd: lengthExtraEnd, label: `+ ${lengthExtraCount} bits → length ${length}` }]
                : []),
              { group: 'distance', role: 'code', bitStart: dist.bitStart, bitEnd: dist.bitEnd, label: `distance code ${dist.codeBinary} (symbol ${dist.symbol})` },
              ...(distExtraCount > 0
                ? [{ group: 'distance', role: 'argument' as const, bitStart: distExtraStart, bitEnd: distExtraEnd, label: `+ ${distExtraCount} bits → distance ${distance}` }]
                : []),
            ],
            description: `Match: copy ${length} bytes from ${distance} back (len sym ${lit.symbol}+${lengthExtraCount} extra bits, dist sym ${dist.symbol}+${distExtraCount} extra bits)`,
          }
        }
      }

      yield* finishBlock()
    }

    total.literals += stats.literals
    total.matches += stats.matches
    total.matchBytes += stats.matchBytes
    total.outputBytes += stats.outputBytes

    sawFinal = final
    blockIndex++
  }

  return { endBit: reader.bitPosition, stats: total }
}
