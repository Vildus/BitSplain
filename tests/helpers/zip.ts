/**
 * ZipWriter: builds zip files byte-precisely for tests — full control over
 * every header field, so we can craft edge cases (data descriptors, wrong
 * CRCs, encrypted flags, unsupported methods, SFX prefixes) that real tools
 * won't emit.
 */
import { crc32 as zlibCrc32, deflateRawSync } from 'node:zlib'

export interface ZipWriterEntry {
  name: string
  data: Uint8Array
  method?: number // default 8 (deflate); 0 = stored; others as-is
  flags?: number
  /** Override the CRC stored in the CD/local header (default: real CRC). */
  crcOverride?: number
  /** Override sizes stored in the central directory. */
  compressedSizeOverride?: number
  uncompressedSizeOverride?: number
  comment?: string
  /** DOS date/time to store. */
  mtimeDos?: number
}

export interface ZipWriterOptions {
  /** Bytes prepended before the first local header (SFX stub). */
  prefix?: Uint8Array
  /** Archive comment. */
  comment?: string
  /** Corrupt the EOCD entry count (defaults to the true count). */
  entryCountOverride?: number
}

function u16(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff]
}

function u32(value: number): number[] {
  return [value & 0xff, (value >> 8) & 0xff, (value >> 16) & 0xff, (value >>> 24) & 0xff]
}

function textBytes(text: string): number[] {
  return [...new TextEncoder().encode(text)]
}

export function crc32Of(data: Uint8Array): number {
  return zlibCrc32(Buffer.from(data)) >>> 0
}

export function deflate(data: Uint8Array): Uint8Array {
  return deflateRawSync(Buffer.from(data), { level: 9 })
}

export function dosTime(year: number, month: number, day: number, hour = 12, minute = 0, second = 0): number {
  const date = ((year - 1980) << 9) | (month << 5) | day
  const time = (hour << 11) | (minute << 5) | (second >> 1)
  return ((date << 16) | time) >>> 0
}

/** Build a complete zip archive. */
export function buildZip(entries: ZipWriterEntry[], options: ZipWriterOptions = {}): Uint8Array {
  const out: number[] = []
  const prefix = options.prefix ? [...options.prefix] : []
  out.push(...prefix)

  const localOffsets: number[] = []
  const compact: { name: number[]; method: number; flags: number; crc: number; csize: number; usize: number; comment?: number[]; mtimeDos: number }[] = []

  for (const entry of entries) {
    const method = entry.method ?? 8
    const isDirectory = entry.name.endsWith('/')
    const data = entry.method === 0 || isDirectory ? entry.data : deflate(entry.data)
    const crc = entry.crcOverride ?? crc32Of(entry.data)
    const csize = entry.compressedSizeOverride ?? data.length
    const usize = entry.uncompressedSizeOverride ?? entry.data.length
    const flags = entry.flags ?? 0
    const name = textBytes(entry.name)
    const mtimeDos = entry.mtimeDos ?? dosTime(2024, 11, 13)

    localOffsets.push(out.length)
    compact.push({ name, method, flags, crc, csize, usize, comment: entry.comment ? textBytes(entry.comment) : undefined, mtimeDos })

    out.push(0x50, 0x4b, 0x03, 0x04) // local header signature
    out.push(...u16(20)) // version needed
    out.push(...u16(flags))
    out.push(...u16(method))
    out.push(...u32(mtimeDos))
    out.push(...u32(flags & 0x0008 ? 0 : crc))
    out.push(...u32(flags & 0x0008 ? 0 : csize))
    out.push(...u32(flags & 0x0008 ? 0 : usize))
    out.push(...u16(name.length))
    out.push(...u16(0)) // extra len
    out.push(...name)
    out.push(...data)

    // Data descriptor after the data when flag bit 3 is set.
    if (flags & 0x0008) {
      out.push(0x50, 0x4b, 0x07, 0x08)
      out.push(...u32(crc), ...u32(csize), ...u32(usize))
    }
  }

  const cdStart = out.length
  for (let i = 0; i < compact.length; i++) {
    const e = compact[i]!
    out.push(0x50, 0x4b, 0x01, 0x02) // CD signature
    out.push(...u16(20)) // version made by
    out.push(...u16(20)) // version needed
    out.push(...u16(e.flags))
    out.push(...u16(e.method))
    out.push(...u32(e.mtimeDos))
    out.push(...u32(e.crc))
    out.push(...u32(e.csize))
    out.push(...u32(e.usize))
    out.push(...u16(e.name.length))
    out.push(...u16(0)) // extra len
    out.push(...u16(e.comment?.length ?? 0))
    out.push(...u16(0)) // disk number start
    out.push(...u16(0)) // internal attrs
    out.push(...u32(0)) // external attrs
    out.push(...u32(localOffsets[i]!))
    out.push(...e.name)
    if (e.comment) out.push(...e.comment)
  }
  const cdSize = out.length - cdStart

  const comment = options.comment ? textBytes(options.comment) : []
  out.push(0x50, 0x4b, 0x05, 0x06) // EOCD
  out.push(...u16(0), ...u16(0)) // disks
  out.push(...u16(options.entryCountOverride ?? entries.length))
  out.push(...u16(options.entryCountOverride ?? entries.length))
  out.push(...u32(cdSize))
  out.push(...u32(cdStart))
  out.push(...u16(comment.length))
  out.push(...comment)

  return Uint8Array.from(out)
}
