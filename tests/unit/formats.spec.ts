import { describe, expect, it } from 'vitest'

import { decodeAll } from '@/lib/model'
import { avifFormat, brotliFormat, detectFormat, flacFormat, gzipFormat, lzmaFormat, pngFormat, registry, xzFormat, zipFormat, zstdFormat } from '@/formats/registry'
import { makeGz } from '../helpers/gz'

describe('format registry', () => {
  it('registers every format plugin', () => {
    expect(registry).toHaveLength(21)
    expect(registry.map((p) => p.id)).toEqual([
      'gzip',
      'zip',
      'zstd',
      'png',
      'webp',
      'lzma',
      'xz',
      'flac',
      'bzip2',
      'gif',
      '7z',
      'jpeg',
      'brotli',
      'lz4',
      'opus',
      'vorbis',
      'aac',
      'mp3',
      'avif',
      'mp4',
      'mkv',
    ])
  })

  it('detects AVIF item files by their AVIF brand', () => {
    const bytes = new Uint8Array(24)
    bytes[3] = 24
    bytes.set([0x66, 0x74, 0x79, 0x70], 4) // ftyp
    bytes.set([0x61, 0x76, 0x69, 0x66], 8) // avif
    expect(detectFormat(bytes)).toBe(avifFormat)
  })

  it('detects gzip files by magic + CM', () => {
    expect(detectFormat(makeGz('hello'))).toBe(gzipFormat)
  })

  it('detects zip files by local header signature and by EOCD scan', () => {
    // Plain zip: starts with PK\x03\x04.
    expect(detectFormat(Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0, 0]))).toBe(zipFormat)
    // Prefixed/self-extracting: no local header at 0, but an EOCD at the end.
    const eocdOnly = Uint8Array.from([
      0x4d, 0x5a, 0x90, 0x00, // fake stub
      0x50, 0x4b, 0x05, 0x06, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ])
    expect(detectFormat(eocdOnly)).toBe(zipFormat)
  })

  it('detects zstd files by magic number', () => {
    expect(detectFormat(Uint8Array.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00]))).toBe(zstdFormat)
  })

  it('detects PNG files by signature', () => {
    expect(
      detectFormat(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00])),
    ).toBe(pngFormat)
  })

  it('rejects other formats', () => {
    expect(detectFormat(new TextEncoder().encode('plain text'))).toBeNull()
    expect(detectFormat(new Uint8Array(0))).toBeNull()
  })

  it('does not detect a file with gzip magic but non-deflate CM', () => {
    const bytes = Uint8Array.from(makeGz('x'))
    bytes[2] = 7
    expect(detectFormat(bytes)).toBeNull()
  })

  it('detects xz files by header magic', () => {
    expect(
      detectFormat(Uint8Array.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00, 0x00, 0x00])),
    ).toBe(xzFormat)
  })

  it('detects FLAC files by the fLaC marker', () => {
    expect(detectFormat(Uint8Array.from([0x66, 0x4c, 0x61, 0x43, 0x00, 0x00]))).toBe(flacFormat)
    expect(detectFormat(new TextEncoder().encode('not a flac'))).toBeNull()
  })

  it('detects .lzma streams by the properties byte and RC init byte', () => {
    // props 0x5D, dict size, size, then a zero RC init byte at offset 13.
    const lzma = new Uint8Array(18)
    lzma[0] = 0x5d
    lzma[13] = 0
    expect(detectFormat(lzma)).toBe(lzmaFormat)
    // Text files and truncated buffers are rejected.
    expect(detectFormat(new TextEncoder().encode('not gzip at all'))).toBeNull()
    expect(detectFormat(new Uint8Array(15))).toBeNull()
    // A nonzero RC init byte is not a valid .lzma stream.
    const bad = new Uint8Array(18)
    bad[0] = 0x5d
    bad[13] = 0x42
    expect(detectFormat(bad)).toBeNull()
  })

  it('detects brotli streams (no magic bytes) and rejects empty-output decoys', () => {
    // Any 0,1,1-prefixed file decodes as a valid but EMPTY brotli stream;
    // detection must reject those.
    expect(brotliFormat.detect(new TextEncoder().encode('not a flac'))).toBe(false)
    expect(brotliFormat.detect(new TextEncoder().encode('not gzip at all'))).toBe(false)
  })

  it('decodes through the plugin', () => {
    const model = gzipFormat.decode(makeGz('via plugin'), 'p.gz')
    expect(model.kind === 'gzip' && new TextDecoder().decode(model.output)).toBe('via plugin')
    expect(model.fileName).toBe('p.gz')
  })
})

describe('decodeAll model shape', () => {
  it('carries file metadata', () => {
    const gz = makeGz('metadata')
    const model = decodeAll(gz, 'meta.gz')
    expect(model.fileName).toBe('meta.gz')
    expect(model.fileSize).toBe(gz.length)
  })
})
