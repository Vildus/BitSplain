import { describe, expect, it } from 'vitest'

import { avifFormat, detectFormat, mp4Format } from '@/formats/registry'
import { mp4SampleEntryCodec } from '@/formats/media-codecs'

function ftyp(major: string, compatible: string[] = []): Uint8Array {
  const size = 16 + compatible.length * 4
  const bytes = new Uint8Array(size)
  const put = (at: number, text: string): void => {
    for (let i = 0; i < text.length; i++) bytes[at + i] = text.charCodeAt(i)
  }
  bytes[3] = size
  put(4, 'ftyp')
  put(8, major)
  bytes[15] = 1
  compatible.forEach((brand, i) => put(16 + i * 4, brand))
  return bytes
}

describe('codec capability labels', () => {
  it('does not call MP4 Visual Part 2 MPEG-2, or ALAC/AMR PCM', () => {
    expect(mp4SampleEntryCodec('mp4v')).toMatchObject({ family: 'mpeg4', label: 'MPEG-4 Visual' })
    expect(mp4SampleEntryCodec('alac')).toMatchObject({ family: 'alac', label: 'ALAC' })
    expect(mp4SampleEntryCodec('samr')).toMatchObject({ family: 'amr', label: 'AMR' })
    expect(mp4SampleEntryCodec('skeg').family).toBeNull()
  })

  it('reads the mp4a ES object type: MPEG audio is MP3, not AAC', () => {
    expect(mp4SampleEntryCodec('mp4a', 0x40)).toMatchObject({ family: 'aac' })
    expect(mp4SampleEntryCodec('mp4a', 0x66)).toMatchObject({ family: 'aac' })
    expect(mp4SampleEntryCodec('mp4a', 0x69)).toMatchObject({ family: 'mp3' })
    expect(mp4SampleEntryCodec('mp4a', 0x6b)).toMatchObject({ family: 'mp3' })
    // No descriptor: the common case stays AAC.
    expect(mp4SampleEntryCodec('mp4a')).toMatchObject({ family: 'aac' })
    // ffmpeg's Vorbis-in-MP4 object type must not fall through to AAC.
    expect(mp4SampleEntryCodec('mp4a', 0xdd)).toMatchObject({ family: 'vorbis', supported: false })
  })
})

describe('format detection does not claim unsupported formats', () => {
  it('AVIF is an item-based image format; HEIF stays unclaimed', () => {
    for (const brand of ['avif', 'avis']) {
      expect(detectFormat(ftyp(brand, ['mif1', 'miaf']))).toBe(avifFormat)
    }
    for (const brand of ['heic', 'heix', 'mif1', 'msf1']) {
      expect(detectFormat(ftyp(brand, ['mif1', 'miaf']))).toBeNull()
    }
    expect(detectFormat(ftyp('isom', ['iso2', 'avc1']))).toBe(mp4Format)
    expect(detectFormat(ftyp('mp42'))).toBe(mp4Format)
  })

  it('only scans the ftyp box for HEIF compatible brands', () => {
    const bytes = new Uint8Array(1024 * 1024)
    const put = (at: number, text: string): void => {
      for (let i = 0; i < text.length; i++) bytes[at + i] = text.charCodeAt(i)
    }
    bytes[3] = 24 // ftyp ends at byte 24; the rest is media payload
    put(4, 'ftyp')
    put(8, 'isom')
    bytes[15] = 1
    put(16, 'iso2')
    put(20, 'avc1')
    // A HEIF brand in the payload must not make this an AVIF/HEIF file.
    for (let at = 24; at + 4 <= bytes.length; at += 4) put(at, 'avif')
    expect(detectFormat(bytes)).toBe(mp4Format)
  })

  it('JP2/QOI/CAB/tar/ISO are not LZMA', () => {
    const jp2 = new Uint8Array(24)
    jp2.set([0x00, 0x00, 0x00, 0x0c, 0x6a, 0x50, 0x20, 0x20, 0x0d, 0x0a, 0x87, 0x0a])
    expect(detectFormat(jp2)).toBeNull()
    const qoi = new Uint8Array(24)
    qoi.set([...new TextEncoder().encode('qoif')], 0)
    expect(detectFormat(qoi)).toBeNull()
    const cab = new Uint8Array(24)
    cab.set([...new TextEncoder().encode('MSCF')], 0)
    expect(detectFormat(cab)).toBeNull()
    const tar = new Uint8Array(600)
    tar.set([...new TextEncoder().encode('ustar')], 257)
    expect(detectFormat(tar)).toBeNull()
    const iso = new Uint8Array(0x8001 + 5)
    iso.set([...new TextEncoder().encode('CD001')], 0x8001)
    expect(detectFormat(iso)).toBeNull()
  })
})