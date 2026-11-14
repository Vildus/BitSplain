/**
 * Format registry: keeps container/codec knowledge pluggable so that zip,
 * zstd, lzma & co. can be added later without touching the stores or UI.
 */
import type { DecodeOptions } from '@/lib/gzip/decode-gzip'
import { decodeAll, type LoadedFileModel } from '@/lib/model'
import { decodeZipContainer } from '@/lib/zip/zip-model'
import { LOCAL_HEADER_SIG, findEocd } from '@/lib/zip/decode-zip'

export interface FormatPlugin {
  id: string
  name: string
  /** Common file extensions (without dot), used for hints/errors only. */
  extensions: string[]
  /** Cheap structural detection on the first bytes. */
  detect(bytes: Uint8Array): boolean
  decode(bytes: Uint8Array, fileName: string, options?: DecodeOptions): LoadedFileModel
}

export const gzipFormat: FormatPlugin = {
  id: 'gzip',
  name: 'gzip (RFC 1952 / DEFLATE, RFC 1951)',
  extensions: ['gz', 'gzip'],
  detect(bytes) {
    return bytes.length >= 3 && bytes[0] === 0x1f && bytes[1] === 0x8b && bytes[2] === 8
  },
  decode(bytes, fileName, options) {
    return decodeAll(bytes, fileName, options)
  },
}

export const zipFormat: FormatPlugin = {
  id: 'zip',
  name: 'ZIP (PKWARE APPNOTE / DEFLATE + stored)',
  extensions: ['zip', 'jar'],
  detect(bytes) {
    if (bytes.length < 4) return false
    // Plain zip: starts with a local file header. Prefixed/self-extracting
    // zips are recognized via the EOCD scan instead.
    if (
      bytes[0] === LOCAL_HEADER_SIG[0] &&
      bytes[1] === LOCAL_HEADER_SIG[1] &&
      bytes[2] === LOCAL_HEADER_SIG[2] &&
      bytes[3] === LOCAL_HEADER_SIG[3]
    ) {
      return true
    }
    return findEocd(bytes) >= 0
  },
  decode(bytes, fileName) {
    return decodeZipContainer(bytes, fileName)
  },
}

export const registry: FormatPlugin[] = [gzipFormat, zipFormat]

/** Find the plugin that recognizes these bytes, or null. */
export function detectFormat(bytes: Uint8Array): FormatPlugin | null {
  for (const plugin of registry) {
    if (plugin.detect(bytes)) return plugin
  }
  return null
}
