import { describe, expect, it } from 'vitest'

import { decodeAll } from '@/lib/model'
import { detectFormat, gzipFormat, registry } from '@/formats/registry'
import { makeGz } from '../helpers/gz'

describe('format registry', () => {
  it('registers exactly the gzip plugin for now', () => {
    expect(registry).toHaveLength(1)
    expect(registry[0]!.id).toBe('gzip')
  })

  it('detects gzip files by magic + CM', () => {
    expect(detectFormat(makeGz('hello'))).toBe(gzipFormat)
  })

  it('rejects other formats', () => {
    expect(detectFormat(Uint8Array.from([0x50, 0x4b, 0x03, 0x04]))).toBeNull() // zip
    expect(detectFormat(Uint8Array.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x00]))).toBeNull() // zstd
    expect(detectFormat(new TextEncoder().encode('plain text'))).toBeNull()
    expect(detectFormat(new Uint8Array(0))).toBeNull()
  })

  it('does not detect a file with gzip magic but non-deflate CM', () => {
    const bytes = Uint8Array.from(makeGz('x'))
    bytes[2] = 7
    expect(detectFormat(bytes)).toBeNull()
  })

  it('decodes through the plugin', () => {
    const model = gzipFormat.decode(makeGz('via plugin'), 'p.gz')
    expect(new TextDecoder().decode(model.output)).toBe('via plugin')
    expect(model.fileName).toBe('p.gz')
  })
})

describe('decodeAll model shape', () => {
  it('carries file metadata', () => {
    const gz = makeGz('metadata')
    const model = decodeAll(gz, 'meta.gz')
    expect(model.fileName).toBe('meta.gz')
    expect(model.fileSize).toBe(gz.length)
    expect(model.fineSteps).toBe(false)
  })
})
