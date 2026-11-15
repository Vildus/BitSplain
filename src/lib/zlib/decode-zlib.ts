/**
 * Instrumented zlib stream (RFC 1950) decoder — a thin container around the
 * shared DEFLATE decoder: 2-byte CMF/FLG header, the DEFLATE data, and a
 * 4-byte big-endian Adler-32 of the decompressed output.
 *
 * Used by PNG's IDAT streams.
 */
import { adler32 } from '../adler32'
import { BitReader } from '../bit-reader'
import { DecodeError, decodeDeflateStream } from '../deflate/decode-deflate'
import { OutputBuffer } from '../output-buffer'
import type { DecodeStep } from '../steps'

export function* decodeZlibSteps(bytes: Uint8Array): Generator<DecodeStep> {
  if (bytes.length < 6) {
    yield {
      type: 'decode:error',
      category: 'error',
      bitStart: 0,
      bitEnd: bytes.length * 8,
      stage: 'zlib container',
      message: 'zlib stream too short for header + Adler-32',
      description: 'zlib stream too short for header + Adler-32',
    }
    return
  }

  const cmf = bytes[0]!
  const flg = bytes[1]!
  const cm = cmf & 0x0f
  const cinfo = cmf >>> 4
  const fcheck = flg & 0x1f
  const fdict = (flg & 0x20) !== 0

  try {
    yield {
      type: 'zlib:header-field',
      category: 'pngContainer',
      bitStart: 0,
      bitEnd: 16,
      field: 'cmf',
      raw: [cmf],
      value: cm,
      meaning: `CM = ${cm}${cm === 8 ? ' ⇒ DEFLATE' : ' (only 8 = DEFLATE is defined)'}, CINFO = ${cinfo} (window 2^${cinfo + 8} = ${(1 << (cinfo + 8)).toLocaleString()} bytes)`,
      description: `zlib header: CMF = 0x${cmf.toString(16).padStart(2, '0')} — CM ${cm}${cm === 8 ? ' (DEFLATE)' : ''}, CINFO ${cinfo} → ${cinfo + 8}-bit window`,
    }
    if (cm !== 8) {
      throw new DecodeError(`unsupported zlib compression method ${cm} (only 8 = DEFLATE)`, 8)
    }
    if (cinfo > 7) {
      throw new DecodeError(`zlib CINFO ${cinfo} exceeds the maximum of 7`, 8)
    }

    const headerOk = ((cmf * 256 + flg) % 31 === 0)
    yield {
      type: 'zlib:header-field',
      category: 'pngContainer',
      bitStart: 8,
      bitEnd: 16,
      field: 'flg',
      raw: [flg],
      value: flg,
      meaning: `FLG = 0x${flg.toString(16).padStart(2, '0')}: FCHECK ${fcheck} (header check ${(cmf * 256 + flg) % 31 === 0 ? 'passes' : 'FAILS'}), FDICT ${fdict ? 'set (preset dictionary — not supported)' : 'clear'}, FLEVEL ${(flg >>> 6) & 3}`,
      description: `zlib header: FLG = 0x${flg.toString(16).padStart(2, '0')} — FCHECK ${headerOk ? '✓' : '✗'}, FDICT ${fdict ? 1 : 0}, FLEVEL ${(flg >>> 6) & 3}`,
    }
    if (!headerOk) {
      throw new DecodeError('zlib header FCHECK failed ((CMF·256 + FLG) % 31 ≠ 0)', 16)
    }
    if (fdict) {
      throw new DecodeError('zlib FDICT (preset dictionary) streams are not supported', 16)
    }

    // The DEFLATE stream: bytes [2, length-4).
    const out = new OutputBuffer()
    const reader = new BitReader(bytes, 16, (bytes.length - 4) * 8)
    yield* decodeDeflateStream(reader, out, {
      historyStart: 0,
      streamIndex: 0,
    })

    // Adler-32 over the decompressed output (big-endian, last 4 bytes).
    const trailerStart = bytes.length - 4
    const expected =
      ((bytes[trailerStart]! << 24) |
        (bytes[trailerStart + 1]! << 16) |
        (bytes[trailerStart + 2]! << 8) |
        bytes[trailerStart + 3]!) >>> 0
    const actual = adler32(out.bytes())
    const ok = expected === actual
    yield {
      type: 'zlib:adler-check',
      category: 'pngContainer',
      bitStart: trailerStart * 8,
      bitEnd: bytes.length * 8,
      expected,
      actual,
      ok,
      description: `Adler-32 ${ok ? 'matches' : 'MISMATCHES'} (stored ${expected.toString(16).padStart(8, '0')}, computed ${actual.toString(16).padStart(8, '0')})`,
    }
  } catch (error) {
    const bitPos =
      error instanceof Error && 'bitPosition' in error
        ? (error as { bitPosition: number }).bitPosition
        : 0
    const message = error instanceof Error ? error.message : String(error)
    yield {
      type: 'decode:error',
      category: 'error',
      bitStart: bitPos,
      bitEnd: bitPos,
      stage: 'zlib stream',
      message,
      description: `zlib decode error: ${message}`,
    }
  }
}
