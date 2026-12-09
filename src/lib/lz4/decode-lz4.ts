/**
 * The LZ4 decoder (frame format v1.6 + block format): frames of
 * 64 KB–8 MB blocks, each block a sequence of token-driven
 * literal-run + 16-bit-offset match commands with 255-terminated
 * length extensions. Matches may overlap the write position (offset <
 * length repeats the pattern); dependent blocks (-BD) reference
 * earlier blocks' output.
 *
 * Everything is byte-aligned — no bit reader. Skippable frames are
 * skipped as steps; the legacy magic and dictionary-ID frames are
 * rejected with clear errors.
 */
import type { DecodeStep } from '../steps'
import { xxhash32 } from '../xxhash32'

export const LZ4_MAGIC = [0x04, 0x22, 0x4d, 0x18] as const
export const LZ4_SKIPPABLE_MIN = 0x184d2a50
export const LZ4_SKIPPABLE_MAX = 0x184d2a5f
export const LZ4_LEGACY_MAGIC = 0x184c2102

export interface Lz4BlockInfo {
  index: number
  /** Byte offset of the 4-byte block header. */
  headerOffset: number
  byteStart: number
  byteEnd: number
  /** Compressed size (the payload bytes; excludes the checksum). */
  compressedSize: number
  stored: boolean
  checksum?: { expected: number; actual: number; ok: boolean }
}

export interface Lz4FrameInfo {
  index: number
  byteStart: number
  byteEnd: number
  blockIndependence: boolean
  blockMaxSize: number
  contentSize?: bigint
  contentChecksum?: { expected: number; actual: number; ok: boolean }
  headerChecksumOk: boolean
  blocks: Lz4BlockInfo[]
}

export interface Lz4DecodeResult {
  frames: Lz4FrameInfo[]
  output: Uint8Array
  /** Byte ranges of skippable frames that were skipped. */
  skipped: { byteStart: number; byteEnd: number }[]
}

const BLOCK_MAX_SIZES = [0, 0, 0, 0, 64 * 1024, 256 * 1024, 1024 * 1024, 4 * 1024 * 1024]

function readLE32(bytes: Uint8Array, at: number): number {
  return (bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24)) >>> 0
}

/** Decode a whole .lz4 file, one step per frame field / block / sequence. */
export function* decodeLz4Steps(bytes: Uint8Array): Generator<DecodeStep, Lz4DecodeResult> {
  const out: number[] = []
  const frames: Lz4FrameInfo[] = []
  const skipped: { byteStart: number; byteEnd: number }[] = []
  let at = 0
  const bit = (byte: number) => byte * 8

  while (at < bytes.length) {
    if (at + 4 > bytes.length) throw new Error(`truncated magic at byte ${at}`)
    const magic = readLE32(bytes, at)

    if (magic >= LZ4_SKIPPABLE_MIN && magic <= LZ4_SKIPPABLE_MAX) {
      // Skippable frame: 4-byte size, then that many bytes.
      if (at + 8 > bytes.length) throw new Error(`truncated skippable frame header at byte ${at}`)
      const size = readLE32(bytes, at + 4)
      const end = at + 8 + size
      if (end > bytes.length) throw new Error(`truncated skippable frame at byte ${at}`)
      yield {
        type: 'lz4:skippable',
        category: 'lz4Container',
        bitStart: bit(at),
        bitEnd: bit(end),
        frameIndex: frames.length,
        size,
        description: `Skippable frame (magic 0x${magic.toString(16)}): ${size} B of user metadata, skipped`,
      }
      skipped.push({ byteStart: at, byteEnd: end })
      at = end
      continue
    }

    if (magic === LZ4_LEGACY_MAGIC) {
      throw new Error('legacy LZ4 frame format (magic 0x184C2102) is not supported')
    }

    if (magic !== 0x184d2204) {
      throw new Error(`not an LZ4 frame (magic 0x${magic.toString(16)} at byte ${at})`)
    }

    const frameIndex = frames.length
    const frameStart = at
    yield {
      type: 'lz4:magic',
      category: 'lz4Container',
      bitStart: bit(at),
      bitEnd: bit(at + 4),
      frameIndex,
      description: `Magic 0422 4D18 — LZ4 frame ${frameIndex}`,
    }
    at += 4

    // ---- frame descriptor ----
    const descriptorStart = at
    if (at + 3 > bytes.length) throw new Error('truncated frame descriptor')
    const flg = bytes[at]!
    const version = (flg >> 6) & 0x03
    if (version !== 1) throw new Error(`unsupported LZ4 frame version ${version} (only 01)`)
    const blockIndependence = ((flg >> 5) & 1) === 1
    const blockChecksumFlag = ((flg >> 4) & 1) === 1
    const contentSizeFlag = ((flg >> 3) & 1) === 1
    const contentChecksumFlag = ((flg >> 2) & 1) === 1
    const dictIdFlag = (flg & 1) === 1
    yield {
      type: 'lz4:descriptor',
      category: 'lz4Container',
      bitStart: bit(at),
      bitEnd: bit(at + 1),
      frameIndex,
      field: 'flg',
      raw: [flg],
      value: flg,
      meaning: `version 01 · ${blockIndependence ? 'independent blocks' : 'dependent blocks (matches cross block borders)'}${blockChecksumFlag ? ' · block checksums' : ''}${contentSizeFlag ? ' · content size present' : ''}${contentChecksumFlag ? ' · content checksum' : ''}${dictIdFlag ? ' · dictionary ID' : ''}`,
      description: `FLG = 0x${flg.toString(16).padStart(2, '0')}: ${blockIndependence ? 'block-independent' : 'block-dependent'}${blockChecksumFlag ? ', block checksums on' : ''}${contentSizeFlag ? ', content size present' : ''}${contentChecksumFlag ? ', content checksum on' : ''}${dictIdFlag ? ', dictionary ID present' : ''}`,
    }
    at++

    const bd = bytes[at]!
    const sizeCode = (bd >> 4) & 0x07
    if (sizeCode < 4) throw new Error(`invalid block max size code ${sizeCode} (4-7)`)
    const blockMaxSize = BLOCK_MAX_SIZES[sizeCode]!
    yield {
      type: 'lz4:descriptor',
      category: 'lz4Container',
      bitStart: bit(at),
      bitEnd: bit(at + 1),
      frameIndex,
      field: 'bd',
      raw: [bd],
      value: bd,
      meaning: `block max size ${blockMaxSize.toLocaleString()} B`,
      description: `BD = 0x${bd.toString(16).padStart(2, '0')}: block max size ${(blockMaxSize / 1024).toFixed(0)} KB`,
    }
    at++

    let contentSize: bigint | undefined
    if (contentSizeFlag) {
      if (at + 8 > bytes.length) throw new Error('truncated content size')
      let v = 0n
      for (let i = 7; i >= 0; i--) v = (v << 8n) | BigInt(bytes[at + i]!)
      contentSize = v
      yield {
        type: 'lz4:descriptor',
        category: 'lz4Container',
        bitStart: bit(at),
        bitEnd: bit(at + 8),
        frameIndex,
        field: 'content-size',
        raw: [...bytes.subarray(at, at + 8)],
        value: Number(v),
        meaning: `${v.toLocaleString()} B of content promised`,
        description: `Content size: ${v.toLocaleString()} B`,
      }
      at += 8
    }

    if (dictIdFlag) {
      throw new Error('LZ4 frames with a dictionary ID are not supported')
    }

    // Header checksum: (xxh32(descriptor up to HC) >> 8) & 0xff.
    if (at + 1 > bytes.length) throw new Error('truncated header checksum')
    const hc = bytes[at]!
    const expectedHc = (xxhash32(bytes.subarray(descriptorStart, at)) >>> 8) & 0xff
    const headerChecksumOk = hc === expectedHc
    yield {
      type: 'lz4:descriptor',
      category: 'lz4Container',
      bitStart: bit(at),
      bitEnd: bit(at + 1),
      frameIndex,
      field: 'hc',
      raw: [hc],
      value: hc,
      meaning: headerChecksumOk
        ? `valid (${hc.toString(16).padStart(2, '0')} = xxh32 of the descriptor, byte 1)`
        : `INVALID (stored ${hc.toString(16).padStart(2, '0')}, computed ${expectedHc.toString(16).padStart(2, '0')})`,
      description: `HC (header checksum): ${headerChecksumOk ? '✓' : '✗ MISMATCH'}`,
    }
    at++
    if (!headerChecksumOk) throw new Error('frame header checksum mismatch')

    // ---- blocks ----
    const blocks: Lz4BlockInfo[] = []
    const frameOutputStart = out.length
    let blockIndex = 0
    for (;;) {
      if (at + 4 > bytes.length) throw new Error(`truncated block header at byte ${at}`)
      const headerOffset = at
      const sizeWord = readLE32(bytes, at)
      const stored = (sizeWord & 0x80000000) !== 0
      const size = sizeWord & 0x7fffffff
      at += 4

      if (size === 0 && !stored) {
        yield {
          type: 'lz4:block-header',
          category: 'lz4Container',
          bitStart: bit(headerOffset),
          bitEnd: bit(at),
          frameIndex,
          blockIndex,
          compressedSize: 0,
          stored: false,
          endMark: true,
          description: `EndMark: block size 0 — the frame's data ends`,
        }
        blockIndex++
        break
      }
      if (size > blockMaxSize) {
        throw new Error(`block ${blockIndex} size ${size} exceeds the frame's max ${blockMaxSize}`)
      }
      if (at + size > bytes.length) throw new Error(`truncated block ${blockIndex} data`)

      yield {
        type: 'lz4:block-header',
        category: 'lz4Container',
        bitStart: bit(headerOffset),
        bitEnd: bit(at),
        frameIndex,
        blockIndex,
        compressedSize: size,
        stored,
        endMark: false,
        description: `Block ${blockIndex}: ${stored ? 'stored raw' : 'compressed'}, ${size.toLocaleString()} B${stored ? '' : ' of compressed data'}`,
      }

      const blockOutputStart = out.length
      const dataStart = at

      if (stored) {
        for (let i = 0; i < size; i++) out.push(bytes[dataStart + i]!)
        yield {
          type: 'lz4:raw-block',
          category: 'token',
          bitStart: bit(dataStart),
          bitEnd: bit(dataStart + size),
          frameIndex,
          blockIndex,
          byteOffset: dataStart,
          length: size,
          outputStart: blockOutputStart,
          outputEnd: out.length,
          description: `Stored block: ${size.toLocaleString()} raw bytes copied verbatim (incompressible data)`,
        }
      } else {
        yield* decodeLz4Block(bytes, dataStart, dataStart + size, out, frameIndex, blockIndex)
      }

      if (out.length - blockOutputStart > blockMaxSize) {
        throw new Error(`block ${blockIndex} decompresses past the frame's max block size`)
      }

      const info: Lz4BlockInfo = {
        index: blockIndex,
        headerOffset,
        byteStart: headerOffset,
        byteEnd: at + size,
        compressedSize: size,
        stored,
      }

      at += size
      if (blockChecksumFlag) {
        if (at + 4 > bytes.length) throw new Error(`truncated block ${blockIndex} checksum`)
        const expected = readLE32(bytes, at)
        const actual = xxhash32(bytes.subarray(dataStart, dataStart + size))
        info.checksum = { expected, actual, ok: expected === actual }
        yield {
          type: 'lz4:block-checksum',
          category: 'lz4Container',
          bitStart: bit(at),
          bitEnd: bit(at + 4),
          frameIndex,
          blockIndex,
          expected,
          actual,
          ok: expected === actual,
          description: `Block ${blockIndex} checksum: ${expected === actual ? '✓' : '✗ MISMATCH'} (xxh32 ${actual.toString(16).padStart(8, '0')})`,
        }
        at += 4
        if (expected !== actual) {
          throw new Error(`block ${blockIndex} checksum mismatch (stored ${expected.toString(16)}, computed ${actual.toString(16)})`)
        }
      }
      info.byteEnd = at
      blocks.push(info)
      blockIndex++
    }

    // ---- content checksum ----
    let contentChecksum: Lz4FrameInfo['contentChecksum']
    if (contentChecksumFlag) {
      if (at + 4 > bytes.length) throw new Error('truncated content checksum')
      const expected = readLE32(bytes, at)
      const actual = xxhash32(Uint8Array.from(out.slice(frameOutputStart)))
      contentChecksum = { expected, actual, ok: expected === actual }
      yield {
        type: 'lz4:content-checksum',
        category: 'lz4Container',
        bitStart: bit(at),
        bitEnd: bit(at + 4),
        frameIndex,
        expected,
        actual,
        ok: expected === actual,
        description: `Content checksum: ${expected === actual ? '✓' : '✗ MISMATCH'} (xxh32 of ${out.length - frameOutputStart} B: ${actual.toString(16).padStart(8, '0')})`,
      }
      at += 4
      if (expected !== actual) {
        throw new Error(
          `content checksum mismatch (stored 0x${expected.toString(16)}, computed 0x${actual.toString(16)})`,
        )
      }
    }

    if (contentSize !== undefined && BigInt(out.length - frameOutputStart) !== contentSize) {
      throw new Error(
        `content size mismatch: descriptor promised ${contentSize}, decoded ${out.length - frameOutputStart}`,
      )
    }

    frames.push({
      index: frameIndex,
      byteStart: frameStart,
      byteEnd: at,
      blockIndependence,
      blockMaxSize,
      contentSize,
      contentChecksum,
      headerChecksumOk,
      blocks,
    })
  }

  return { frames, output: Uint8Array.from(out), skipped }
}

/**
 * The block format (one step per read): token + literal-length
 * extensions, the literal run, then the 16-bit offset + match-length
 * extensions. The last sequence stops after its literals.
 */
function* decodeLz4Block(
  bytes: Uint8Array,
  start: number,
  end: number,
  out: number[],
  frameIndex: number,
  blockIndex: number,
): Generator<DecodeStep, void> {
  let at = start
  let sequence = 0

  while (at < end) {
    // ---- token (+ literal length extensions) ----
    const tokenStart = at
    const token = bytes[at]!
    at++
    let literalLength = token >> 4
    if (literalLength === 15) {
      // Nibble 15: extension bytes, each adding 255, until one < 255.
      for (;;) {
        if (at >= end) throw new Error(`block ${blockIndex}: truncated literal length extension`)
        const b = bytes[at]!
        at++
        literalLength += b
        if (b !== 255) break
      }
    }
    yield {
      type: 'lz4:token',
      category: 'structure',
      bitStart: tokenStart * 8,
      bitEnd: at * 8,
      frameIndex,
      blockIndex,
      sequenceIndex: sequence,
      token,
      literalLength,
      matchNibble: token & 0x0f,
      // The token byte's two nibbles mean different things — literal
      // length (high) and match length (low) — and extension bytes are
      // raw "+255" arguments on top. Colored locally.
      localFieldColors: true,
      bitFields: [
        { group: 'lz4-literals', role: 'structure', bitStart: tokenStart * 8, bitEnd: tokenStart * 8 + 4, label: `literal-length nibble = ${token >> 4}${token >> 4 === 15 ? ' (extended)' : ''}` },
        { group: 'lz4-match', role: 'structure', bitStart: tokenStart * 8 + 4, bitEnd: (tokenStart + 1) * 8, label: `match-length nibble = ${token & 0x0f}${(token & 0x0f) === 15 ? ' (extended)' : ''}` },
        ...(at > tokenStart + 1
          ? [{ group: 'lz4-literals', role: 'argument' as const, bitStart: (tokenStart + 1) * 8, bitEnd: at * 8, label: `+ ${(at - tokenStart - 1).toLocaleString()} extension byte(s) → length ${literalLength}` }]
          : []),
      ],
      description: `Token 0x${token.toString(16).padStart(2, '0')}: literal length ${literalLength}${literalLength >= 15 ? ' (extended)' : ''}, match nibble ${token & 0x0f}`,
    }

    // ---- literals ----
    if (at + literalLength > end) {
      throw new Error(`block ${blockIndex} sequence ${sequence}: literal run overruns the block`)
    }
    const literalsStart = at
    const literalsOutputStart = out.length
    for (let i = 0; i < literalLength; i++) out.push(bytes[at + i]!)
    at += literalLength
    yield {
      type: 'lz4:literals',
      category: 'literal',
      bitStart: literalsStart * 8,
      bitEnd: at * 8,
      frameIndex,
      blockIndex,
      sequenceIndex: sequence,
      byteOffset: literalsStart,
      length: literalLength,
      outputStart: literalsOutputStart,
      outputEnd: out.length,
      description:
        literalLength === 0
          ? `No literals (the token's literal nibble was 0)`
          : `Literals: ${literalLength.toLocaleString()} B copied verbatim`,
    }

    // The last sequence stops right after its literals.
    if (at === end) break
    if (at + 2 > end) {
      throw new Error(`block ${blockIndex} sequence ${sequence}: truncated match offset`)
    }

    // ---- match offset (+ length extensions) ----
    const matchStart = at
    const offset = bytes[at]! | (bytes[at + 1]! << 8)
    at += 2
    if (offset === 0) {
      throw new Error(`block ${blockIndex} sequence ${sequence}: match offset 0 is invalid`)
    }
    let matchLength = token & 0x0f
    if (matchLength === 15) {
      for (;;) {
        if (at >= end) throw new Error(`block ${blockIndex}: truncated match length extension`)
        const b = bytes[at]!
        at++
        matchLength += b
        if (b !== 255) break
      }
    }
    matchLength += 4

    const matchOutputStart = out.length
    // Dependent blocks (-BD) may reference earlier blocks' output; only
    // the very start of the stream is out of bounds.
    if (offset > out.length) {
      throw new Error(
        `block ${blockIndex} sequence ${sequence}: offset ${offset} reaches before the start of the output`,
      )
    }
    let src = out.length - offset
    for (let i = 0; i < matchLength; i++) out.push(out[src + i]!)
    yield {
      type: 'lz4:match',
      category: 'sequence',
      bitStart: matchStart * 8,
      bitEnd: at * 8,
      frameIndex,
      blockIndex,
      sequenceIndex: sequence,
      offset,
      length: matchLength,
      outputStart: matchOutputStart,
      outputEnd: out.length,
      // Offset first (2 bytes, LE), then raw "+255" length extensions.
      localFieldColors: true,
      bitFields: [
        { group: 'lz4-offset', role: 'structure', bitStart: matchStart * 8, bitEnd: (matchStart + 2) * 8, label: `offset = ${offset}` },
        ...(at > matchStart + 2
          ? [{ group: 'lz4-match', role: 'argument' as const, bitStart: (matchStart + 2) * 8, bitEnd: at * 8, label: `+ ${(at - matchStart - 2).toLocaleString()} extension byte(s) → length ${matchLength}` }]
          : []),
      ],
      overlapping: offset < matchLength,
      description: `Match: ${matchLength.toLocaleString()} B from offset ${offset}${offset < matchLength ? ` (overlapping — the pattern repeats every ${offset} B)` : ''}`,
    }

    sequence++
  }
}
