/**
 * Instrumented gzip (RFC 1952) + DEFLATE (RFC 1951) decoder.
 *
 * This is a generator: it yields one `DecodeStep` per decoder action,
 * anchored to exact bit ranges of the input. `decodeAll` (see model.ts)
 * drains the generator into a step log plus a structural `FileModel`.
 *
 * The generator-based design is deliberate: v1 consumes it eagerly, but a
 * later iteration can pull steps lazily / incrementally without changing the
 * decoder itself.
 */
import { BitReader } from '../bit-reader'
import { crc32 } from '../crc32'
import { HuffmanTable } from '../huffman'
import type { DecodeStep, GzipHeaderField } from '../steps'
import {
  CODE_LENGTH_ALPHABET_ORDER,
  DIST_BASE,
  DIST_EXTRA,
  LENGTH_BASE,
  LENGTH_EXTRA,
  blockTypeName,
  fixedDistLengths,
  fixedLitLenLengths,
} from '../deflate/constants'

export interface DecodeOptions {
  /** Emit one step per Huffman bit while walking codes (default false). */
  fineSteps?: boolean
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/** Growable output buffer with LZ77 back-reference copy support. */
class OutputBuffer {
  private buf: Uint8Array
  private len = 0

  constructor(initialCapacity = 1 << 16) {
    this.buf = new Uint8Array(initialCapacity)
  }

  get length(): number {
    return this.len
  }

  pushByte(byte: number): void {
    this.ensure(1)
    this.buf[this.len++] = byte & 0xff
  }

  pushBytes(src: Uint8Array): void {
    this.ensure(src.length)
    this.buf.set(src, this.len)
    this.len += src.length
  }

  /**
   * Copy `length` bytes from `distance` back, byte by byte — overlapping
   * copies (distance < length) are the LZ77 "run length" trick.
   */
  pushRepeating(distance: number, length: number): void {
    this.ensure(length)
    const start = this.len - distance
    for (let i = 0; i < length; i++) {
      this.buf[this.len + i] = this.buf[start + i]!
    }
    this.len += length
  }

  bytes(): Uint8Array {
    return this.buf.subarray(0, this.len)
  }

  private ensure(extra: number): void {
    if (this.len + extra <= this.buf.length) return
    let capacity = this.buf.length
    while (capacity < this.len + extra) capacity *= 2
    const grown = new Uint8Array(capacity)
    grown.set(this.buf.subarray(0, this.len))
    this.buf = grown
  }
}

function readUInt16LE(b: Uint8Array, offset: number): number {
  return (b[offset]! | (b[offset + 1]! << 8)) >>> 0
}

function readUInt32LE(b: Uint8Array, offset: number): number {
  return (b[offset]! | (b[offset + 1]! << 8) | (b[offset + 2]! << 16) | (b[offset + 3]! << 24)) >>> 0
}

function decodeLatin1(bytes: number[]): string {
  return bytes.map((b) => String.fromCharCode(b)).join('')
}

interface DecodedSymbol {
  symbol: number
  /** Canonical code as binary string, MSB first. */
  codeBinary: string
  bitStart: number
  bitEnd: number
}

/** Error carrying the bit position where decoding failed. */
class DecodeError extends Error {
  constructor(
    message: string,
    public readonly bitPosition: number,
  ) {
    super(message)
    this.name = 'DecodeError'
  }
}

// ---------------------------------------------------------------------------
// The decoder
// ---------------------------------------------------------------------------

export function* decodeGzipSteps(
  bytes: Uint8Array,
  options: DecodeOptions = {},
): Generator<DecodeStep> {
  const fineSteps = options.fineSteps ?? false
  const reader = new BitReader(bytes)
  const out = new OutputBuffer()
  let memberIndex = 0

  while (true) {
    const memberByteStart = reader.bytePosition
    const remainingBytes = bytes.length - memberByteStart

    if (remainingBytes === 0) break

    // Distinguish "another member follows" from trailing garbage. Trailing
    // zero bytes are ignored, matching gzip(1) behaviour.
    if (
      remainingBytes < 2 ||
      bytes[memberByteStart] !== 0x1f ||
      bytes[memberByteStart + 1] !== 0x8b
    ) {
      let allZero = true
      for (let i = memberByteStart; i < bytes.length; i++) {
        if (bytes[i] !== 0) {
          allZero = false
          break
        }
      }
      if (allZero) break
      yield {
        type: 'decode:error',
        category: 'error',
        bitStart: memberByteStart * 8,
        bitEnd: bytes.length * 8,
        stage: 'gzip container',
        message: `trailing data at byte ${memberByteStart} is not a gzip member`,
        description: `Trailing garbage after gzip member (not a member, not zero padding)`,
      }
      break
    }

    yield {
      type: 'gzip:member-start',
      category: 'structure',
      bitStart: memberByteStart * 8,
      bitEnd: memberByteStart * 8,
      memberIndex,
      byteOffset: memberByteStart,
      description: `Member #${memberIndex}: gzip header starts at byte ${memberByteStart}`,
    }

    const memberOutputStart = out.length
    let memberEndReached = false

    try {
      // ---------------------------------------------------------------------
      // gzip header (RFC 1952 section 2.3)
      // ---------------------------------------------------------------------
      const field = (
        fld: GzipHeaderField,
        raw: number[],
        value: number | string | undefined,
        meaning: string,
      ): DecodeStep => ({
        type: 'gzip:header-field',
        category: 'gzipHeader',
        bitStart: (reader.bytePosition - raw.length) * 8,
        bitEnd: reader.bytePosition * 8,
        memberIndex,
        field: fld,
        raw,
        value,
        meaning,
        description: `gzip header: ${meaning}`,
      })

      const magic = reader.readAlignedBytes(2)
      yield field('magic', [...magic], '1f 8b', 'GZIP magic number — identifies the file format')

      const cm = reader.readAlignedBytes(1)[0]!
      yield field('cm', [cm], cm, `CM = ${cm}${cm === 8 ? ' ⇒ compression method is DEFLATE' : ' (reserved — only CM = 8 is defined)'}`)
      if (cm !== 8) {
        throw new DecodeError(`unsupported compression method ${cm} (only 8 = DEFLATE)`, reader.bitPosition)
      }

      const flg = reader.readAlignedBytes(1)[0]!
      const flagList: string[] = []
      if (flg & 0x01) flagList.push('FTEXT')
      if (flg & 0x02) flagList.push('FHCRC')
      if (flg & 0x04) flagList.push('FEXTRA')
      if (flg & 0x08) flagList.push('FNAME')
      if (flg & 0x10) flagList.push('FCOMMENT')
      yield field(
        'flg',
        [flg],
        flg,
        flagList.length > 0
          ? `FLG = ${flg.toString(16).padStart(2, '0')} → optional fields: ${flagList.join(', ')}`
          : `FLG = ${flg.toString(16).padStart(2, '0')} → no optional fields`,
      )
      if (flg & 0xe0) {
        throw new DecodeError(`reserved FLG bits set (0x${flg.toString(16)})`, reader.bitPosition)
      }
      const hasFhcrc = !!(flg & 0x02)
      const hasFextra = !!(flg & 0x04)
      const hasFname = !!(flg & 0x08)
      const hasFcomment = !!(flg & 0x10)

      const mtimeBytes = reader.readAlignedBytes(4)
      const mtime = readUInt32LE(mtimeBytes, 0)
      yield field(
        'mtime',
        [...mtimeBytes],
        mtime,
        mtime === 0
          ? 'MTIME = 0 → no timestamp stored'
          : `MTIME = ${mtime} → ${new Date(mtime * 1000).toISOString()}`,
      )

      const xfl = reader.readAlignedBytes(1)[0]!
      yield field(
        'xfl',
        [xfl],
        xfl,
        xfl === 2 ? 'XFL = 2 → maximum compression' : xfl === 4 ? 'XFL = 4 → fastest compression' : `XFL = ${xfl}`,
      )

      const os = reader.readAlignedBytes(1)[0]!
      const osNames: Record<number, string> = {
        0: 'FAT filesystem (MS-DOS, OS/2, NT)',
        1: 'Amiga',
        2: 'VMS (or OpenVMS)',
        3: 'Unix',
        4: 'VM/CMS',
        5: 'Atari TOS',
        6: 'HPFS filesystem (OS/2, NT)',
        7: 'Macintosh',
        8: 'Z-System',
        9: 'CP/M',
        10: 'TOPS-20',
        11: 'NT filesystem (NT)',
        12: 'QDOS',
        13: 'Acorn RISCOS',
        255: 'unknown',
      }
      yield field('os', [os], os, `OS = ${os}${osNames[os] ? ` → ${osNames[os]}` : ''}`)

      if (hasFextra) {
        const xlenBytes = reader.readAlignedBytes(2)
        const xlen = readUInt16LE(xlenBytes, 0)
        const extra = reader.readAlignedBytes(xlen)
        yield field('fextra', [...xlenBytes, ...extra], xlen, `FEXTRA: XLEN = ${xlen} extra bytes follow`)
      }

      const readNullTerminated = (): number[] => {
        const collected: number[] = []
        while (true) {
          const b = reader.readAlignedBytes(1)[0]!
          if (b === 0) break
          collected.push(b)
        }
        return collected
      }

      if (hasFname) {
        const nameBytes = readNullTerminated()
        const name = decodeLatin1(nameBytes)
        yield field('fname', [...nameBytes, 0], name, `FNAME: original file name "${name}" (NUL-terminated)`)
      }

      if (hasFcomment) {
        const commentBytes = readNullTerminated()
        const comment = decodeLatin1(commentBytes)
        yield field('fcomment', [...commentBytes, 0], comment, `FCOMMENT: "${comment}" (NUL-terminated)`)
      }

      if (hasFhcrc) {
        const headerSlice = bytes.subarray(memberByteStart, reader.currentByteIndex)
        const expected = readUInt16LE(reader.readAlignedBytes(2), 0)
        const actual = crc32(headerSlice) & 0xffff
        yield field(
          'fhcrc',
          [expected & 0xff, (expected >> 8) & 0xff],
          expected,
          `FHCRC: stored 0x${expected.toString(16).padStart(4, '0')}, computed 0x${actual.toString(16).padStart(4, '0')} — ${expected === actual ? 'match ✓' : 'MISMATCH ✗'}`,
        )
      }

      const headerEndByte = reader.currentByteIndex

      // ---------------------------------------------------------------------
      // DEFLATE stream (RFC 1951)
      // ---------------------------------------------------------------------

      /** Decode one Huffman symbol, optionally yielding per-bit fine steps. */
      const decodeSymbol = function* (
        table: HuffmanTable,
        blockIndex: number,
      ): Generator<DecodeStep, DecodedSymbol> {
        const bitStart = reader.bitPosition
        let code = 0
        let first = 0
        let index = 0
        for (let len = 1; len <= table.maxCodeLength; len++) {
          const bit = reader.readBit()
          code |= bit
          if (fineSteps) {
            const codeSoFar = code.toString(2).padStart(len, '0')
            yield {
              type: 'deflate:symbol-bit',
              category: 'symbol',
              fine: true,
              bitStart: reader.bitPosition - 1,
              bitEnd: reader.bitPosition,
              blockIndex,
              bit,
              codeSoFar,
              description: `Huffman walk: read bit ${bit}, code so far "${codeSoFar}"`,
            }
          }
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

      let blockIndex = 0
      let sawFinal = false

      while (!sawFinal) {
        const blockHeaderBitStart = reader.bitPosition
        const final = reader.readBit() === 1
        const blockType = reader.readBits(2) as 0 | 1 | 2 | 3
        yield {
          type: 'deflate:block-start',
          category: 'blockHeader',
          bitStart: blockHeaderBitStart,
          bitEnd: reader.bitPosition,
          memberIndex,
          blockIndex,
          final,
          blockType,
          description: `Block #${blockIndex}: BFINAL=${final ? 1 : 0}, BTYPE=${blockType.toString(2).padStart(2, '0')} (${blockTypeName(blockType)})`,
        }
        if (blockType === 3) {
          throw new DecodeError('invalid block type BTYPE=11', reader.bitPosition)
        }

        const stats = { literals: 0, matches: 0, matchBytes: 0, outputBytes: 0 }
        const blockStartBit = blockHeaderBitStart

        const finishBlock = function* (): Generator<DecodeStep> {
          yield {
            type: 'deflate:block-end',
            category: 'structure',
            bitStart: blockStartBit,
            bitEnd: reader.bitPosition,
            memberIndex,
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
          const len = readUInt16LE(lenBytes, 0)
          const nlen = readUInt16LE(lenBytes, 2)
          const ok = nlen === (~len & 0xffff)
          yield {
            type: 'deflate:stored-header',
            category: 'blockHeader',
            bitStart: afterHeaderBit,
            bitEnd: reader.bitPosition,
            blockIndex,
            len,
            nlen,
            ok,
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
            const countsBitStart = reader.bitPosition
            const hlit = reader.readBits(5) + 257
            const hdist = reader.readBits(5) + 1
            const hclen = reader.readBits(4) + 4
            yield {
              type: 'deflate:dynamic:counts',
              category: 'blockHeader',
              bitStart: countsBitStart,
              bitEnd: reader.bitPosition,
              blockIndex,
              hlit,
              hdist,
              hclen,
              description: `Dynamic block: HLIT=${hlit} literal/length codes, HDIST=${hdist} distance codes, HCLEN=${hclen} code-length codes`,
            }

            const clStart = reader.bitPosition
            const permuted: number[] = []
            for (let i = 0; i < hclen; i++) permuted.push(reader.readBits(3))
            const lengthsBySymbol: number[] = new Array(19).fill(0)
            for (let i = 0; i < hclen; i++) {
              lengthsBySymbol[CODE_LENGTH_ALPHABET_ORDER[i]!] = permuted[i]!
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
              description: `Read ${hclen} 3-bit code lengths for the 19-symbol code-length alphabet (in the permuted order 16,17,18,0,8,7,9,6,10,5,11,4,12,3,13,2,14,1,15)`,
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
              const decoded = yield* decodeSymbol(clTable, blockIndex)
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
            const lit = yield* decodeSymbol(litTable, blockIndex)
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
              const lengthExtraRaw = lengthExtraCount > 0 ? reader.readBits(lengthExtraCount) : 0
              const length = LENGTH_BASE[lenIdx]! + lengthExtraRaw

              const dist = yield* decodeSymbol(distTable, blockIndex)
              if (dist.symbol >= DIST_BASE.length) {
                throw new DecodeError(`invalid distance symbol ${dist.symbol}`, reader.bitPosition)
              }
              const distExtraCount = DIST_EXTRA[dist.symbol]!
              const distExtraRaw = distExtraCount > 0 ? reader.readBits(distExtraCount) : 0
              const distance = DIST_BASE[dist.symbol]! + distExtraRaw

              if (distance > out.length - memberOutputStart) {
                throw new DecodeError(
                  `distance ${distance} reaches before the start of this member's output (only ${out.length - memberOutputStart} bytes available)`,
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
                description: `Match: copy ${length} bytes from ${distance} back (len sym ${lit.symbol}+${lengthExtraCount} extra bits, dist sym ${dist.symbol}+${distExtraCount} extra bits)`,
              }
            }
          }

          yield* finishBlock()
        }

        sawFinal = final
        blockIndex++
      }

      // ---------------------------------------------------------------------
      // gzip trailer (RFC 1952 section 2.2)
      // ---------------------------------------------------------------------
      reader.alignToByte()
      const trailerStart = reader.currentByteIndex
      const trailerBytes = reader.readAlignedBytes(8)
      const crcExpected = readUInt32LE(trailerBytes, 0)
      const isizeExpected = readUInt32LE(trailerBytes, 4)
      const memberOutput = out.bytes().subarray(memberOutputStart)
      const crcActual = crc32(memberOutput)
      const isizeActual = memberOutput.length % 4294967296
      const crcOk = crcActual === crcExpected
      const isizeOk = isizeActual === isizeExpected
      yield {
        type: 'gzip:trailer',
        category: 'gzipTrailer',
        bitStart: trailerStart * 8,
        bitEnd: (trailerStart + 8) * 8,
        memberIndex,
        crcExpected,
        crcActual,
        crcOk,
        isizeExpected,
        isizeActual,
        isizeOk,
        description: `Trailer: CRC-32 ${crcOk ? 'matches' : 'MISMATCHES'} (stored ${crcExpected.toString(16).padStart(8, '0')}, computed ${crcActual.toString(16).padStart(8, '0')}); ISIZE ${isizeOk ? 'matches' : 'MISMATCHES'} (stored ${isizeExpected}, actual ${isizeActual})`,
      }

      yield {
        type: 'gzip:member-end',
        category: 'structure',
        bitStart: memberByteStart * 8,
        bitEnd: (trailerStart + 8) * 8,
        memberIndex,
        outputStart: memberOutputStart,
        outputEnd: out.length,
        description: `Member #${memberIndex} complete: bytes ${memberByteStart}..${trailerStart + 8}, output ${memberOutputStart}..${out.length}${headerEndByte === memberByteStart ? '' : ''}`,
      }
      memberEndReached = true
    } catch (error) {
      const bitPos =
        error instanceof DecodeError || error instanceof Error && 'bitPosition' in error
          ? (error as { bitPosition: number }).bitPosition
          : reader.bitPosition
      const message = error instanceof Error ? error.message : String(error)
      yield {
        type: 'decode:error',
        category: 'error',
        bitStart: bitPos,
        bitEnd: reader.bitPosition,
        stage: 'member decode',
        message,
        description: `Decode error${memberEndReached ? '' : ''} in member #${memberIndex}: ${message}`,
      }
      return
    }

    memberIndex++
  }
}
