/**
 * Instrumented gzip (RFC 1952) container decoder.
 *
 * Yields one `DecodeStep` per decoder action for the container itself —
 * header fields, the DEFLATE stream (via the shared decoder), and the
 * CRC-32/ISIZE trailer — anchored to exact bit ranges of the input.
 */
import { BitReader } from '../bit-reader'
import { crc32 } from '../crc32'
import { DecodeError, decodeDeflateStream } from '../deflate/decode-deflate'
import { OutputBuffer } from '../output-buffer'
import type { DecodeStep, GzipHeaderField } from '../steps'

export interface DecodeOptions {
  // Reserved for future decoding options (e.g. streaming / sampling modes).
}

function readUInt32LE(b: Uint8Array, offset: number): number {
  return (b[offset]! | (b[offset + 1]! << 8) | (b[offset + 2]! << 16) | (b[offset + 3]! << 24)) >>> 0
}

function decodeLatin1(bytes: number[]): string {
  return bytes.map((b) => String.fromCharCode(b)).join('')
}

export function* decodeGzipSteps(
  bytes: Uint8Array,
  _options: DecodeOptions = {},
): Generator<DecodeStep> {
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
        const xlen = xlenBytes[0]! | (xlenBytes[1]! << 8)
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
        const expected = readUInt32LE(reader.readAlignedBytes(2), 0)
        const actual = crc32(headerSlice) & 0xffff
        yield field(
          'fhcrc',
          [expected & 0xff, (expected >> 8) & 0xff],
          expected,
          `FHCRC: stored 0x${expected.toString(16).padStart(4, '0')}, computed 0x${actual.toString(16).padStart(4, '0')} — ${expected === actual ? 'match ✓' : 'MISMATCH ✗'}`,
        )
      }

      // ---------------------------------------------------------------------
      // DEFLATE stream (RFC 1951) — shared decoder
      // ---------------------------------------------------------------------
      yield* decodeDeflateStream(reader, out, {
        historyStart: memberOutputStart,
        streamIndex: memberIndex,
      })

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
        description: `Member #${memberIndex} complete: bytes ${memberByteStart}..${trailerStart + 8}, output ${memberOutputStart}..${out.length}`,
      }
    } catch (error) {
      const bitPos =
        error instanceof DecodeError || (error instanceof Error && 'bitPosition' in error)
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
        description: `Decode error in member #${memberIndex}: ${message}`,
      }
      return
    }

    memberIndex++
  }
}
