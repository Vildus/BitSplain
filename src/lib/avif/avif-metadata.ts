/** AVIF metadata items (Exif, XMP/MIME) linked to an image through
 *  `cdsc` references. Core-safe: reads only the item bytes. */
import {
  avifItemByteRanges,
  type AvifFileModel,
} from './avif-model'
import type { AvifItem } from './avif-container'

export interface AvifMetadataEntry {
  item: AvifItem
  kind: 'exif' | 'xmp' | 'mime'
  /** XMP/MIME text, when the payload is text. */
  text?: string
  /** Decoded Exif tags (name/value), when the payload parsed. */
  exif?: { tag: string; value: string }[]
  error?: string
}

export function avifItemBytes(
  item: AvifItem,
  fileBytes: Uint8Array,
  idatPayloadStart: number | null,
): Uint8Array {
  const ranges = avifItemByteRanges(item, fileBytes.length, idatPayloadStart)
  const out = new Uint8Array(ranges.reduce((sum, range) => sum + range.length, 0))
  let at = 0
  for (const range of ranges) {
    out.set(fileBytes.subarray(range.offset, range.offset + range.length), at)
    at += range.length
  }
  return out
}

const EXIF_TAGS: Record<number, string> = {
  0x010f: 'Make',
  0x0110: 'Model',
  0x0112: 'Orientation',
  0x011a: 'XResolution',
  0x011b: 'YResolution',
  0x0128: 'ResolutionUnit',
  0x0131: 'Software',
  0x0132: 'DateTime',
  0x013b: 'Artist',
  0x8298: 'Copyright',
  0x9003: 'DateTimeOriginal',
  0x9004: 'DateTimeDigitized',
  0xa002: 'PixelXDimension',
  0xa003: 'PixelYDimension',
  0xa405: 'FocalLengthIn35mmFilm',
  0x829a: 'ExposureTime',
  0x829d: 'FNumber',
  0x8827: 'ISOSpeedRatings',
}

function readU16(view: DataView, at: number, little: boolean): number {
  return view.getUint16(at, little)
}
function readU32(view: DataView, at: number, little: boolean): number {
  return view.getUint32(at, little)
}

/** Parse the common IFD0/Exif tags from an AVIF Exif item. The item
 *  starts with a 32-bit offset to the TIFF header (relative to the
 *  byte after that offset field). */
export function parseAvifExif(data: Uint8Array): { tag: string; value: string }[] {
  if (data.length < 8) throw new Error('Exif item is truncated')
  const base = 4 + new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0, false)
  if (base + 8 > data.length) throw new Error('Exif TIFF header offset lies outside the item')
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const endian = String.fromCharCode(data[base]!, data[base + 1]!)
  const little = endian === 'II'
  if (!little && endian !== 'MM') throw new Error('Exif TIFF byte order is invalid')
  if (readU16(view, base + 2, little) !== 42) throw new Error('Exif TIFF magic is not 42')
  const firstIfd = base + readU32(view, base + 4, little)
  const out: { tag: string; value: string }[] = []

  const readValue = (
    type: number,
    count: number,
    valueAt: number,
  ): string | null => {
    const sizes: Record<number, number> = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 7: 1, 9: 4, 10: 8 }
    const size = sizes[type]
    if (!size) return null
    const byteLength = size * count
    const at = byteLength <= 4 ? valueAt : base + readU32(view, valueAt, little)
    if (at < 0 || at + byteLength > data.length) return null
    if (type === 2) {
      let text = ''
      for (let i = 0; i < count; i++) {
        const code = data[at + i]!
        if (code === 0) break
        text += String.fromCharCode(code)
      }
      return text
    }
    if (type === 3 && count === 1) return String(readU16(view, at, little))
    if (type === 4 && count === 1) return String(readU32(view, at, little))
    if (type === 5 && count >= 1) {
      const num = readU32(view, at, little)
      const den = readU32(view, at + 4, little)
      return den === 0 ? `${num}/0` : `${num}/${den}`
    }
    if (type === 1 && count === 1) return String(data[at]!)
    return null
  }

  const readIfd = (ifdAt: number, followExif: boolean): void => {
    if (ifdAt + 2 > data.length) return
    const count = readU16(view, ifdAt, little)
    for (let i = 0; i < count; i++) {
      const entry = ifdAt + 2 + i * 12
      if (entry + 12 > data.length) return
      const tag = readU16(view, entry, little)
      const type = readU16(view, entry + 2, little)
      const count = readU32(view, entry + 4, little)
      const value = readValue(type, count, entry + 8)
      if (value !== null && EXIF_TAGS[tag]) out.push({ tag: EXIF_TAGS[tag]!, value })
      if (followExif && tag === 0x8769) {
        const exifAt = base + readU32(view, entry + 8, little)
        readIfd(exifAt, false)
      }
    }
  }
  readIfd(firstIfd, true)
  return out
}

/** Metadata items whose `cdsc` reference points at `image`. */
export function avifMetadataFor(
  image: AvifItem,
  model: AvifFileModel,
  fileBytes: Uint8Array,
): AvifMetadataEntry[] {
  const entries: AvifMetadataEntry[] = []
  for (const item of model.items) {
    if (!item.references.some((r) => r.type === 'cdsc' && r.toIds.includes(image.id))) continue
    try {
      const data = avifItemBytes(item, fileBytes, model.idatPayloadStart)
      if (item.itemType === 'mime') {
        const text = new TextDecoder().decode(data)
        entries.push({
          item,
          kind: item.contentType === 'application/rdf+xml' ? 'xmp' : 'mime',
          text,
        })
      } else if (item.itemType === 'Exif') {
        entries.push({ item, kind: 'exif', exif: parseAvifExif(data) })
      } else {
        entries.push({ item, kind: 'mime' })
      }
    } catch (error) {
      entries.push({
        item,
        kind: item.itemType === 'Exif' ? 'exif' : 'mime',
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return entries
}
