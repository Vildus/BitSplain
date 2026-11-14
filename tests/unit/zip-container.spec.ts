import { unzipSync } from 'fflate'
import { describe, expect, it } from 'vitest'

import { buildZip, dosTime } from '../helpers/zip'
import { decodeZipContainer } from '@/lib/zip/zip-model'
import { findEocd } from '@/lib/zip/decode-zip'

const enc = new TextEncoder()

describe('zip container parsing (the listing pass)', () => {
  it('parses a multi-entry archive built by our writer (and fflate agrees)', () => {
    const zip = buildZip([
      { name: 'a.txt', data: enc.encode('first file content') },
      { name: 'b.txt', data: enc.encode('second file, somewhat longer and repeated repeated') },
    ])
    const model = decodeZipContainer(zip, 'test.zip')
    expect(model.error).toBeUndefined()
    expect(model.entries).toHaveLength(2)
    expect(model.entries[0]!.name).toBe('a.txt')
    expect(model.entries[1]!.name).toBe('b.txt')

    // The listing matches fflate's independent one.
    const fflateNames = Object.keys(unzipSync(zip))
    expect(fflateNames.sort()).toEqual(model.entries.map((e) => e.name).sort())
  })

  it('emits EOCD search + field steps and one step per CD entry', () => {
    const zip = buildZip([{ name: 'x.txt', data: enc.encode('x') }])
    const model = decodeZipContainer(zip, 't.zip')
    const types = model.steps.map((s) => s.type)
    expect(types).toContain('zip:eocd-search')
    expect(types.filter((t) => t === 'zip:eocd-field').length).toBe(7)
    expect(types.filter((t) => t === 'zip:cd-entry').length).toBe(1)
    // All container steps are in the zipContainer category.
    expect(model.steps.every((s) => s.category === 'zipContainer')).toBe(true)
  })

  it('reads entry metadata from the central directory', () => {
    const mtime = dosTime(2023, 5, 17, 9, 30, 0)
    const zip = buildZip([
      { name: 'meta.bin', data: new Uint8Array([1, 2, 3, 4, 5]), method: 0, mtimeDos: mtime },
    ])
    const model = decodeZipContainer(zip, 'm.zip')
    const entry = model.entries[0]!
    expect(entry.method).toBe(0)
    expect(entry.compressedSize).toBe(5)
    expect(entry.uncompressedSize).toBe(5)
    expect(entry.mtimeMs).toBe(Date.UTC(2023, 4, 17, 9, 30, 0))
    expect(entry.crc32).toBeGreaterThan(0)
    expect(entry.isDirectory).toBe(false)
  })

  it('detects directories', () => {
    const zip = buildZip([
      { name: 'folder/', data: new Uint8Array(0) },
      { name: 'folder/file.txt', data: enc.encode('nested') },
    ])
    const model = decodeZipContainer(zip, 'd.zip')
    expect(model.entries[0]!.isDirectory).toBe(true)
    expect(model.entries[1]!.isDirectory).toBe(false)
  })

  it('carries per-entry comments', () => {
    const zip = buildZip([{ name: 'c.txt', data: enc.encode('c'), comment: 'a comment' }])
    const model = decodeZipContainer(zip, 'c.zip')
    expect(model.entries[0]!.comment).toBe('a comment')
  })

  it('supports an SFX prefix (EOCD scan-back)', () => {
    const zip = buildZip([{ name: 'p.txt', data: enc.encode('prefixed') }], {
      prefix: enc.encode('MZ fake self-extracting stub'),
    })
    const model = decodeZipContainer(zip, 'p.zip')
    expect(model.error).toBeUndefined()
    expect(model.entries).toHaveLength(1)
    expect(model.container.prefixBytes).toBeGreaterThan(0)
  })

  it('finds the EOCD via findEocd directly', () => {
    const zip = buildZip([{ name: 'x', data: enc.encode('x') }])
    const eocd = findEocd(zip)
    expect(eocd).toBeGreaterThan(0)
    expect([...zip.subarray(eocd, eocd + 4)]).toEqual([0x50, 0x4b, 0x05, 0x06])
  })

  it('reports archives without an EOCD', () => {
    const model = decodeZipContainer(enc.encode('no zip here, move along'), 'n.zip')
    expect(model.error).toMatch(/not found|EOCD/i)
    expect(model.entries).toHaveLength(0)
    expect(model.steps.some((s) => s.type === 'decode:error')).toBe(true)
  })

  it('rejects zip64 sentinels', () => {
    const zip = buildZip([{ name: 'z.txt', data: enc.encode('z') }])
    // Corrupt both EOCD entry counts to the 0xFFFF zip64 sentinel.
    const eocd = findEocd(zip)!
    const corrupted = Uint8Array.from(zip)
    for (const offset of [eocd + 8, eocd + 9, eocd + 10, eocd + 11]) {
      corrupted[offset] = 0xff
    }
    const model = decodeZipContainer(corrupted, 'z.zip')
    expect(model.error).toMatch(/zip64/)
  })

  it('rejects inconsistent entry counts', () => {
    const zip = buildZip([{ name: 'a.txt', data: enc.encode('a') }])
    // Entries-on-disk says 0 while total says 1.
    const eocd = findEocd(zip)!
    const corrupted = Uint8Array.from(zip)
    corrupted[eocd + 8] = 0
    corrupted[eocd + 9] = 0
    const model = decodeZipContainer(corrupted, 'a.zip')
    expect(model.error).toMatch(/disagree/)
  })

  it('rejects a corrupted central directory signature', () => {
    const zip = buildZip([{ name: 'a.txt', data: enc.encode('a') }])
    const model0 = decodeZipContainer(zip, 'a.zip')
    void model0
    const eocd = findEocd(zip)!
    const cdOffset = zip[eocd + 16]! | (zip[eocd + 17]! << 8) | (zip[eocd + 18]! << 16) | (zip[eocd + 19]! << 24)
    const corrupted = Uint8Array.from(zip)
    corrupted[cdOffset + 3] = 0x99 // break PK\x01\x02
    const model = decodeZipContainer(corrupted, 'a.zip')
    expect(model.error).toMatch(/signature/)
    expect(model.entries).toHaveLength(0)
  })

  it('handles the empty archive', () => {
    const zip = buildZip([])
    const model = decodeZipContainer(zip, 'empty.zip')
    expect(model.error).toBeUndefined()
    expect(model.entries).toHaveLength(0)
    // fflate agrees it's a valid (empty) zip.
    expect(Object.keys(unzipSync(zip))).toHaveLength(0)
  })

  it('fuzz: listings match fflate across randomized archives', () => {
    let seed = 7
    for (let round = 0; round < 30; round++) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff
      const entryCount = 1 + (seed % 5)
      const entries = [...Array(entryCount)].map((_, i) => {
        const length = seed % 200 + i * 13
        const data = new Uint8Array(length)
        for (let j = 0; j < length; j++) data[j] = (seed + j * 31 + i) & 0xff
        return {
          name: `f${i}-${seed % 100}.bin`,
          data,
          method: i % 2 === 0 ? 8 : 0,
        }
      })
      const zip = buildZip(entries)
      const model = decodeZipContainer(zip, `fuzz-${round}.zip`)
      expect(model.error, `round ${round}`).toBeUndefined()
      expect(model.entries.map((e) => e.name).sort(), `round ${round}`).toEqual(
        Object.keys(unzipSync(zip)).sort(),
      )
    }
  })

  it('decoding a zip with deflate entries does not decompress anything yet', () => {
    const zip = buildZip([
      { name: 'big.txt', data: enc.encode('a'.repeat(5000)) },
    ])
    const model = decodeZipContainer(zip, 'lazy.zip')
    // No token steps — only container steps.
    expect(model.steps.some((s) => s.category === 'token')).toBe(false)
    // And the entry has no decoded payload yet.
    expect(model.entries[0]!.decoded).toBeUndefined()
  })
})
