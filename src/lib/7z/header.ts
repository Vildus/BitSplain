/**
 * The 7z header tree (7zFormat.txt): signature header, then — usually
 * LZMA-compressed — the end header carrying the streams info (pack
 * streams, folders with their coder chains) and the files info.
 *
 * Parsing is a step generator: every field becomes a step. Decoded-
 * header fields (from inside the encoded header) anchor to the pack
 * stream's byte range — the best anchor that exists for bytes that are
 * not literally in the file.
 */
import type { DecodeStep } from '../steps'
import { Crc32 } from '../crc32'
import { ByteCursor } from './cursor'
import { decodeSevenzFolderSteps } from './decode-folder'

/**
 * Resolve the archive model: each folder's pack stream ranges (absolute
 * file offsets), and each non-empty-stream file's folder, output slice
 * and CRC — the files-in-order ↔ substreams-in-order mapping.
 */
function finishArchive(info: SevenzArchiveInfo): SevenzArchiveInfo {
  const streams = info.streams
  if (!streams) return info

  // Pack stream ranges: consecutive from 32 + packPos.
  let packAt = 32 + streams.packPos
  const packStarts: number[] = []
  for (const size of streams.packSizes) {
    packStarts.push(packAt)
    packAt += size
  }
  let packCursor = 0
  for (const folder of streams.folders) {
    folder.packStreamIndices = folder.packedIndices.map(() => packCursor++)
    const first = folder.packStreamIndices[0] ?? 0
    const last = folder.packStreamIndices[folder.packStreamIndices.length - 1] ?? 0
    folder.packStreamStart = packStarts[first] ?? 32 + streams.packPos
    const endPack = (packStarts[last] ?? folder.packStreamStart) + (streams.packSizes[last] ?? 0)
    folder.packStreamLength = endPack - folder.packStreamStart
  }

  // Files ↔ substreams: folders in order, substreams in order; files
  // with an empty stream (directories, empty files) consume none.
  const sub = streams.substreams
  if (!sub) return info
  const folderOfSub: number[] = []
  const startOfSub: number[] = []
  let f = 0
  let inFolder = 0
  for (let s = 0; s < sub.sizes.length; s++) {
    while (f < sub.numPerFolder.length - 1 && inFolder >= sub.numPerFolder[f]!) {
      f++
      inFolder = 0
    }
    folderOfSub.push(f)
    startOfSub.push(inFolder)
    inFolder++
  }
  let offsetInFolder = 0
  let currentFolder = -1
  let subCursor = 0
  for (const file of info.files) {
    if (file.isEmptyStream) continue
    if (subCursor >= sub.sizes.length) break
    const folder = folderOfSub[subCursor]!
    if (folder !== currentFolder) {
      currentFolder = folder
      offsetInFolder = 0
    }
    file.folderIndex = folder
    file.outputStart = offsetInFolder
    file.size = sub.sizes[subCursor]!
    file.crc = sub.digestsDefined[subCursor] ? sub.digests[subCursor]! : null
    offsetInFolder += sub.sizes[subCursor]!
    subCursor++
  }
  return info
}

export const SEVENZ_MAGIC = [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c] as const

// Property IDs.
export const K_END = 0x00
export const K_HEADER = 0x01
export const K_ARCHIVE_PROPERTIES = 0x02
export const K_ADDITIONAL_STREAMS = 0x03
export const K_MAIN_STREAMS_INFO = 0x04
export const K_FILES_INFO = 0x05
export const K_PACK_INFO = 0x06
export const K_UNPACK_INFO = 0x07
export const K_SUBSTREAMS_INFO = 0x08
export const K_SIZE = 0x09
export const K_CRC = 0x0a
export const K_FOLDER = 0x0b
export const K_CODERS_UNPACK_SIZE = 0x0c
export const K_NUM_UNPACK_STREAM = 0x0d
export const K_EMPTY_STREAM = 0x0e
export const K_EMPTY_FILE = 0x0f
export const K_ANTI = 0x10
export const K_NAME = 0x11
export const K_CTIME = 0x12
export const K_ATIME = 0x13
export const K_MTIME = 0x14
export const K_WIN_ATTRIBUTES = 0x15
export const K_ENCODED_HEADER = 0x17
export const K_START_POS = 0x18
export const K_DUMMY = 0x19

/** Known coder method IDs (display names; anything else shows as hex). */
const METHOD_NAMES: Record<string, string> = {
  '00': 'Copy (stored)',
  '03': 'Delta',
  '21': 'LZMA2',
  '030101': 'LZMA',
  '030401': 'PPMd',
  '03030103': 'BCJ x86',
  '0303011b': 'BCJ2',
  '040108': 'Deflate',
  '040202': 'BZip2',
  '06f10701': 'AES-256 (encrypted)',
}

export function methodName(id: number[]): string {
  return METHOD_NAMES[id.map((b) => b.toString(16).padStart(2, '0')).join('')] ?? id.map((b) => b.toString(16).padStart(2, '0')).join(' ')
}

export interface SevenzCoder {
  methodId: number[]
  numInStreams: number
  numOutStreams: number
  properties: Uint8Array | null
}

export interface SevenzFolder {
  index: number
  coders: SevenzCoder[]
  /** Bind pairs: (inCoder index, outCoder index) — output feeds input. */
  bindPairs: { inIndex: number; outIndex: number }[]
  /** In-stream indices fed directly by pack streams. */
  packedIndices: number[]
  /** Unpack size per coder output stream (flattened in order). */
  unpackSizes: number[]
  /** Folder-level digest (over the folder's whole output), if defined. */
  crc: number | null
  // ---- computed during header parse ----
  /** The folder's total output size (the unbound final output). */
  unpackSize: number
  /** This folder's pack stream indices in the archive's pack list. */
  packStreamIndices: number[]
  /** File offset where this folder's pack streams start (absolute). */
  packStreamStart: number
  packStreamLength: number
}

export interface SevenzSubstreams {
  numPerFolder: number[]
  sizes: number[]
  digestsDefined: boolean[]
  digests: number[]
}

export interface SevenzFileEntry {
  index: number
  name: string | null
  isEmptyStream: boolean
  isEmptyFile: boolean
  attributes: number | null
  // ---- resolved against the substreams ----
  folderIndex: number | null
  outputStart: number | null
  size: number | null
  crc: number | null
}

export interface SevenzStreamsInfo {
  /** Pack position relative to the end of the signature header. */
  packPos: number
  packSizes: number[]
  folders: SevenzFolder[]
  substreams: SevenzSubstreams | null
}

export interface SevenzArchiveInfo {
  versionMajor: number
  versionMinor: number
  startHeaderCrc: number
  nextHeaderOffset: number
  nextHeaderSize: number
  nextHeaderCrc: number
  /** Absolute byte offset of the end header. */
  headerOffset: number
  /** The streams info (null when the archive has no streams). */
  streams: SevenzStreamsInfo | null
  files: SevenzFileEntry[]
}

/** Bit anchor for header-field steps (decoded ones anchor to their pack stream). */
interface Anchor {
  bitStart: number
  bitEnd: number
}

function* fieldStep(
  anchor: Anchor,
  scope: 'start' | 'encoded' | 'decoded',
  field: string,
  value: number | string,
  meaning: string,
  description: string,
): Generator<DecodeStep> {
  yield {
    type: '7z:header-field',
    category: '7zContainer',
    bitStart: anchor.bitStart,
    bitEnd: anchor.bitEnd,
    scope,
    field,
    value,
    meaning,
    description,
  }
}

/** Parse one folder's coder chain. */
function* parseFolder(
  cursor: ByteCursor,
  anchor: Anchor,
  scope: 'encoded' | 'decoded',
  index: number,
): Generator<DecodeStep, SevenzFolder> {
  const numCoders = cursor.readNumber()
  const coders: SevenzCoder[] = []
  let totalIn = 0
  let totalOut = 0
  for (let c = 0; c < numCoders; c++) {
    const flags = cursor.readByte()
    const idSize = flags & 0x0f
    const methodId = [...cursor.readBytes(idSize)]
    const complex = (flags & 0x10) !== 0
    const hasAttributes = (flags & 0x20) !== 0
    const numInStreams = complex ? cursor.readNumber() : 1
    const numOutStreams = complex ? cursor.readNumber() : 1
    const properties = hasAttributes ? cursor.readBytes(cursor.readNumber()) : null
    totalIn += numInStreams
    totalOut += numOutStreams
    coders.push({ methodId, numInStreams, numOutStreams, properties })
    yield {
      type: '7z:coder',
      category: 'table',
      bitStart: anchor.bitStart,
      bitEnd: anchor.bitEnd,
      scope,
      folderIndex: index,
      methodId,
      numInStreams,
      numOutStreams,
      properties,
      description: `Folder ${index}, coder ${c}: ${methodName(methodId)}${properties ? ` (${properties.length} B properties)` : ''}`,
    }
  }
  const numBindPairs = totalOut - 1
  const bindPairs: { inIndex: number; outIndex: number }[] = []
  for (let b = 0; b < numBindPairs; b++) {
    bindPairs.push({ inIndex: cursor.readNumber(), outIndex: cursor.readNumber() })
  }
  const numPackedStreams = totalIn - numBindPairs
  const packedIndices: number[] = []
  if (numPackedStreams === 1) {
    // Implicit: the in-stream not consumed by a bind pair.
    for (let i = 0; i < totalIn; i++) {
      if (!bindPairs.some((p) => p.inIndex === i)) packedIndices.push(i)
    }
  } else {
    for (let i = 0; i < numPackedStreams; i++) packedIndices.push(cursor.readNumber())
  }
  return { index, coders, bindPairs, packedIndices, unpackSizes: [], crc: null, unpackSize: 0, packStreamIndices: [], packStreamStart: 0, packStreamLength: 0 }
}

/** Parse StreamsInfo (pack + unpack + substreams). */
function* parseStreamsInfo(
  cursor: ByteCursor,
  anchor: Anchor,
  scope: 'encoded' | 'decoded',
  label: string,
): Generator<DecodeStep, SevenzStreamsInfo> {
  let pid = cursor.readByte()
  let packPos = 0
  let packSizes: number[] = []
  if (pid === K_PACK_INFO) {
    packPos = cursor.readNumber()
    const numStreams = cursor.readNumber()
    yield* fieldStep(
      anchor,
      scope,
      `${label}pack-pos`,
      packPos,
      `packed data starts at file byte ${32 + packPos}`,
      `${label}pack info: ${numStreams} stream${numStreams === 1 ? '' : 's'} at offset ${packPos}`,
    )
    pid = cursor.readByte()
    if (pid === K_SIZE) {
      for (let i = 0; i < numStreams; i++) {
        const size = cursor.readNumber()
        packSizes.push(size)
        yield* fieldStep(
          anchor,
          scope,
          `${label}pack-size-${i}`,
          size,
          `compressed stream ${i}: ${size.toLocaleString()} B`,
          `${label}pack stream ${i} size: ${size.toLocaleString()} B`,
        )
      }
      pid = cursor.readByte()
    }
    if (pid === K_CRC) {
      const defined = cursor.readBooleans(numStreams, true)
      const crcs: number[] = []
      for (let i = 0; i < numStreams; i++) {
        if (defined[i]) crcs.push(cursor.readUint32())
      }
      yield* fieldStep(anchor, scope, `${label}pack-crcs`, crcs.length, `${crcs.length} of ${numStreams} pack streams carry CRCs`, `${label}pack stream CRCs present: ${crcs.length}`)
      pid = cursor.readByte()
    }
    if (pid !== K_END) throw new Error(`expected END after pack info, got 0x${pid.toString(16)}`)
    pid = cursor.readByte()
  }

  let folders: SevenzFolder[] = []
  if (pid === K_UNPACK_INFO) {
    if (cursor.readByte() !== K_FOLDER) throw new Error('expected kFolder in unpack info')
    const numFolders = cursor.readNumber()
    const external = cursor.readByte()
    if (external !== 0) throw new Error('external folder definitions are not supported')
    yield* fieldStep(
      anchor,
      scope,
      `${label}folders`,
      numFolders,
      `${numFolders} folder${numFolders === 1 ? '' : 's'} (compression units)`,
      `${label}${numFolders} folder${numFolders === 1 ? '' : 's'}`,
    )
    for (let i = 0; i < numFolders; i++) {
      folders.push(yield* parseFolder(cursor, anchor, scope, i))
    }
    if (cursor.readByte() !== K_CODERS_UNPACK_SIZE) {
      throw new Error('expected kCodersUnpackSize')
    }
    for (const folder of folders) {
      for (const coder of folder.coders) {
        for (let s = 0; s < coder.numOutStreams; s++) {
          folder.unpackSizes.push(cursor.readNumber())
        }
      }
    }
    // The folder's output = the last coder output not bound to an input.
    for (const folder of folders) {
      const boundOutputs = new Set(folder.bindPairs.map((p) => p.outIndex))
      for (let i = folder.unpackSizes.length - 1; i >= 0; i--) {
        if (!boundOutputs.has(i)) {
          folder.unpackSize = folder.unpackSizes[i]!
          break
        }
      }
      if (folder.unpackSize === 0 && folder.unpackSizes.length > 0) {
        folder.unpackSize = folder.unpackSizes[folder.unpackSizes.length - 1]!
      }
    }
    yield* fieldStep(
      anchor,
      scope,
      `${label}unpack-sizes`,
      folders.map((f) => f.unpackSize.toLocaleString()).join(' + '),
      folders.length === 1
        ? `the folder unpacks to ${folders[0]!.unpackSize.toLocaleString()} B`
        : `total unpacked: ${folders.reduce((n, f) => n + f.unpackSize, 0).toLocaleString()} B`,
      `${label}unpack sizes: ${folders.map((f) => f.unpackSize.toLocaleString()).join(', ')}`,
    )
    pid = cursor.readByte()
    if (pid === K_CRC) {
      const defined = cursor.readBooleans(folders.length, true)
      for (let i = 0; i < folders.length; i++) {
        if (defined[i]) folders[i]!.crc = cursor.readUint32()
      }
      yield* fieldStep(
        anchor,
        scope,
        `${label}folder-crcs`,
        folders.filter((f) => f.crc !== null).length,
        'folder-level CRC-32s over each folder\'s whole output',
        `${label}folder CRCs present: ${folders.filter((f) => f.crc !== null).length} of ${folders.length}`,
      )
      pid = cursor.readByte()
    }
    if (pid !== K_END) throw new Error(`expected END after unpack info, got 0x${pid.toString(16)}`)
    pid = cursor.readByte()
  }

  let substreams: SevenzSubstreams | null = null
  if (pid === K_SUBSTREAMS_INFO) {
    if (folders.length === 0) throw new Error('substreams info without folders')
    const numPerFolder: number[] = []
    pid = cursor.readByte()
    if (pid === K_NUM_UNPACK_STREAM) {
      for (let i = 0; i < folders.length; i++) numPerFolder.push(cursor.readNumber())
      pid = cursor.readByte()
    } else {
      folders.forEach(() => numPerFolder.push(1))
    }
    let sizes: number[] = []
    if (pid === K_SIZE) {
      for (let f = 0; f < folders.length; f++) {
        let total = 0
        for (let s = 1; s < numPerFolder[f]!; s++) {
          const size = cursor.readNumber()
          sizes.push(size)
          total += size
        }
        sizes.push(folders[f]!.unpackSize - total)
      }
      pid = cursor.readByte()
    } else {
      sizes = folders.map((f) => f.unpackSize)
    }
    // Digests: folders with exactly 1 substream and a defined folder
    // CRC reuse it; others carry their own.
    let digestsDefined: boolean[] = []
    let digests: number[] = []
    let numDigests = 0
    for (let f = 0; f < folders.length; f++) {
      const n = numPerFolder[f]!
      if (n !== 1 || folders[f]!.crc === null) numDigests += n
    }
    if (pid === K_CRC) {
      const defined = cursor.readBooleans(numDigests, true)
      const crcs: number[] = []
      for (let i = 0; i < numDigests; i++) {
        if (defined[i]) crcs.push(cursor.readUint32())
      }
      let didx = 0
      for (let f = 0; f < folders.length; f++) {
        const folder = folders[f]!
        const n = numPerFolder[f]!
        if (n === 1 && folder.crc !== null) {
          digestsDefined.push(true)
          digests.push(folder.crc)
        } else {
          for (let s = 0; s < n; s++) {
            digestsDefined.push(defined[didx] ?? false)
            digests.push(crcs[didx] ?? 0)
            didx++
          }
        }
      }
      pid = cursor.readByte()
    } else {
      // No kCRC in the substreams: folders with exactly one substream
      // and a defined folder CRC still validate that file.
      for (let f = 0; f < folders.length; f++) {
        const folder = folders[f]!
        const n = numPerFolder[f]!
        if (n === 1 && folder.crc !== null) {
          digestsDefined.push(true)
          digests.push(folder.crc)
        } else {
          for (let s = 0; s < n; s++) {
            digestsDefined.push(false)
            digests.push(0)
          }
        }
      }
    }
    substreams = { numPerFolder, sizes, digestsDefined, digests }
    yield* fieldStep(
      anchor,
      scope,
      `${label}substreams`,
      numPerFolder.reduce((n, x) => n + x, 0),
      `files are slices of folder output (${numPerFolder.join(', ')} per folder)`,
      `${label}substreams: ${numPerFolder.join(', ')} per folder`,
    )
    if (pid !== K_END) throw new Error(`expected END after substreams info, got 0x${pid.toString(16)}`)
    pid = cursor.readByte()
  }

  if (pid !== K_END) throw new Error(`expected END after streams info, got 0x${pid.toString(16)}`)
  return { packPos, packSizes, folders, substreams }
}

/** Parse the (decoded) header body: streams + files. */
function* parseHeaderBody(
  cursor: ByteCursor,
  anchor: Anchor,
): Generator<DecodeStep, { streams: SevenzStreamsInfo | null; files: SevenzFileEntry[] }> {
  let pid = cursor.readByte()
  if (pid === K_ARCHIVE_PROPERTIES) {
    // Rare; skip the property list.
    for (;;) {
      const prop = cursor.readByte()
      if (prop === K_END) break
      cursor.readBytes(cursor.readNumber())
    }
    pid = cursor.readByte()
  }
  if (pid === K_ADDITIONAL_STREAMS) {
    throw new Error('additional streams info is not supported')
  }
  let streams: SevenzStreamsInfo | null = null
  if (pid === K_MAIN_STREAMS_INFO) {
    streams = yield* parseStreamsInfo(cursor, anchor, 'decoded', '')
    pid = cursor.readByte()
  }
  let files: SevenzFileEntry[] = []
  if (pid === K_FILES_INFO) {
    files = yield* parseFilesInfo(cursor, anchor)
    pid = cursor.readByte()
  }
  if (pid !== K_END) throw new Error(`expected END after header body, got 0x${pid.toString(16)}`)
  return { streams, files }
}

function* parseFilesInfo(
  cursor: ByteCursor,
  anchor: Anchor,
): Generator<DecodeStep, SevenzFileEntry[]> {
  const numFiles = cursor.readNumber()
  yield* fieldStep(
    anchor,
    'decoded',
    'num-files',
    numFiles,
    `${numFiles} entr${numFiles === 1 ? 'y' : 'ies'} in the archive`,
    `Files info: ${numFiles} entr${numFiles === 1 ? 'y' : 'ies'}`,
  )
  const files: SevenzFileEntry[] = Array.from({ length: numFiles }, (_, i) => ({
    index: i,
    name: null,
    isEmptyStream: false,
    isEmptyFile: false,
    attributes: null,
    folderIndex: null,
    outputStart: null,
    size: null,
    crc: null,
  }))
  let numEmptyStreams = 0

  for (;;) {
    const prop = cursor.readByte()
    if (prop === K_END) break
    const size = cursor.readNumber()
    const end = cursor.at + size
    if (end > cursor.bytes.length) throw new Error('truncated files-info property')
    if (prop === K_DUMMY) {
      cursor.at = end
      continue
    }
    const sub = new ByteCursor(cursor.bytes, cursor.at)
    switch (prop) {
      case K_EMPTY_STREAM: {
        const flags = sub.readBooleans(numFiles, false)
        flags.forEach((v, i) => (files[i]!.isEmptyStream = v))
        numEmptyStreams = flags.filter(Boolean).length
        yield* fieldStep(anchor, 'decoded', 'empty-streams', numEmptyStreams, `${numEmptyStreams} files without content (directories, or empty files)`, `${numEmptyStreams} empty streams (directories / empty files)`)
        break
      }
      case K_EMPTY_FILE: {
        const flags = sub.readBooleans(numEmptyStreams, false)
        let ei = 0
        for (const file of files) {
          if (file.isEmptyStream) file.isEmptyFile = flags[ei++] ?? false
        }
        break
      }
      case K_ANTI: {
        sub.readBooleans(numEmptyStreams, false)
        break
      }
      case K_NAME: {
        const external = sub.readByte()
        if (external !== 0) throw new Error('external name list is not supported')
        for (const file of files) {
          file.name = sub.readUtf16().replace(/\\/g, '/')
        }
        yield* fieldStep(anchor, 'decoded', 'names', files.length, 'UTF-16 names, backslashes normalized to forward slashes', `${files.length} names (first: ${files[0]?.name ?? '—'})`)
        break
      }
      case K_CTIME:
      case K_ATIME:
      case K_MTIME: {
        const defined = sub.readBooleans(numFiles, true)
        const external = sub.readByte()
        if (external !== 0) throw new Error('external time list is not supported')
        for (let i = 0; i < numFiles; i++) {
          if (defined[i]) sub.readUint64()
        }
        yield* fieldStep(anchor, 'decoded', `timestamps-${prop.toString(16)}`, defined.filter(Boolean).length, 'FILETIME values (100ns ticks since 1601)', `Timestamps present for ${defined.filter(Boolean).length} of ${numFiles} files`)
        break
      }
      case K_WIN_ATTRIBUTES: {
        const defined = sub.readBooleans(numFiles, true)
        const external = sub.readByte()
        if (external !== 0) throw new Error('external attribute list is not supported')
        for (let i = 0; i < numFiles; i++) {
          files[i]!.attributes = defined[i] ? sub.readUint32() : null
        }
        yield* fieldStep(anchor, 'decoded', 'attributes', defined.filter(Boolean).length, 'Windows file attributes (the directory bit lives here)', `Attributes present for ${defined.filter(Boolean).length} of ${numFiles} files`)
        break
      }
      case K_START_POS: {
        const defined = sub.readBooleans(numFiles, true)
        sub.readByte()
        for (let i = 0; i < numFiles; i++) {
          if (defined[i]) sub.readUint64()
        }
        break
      }
      default:
        // Unknown property: skip by size.
        break
    }
    cursor.at = end
  }
  return files
}

/** The signature header + (encoded) end header, as steps. */
export function* parseSevenzHeader(bytes: Uint8Array): Generator<DecodeStep, SevenzArchiveInfo> {
  if (bytes.length < 32) throw new Error('file too short to be 7z')
  for (let i = 0; i < 6; i++) {
    if (bytes[i] !== SEVENZ_MAGIC[i]) throw new Error('7z signature missing')
  }
  const versionMajor = bytes[6]!
  const versionMinor = bytes[7]!
  const startHeaderCrc =
    (bytes[8]! | (bytes[9]! << 8) | (bytes[10]! << 16) | (bytes[11]! << 24)) >>> 0
  let v = 0
  for (let i = 19; i >= 12; i--) v = v * 256 + bytes[i]!
  const nextHeaderOffset = v
  v = 0
  for (let i = 27; i >= 20; i--) v = v * 256 + bytes[i]!
  const nextHeaderSize = v
  const nextHeaderCrc =
    (bytes[28]! | (bytes[29]! << 8) | (bytes[30]! << 16) | (bytes[31]! << 24)) >>> 0

  yield {
    type: '7z:signature',
    category: '7zContainer',
    bitStart: 0,
    bitEnd: 64,
    versionMajor,
    versionMinor,
    description: `Signature "7z¼¯'" + version ${versionMajor}.${versionMinor}`,
  }
  yield* fieldStep(
    { bitStart: 64, bitEnd: 96 },
    'start',
    'start-header-crc',
    `0x${startHeaderCrc.toString(16).padStart(8, '0')}`,
    'CRC-32 over the 20-byte start header',
    `Start header CRC: 0x${startHeaderCrc.toString(16).padStart(8, '0')}`,
  )
  yield* fieldStep(
    { bitStart: 96, bitEnd: 160 },
    'start',
    'next-header-offset',
    nextHeaderOffset,
    `the end header sits at file byte ${(32 + nextHeaderOffset).toLocaleString()} (past all the data)`,
    `Next header offset: ${nextHeaderOffset.toLocaleString()}`,
  )
  yield* fieldStep(
    { bitStart: 160, bitEnd: 224 },
    'start',
    'next-header-size',
    nextHeaderSize,
    'the end header is a compressed stream describing the archive',
    `Next header size: ${nextHeaderSize.toLocaleString()} B`,
  )
  yield* fieldStep(
    { bitStart: 224, bitEnd: 256 },
    'start',
    'next-header-crc',
    `0x${nextHeaderCrc.toString(16).padStart(8, '0')}`,
    'CRC-32 over the (possibly still encoded) header bytes',
    `Next header CRC: 0x${nextHeaderCrc.toString(16).padStart(8, '0')}`,
  )

  const startCrc = new Crc32().update(bytes.subarray(12, 32)).finish()
  if (startCrc !== startHeaderCrc) {
    throw new Error(`start header CRC mismatch (stored 0x${startHeaderCrc.toString(16)}, computed 0x${startCrc.toString(16)})`)
  }

  const headerOffset = 32 + nextHeaderOffset
  if (headerOffset + nextHeaderSize > bytes.length) {
    throw new Error('end header extends past the end of the file')
  }
  const headerBytes = bytes.subarray(headerOffset, headerOffset + nextHeaderSize)
  const headerCrc = new Crc32().update(headerBytes).finish()
  if (headerCrc !== nextHeaderCrc) {
    throw new Error(`end header CRC mismatch (stored 0x${nextHeaderCrc.toString(16)}, computed 0x${headerCrc.toString(16)})`)
  }

  const cursor = new ByteCursor(headerBytes)
  const pid = cursor.readByte()
  if (pid === K_HEADER) {
    // A raw (uncompressed) header.
    const anchor = { bitStart: headerOffset * 8, bitEnd: (headerOffset + nextHeaderSize) * 8 }
    yield* fieldStep(anchor, 'decoded', 'header-type', 'raw', 'this archive stores its header uncompressed', 'Raw header (kHeader)')
    const { streams, files } = yield* parseHeaderBody(cursor, anchor)
    return finishArchive({ versionMajor, versionMinor, startHeaderCrc, nextHeaderOffset, nextHeaderSize, nextHeaderCrc, headerOffset, streams, files })
  }
  if (pid !== K_ENCODED_HEADER) {
    throw new Error(`unknown header type 0x${pid.toString(16)}`)
  }

  // The encoded header: a StreamsInfo for the header's own compressed
  // stream, which we must decode before we can read the real header.
  const encodedAnchor = { bitStart: headerOffset * 8, bitEnd: (headerOffset + nextHeaderSize) * 8 }
  yield* fieldStep(encodedAnchor, 'decoded', 'header-type', 'encoded', 'the file list itself is compressed — decode it first', 'Encoded header (kEncodedHeader): the archive metadata is itself compressed')
  const info = yield* parseStreamsInfo(cursor, encodedAnchor, 'encoded', 'header-')

  // Resolve the header folder's pack streams: they live in the data
  // area at 32 + packPos (relative offsets). One folder for the header.
  const headerFolder = info.folders[0]
  if (!headerFolder) throw new Error('encoded header without a folder')
  let packAt = 32 + info.packPos
  for (let i = 0; i < info.packSizes.length; i++) {
    const size = info.packSizes[i]!
    headerFolder.packStreamIndices.push(i)
    headerFolder.packStreamStart = packAt
    headerFolder.packStreamLength = size
    packAt += size
  }

  // Decode the header folder (steps come from the shared LZMA engines,
  // anchored to the header's pack stream bytes in the file).
  const decoded = yield* decodeSevenzFolderSteps(bytes, info, 0, 'the end header')
  if (decoded.output.length !== headerFolder.unpackSize) {
    throw new Error(`encoded header decoded to ${decoded.output.length} B, header promised ${headerFolder.unpackSize}`)
  }

  const decodedCursor = new ByteCursor(decoded.output)
  const decodedPid = decodedCursor.readByte()
  if (decodedPid !== K_HEADER) {
    throw new Error(`decoded header does not start with kHeader (got 0x${decodedPid.toString(16)})`)
  }
  const decodedAnchor = {
    bitStart: headerFolder.packStreamStart * 8,
    bitEnd: (headerFolder.packStreamStart + headerFolder.packStreamLength) * 8,
  }
  const { streams, files } = yield* parseHeaderBody(decodedCursor, decodedAnchor)
  return finishArchive({ versionMajor, versionMinor, startHeaderCrc, nextHeaderOffset, nextHeaderSize, nextHeaderCrc, headerOffset, streams, files })
}
