/**
 * LZMA2: the chunked wrapper around LZMA used by .xz (and .7z).
 *
 * A stream of chunks, each introduced by a control byte:
 *   0x00       end of the LZMA2 stream
 *   0x01/0x02  uncompressed chunk (0x01 also resets the dictionary)
 *   0x80-0xFF   LZMA chunk:
 *                - low 5 bits  = bits 16-20 of (uncompressed size − 1)
 *                - bits 5-6    = reset level:
 *                    0 nothing, 1 state, 2 state+props, 3 state+props+dict
 *   An LZMA chunk then carries 2 bytes BE (low 16 bits of uncompressed
 *   size − 1), 2 bytes BE (compressed size − 1), an optional properties
 *   byte (reset level ≥ 2), and the range-coded data — which always starts
 *   with the 5 range-coder initialization bytes (counted in compressed size).
 *
 * The dictionary and LZMA state persist across chunks inside one xz block;
 * each block starts fresh.
 */
import type { DecodeStep } from '../steps'
import type { OutputBuffer } from '../output-buffer'
import { decodeLzmaRun, decodePropsByte, LzmaState } from './lzma-decoder'

export interface Lzma2ChunkInfo {
  chunkIndex: number
  control: number
  kind: 'uncompressed' | 'lzma'
  resetLevel: number
  uncompressedSize: number
  compressedSize: number
  /** File offset of the chunk's data (after the header). */
  dataOffset: number
  outputStart: number
}

/**
 * Decode an LZMA2 stream (one xz block's compressed data).
 * `props` seeds the state only until the first chunk supplies its own.
 * Returns the file offset just past the end control byte.
 */
export function* decodeLzma2Stream(
  bytes: Uint8Array,
  startByte: number,
  endByte: number,
  out: OutputBuffer,
  baseProps?: { lc: number; lp: number; pb: number },
): Generator<DecodeStep, number> {
  let cursor = startByte
  let state: LzmaState | null = baseProps ? new LzmaState(baseProps) : null
  let chunkIndex = 0
  /** Dictionary position accumulated before the state exists (posState base). */
  let pendingPosition = 0

  while (cursor < endByte) {
    const controlOffset = cursor
    const control = bytes[cursor]!
    cursor++

    if (control === 0x00) {
      yield {
        type: 'lzma2:end',
        category: 'blockHeader',
        bitStart: controlOffset * 8,
        bitEnd: cursor * 8,
        description: 'LZMA2 end of stream (control byte 0x00)',
      }
      return cursor
    }

    if (control < 0x03) {
      // ---- uncompressed chunk ----
      if (endByte - cursor < 2) throw new Error('truncated uncompressed chunk header')
      const size = ((bytes[cursor]! << 8) | bytes[cursor + 1]!) + 1
      cursor += 2
      if (endByte - cursor < size) throw new Error('uncompressed chunk overruns its data')
      if (control === 0x01) {
        state?.resetDict()
        pendingPosition = 0
      }

      yield {
        type: 'lzma2:chunk-header',
        category: 'blockHeader',
        bitStart: controlOffset * 8,
        bitEnd: cursor * 8,
        chunkIndex,
        control,
        kind: 'uncompressed',
        resetLevel: control,
        uncompressedSize: size,
        compressedSize: 0,
        description: `Uncompressed chunk #${chunkIndex}: ${size.toLocaleString()} raw bytes${control === 0x01 ? ' (dictionary reset)' : ''}`,
      }
      yield {
        type: 'lzma2:uncompressed-chunk',
        category: 'token',
        bitStart: cursor * 8,
        bitEnd: (cursor + size) * 8,
        chunkIndex,
        byteOffset: cursor,
        length: size,
        outputStart: out.length,
        description: `Copy ${size.toLocaleString()} bytes verbatim into the dictionary and output`,
      }
      out.pushBytes(bytes.subarray(cursor, cursor + size))
      if (state) state.position += size
      else pendingPosition += size
      cursor += size
      chunkIndex++
      continue
    }

    if (control < 0x80) {
      throw new Error(`invalid LZMA2 control byte 0x${control.toString(16).padStart(2, '0')}`)
    }

    // ---- LZMA chunk ----
    const resetLevel = (control >> 5) & 3
    if (endByte - cursor < 4) throw new Error('truncated LZMA chunk header')
    const uncompressedSize = (((control & 0x1f) << 16) | (bytes[cursor]! << 8) | bytes[cursor + 1]!) + 1
    const compressedSize = ((bytes[cursor + 2]! << 8) | bytes[cursor + 3]!) + 1
    cursor += 4

    yield {
      type: 'lzma2:chunk-header',
      category: 'blockHeader',
      bitStart: controlOffset * 8,
      bitEnd: cursor * 8,
      chunkIndex,
      control,
      kind: 'lzma',
      resetLevel,
      uncompressedSize,
      compressedSize,
      description: `LZMA chunk #${chunkIndex}: ${uncompressedSize.toLocaleString()} bytes from ${compressedSize.toLocaleString()} compressed${resetLevel > 0 ? ` (reset level ${resetLevel}: ${['state', 'state+props', 'state+props+dict'][resetLevel - 1]})` : ''}`,
    }

    if (resetLevel >= 2) {
      if (cursor >= endByte) throw new Error('missing LZMA2 properties byte')
      const props = decodePropsByte(bytes[cursor]!)
      cursor++
      yield {
        type: 'lzma2:props',
        category: 'lzmaHeader',
        bitStart: (cursor - 1) * 8,
        bitEnd: cursor * 8,
        lc: props.lc,
        lp: props.lp,
        pb: props.pb,
        description: `LZMA2 properties byte: lc ${props.lc}, lp ${props.lp}, pb ${props.pb}`,
      }
      if (state) {
        state.resetProps(props)
      } else {
        state = new LzmaState(props)
        state.position = pendingPosition
      }
    } else if (!state) {
      throw new Error('the first LZMA chunk must include properties (reset level ≥ 2)')
    } else if (resetLevel === 1) {
      state.resetState()
    }
    if (resetLevel === 3) state.resetDict()

    if (endByte - cursor < compressedSize) throw new Error('LZMA chunk overruns its data')

    yield* decodeLzmaRun({
      bytes,
      startByte: cursor,
      endByte: cursor + compressedSize,
      out,
      state,
      size: uncompressedSize,
      endMarkerAllowed: false,
      outputStart: out.length,
    })

    cursor += compressedSize
    chunkIndex++
  }

  throw new Error('LZMA2 stream ended without the end control byte')
}

/** Decode the LZMA2 dict-size filter property byte (xz block header). */export function lzma2DictSize(prop: number): number {
  if (prop > 40) throw new Error(`invalid LZMA2 dictionary property ${prop} (> 40)`)
  if ((prop & 0xc0) !== 0) throw new Error('reserved LZMA2 dictionary property bits set')
  if (prop === 40) return 0xffffffff
  return (2 | (prop & 1)) << (Math.floor(prop / 2) + 11)
}
