/**
 * The .xz container: stream header → blocks → index → stream footer, with
 * optional stream padding and multiple concatenated streams.
 *
 * Compressed data is LZMA2 (the only supported filter for now — BCJ and
 * delta filters are documented as TODO). Each block verifies its check
 * (CRC32 / CRC64 / SHA-256, per the stream flags) and the index records
 * are verified against the real block sizes.
 */
import type { DecodeStep } from '../steps'
import { OutputBuffer } from '../output-buffer'
import { crc32 } from '../crc32'
import { crc64 } from '../crc64'
import { sha256, toHex } from '../sha256'
import { decodeLzma2Stream, lzma2DictSize } from '../lzma/lzma2'
import {
  bcjArm64Decode,
  bcjArmDecode,
  bcjArmThumbDecode,
  bcjPowerPcDecode,
  bcjRiscvDecode,
  bcjSparcDecode,
  bcjX86Decode,
  deltaDecode,
  newBcjX86State,
  newDeltaState,
  type BranchConversion,
} from '../byte-filters/filters'

export const XZ_HEADER_MAGIC = [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00] as const
export const XZ_FOOTER_MAGIC = [0x59, 0x5a] as const
export const LZMA2_FILTER_ID = 0x21

export type XzCheckType = 'none' | 'crc32' | 'crc64' | 'sha256'

/** Conversion filter IDs → names (xz spec 5.3). IA-64 (0x06) is out of scope. */
const FILTER_NAMES: Record<number, string> = {
  0x03: 'delta',
  0x04: 'x86',
  0x05: 'powerpc',
  0x07: 'arm',
  0x08: 'armthumb',
  0x09: 'sparc',
  0x0a: 'arm64',
  0x0b: 'riscv',
}

export const CHECK_SIZES: Record<XzCheckType, number> = {
  none: 0,
  crc32: 4,
  crc64: 8,
  sha256: 32,
}

export interface XzDecodeResult {
  streams: number
  blocks: number
}

/** Variable-length integer (xz spec §1.2): 7 bits per byte, MSB = more. */
function readVarint(bytes: Uint8Array, cursor: { pos: number }, end: number): number {
  let value = 0
  let shift = 0
  let size = 0
  while (cursor.pos < end) {
    const byte = bytes[cursor.pos++]!
    value |= (byte & 0x7f) << shift
    shift += 7
    size++
    if ((byte & 0x80) === 0) return value
    if (size === 9) break
  }
  throw new Error('truncated or overlong variable-length integer')
}

function readLE32(bytes: Uint8Array, offset: number): number {
  return (bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16) | (bytes[offset + 3]! << 24)) >>> 0
}

/** Decode a whole .xz file, yielding one step per container field and every
 *  LZMA decision inside the blocks. */
export function* decodeXzSteps(bytes: Uint8Array): Generator<DecodeStep, XzDecodeResult> {
  const out = new OutputBuffer()
  const cursor = { pos: 0 }
  let streamCount = 0
  let blockCount = 0
  let streamIndex = -1
  let blockIndex = -1
  let checkType: XzCheckType = 'crc32'

  const field = function* (
    name: string,
    from: number,
    to: number,
    value: number | string | undefined,
    meaning: string,
  ): Generator<DecodeStep> {
    yield {
      type: 'xz:field',
      category: 'xzContainer',
      streamIndex: Math.max(streamIndex, 0),
      blockIndex,
      field: name,
      raw: [...bytes.subarray(from, to)],
      value,
      meaning,
      description: `${name}: ${meaning}`,
      bitStart: from * 8,
      bitEnd: to * 8,
    }
  }

  // ---- streams ----
  while (cursor.pos < bytes.length) {
    // Stream padding between/after streams.
    if (bytes[cursor.pos] === 0x00) {
      const padStart = cursor.pos
      while (cursor.pos < bytes.length && bytes[cursor.pos] === 0x00) cursor.pos++
      if ((cursor.pos - padStart) % 4 !== 0) {
        throw new Error(`stream padding of ${cursor.pos - padStart} bytes is not a multiple of four`)
      }
      if (cursor.pos < bytes.length) {
        yield* field('stream-padding', padStart, cursor.pos, cursor.pos - padStart, `${cursor.pos - padStart} null bytes between streams`)
      }
      continue
    }

    streamIndex++
    const streamStart = cursor.pos
    yield {
      type: 'xz:stream-start',
      category: 'xzContainer',
      streamIndex,
      byteOffset: streamStart,
      bitStart: streamStart * 8,
      bitEnd: streamStart * 8,
      description: `Stream #${streamIndex} begins`,
    }

    // ---- stream header ----
    if (cursor.pos + 12 > bytes.length) throw new Error('truncated stream header')
    for (let i = 0; i < 6; i++) {
      if (bytes[cursor.pos + i] !== XZ_HEADER_MAGIC[i]) throw new Error('stream header magic mismatch')
    }
    yield* field('header-magic', cursor.pos, cursor.pos + 6, 'FD 37 7A 58 5A 00', 'the xz header magic bytes')
    cursor.pos += 6
    const flagsStart = cursor.pos
    const flagByte0 = bytes[cursor.pos]!
    const checkId = bytes[cursor.pos + 1]!
    if (flagByte0 !== 0 || (checkId & 0xf0) !== 0) {
      throw new Error('reserved stream flag bits set (unsupported future version?)')
    }
    checkType =
      checkId === 0x00
        ? 'none'
        : checkId === 0x01
          ? 'crc32'
          : checkId === 0x04
            ? 'crc64'
            : checkId === 0x0a
              ? 'sha256'
              : null!
    if (checkType === null) {
      throw new Error(`unsupported check type 0x${checkId.toString(16)} (supported: none, CRC32, CRC64, SHA-256)`)
    }
    yield* field('stream-flags', flagsStart, flagsStart + 2, checkType, `check type: ${checkType}`)
    cursor.pos += 2
    const headerCrc = readLE32(bytes, cursor.pos)
    const actualHeaderCrc = crc32(bytes.subarray(flagsStart, flagsStart + 2))
    if (headerCrc !== actualHeaderCrc) throw new Error(`stream header CRC32 mismatch (stored ${headerCrc.toString(16)}, computed ${actualHeaderCrc.toString(16)})`)
    yield* field('header-crc32', cursor.pos, cursor.pos + 4, headerCrc, `CRC-32 of the stream flags ${headerCrc === actualHeaderCrc ? '✓' : '✗'}`)
    cursor.pos += 4

    // ---- blocks ----
    let streamBlockCount = 0
    const streamBlocks: { blockIndex: number; unpaddedSize: number; outputStart: number; outputEnd: number }[] = []
    while (cursor.pos < bytes.length && bytes[cursor.pos] !== 0x00) {
      blockIndex++
      const blockStart = cursor.pos
      const blockOutputStart = out.length

      // Block header.
      if (cursor.pos >= bytes.length) throw new Error('truncated block header size')
      const headerSizeByte = bytes[cursor.pos]!
      const headerSize = (headerSizeByte + 1) * 4
      yield {
        type: 'xz:block-start',
        category: 'xzContainer',
        streamIndex,
        blockIndex,
        byteOffset: blockStart,
        headerSize,
        bitStart: blockStart * 8,
        bitEnd: blockStart * 8,
        description: `Block #${blockIndex} begins (stream ${streamIndex}, block ${streamBlockCount})`,
      }
      yield* field('block-header-size', cursor.pos, cursor.pos + 1, headerSize, `${headerSize} bytes (real size = (encoded + 1) × 4)`)
      cursor.pos++
      if (cursor.pos + headerSize - 1 > bytes.length) throw new Error('truncated block header')
      const headerEnd = blockStart + headerSize

      if (cursor.pos >= headerEnd - 4) throw new Error('block header too small')
      const blockFlags = bytes[cursor.pos]!
      const filterCount = (blockFlags & 0x03) + 1
      if ((blockFlags & 0x3c) !== 0) throw new Error('reserved block flag bits set')
      const hasCompressedSize = (blockFlags & 0x40) !== 0
      const hasUncompressedSize = (blockFlags & 0x80) !== 0
      yield* field(
        'block-flags',
        cursor.pos,
        cursor.pos + 1,
        filterCount,
        `${filterCount} filter${filterCount > 1 ? 's' : ''}${hasCompressedSize ? ', compressed size present' : ''}${hasUncompressedSize ? ', uncompressed size present' : ''}`,
      )
      cursor.pos++

      let compressedSize: number | null = null
      if (hasCompressedSize) {
        const from = cursor.pos
        compressedSize = readVarint(bytes, cursor, headerEnd)
        yield* field('block-compressed-size', from, cursor.pos, compressedSize, `${compressedSize.toLocaleString()} bytes of compressed data`)
      }
      let uncompressedSize: number | null = null
      if (hasUncompressedSize) {
        const from = cursor.pos
        uncompressedSize = readVarint(bytes, cursor, headerEnd)
        yield* field('block-uncompressed-size', from, cursor.pos, uncompressedSize, `${uncompressedSize.toLocaleString()} bytes when decompressed`)
      }

      // Filter flags (xz spec 4.2): a chain of at most 4 filters, the
      // last of which must be LZMA2. Conversion filters (delta, BCJ)
      // are recorded and applied after the LZMA2 decode, in REVERSE
      // chain order.
      let dictSize = 1 << 16
      const conversionFilters: { id: number; name: string; props: number[] }[] = []
      for (let f = 0; f < filterCount; f++) {
        const idFrom = cursor.pos
        const filterId = readVarint(bytes, cursor, headerEnd)
        const propsSize = readVarint(bytes, cursor, headerEnd)
        if (cursor.pos + propsSize > headerEnd) throw new Error('filter properties overrun the block header')
        const props = [...bytes.subarray(cursor.pos, cursor.pos + propsSize)]
        cursor.pos += propsSize
        const isLast = f === filterCount - 1
        if (isLast !== (filterId === LZMA2_FILTER_ID)) {
          throw new Error(filterId === LZMA2_FILTER_ID
            ? 'LZMA2 must be the last filter in the chain'
            : `the last filter must be LZMA2 (0x21), got 0x${filterId.toString(16)}`)
        }
        if (filterId === LZMA2_FILTER_ID) {
          if (propsSize !== 1) throw new Error(`LZMA2 filter needs exactly 1 property byte, got ${propsSize}`)
          dictSize = lzma2DictSize(props[0]!)
          yield* field('filter-flags', idFrom, cursor.pos, 'LZMA2', `filter 0x21 (LZMA2), dictionary ${dictSize.toLocaleString()} bytes`)
          continue
        }
        const name = FILTER_NAMES[filterId]
        if (!name) {
          throw new Error(
            `unsupported filter ID 0x${filterId.toString(16)}${filterId === 0x06 ? ' (IA-64 BCJ — out of scope)' : ''}`,
          )
        }
        const expectedProps = filterId === 0x03 ? 1 : 0
        if (propsSize !== expectedProps) {
          throw new Error(`filter ${name} (0x${filterId.toString(16)}) needs ${expectedProps} property bytes, got ${propsSize}`)
        }
        conversionFilters.push({ id: filterId, name, props })
        yield* field(
          'filter-flags',
          idFrom,
          cursor.pos,
          name,
          filterId === 0x03
            ? `filter 0x03 (delta), distance ${(props[0]! + 1).toLocaleString()} bytes`
            : `filter 0x${filterId.toString(16)} (${name} BCJ)`,
        )
      }

      // Header padding + CRC32.
      if (cursor.pos > headerEnd - 4) throw new Error('block header overflow')
      const paddingEnd = headerEnd - 4
      for (let i = cursor.pos; i < paddingEnd; i++) {
        if (bytes[i] !== 0x00) throw new Error('non-null byte in block header padding')
      }
      if (paddingEnd > cursor.pos) {
        yield* field('header-padding', cursor.pos, paddingEnd, paddingEnd - cursor.pos, 'null bytes aligning the header')
      }
      cursor.pos = paddingEnd
      const headerCrcStored = readLE32(bytes, cursor.pos)
      const headerCrcActual = crc32(bytes.subarray(blockStart, headerEnd - 4))
      if (headerCrcStored !== headerCrcActual) throw new Error(`block header CRC32 mismatch (stored ${headerCrcStored.toString(16)}, computed ${headerCrcActual.toString(16)})`)
      yield* field('header-crc32', cursor.pos, cursor.pos + 4, headerCrcStored, `CRC-32 of the block header ${headerCrcStored === headerCrcActual ? '✓' : '✗'}`)
      cursor.pos = headerEnd

      // Compressed data: the LZMA2 stream (self-terminating).
      const lzma2End = yield* decodeLzma2Stream(bytes, cursor.pos, bytes.length, out)
      if (compressedSize !== null && lzma2End - cursor.pos !== compressedSize) {
        throw new Error(`block compressed size mismatch: header promised ${compressedSize}, LZMA2 stream used ${lzma2End - cursor.pos}`)
      }
      const blockCompressedEnd = lzma2End
      const blockDataStart = headerEnd

      // ---- conversion filters (reverse chain order, xz spec 5.3) ----
      // Applied in place over the block's LZMA2 output; the check below
      // is computed over the POST-filter bytes (as liblzma does).
      let blockOutputEnd = out.length
      for (let c = conversionFilters.length - 1; c >= 0; c--) {
        const filter = conversionFilters[c]!
        const range = out.mutableRange(blockOutputStart, blockOutputEnd)
        let conversions = 0

        if (filter.id === 0x03) {
          // Delta: chunked steps (each ~4 KiB) carrying the transformed
          // bytes — the step-log replay overwrites the pre-filter data.
          const dist = filter.props[0]! + 1
          const state = newDeltaState(dist)
          const CHUNK = 4096
          let chunkIndex = 0
          let at = 0
          while (at < range.length) {
            const size = Math.min(CHUNK, range.length - at)
            deltaDecode(range, at, size, dist, state)
            yield {
              type: 'xz:filter-delta',
              category: 'structure',
              streamIndex,
              blockIndex,
              dist,
              chunkIndex,
              outputStart: blockOutputStart + at,
              bytes: Uint8Array.from(range.subarray(at, at + size)),
              bitStart: blockDataStart * 8,
              bitEnd: blockCompressedEnd * 8,
              description: `Delta filter (distance ${dist}): chunk ${chunkIndex} — ${size.toLocaleString()} B, each byte + the byte ${dist} back`,
            }
            chunkIndex++
            at += size
          }
          conversions = chunkIndex
        } else {
          // BCJ: one step per converted branch.
          const list: BranchConversion[] = []
          let filtered = 0
          if (filter.id === 0x04) {
            filtered = bcjX86Decode(range, 0, newBcjX86State(), list)
          } else if (filter.id === 0x05) {
            filtered = bcjPowerPcDecode(range, 0, list)
          } else if (filter.id === 0x07) {
            filtered = bcjArmDecode(range, 0, list)
          } else if (filter.id === 0x08) {
            filtered = bcjArmThumbDecode(range, 0, list)
          } else if (filter.id === 0x09) {
            filtered = bcjSparcDecode(range, 0, list)
          } else if (filter.id === 0x0a) {
            filtered = bcjArm64Decode(range, 0, list)
          } else if (filter.id === 0x0b) {
            filtered = bcjRiscvDecode(range, 0, list)
          }
          void filtered
          for (const conv of list) {
            yield {
              type: 'xz:filter-branch',
              category: 'structure',
              streamIndex,
              blockIndex,
              filterId: filter.id,
              filterName: filter.name,
              offset: conv.offset,
              before: conv.before | 0,
              after: conv.after | 0,
              outputStart: blockOutputStart + conv.offset + conv.writeAt,
              bytes: conv.written,
              bitStart: blockDataStart * 8,
              bitEnd: blockCompressedEnd * 8,
              description: `${filter.name} BCJ: branch at +${conv.offset} — relative target 0x${(conv.before >>> 0).toString(16)} → absolute 0x${(conv.after >>> 0).toString(16)}`,
            }
          }
          conversions = list.length
        }

        yield {
          type: 'xz:filter',
          category: 'xzContainer',
          streamIndex,
          blockIndex,
          filterId: filter.id,
          filterName: filter.name,
          props: filter.props,
          chainPosition: conversionFilters.length - 1 - c,
          transformed: blockOutputEnd - blockOutputStart,
          conversions,
          bitStart: blockDataStart * 8,
          bitEnd: blockCompressedEnd * 8,
          description:
            filter.id === 0x03
              ? `Delta filter (distance ${filter.props[0]! + 1}) applied over ${(blockOutputEnd - blockOutputStart).toLocaleString()} B in ${conversions} chunk${conversions === 1 ? '' : 's'}`
              : `${filter.name} BCJ filter applied over ${(blockOutputEnd - blockOutputStart).toLocaleString()} B — ${conversions} branch${conversions === 1 ? '' : 'es'} converted`,
        }
      }
      blockOutputEnd = out.length
      if (uncompressedSize !== null && blockOutputEnd - blockOutputStart !== uncompressedSize) {
        throw new Error(`block uncompressed size mismatch: header promised ${uncompressedSize}, got ${blockOutputEnd - blockOutputStart}`)
      }

      // Block padding to a multiple of four (of header + data + check).
      const checkSize = CHECK_SIZES[checkType]
      const unpaddedSize = headerSize + (blockCompressedEnd - cursor.pos) + checkSize
      const padSize = (-unpaddedSize) & 3
      if (cursor.pos !== blockCompressedEnd) cursor.pos = blockCompressedEnd
      for (let i = 0; i < padSize; i++) {
        if (bytes[cursor.pos + i] !== 0x00) throw new Error('non-null byte in block padding')
      }
      if (padSize > 0) {
        yield* field('block-padding', cursor.pos, cursor.pos + padSize, padSize, `${padSize} null bytes aligning the block`)
      }
      cursor.pos += padSize

      // Check over the block's uncompressed output.
      const blockOutput = out.bytes().subarray(blockOutputStart, blockOutputEnd)
      if (checkType !== 'none') {
        const checkFrom = cursor.pos
        const stored =
          checkType === 'crc32'
            ? readLE32(bytes, cursor.pos)
            : checkType === 'crc64'
              ? Number(readLE64(bytes, cursor.pos))
              : toHex(bytes.subarray(cursor.pos, cursor.pos + 32))
        const actual =
          checkType === 'crc32'
            ? crc32(blockOutput)
            : checkType === 'crc64'
              ? Number(crc64(blockOutput))
              : toHex(sha256(blockOutput))
        cursor.pos += checkSize
        const ok = stored === actual
        yield {
          type: 'xz:check',
          category: 'xzContainer',
          streamIndex,
          blockIndex,
          checkType,
          expected: stored,
          actual,
          ok,
          bitStart: checkFrom * 8,
          bitEnd: cursor.pos * 8,
          description: `Check (${checkType}) of block #${blockIndex}: ${ok ? 'matches ✓' : `MISMATCHES (stored ${typeof stored === 'number' ? stored.toString(16) : stored}, computed ${typeof actual === 'number' ? actual.toString(16) : actual})`}`,
        }
        if (!ok) throw new Error(`block #${blockIndex} ${checkType} check failed`)
      }

    const blockSummary = { blockIndex, unpaddedSize, outputStart: blockOutputStart, outputEnd: blockOutputEnd }
    streamBlocks.push(blockSummary)
    blockCount++
      yield {
        type: 'xz:block-end',
        category: 'xzContainer',
        streamIndex,
        blockIndex,
        unpaddedSize,
        outputStart: blockOutputStart,
        outputEnd: blockOutputEnd,
        bitStart: blockStart * 8,
        bitEnd: cursor.pos * 8,
        description: `Block #${blockIndex} complete: ${blockOutputEnd - blockOutputStart} bytes, unpadded size ${unpaddedSize}`,
      }
      streamBlockCount++
    }

    // ---- index ----
    if (cursor.pos >= bytes.length) throw new Error('missing index')
    const indexStart = cursor.pos
    if (bytes[cursor.pos] !== 0x00) throw new Error('index indicator missing')
    yield* field('index-indicator', cursor.pos, cursor.pos + 1, 0x00, 'the index indicator (0x00 — cannot be a block header size)')
    cursor.pos++
    const recordCountFrom = cursor.pos
    const recordCount = readVarint(bytes, cursor, bytes.length)
    if (recordCount !== streamBlockCount) {
      throw new Error(`index has ${recordCount} records but the stream has ${streamBlockCount} blocks`)
    }
    yield* field('index-record-count', recordCountFrom, cursor.pos, recordCount, `${recordCount} block${recordCount === 1 ? '' : 's'} in this stream`)
    for (let r = 0; r < recordCount; r++) {
      const from = cursor.pos
      const unpadded = readVarint(bytes, cursor, bytes.length)
      const uncompressed = readVarint(bytes, cursor, bytes.length)
      const real = streamBlocks[r]
      if (!real || unpadded !== real.unpaddedSize || uncompressed !== real.outputEnd - real.outputStart) {
        throw new Error(`index record ${r} does not match block #${real?.blockIndex ?? r}`)
      }
      yield* field(
        'index-record',
        from,
        cursor.pos,
        `${unpadded}/${uncompressed}`,
        `block ${r}: unpadded size ${unpadded}, uncompressed ${uncompressed} ✓`,
      )
    }
    // Index padding + CRC32.
    const indexBodyEnd = cursor.pos
    while ((cursor.pos - indexStart) % 4 !== 0) {
      if (bytes[cursor.pos] !== 0x00) throw new Error('non-null byte in index padding')
      cursor.pos++
    }
    if (cursor.pos > indexBodyEnd) {
      yield* field('index-padding', indexBodyEnd, cursor.pos, cursor.pos - indexBodyEnd, 'null bytes aligning the index')
    }
    const indexCrcStored = readLE32(bytes, cursor.pos)
    const indexCrcActual = crc32(bytes.subarray(indexStart, cursor.pos))
    if (indexCrcStored !== indexCrcActual) throw new Error('index CRC32 mismatch')
    yield* field('index-crc32', cursor.pos, cursor.pos + 4, indexCrcStored, `CRC-32 of the index ${indexCrcStored === indexCrcActual ? '✓' : '✗'}`)
    cursor.pos += 4
    const indexEnd = cursor.pos

    // ---- stream footer ----
    if (cursor.pos + 12 > bytes.length) throw new Error('truncated stream footer')
    const footerStart = cursor.pos
    const footerCrcStored = readLE32(bytes, cursor.pos)
    const footerCrcActual = crc32(bytes.subarray(cursor.pos + 4, cursor.pos + 10))
    if (footerCrcStored !== footerCrcActual) throw new Error('stream footer CRC32 mismatch')
    yield* field('footer-crc32', cursor.pos, cursor.pos + 4, footerCrcStored, `CRC-32 of the backward size + flags ${footerCrcStored === footerCrcActual ? '✓' : '✗'}`)
    cursor.pos += 4
    const backwardStored = readLE32(bytes, cursor.pos)
    const backwardReal = backwardStored + 1
    if (backwardReal * 4 !== indexEnd - indexStart) {
      throw new Error(`backward size mismatch: footer says the index is ${backwardReal * 4} bytes, real index is ${indexEnd - indexStart}`)
    }
    yield* field('footer-backward-size', cursor.pos, cursor.pos + 4, backwardReal * 4, `index size in bytes (stored + 1) × 4 ✓`)
    cursor.pos += 4
    if (bytes[cursor.pos] !== flagByte0 || bytes[cursor.pos + 1] !== checkId) {
      throw new Error('stream flags in the footer differ from the header')
    }
    yield* field('footer-flags', cursor.pos, cursor.pos + 2, checkType, 'stream flags (must match the header) ✓')
    cursor.pos += 2
    if (bytes[cursor.pos] !== XZ_FOOTER_MAGIC[0] || bytes[cursor.pos + 1] !== XZ_FOOTER_MAGIC[1]) {
      throw new Error('footer magic bytes mismatch (file truncated?)')
    }
    yield* field('footer-magic', cursor.pos, cursor.pos + 2, 'YZ', 'the xz footer magic bytes')
    cursor.pos += 2
    void footerStart

    streamCount++
    yield {
      type: 'xz:stream-end',
      category: 'xzContainer',
      streamIndex,
      byteEnd: cursor.pos,
      outputEnd: out.length,
      bitStart: streamStart * 8,
      bitEnd: cursor.pos * 8,
      description: `Stream #${streamIndex} complete (${streamBlockCount} blocks)`,
    }
  }

  return { streams: streamCount, blocks: blockCount }
}

function readLE64(bytes: Uint8Array, offset: number): bigint {
  let value = 0n
  for (let i = 7; i >= 0; i--) {
    value = (value << 8n) | BigInt(bytes[offset + i]!)
  }
  return value
}
