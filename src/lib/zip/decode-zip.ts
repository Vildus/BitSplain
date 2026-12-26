/**
 * Instrumented ZIP (PKWARE APPNOTE) decoder.
 *
 * Two phases, mirroring what real tools do:
 *
 * 1. Container pass (eager, cheap — never touches compressed data): scan for
 *    the End Of Central Directory, read its fields, and walk the central
 *    directory to list every file. This is exactly how `unzip -l` works.
 *
 * 2. Entry pass (lazy, on demand, cached by the caller): read one entry's
 *    local file header, decompress its data with the shared DEFLATE decoder
 *    (or pass stored bytes through), read the data descriptor if present,
 *    and verify CRC-32 + sizes.
 */
import { BitReader } from '../bit-reader'
import { decodeBzip2Steps } from '../bzip2/decode-bzip2'
import { crc32 } from '../crc32'
import { DecodeError, decodeDeflateStream } from '../deflate/decode-deflate'
import { replayOutput } from '../model'
import { OutputBuffer } from '../output-buffer'
import { decodeXzSteps } from '../xz/decode-xz'
import { decodeZstdSteps } from '../zstd/decode-zstd'
import type { DecodeStep, ZipLocalHeaderField, ZipEocdField } from '../steps'
import { decodeZipLzmaEntry, type ZipLzmaHeader } from './zip-lzma'

// Signatures (little-endian byte sequences in the file).
export const LOCAL_HEADER_SIG = [0x50, 0x4b, 0x03, 0x04] as const
const CD_ENTRY_SIG = [0x50, 0x4b, 0x01, 0x02] as const
const EOCD_SIG = [0x50, 0x4b, 0x05, 0x06] as const
const DATA_DESCRIPTOR_SIG = [0x50, 0x4b, 0x07, 0x08] as const

/** EOCD is at least 22 bytes; the trailing comment at most 64 KiB. */
const EOCD_MIN_SIZE = 22
const EOCD_MAX_COMMENT = 65535

// General purpose bit flags.
export const FLAG_ENCRYPTED = 0x0001
export const FLAG_DATA_DESCRIPTOR = 0x0008
export const FLAG_UTF8 = 0x0800

export const METHOD_STORED = 0
export const METHOD_DEFLATE = 8
export const METHOD_BZIP2 = 12
export const METHOD_LZMA = 14
/** zstd's original ID, deprecated by APPNOTE 6.3.8 (use 93) — same data. */
export const METHOD_ZSTD_DEPRECATED = 20
export const METHOD_ZSTD = 93
export const METHOD_XZ = 95

/** The methods this app can actually decode — the UI's supported badge. */
export const SUPPORTED_ZIP_METHODS: ReadonlySet<number> = new Set([
  METHOD_STORED,
  METHOD_DEFLATE,
  METHOD_BZIP2,
  METHOD_LZMA,
  METHOD_ZSTD_DEPRECATED,
  METHOD_ZSTD,
  METHOD_XZ,
])

export function isZipMethodSupported(method: number): boolean {
  return SUPPORTED_ZIP_METHODS.has(method)
}

export interface ZipEntryInfo {
  index: number
  name: string
  isDirectory: boolean
  method: number
  flags: number
  /** Raw 32-bit DOS date/time (time in the low word, date in the high word). */
  mtimeDos: number
  /** Decoded mtime in ms since epoch (null when not stored). */
  mtimeMs: number | null
  crc32: number
  compressedSize: number
  uncompressedSize: number
  localHeaderOffset: number
  versionMadeBy: number
  versionNeeded: number
  comment?: string
  extraLength: number
}

export interface ZipContainerInfo {
  eocdOffset: number
  prefixBytes: number
  comment: string
  entryCount: number
  cdSize: number
  cdOffset: number
}

function readUInt16LE(b: Uint8Array, offset: number): number {
  return (b[offset]! | (b[offset + 1]! << 8)) >>> 0
}

function readUInt32LE(b: Uint8Array, offset: number): number {
  return (b[offset]! | (b[offset + 1]! << 8) | (b[offset + 2]! << 16) | (b[offset + 3]! << 24)) >>> 0
}

function matches(bytes: Uint8Array, offset: number, sig: readonly number[]): boolean {
  return sig.every((b, i) => bytes[offset + i] === b)
}

function decodeName(bytes: Uint8Array, offset: number, length: number, utf8: boolean): string {
  const slice = bytes.subarray(offset, offset + length)
  if (utf8) return new TextDecoder('utf-8', { fatal: false }).decode(slice)
  return [...slice].map((b) => String.fromCharCode(b)).join('')
}

/** DOS date/time (local header + CD use it) → ms since epoch. */
export function dosToMsEpoch(mtimeDos: number): number | null {
  const time = mtimeDos & 0xffff
  const date = mtimeDos >>> 16
  if (time === 0 && date === 0) return null
  const seconds = (time & 0x1f) * 2
  const minutes = (time >> 5) & 0x3f
  const hours = (time >> 11) & 0x1f
  const day = date & 0x1f
  const month = (date >> 5) & 0x0f
  const year = 1980 + ((date >> 9) & 0x7f)
  if (month < 1 || day < 1) return null
  return Date.UTC(year, month - 1, day, hours, minutes, seconds)
}

export function formatDosTime(mtimeDos: number): string {
  const ms = dosToMsEpoch(mtimeDos)
  return ms === null ? 'not stored' : new Date(ms).toISOString()
}

export function methodName(method: number): string {
  switch (method) {
    case METHOD_STORED:
      return 'stored (no compression)'
    case METHOD_DEFLATE:
      return 'DEFLATE'
    case 1:
      return 'Shrunk'
    case 9:
      return 'Deflate64'
    case METHOD_BZIP2:
      return 'bzip2'
    case METHOD_LZMA:
      return 'LZMA'
    case METHOD_ZSTD_DEPRECATED:
      return 'Zstandard (deprecated method ID 20)'
    case METHOD_ZSTD:
      return 'Zstandard'
    case METHOD_XZ:
      return 'XZ'
    case 98:
      return 'PPMd'
    case 99:
      return 'AES encryption'
    default:
      return `unknown (${method})`
  }
}

/** Find the EOCD by scanning backwards (supports prefixed/self-extracting zips). */
export function findEocd(bytes: Uint8Array): number {
  const minOffset = Math.max(0, bytes.length - EOCD_MIN_SIZE - EOCD_MAX_COMMENT)
  for (let offset = bytes.length - EOCD_MIN_SIZE; offset >= minOffset; offset--) {
    if (matches(bytes, offset, EOCD_SIG)) return offset
  }
  return -1
}

export interface ZipContainerResult {
  container: ZipContainerInfo
  entries: ZipEntryInfo[]
}

/**
 * Phase 1: the container pass. Cheap by design — one step per EOCD field
 * plus one step per central directory entry; compressed data is untouched.
 */
export function* decodeZipContainerSteps(
  bytes: Uint8Array,
): Generator<DecodeStep, ZipContainerResult> {
  const scannedFrom = Math.max(0, bytes.length - EOCD_MIN_SIZE - EOCD_MAX_COMMENT)
  const eocdOffset = findEocd(bytes)

  if (eocdOffset < 0 || eocdOffset + EOCD_MIN_SIZE > bytes.length) {
    yield {
      type: 'decode:error',
      category: 'error',
      bitStart: scannedFrom * 8,
      bitEnd: bytes.length * 8,
      stage: 'zip container',
      message: 'End Of Central Directory signature (50 4B 05 06) not found — not a zip file',
      description: 'EOCD search failed: scanned the last 64 KiB of the file, no 50 4B 05 06 signature',
    }
    return { container: { eocdOffset: -1, prefixBytes: 0, comment: '', entryCount: 0, cdSize: 0, cdOffset: 0 }, entries: [] }
  }

  const prefixBytes = 0 // real prefix (SFX stub) is derived from the CD below
  yield {
    type: 'zip:eocd-search',
    category: 'zipContainer',
    bitStart: scannedFrom * 8,
    bitEnd: eocdOffset * 8,
    foundOffset: eocdOffset,
    scannedFrom,
    prefixBytes,
    description: `Scanned backwards from the end of the file and found the End Of Central Directory at byte ${eocdOffset} (searched ${bytes.length - eocdOffset} bytes)`,
  }

  // ---- EOCD fields ----
  const eocd = bytes.subarray(eocdOffset)
  const field = (
    fld: ZipEocdField,
    raw: number[],
    value: number | string | undefined,
    meaning: string,
    byteOffset: number,
  ): DecodeStep => ({
    type: 'zip:eocd-field',
    category: 'zipContainer',
    bitStart: byteOffset * 8,
    bitEnd: (byteOffset + raw.length) * 8,
    field: fld,
    raw,
    value,
    meaning,
    description: `EOCD: ${meaning}`,
  })
  const at = eocdOffset + 4 // past the signature

  const disk = readUInt16LE(eocd, 4)
  yield field('disk', [...eocd.subarray(4, 6)], disk, `disk number ${disk} (multi-disk archives are not supported)`, at)
  const cdDisk = readUInt16LE(eocd, 6)
  yield field('cd-disk', [...eocd.subarray(6, 8)], cdDisk, `central directory starts on disk ${cdDisk}`, at + 2)
  const entriesDisk = readUInt16LE(eocd, 8)
  yield field(
    'entries-disk',
    [...eocd.subarray(8, 10)],
    entriesDisk,
    `${entriesDisk} entr${entriesDisk === 1 ? 'y' : 'ies'} on this disk`,
    at + 4,
  )
  const entriesTotal = readUInt16LE(eocd, 10)
  yield field(
    'entries-total',
    [...eocd.subarray(10, 12)],
    entriesTotal,
    `${entriesTotal} entries in the whole archive`,
    at + 6,
  )
  const cdSize = readUInt32LE(eocd, 12)
  yield field('cd-size', [...eocd.subarray(12, 16)], cdSize, `central directory is ${cdSize} bytes long`, at + 8)
  const cdOffset = readUInt32LE(eocd, 16)
  yield field(
    'cd-offset',
    [...eocd.subarray(16, 20)],
    cdOffset,
    `central directory starts at byte ${cdOffset}`,
    at + 12,
  )
  const commentLen = readUInt16LE(eocd, 20)
  const comment = commentLen > 0 ? decodeName(eocd, 22, commentLen, true) : ''
  yield field(
    'comment',
    [...eocd.subarray(20, 22), ...eocd.subarray(22, 22 + Math.min(commentLen, 64))],
    comment || undefined,
    commentLen > 0 ? `archive comment: "${comment}"` : 'no archive comment',
    at + 16,
  )

  // ---- validation ----
  if (disk !== 0 || cdDisk !== 0) {
    yield {
      type: 'decode:error',
      category: 'error',
      bitStart: eocdOffset * 8,
      bitEnd: eocdOffset * 8,
      stage: 'zip container',
      message: 'multi-disk archives are not supported',
      description: 'Multi-disk archive (EOCD disk numbers are non-zero) — not supported',
    }
    return { container: { eocdOffset, prefixBytes: 0, comment, entryCount: 0, cdSize, cdOffset }, entries: [] }
  }
  if (entriesDisk !== entriesTotal) {
    yield {
      type: 'decode:error',
      category: 'error',
      bitStart: eocdOffset * 8,
      bitEnd: eocdOffset * 8,
      stage: 'zip container',
      message: `EOCD entry counts disagree (${entriesDisk} on disk vs ${entriesTotal} total)`,
      description: `EOCD entry counts disagree (${entriesDisk} on disk vs ${entriesTotal} total)`,
    }
    return { container: { eocdOffset, prefixBytes: 0, comment, entryCount: 0, cdSize, cdOffset }, entries: [] }
  }
  if (entriesTotal === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    yield {
      type: 'decode:error',
      category: 'error',
      bitStart: eocdOffset * 8,
      bitEnd: eocdOffset * 8,
      stage: 'zip container',
      message: 'zip64 archive detected (0xFFFFFFFF sentinels in the EOCD) — not supported',
      description: 'zip64 archive detected — the 64-bit central directory format is not supported yet',
    }
    return { container: { eocdOffset, prefixBytes: 0, comment, entryCount: 0, cdSize, cdOffset }, entries: [] }
  }
  if (cdOffset + cdSize > bytes.length) {
    yield {
      type: 'decode:error',
      category: 'error',
      bitStart: eocdOffset * 8,
      bitEnd: eocdOffset * 8,
      stage: 'zip container',
      message: `central directory (${cdOffset}+${cdSize}) extends past the end of the file`,
      description: `Central directory (${cdOffset}+${cdSize}) extends past the end of the file`,
    }
    return { container: { eocdOffset, prefixBytes: 0, comment, entryCount: 0, cdSize, cdOffset }, entries: [] }
  }

  // ---- central directory walk ----
  const entries: ZipEntryInfo[] = []
  let cursor = cdOffset
  for (let entryIndex = 0; entryIndex < entriesTotal; entryIndex++) {
    if (!matches(bytes, cursor, CD_ENTRY_SIG)) {
      yield {
        type: 'decode:error',
        category: 'error',
        bitStart: cursor * 8,
        bitEnd: (cursor + 4) * 8,
        stage: 'zip container',
        message: `expected central directory entry signature (50 4B 01 02) at byte ${cursor}`,
        description: `Expected a central directory entry at byte ${cursor} but the signature is wrong`,
      }
      break
    }
    const versionMadeBy = readUInt16LE(bytes, cursor + 4)
    const versionNeeded = readUInt16LE(bytes, cursor + 6)
    const flags = readUInt16LE(bytes, cursor + 8)
    const method = readUInt16LE(bytes, cursor + 10)
    const mtimeDos = readUInt32LE(bytes, cursor + 12)
    const entryCrc = readUInt32LE(bytes, cursor + 16)
    const compressedSize = readUInt32LE(bytes, cursor + 20)
    const uncompressedSize = readUInt32LE(bytes, cursor + 24)
    const nameLen = readUInt16LE(bytes, cursor + 28)
    const extraLen = readUInt16LE(bytes, cursor + 30)
    const commentLen2 = readUInt16LE(bytes, cursor + 32)
    const localHeaderOffset = readUInt32LE(bytes, cursor + 42)
    const name = decodeName(bytes, cursor + 46, nameLen, !!(flags & FLAG_UTF8))
    const entryComment =
      commentLen2 > 0 ? decodeName(bytes, cursor + 46 + nameLen + extraLen, commentLen2, !!(flags & FLAG_UTF8)) : undefined
    const isDirectory = name.endsWith('/')

    const info: ZipEntryInfo = {
      index: entryIndex,
      name,
      isDirectory,
      method,
      flags,
      mtimeDos,
      mtimeMs: dosToMsEpoch(mtimeDos),
      crc32: entryCrc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      versionMadeBy,
      versionNeeded,
      comment: entryComment,
      extraLength: extraLen,
    }
    entries.push(info)

    const flagNames: string[] = []
    if (flags & FLAG_ENCRYPTED) flagNames.push('encrypted')
    if (flags & FLAG_DATA_DESCRIPTOR) flagNames.push('data descriptor')
    if (flags & FLAG_UTF8) flagNames.push('UTF-8 name')

    yield {
      type: 'zip:cd-entry',
      category: 'zipContainer',
      bitStart: cursor * 8,
      bitEnd: (cursor + 46 + nameLen + extraLen + commentLen2) * 8,
      entryIndex,
      name,
      versionMadeBy,
      versionNeeded,
      flags,
      method,
      mtimeDos,
      crc32: entryCrc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
      comment: entryComment,
      isDirectory,
      description: `Entry #${entryIndex}: "${name}"${isDirectory ? ' (directory)' : ''} — ${methodName(method)}, ${compressedSize} → ${uncompressedSize} bytes${flagNames.length ? `, flags: ${flagNames.join(', ')}` : ''}${entryComment ? `, comment: "${entryComment}"` : ''}, local header at byte ${localHeaderOffset}`,
    }

    cursor += 46 + nameLen + extraLen + commentLen2
  }

  const firstLocal = entries.length > 0 ? entries[0]!.localHeaderOffset : 0
  return {
    container: { eocdOffset, prefixBytes: firstLocal, comment, entryCount: entries.length, cdSize, cdOffset },
    entries,
  }
}

export interface ZipEntryDecodeResult {
  steps: DecodeStep[]
  output: Uint8Array
  error?: string
  /**
   * For entries compressed with an inner codec (bzip2/zstd/LZMA/xz):
   * what it is and where its steps live, so the model layer can build
   * the inner format's aggregate model for the entry scope.
   */
  inner?: ZipEntryInner
}

export type ZipInnerKind = 'bzip2' | 'zstd' | 'lzma' | 'xz'

export interface ZipEntryInner {
  kind: ZipInnerKind
  /** Step log range [stepStart, stepEnd) within the entry's steps. */
  stepStart: number
  stepEnd: number
  /** The inner decoder's return value (aggregate inputs), when it has one. */
  result?: unknown
  /** Method-14 LZMA header (props, version) — for the LZMA model. */
  lzmaHeader?: ZipLzmaHeader
}

/**
 * Shift a step emitted by an inner decoder (which was handed the entry's
 * subarray) from subarray-relative to absolute file positions, so the
 * timeline, hex dump and output replay all agree with the zip's own steps.
 *
 * `byteOffset` fields are input positions on exactly five inner step types
 * (zstd frame-start/raw-block, lzma2 uncompressed-chunk, xz stream/block
 * start) — `outputStart` and friends are output positions and stay.
 */
function rebaseStep(step: DecodeStep, deltaBytes: number): DecodeStep {
  const deltaBits = deltaBytes * 8
  const shifted = {
    ...step,
    bitStart: step.bitStart + deltaBits,
    bitEnd: step.bitEnd + deltaBits,
  } as DecodeStep & { byteOffset?: number }
  if (typeof shifted.byteOffset === 'number') {
    shifted.byteOffset = shifted.byteOffset + deltaBytes
  }
  return shifted
}

/**
 * Phase 2: the lazy per-entry pass. Decompresses exactly one entry,
 * emitting local-header steps, the DEFLATE stream (or stored copy),
 * the data descriptor, and verification.
 */
export function* decodeZipEntrySteps(
  bytes: Uint8Array,
  entry: ZipEntryInfo,
): Generator<DecodeStep, ZipEntryDecodeResult> {
  const steps: DecodeStep[] = []
  const emit = function* (step: DecodeStep): Generator<DecodeStep> {
    steps.push(step)
    yield step
  }

  const out = new OutputBuffer()
  let ok = true
  let error: string | undefined
  let resultInner: ZipEntryInner | undefined

  try {
    yield* emit({
      type: 'zip:entry-start',
      category: 'structure',
      bitStart: entry.localHeaderOffset * 8,
      bitEnd: entry.localHeaderOffset * 8,
      entryIndex: entry.index,
      name: entry.name,
      description: `Entry "${entry.name}": local file header at byte ${entry.localHeaderOffset}`,
    })

    const h = entry.localHeaderOffset
    if (h + 30 > bytes.length || !matches(bytes, h, LOCAL_HEADER_SIG)) {
      throw new DecodeError(`local file header signature (50 4B 03 04) not found at byte ${h}`, h * 8)
    }

    const lf = (
      fld: ZipLocalHeaderField,
      raw: number[],
      value: number | string | undefined,
      meaning: string,
      centralValue: number | string | undefined,
      byteOffset: number,
    ) =>
      emit({
        type: 'zip:local-header-field',
        category: 'zipContainer',
        bitStart: byteOffset * 8,
        bitEnd: (byteOffset + raw.length) * 8,
        entryIndex: entry.index,
        field: fld,
        raw,
        value,
        centralValue,
        meaning,
        description: `Local header: ${meaning}${centralValue !== undefined && centralValue !== value ? ` — central directory says ${centralValue}` : ''}`,
      })

    const versionNeeded = readUInt16LE(bytes, h + 4)
    const flags = readUInt16LE(bytes, h + 6)
    const method = readUInt16LE(bytes, h + 8)
    const mtimeDos = readUInt32LE(bytes, h + 10)
    const localCrc = readUInt32LE(bytes, h + 14)
    const localCsize = readUInt32LE(bytes, h + 18)
    const localUsize = readUInt32LE(bytes, h + 22)
    const nameLen = readUInt16LE(bytes, h + 26)
    const extraLen = readUInt16LE(bytes, h + 28)
    const localName = decodeName(bytes, h + 30, nameLen, !!(flags & FLAG_UTF8))

    const dataOffset = h + 30 + nameLen + extraLen

    yield* lf('signature', [...bytes.subarray(h, h + 4)], '50 4B 03 04', 'local file header signature', undefined, h)
    yield* lf('version-needed', [...bytes.subarray(h + 4, h + 6)], versionNeeded, `version ${versionNeeded >> 8}.${versionNeeded & 0xff} needed to extract`, entry.versionNeeded, h + 4)
    yield* lf('flags', [...bytes.subarray(h + 6, h + 8)], flags, flags === 0 ? 'no flags set' : `flags 0x${flags.toString(16).padStart(4, '0')}`, entry.flags, h + 6)
    yield* lf('method', [...bytes.subarray(h + 8, h + 10)], method, methodName(method), entry.method, h + 8)
    yield* lf('mtime', [...bytes.subarray(h + 10, h + 14)], mtimeDos, `last modified ${formatDosTime(mtimeDos)}`, entry.mtimeDos, h + 10)
    yield* lf('crc', [...bytes.subarray(h + 14, h + 18)], localCrc, `CRC-32 0x${localCrc.toString(16).padStart(8, '0')}${flags & FLAG_DATA_DESCRIPTOR ? ' (placeholder — real value follows the data as a descriptor)' : ''}`, entry.crc32, h + 14)
    yield* lf('compressed-size', [...bytes.subarray(h + 18, h + 22)], localCsize, `${localCsize} bytes compressed${flags & FLAG_DATA_DESCRIPTOR ? ' (placeholder — real value follows the data)' : ''}`, entry.compressedSize, h + 18)
    yield* lf('uncompressed-size', [...bytes.subarray(h + 22, h + 26)], localUsize, `${localUsize} bytes uncompressed${flags & FLAG_DATA_DESCRIPTOR ? ' (placeholder — real value follows the data)' : ''}`, entry.uncompressedSize, h + 22)
    yield* lf('name', [...bytes.subarray(h + 26, h + 28)], localName, `file name "${localName}" (${nameLen} bytes)`, entry.name, h + 26)
    yield* lf('extra', [...bytes.subarray(h + 28, h + 30)], extraLen, `${extraLen} bytes of extra field data`, entry.extraLength, h + 28)

    if (flags & FLAG_ENCRYPTED) {
      throw new DecodeError('entry is encrypted (flag bit 0) — encrypted entries are not supported', h * 8)
    }

    if (entry.isDirectory) {
      // Directory entries carry no data.
      yield* emit({
        type: 'zip:entry-verify',
        category: 'zipContainer',
        bitStart: h * 8,
        bitEnd: dataOffset * 8,
        entryIndex: entry.index,
        crcExpected: entry.crc32,
        crcActual: 0,
        crcOk: entry.crc32 === 0,
        sizeExpected: entry.uncompressedSize,
        sizeActual: 0,
        sizeOk: entry.uncompressedSize === 0,
        description: `Directory entry — no data, nothing to verify`,
      })
      yield* emit({
        type: 'zip:entry-end',
        category: 'structure',
        bitStart: h * 8,
        bitEnd: dataOffset * 8,
        entryIndex: entry.index,
        name: entry.name,
        ok: true,
        description: `Entry "${entry.name}" complete: directory, no data`,
      })
      return { steps, output: out.bytes() }
    }

    if (method === METHOD_STORED) {
      if (dataOffset + entry.compressedSize > bytes.length) {
        throw new DecodeError(`stored data (${entry.compressedSize} bytes) extends past the end of the file`, dataOffset * 8)
      }
      const data = bytes.subarray(dataOffset, dataOffset + entry.compressedSize)
      yield* emit({
        type: 'zip:stored-entry',
        category: 'token',
        bitStart: dataOffset * 8,
        bitEnd: (dataOffset + entry.compressedSize) * 8,
        entryIndex: entry.index,
        byteOffset: dataOffset,
        length: entry.compressedSize,
        outputStart: 0,
        description: `Copy ${entry.compressedSize} stored bytes verbatim into the output`,
      })
      out.pushBytes(data)
    } else if (method === METHOD_DEFLATE) {
      // Bounded to this entry's compressed data — never reads into the next entry.
      const reader = new BitReader(bytes, dataOffset * 8, (dataOffset + entry.compressedSize) * 8)
      for (const step of decodeDeflateStream(reader, out, { historyStart: 0, streamIndex: entry.index })) {
        steps.push(step)
        yield step
      }
    } else if (
      method === METHOD_BZIP2 ||
      method === METHOD_ZSTD ||
      method === METHOD_ZSTD_DEPRECATED ||
      method === METHOD_XZ
    ) {
      // Inner codecs: the entry data is a standard bzip2 / zstd / xz
      // stream (method 20 is the deprecated pre-6.3.8 zstd ID — same
      // data). Bounded to this entry, never reads into the next one.
      if (dataOffset + entry.compressedSize > bytes.length) {
        throw new DecodeError(
          `${methodName(method)} data (${entry.compressedSize} bytes) extends past the end of the file`,
          dataOffset * 8,
        )
      }
      const kind: ZipInnerKind =
        method === METHOD_BZIP2 ? 'bzip2' : method === METHOD_XZ ? 'xz' : 'zstd'
      const sub = bytes.subarray(dataOffset, dataOffset + entry.compressedSize)
      const generator =
        method === METHOD_BZIP2
          ? decodeBzip2Steps(sub)
          : method === METHOD_XZ
            ? decodeXzSteps(sub)
            : decodeZstdSteps(sub)
      const stepStart = steps.length
      // Manual drain: the generator's return value feeds the inner model.
      const iterator = generator[Symbol.iterator]()
      let innerResult: unknown
      while (true) {
        const next = iterator.next()
        if (next.done) {
          innerResult = next.value
          break
        }
        const step = rebaseStep(next.value, dataOffset)
        steps.push(step)
        yield step
      }
      // The inner decoder wrote into its own buffer; replay the entry's
      // output from the step log — the single-source-of-truth invariant,
      // and a consistency check for the inner decode for free.
      out.pushBytes(replayOutput(bytes, steps.slice(stepStart)))
      resultInner = { kind, stepStart, stepEnd: steps.length, result: innerResult }
    } else if (method === METHOD_LZMA) {
      // Method 14: the 4+5-byte data header (version, prop size, props)
      // then the raw range-coded stream — the directory knows the size.
      const stepStart = steps.length
      const header = yield* decodeZipLzmaEntry(
        bytes,
        dataOffset,
        dataOffset + entry.compressedSize,
        entry.index,
        entry.uncompressedSize,
        out,
      )
      resultInner = { kind: 'lzma', stepStart, stepEnd: steps.length, lzmaHeader: header }
    } else {
      throw new DecodeError(
        `unsupported compression method ${method} (${methodName(method)}) — supported: stored, DEFLATE, bzip2, LZMA, zstd and xz`,
        (h + 8) * 8,
      )
    }

    // ---- data descriptor (streaming zips: flag bit 3) ----
    if (entry.flags & FLAG_DATA_DESCRIPTOR) {
      // The descriptor follows the compressed data at dataOffset + compressedSize.
      const ddOffset = dataOffset + entry.compressedSize
      const hasSignature = matches(bytes, ddOffset, DATA_DESCRIPTOR_SIG)
      const dd = ddOffset + (hasSignature ? 4 : 0)
      const ddCrc = readUInt32LE(bytes, dd)
      const ddCsize = readUInt32LE(bytes, dd + 4)
      const ddUsize = readUInt32LE(bytes, dd + 8)
      yield* emit({
        type: 'zip:data-descriptor',
        category: 'zipContainer',
        bitStart: ddOffset * 8,
        bitEnd: (dd + 12) * 8,
        entryIndex: entry.index,
        hasSignature,
        crc32: ddCrc,
        compressedSize: ddCsize,
        uncompressedSize: ddUsize,
        description: `Data descriptor${hasSignature ? ' (50 4B 07 08 signature)' : ' (no signature)'}: CRC-32 0x${ddCrc.toString(16).padStart(8, '0')}, ${ddCsize} compressed, ${ddUsize} uncompressed`,
      })
    }

    // ---- verification (the central directory is authoritative) ----
    const output = out.bytes()
    const crcActual = crc32(output)
    const crcOk = crcActual === entry.crc32
    const sizeOk = output.length === entry.uncompressedSize
    yield* emit({
      type: 'zip:entry-verify',
      category: 'zipContainer',
      bitStart: (dataOffset + entry.compressedSize) * 8,
      bitEnd: (dataOffset + entry.compressedSize) * 8,
      entryIndex: entry.index,
      crcExpected: entry.crc32,
      crcActual,
      crcOk,
      sizeExpected: entry.uncompressedSize,
      sizeActual: output.length,
      sizeOk,
      description: `Verify: CRC-32 ${crcOk ? 'matches' : 'MISMATCHES'} (stored ${entry.crc32.toString(16).padStart(8, '0')}, computed ${crcActual.toString(16).padStart(8, '0')}); size ${sizeOk ? 'matches' : 'MISMATCHES'} (stored ${entry.uncompressedSize}, actual ${output.length})`,
    })
    if (!crcOk || !sizeOk) ok = false

    yield* emit({
      type: 'zip:entry-end',
      category: 'structure',
      bitStart: entry.localHeaderOffset * 8,
      bitEnd: (dataOffset + entry.compressedSize) * 8,
      entryIndex: entry.index,
      name: entry.name,
      ok,
      description: `Entry "${entry.name}" complete${ok ? '' : ' (with verification failures)'}: ${output.length} bytes out`,
    })

    return { steps, output: out.bytes(), inner: resultInner }
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught)
    const bitPos = caught instanceof DecodeError ? caught.bitPosition : entry.localHeaderOffset * 8
    yield* emit({
      type: 'decode:error',
      category: 'error',
      bitStart: bitPos,
      bitEnd: bitPos,
      stage: 'entry decode',
      message: error,
      description: `Entry decode error for "${entry.name}": ${error}`,
    })
    ok = false
    return { steps, output: out.bytes(), error, inner: resultInner }
  }
}
