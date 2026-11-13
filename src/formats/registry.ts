/**
 * Format registry: keeps container/codec knowledge pluggable so that zip,
 * zstd, lzma & co. can be added later without touching the stores or UI.
 */
import type { DecodeOptions } from '@/lib/gzip/decode-gzip'
import type { FileModel } from '@/lib/model'
import { decodeAll } from '@/lib/model'

export interface FormatPlugin {
  id: string
  name: string
  /** Common file extensions (without dot), used for hints/errors only. */
  extensions: string[]
  /** Cheap structural detection on the first bytes. */
  detect(bytes: Uint8Array): boolean
  decode(bytes: Uint8Array, fileName: string, options?: DecodeOptions): FileModel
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

export const registry: FormatPlugin[] = [gzipFormat]

/** Find the plugin that recognizes these bytes, or null. */
export function detectFormat(bytes: Uint8Array): FormatPlugin | null {
  for (const plugin of registry) {
    if (plugin.detect(bytes)) return plugin
  }
  return null
}
