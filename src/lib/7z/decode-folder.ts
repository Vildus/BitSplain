/**
 * Folder decoding: run a folder's coder chain over its pack stream,
 * reusing the shared LZMA / LZMA2 engines (their steps anchor to the
 * pack stream's real file bytes). Then verify the folder CRC and each
 * file substream's CRC.
 *
 * Scope: single-coder folders with LZMA (0x030101), LZMA2 (0x21) or
 * Copy (0x00). Multi-coder chains and other methods are rejected with
 * the method ID named.
 */
import type { DecodeStep } from '../steps'
import { Crc32 } from '../crc32'
import { OutputBuffer } from '../output-buffer'
import { decodeLzmaRun, decodePropsByte, LzmaState } from '../lzma/lzma-decoder'
import { decodeLzma2Stream } from '../lzma/lzma2'
import type { SevenzFileEntry, SevenzFolder, SevenzStreamsInfo } from './header'
import { methodName } from './header'

export const LZMA_ID = [0x03, 0x01, 0x01]
export const LZMA2_ID = [0x21]
export const COPY_ID = [0x00]

export interface SevenzFolderResult {
  /** The folder's whole unpacked output. */
  output: Uint8Array
  outputLength: number
}

/** Chunk size for Copy-folder data steps. */
const COPY_CHUNK = 512

export function* decodeSevenzFolderSteps(
  bytes: Uint8Array,
  streams: SevenzStreamsInfo,
  folderIndex: number,
  label = '',
): Generator<DecodeStep, SevenzFolderResult> {
  const folder = streams.folders[folderIndex]
  if (!folder) throw new Error(`folder ${folderIndex} does not exist`)
  const name = label ? `${label}: folder ${folderIndex}` : `folder ${folderIndex}`

  if (folder.coders.length !== 1) {
    const methods = folder.coders.map((c) => methodName(c.methodId)).join(' → ')
    throw new Error(
      `${name} uses a ${folder.coders.length}-coder chain (${methods}) — multi-coder folders are not supported yet`,
    )
  }
  const coder = folder.coders[0]!

  yield {
    type: '7z:folder-start',
    category: '7zContainer',
    bitStart: folder.packStreamStart * 8,
    bitEnd: (folder.packStreamStart + folder.packStreamLength) * 8,
    folderIndex,
    unpackSize: folder.unpackSize,
    packStreamStart: folder.packStreamStart,
    packStreamLength: folder.packStreamLength,
    description: `${name[0]!.toUpperCase() + name.slice(1)}: ${methodName(coder.methodId)} over ${folder.packStreamLength.toLocaleString()} packed B → ${folder.unpackSize.toLocaleString()} B`,
  }

  const out = new OutputBuffer()

  if (arraysEqual(coder.methodId, COPY_ID)) {
    // Stored data: copy the pack stream, chunked.
    let at = folder.packStreamStart
    let outputStart = 0
    const end = folder.packStreamStart + folder.packStreamLength
    while (at < end) {
      const chunkEnd = Math.min(at + COPY_CHUNK, end)
      const chunk = bytes.slice(at, chunkEnd)
      out.pushBytes(chunk)
      yield {
        type: '7z:copy-chunk',
        category: 'token',
        bitStart: at * 8,
        bitEnd: chunkEnd * 8,
        folderIndex,
        bytes: chunk,
        outputStart,
        description: `Stored data: ${chunk.length.toLocaleString()} B pass through`,
      }
      outputStart += chunk.length
      at = chunkEnd
    }
  } else if (arraysEqual(coder.methodId, LZMA_ID)) {
    // LZMA: 5-byte props (props byte + dict size), then the range-coded
    // stream (no .lzma header, no end marker — the size is known).
    const props = coder.properties
    if (!props || props.length !== 5) {
      throw new Error(`${name}: LZMA coder needs 5 property bytes (got ${props?.length ?? 0})`)
    }
    const decoded = decodePropsByte(props[0]!)
    const dictSize = props[1]! | (props[2]! << 8) | (props[3]! << 16) | props[4]! * 0x1000000
    yield {
      type: '7z:coder-props',
      category: 'table',
      bitStart: folder.packStreamStart * 8,
      bitEnd: folder.packStreamStart * 8,
      folderIndex,
      method: 'LZMA',
      lc: decoded.lc,
      lp: decoded.lp,
      pb: decoded.pb,
      dictSize,
      description: `${name} LZMA properties: lc ${decoded.lc}, lp ${decoded.lp}, pb ${decoded.pb}, ${dictSize.toLocaleString()} B dictionary`,
    }
    const state = new LzmaState(decoded)
    yield* decodeLzmaRun({
      bytes,
      startByte: folder.packStreamStart,
      endByte: folder.packStreamStart + folder.packStreamLength,
      out,
      state,
      size: folder.unpackSize,
      endMarkerAllowed: false,
      outputStart: 0,
    })
  } else if (arraysEqual(coder.methodId, LZMA2_ID)) {
    // LZMA2: 1-byte dict-size property, chunked stream with control
    // bytes; the dictionary persists across chunks.
    const props = coder.properties
    if (props && props.length !== 1) {
      throw new Error(`${name}: LZMA2 coder needs 0 or 1 property bytes`)
    }
    const end = folder.packStreamStart + folder.packStreamLength
    const after = yield* decodeLzma2Stream(
      bytes,
      folder.packStreamStart,
      end,
      out,
    )
    void after
  } else {
    throw new Error(
      `${name} uses ${methodName(coder.methodId)} (method id ${coder.methodId.map((b) => b.toString(16).padStart(2, '0')).join(' ')}) — not supported yet`,
    )
  }

  if (out.length !== folder.unpackSize) {
    throw new Error(`${name} produced ${out.length.toLocaleString()} B, header promised ${folder.unpackSize.toLocaleString()}`)
  }
  const output = out.bytes()

  // Folder CRC.
  const crcActual = new Crc32().update(output).finish()
  const folderCrcOk = folder.crc === null || folder.crc === crcActual
  yield {
    type: '7z:folder-end',
    category: '7zContainer',
    bitStart: folder.packStreamStart * 8,
    bitEnd: (folder.packStreamStart + folder.packStreamLength) * 8,
    folderIndex,
    unpackSize: folder.unpackSize,
    crcExpected: folder.crc,
    crcActual,
    crcOk: folderCrcOk,
    outputStart: 0,
    outputEnd: folder.unpackSize,
    description: `${name[0]!.toUpperCase() + name.slice(1)} complete: ${folder.unpackSize.toLocaleString()} B${folder.crc === null ? '' : folderCrcOk ? ', CRC ✓' : `, CRC MISMATCHES (stored 0x${folder.crc.toString(16)}, computed 0x${crcActual.toString(16)})`}`,
  }

  return { output, outputLength: out.length }
}

/** Emit per-file substream verification steps for a decoded folder. */
export function* sevenzFileSteps(
  folder: SevenzFolder,
  folderIndex: number,
  files: SevenzFileEntry[],
  output: Uint8Array,
): Generator<DecodeStep> {
  for (const file of files) {
    if (file.folderIndex !== folderIndex || file.outputStart === null || file.size === null) {
      continue
    }
    const slice = output.subarray(file.outputStart, file.outputStart + file.size)
    const crcActual = new Crc32().update(slice).finish()
    const crcOk = file.crc === null || file.crc === crcActual
    yield {
      type: '7z:file',
      category: 'structure',
      bitStart: folder.packStreamStart * 8,
      bitEnd: (folder.packStreamStart + folder.packStreamLength) * 8,
      folderIndex,
      fileIndex: file.index,
      name: file.name ?? `file #${file.index}`,
      outputStart: file.outputStart,
      outputEnd: file.outputStart + file.size,
      crcExpected: file.crc,
      crcActual,
      crcOk,
      description: `${file.name ?? `file #${file.index}`}: ${file.size.toLocaleString()} B${file.crc === null ? '' : crcOk ? ', CRC ✓' : ', CRC MISMATCHES'}`,
    }
  }
}

function arraysEqual(a: number[], b: number[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i])
}
