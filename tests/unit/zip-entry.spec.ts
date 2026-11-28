import { unzipSync, zipSync } from 'fflate'
import { describe, expect, it } from 'vitest'

import { decodeZipContainer, decodeZipEntry } from '@/lib/zip/zip-model'

import { buildZip } from '../helpers/zip'

const enc = new TextEncoder()

function load(zip: Uint8Array) {
  const model = decodeZipContainer(zip, 't.zip')
  expect(model.error).toBeUndefined()
  return model
}

describe('zip entry decoding (the lazy pass)', () => {
  it('round-trips a DEFLATE entry against fflate', () => {
    const content = enc.encode('zip entry round trip. '.repeat(200))
    const zip = buildZip([{ name: 'r.txt', data: content }])
    const model = load(zip)
    decodeZipEntry(zip, model.entries[0]!)
    const entry = model.entries[0]!
    expect(entry.decodeError).toBeUndefined()
    expect([...entry.decoded!.output]).toEqual([...content])
    // fflate agrees byte for byte.
    expect([...unzipSync(zip)['r.txt']!]).toEqual([...entry.decoded!.output])
  })

  it('round-trips a stored entry', () => {
    const content = new Uint8Array(300).map((_, i) => (i * 11) & 0xff)
    const zip = buildZip([{ name: 's.bin', data: content, method: 0 }])
    const model = load(zip)
    decodeZipEntry(zip, model.entries[0]!)
    expect([...model.entries[0]!.decoded!.output]).toEqual([...content])
  })

  it('emits local-header, deflate, and verification steps', () => {
    const zip = buildZip([{ name: 'steps.txt', data: enc.encode('steps, steps, steps') }])
    const model = load(zip)
    decodeZipEntry(zip, model.entries[0]!)
    const types = model.entries[0]!.decoded!.steps.map((s) => s.type)
    expect(types).toContain('zip:entry-start')
    expect(types.filter((t) => t === 'zip:local-header-field').length).toBe(10)
    expect(types).toContain('deflate:block-start')
    expect(types.some((t) => t.startsWith('deflate:token:'))).toBe(true)
    expect(types).toContain('zip:entry-verify')
    expect(types).toContain('zip:entry-end')
  })

  it('aggregates blocks for the entry (usable by the blocks tab)', () => {
    const zip = buildZip([{ name: 'b.txt', data: enc.encode('blocks need a dynamic stream. '.repeat(300)) }])
    const model = load(zip)
    decodeZipEntry(zip, model.entries[0]!)
    const blocks = model.entries[0]!.decoded!.blocks
    expect(blocks.length).toBeGreaterThan(0)
    expect(blocks[0]!.memberIndex).toBe(0) // the entry index
    for (const block of blocks) {
      expect(block.outputEnd - block.outputStart).toBe(block.stats.outputBytes)
    }
  })

  it('decodes data-descriptor entries (streamed zips)', () => {
    const content = enc.encode('streamed entry with a data descriptor. '.repeat(50))
    const zip = buildZip([{ name: 'streamed.txt', data: content, flags: 0x0008 }])
    const model = load(zip)
    decodeZipEntry(zip, model.entries[0]!)
    const entry = model.entries[0]!
    expect(entry.decodeError).toBeUndefined()
    expect([...entry.decoded!.output]).toEqual([...content])
    const types = entry.decoded!.steps.map((s) => s.type)
    expect(types).toContain('zip:data-descriptor')
    // The local-header steps flag the placeholders.
    const crcField = entry.decoded!.steps.find(
      (s) => s.type === 'zip:local-header-field' && s.field === 'crc',
    )
    expect(crcField && crcField.type === 'zip:local-header-field'
      ? crcField.description
      : '').toContain('placeholder')
  })

  it('verifies CRC-32 and detects corruption', () => {
    const zip = buildZip([{ name: 'c.txt', data: enc.encode('correct content') }])
    // Corrupt the CRC stored in the central directory: the entry still
    // decodes, but the verification step must flag the mismatch.
    const corrupted = Uint8Array.from(zip)
    corrupted[findCdOffset(zip) + 16] ^= 0xff // CD CRC-32 first byte
    const model = load(corrupted)
    const entry = model.entries[0]!
    decodeZipEntry(corrupted, entry)
    const decoded = entry.decoded!
    const verify = decoded.steps.find((s) => s.type === 'zip:entry-verify')
    expect(verify && verify.type === 'zip:entry-verify' ? verify.crcOk : true).toBe(false)
    // The entry still decodes (data is intact) — only the check fails.
    expect(new TextDecoder().decode(decoded.output)).toBe('correct content')
  })

  function findCdOffset(zip: Uint8Array): number {
    const model = decodeZipContainer(zip, 'x.zip')
    return model.container.cdOffset
  }

  it('detects uncompressed size mismatches', () => {
    const zip = buildZip([{ name: 's.txt', data: enc.encode('actual content is longer') }])
    const model = load(zip)
    // Shrink the CD-recorded uncompressed size so verification fails.
    const entry = model.entries[0]!
    entry.uncompressedSize = 3
    decodeZipEntry(zip, entry)
    const verify = entry.decoded!.steps.find((s) => s.type === 'zip:entry-verify')
    expect(verify && verify.type === 'zip:entry-verify' ? verify.sizeOk : true).toBe(false)
  })

  it('rejects encrypted entries with a clear error', () => {
    const zip = buildZip([{ name: 'e.txt', data: enc.encode('secret'), flags: 0x0001 }])
    const model = load(zip)
    decodeZipEntry(zip, model.entries[0]!)
    expect(model.entries[0]!.decodeError).toMatch(/encrypted/)
    // Partial steps are kept for inspection.
    expect(model.entries[0]!.decoded!.steps.length).toBeGreaterThan(0)
  })

  it('rejects unsupported compression methods', () => {
    // Method 98 (PPMd) genuinely has no decoder; bzip2 (12) did, once
    // upon a time, serve as this test's example of "unsupported".
    const zip = buildZip([{ name: 'p.txt', data: enc.encode('ppmd?'), method: 98 }])
    const model = load(zip)
    decodeZipEntry(zip, model.entries[0]!)
    expect(model.entries[0]!.decodeError).toMatch(/unsupported compression method 98/)
  })

  it('decodes directories without data steps', () => {
    const zip = buildZip([
      { name: 'dir/', data: new Uint8Array(0) },
      { name: 'dir/f.txt', data: enc.encode('inside') },
    ])
    const model = load(zip)
    decodeZipEntry(zip, model.entries[0]!)
    const dir = model.entries[0]!
    expect(dir.decodeError).toBeUndefined()
    expect(dir.decoded!.output.length).toBe(0)
    expect(dir.decoded!.steps.some((s) => s.type === 'zip:stored-entry')).toBe(false)
  })

  it('decoding one entry leaves the others untouched (laziness)', () => {
    const zip = buildZip([
      { name: 'a.txt', data: enc.encode('first') },
      { name: 'b.txt', data: enc.encode('second') },
      { name: 'c.txt', data: enc.encode('third') },
    ])
    const model = load(zip)
    decodeZipEntry(zip, model.entries[1]!)
    expect(model.entries[0]!.decoded).toBeUndefined()
    expect(model.entries[2]!.decoded).toBeUndefined()
    expect(model.entries[1]!.decoded).toBeDefined()
  })

  it('decodeZipEntry is idempotent (second call reuses the cache)', () => {
    const zip = buildZip([{ name: 'a.txt', data: enc.encode('content here') }])
    const model = load(zip)
    const entry = model.entries[0]!
    decodeZipEntry(zip, entry)
    const first = entry.decoded
    expect(first).toBeDefined()
    decodeZipEntry(zip, entry)
    expect(entry.decoded).toBe(first)
  })

  it('bounds the deflate stream to the entry (no reading into the next entry)', () => {
    // Two entries: the first's compressed data is followed immediately by
    // the second's local header. A DEFLATE stream that could over-read would
    // consume the PK\x03\x04 signature as literals.
    const zip = buildZip([
      { name: 'first.txt', data: enc.encode('first entry content, first entry content') },
      { name: 'second.txt', data: enc.encode('second entry') },
    ])
    const model = load(zip)
    const first = model.entries[0]!
    decodeZipEntry(zip, first)
    expect(first.decodeError).toBeUndefined()
    // The second entry is still intact and decodable after the first.
    const second = model.entries[1]!
    decodeZipEntry(zip, second)
    expect(second.decodeError).toBeUndefined()
    expect([...second.decoded!.output]).toEqual([...enc.encode('second entry')])
  })

  it('fuzz: entries round-trip against fflate-built archives', () => {
    let seed = 99
    for (let round = 0; round < 25; round++) {
      seed = (seed * 48271) % 2147483647
      const files: Record<string, Uint8Array> = {}
      const count = 1 + (seed % 4)
      for (let i = 0; i < count; i++) {
        const length = (seed + i * 137) % 3000
        const data = new Uint8Array(length)
        for (let j = 0; j < length; j++) {
          data[j] = (seed >> ((j % 4) * 8)) & 0xff
        }
        files[`f${i}.bin`] = i % 3 === 0 ? data : enc.encode(`text file ${i} `.repeat((seed % 50) + 1))
      }
      // Built by fflate (independent), decoded by us.
      const zip = zipSync(files, { level: 6 })
      const model = load(zip)
      for (const entry of model.entries) {
        decodeZipEntry(zip, entry)
        expect(entry.decodeError, `round ${round} ${entry.name}`).toBeUndefined()
        expect([...entry.decoded!.output], `round ${round} ${entry.name}`).toEqual([
          ...files[entry.name]!,
        ])
      }
    }
  })
})
