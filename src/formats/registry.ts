/**
 * Format registry: keeps container/codec knowledge pluggable so that zip,
 * zstd, lzma & co. can be added later without touching the stores or UI.
 */
import type { DecodeOptions } from '@/lib/gzip/decode-gzip'
import { decodeAll, type LoadedFileModel } from '@/lib/model'
import { decodeZipContainer } from '@/lib/zip/zip-model'
import { LOCAL_HEADER_SIG, findEocd } from '@/lib/zip/decode-zip'
import { decodeZstd } from '@/lib/zstd/zstd-model'
import { decodePng } from '@/lib/png/png-model'
import { PNG_SIGNATURE } from '@/lib/png/decode-png'
import { isApng } from '@/lib/png/apng'
import { decodeLzma } from '@/lib/lzma/lzma-model'
import { decodeXz } from '@/lib/xz/xz-model'
import { XZ_HEADER_MAGIC } from '@/lib/xz/decode-xz'
import { decodeFlac } from '@/lib/flac/flac-model'
import { loadOpusCodec } from '@/formats/lazy-codecs'
import { FLAC_SIGNATURE } from '@/lib/flac/decode-flac'
import { decodeBzip2 } from '@/lib/bzip2/bzip2-model'
import { decodeGif } from '@/lib/gif/gif-model'
import { GIF_SIGNATURE } from '@/lib/gif/decode-gif'
import { decodeSevenz } from '@/lib/7z/7z-model'
import { SEVENZ_MAGIC } from '@/lib/7z/header'
import { decodeJpeg } from '@/lib/jpeg/jpeg-model'
import { decodeBrotli, type BrotliFileModel } from '@/lib/brotli/brotli-model'
import { decodeLz4 } from '@/lib/lz4/lz4-model'
import { LZ4_MAGIC } from '@/lib/lz4/decode-lz4'
import { decodeWebp, isAnimatedWebp } from '@/lib/webp/webp-model'
import { decodeMp3 } from '@/lib/mp3/mp3-model'
import { decodeAac } from '@/lib/aac/aac-model'
import { id3v2PrefixLength, isAdtsTrailingMetadata, probeAdif, probeAdtsHeader, probeLatm } from '@/lib/aac/adts'
import { hdrValid } from '@/lib/mp3/decode-mp3-container'
import { decodeMp4 } from '@/lib/mp4/mp4-model'
import { decodeAvif } from '@/lib/avif/avif-model'
import { decodeMkv } from '@/lib/mkv/mkv-model'
import { decodeVorbis } from '@/lib/vorbis/vorbis-model'

const fourCCAt = (bytes: Uint8Array, at: number): string =>
  String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!)

export interface FormatPlugin<Decoded = LoadedFileModel> {
  id: string
  name: string
  /** Common file extensions (without dot), used for hints/errors only. */
  extensions: string[]
  /** Cheap structural detection on the first bytes. */
  detect(bytes: Uint8Array): boolean
  /** Decode the file. Most formats are synchronous; a format whose
   *  decoder lives in a lazy chunk returns a promise (Opus). The
   *  store handles both without changing the registry's shape. */
  decode(bytes: Uint8Array, fileName: string, options?: DecodeOptions): Decoded
  /**
   * Opt in to the 10 MiB whole-file refusal. Omit it (the default) for
   * formats that decode lazily — the limit is opt-in so a new lazy
   * format is never caught by a forgotten allowlist entry. A function
   * handles formats with both eager and lazy variants (PNG/APNG,
   * static/animated WebP).
   */
  eagerLimit?: boolean | ((bytes: Uint8Array) => boolean)
}

/** The registry contains both synchronous formats and lazy codecs. */
export type AnyFormatPlugin = FormatPlugin<LoadedFileModel | Promise<LoadedFileModel>>

export const gzipFormat: FormatPlugin = {
  id: 'gzip',
  name: 'gzip (RFC 1952 / DEFLATE, RFC 1951)',
  extensions: ['gz', 'gzip'],
  eagerLimit: true,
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

export const ZSTD_MAGIC_BYTES = [0x28, 0xb5, 0x2f, 0xfd] as const

export const zstdFormat: FormatPlugin = {
  id: 'zstd',
  name: 'Zstandard (RFC 8878)',
  extensions: ['zst', 'zstd'],
  eagerLimit: true,
  detect(bytes) {
    return (
      bytes.length >= 4 &&
      bytes[0] === ZSTD_MAGIC_BYTES[0] &&
      bytes[1] === ZSTD_MAGIC_BYTES[1] &&
      bytes[2] === ZSTD_MAGIC_BYTES[2] &&
      bytes[3] === ZSTD_MAGIC_BYTES[3]
    )
  },
  decode(bytes, fileName) {
    return decodeZstd(bytes, fileName)
  },
}

export const pngFormat: FormatPlugin = {
  id: 'png',
  name: 'PNG / APNG (W3C PNG 3rd edition / zlib + DEFLATE + filters)',
  extensions: ['png'],
  eagerLimit: (bytes) => !isApng(bytes),
  detect(bytes) {
    return bytes.length >= 8 && PNG_SIGNATURE.every((b, i) => bytes[i] === b)
  },
  decode(bytes, fileName) {
    return decodePng(bytes, fileName)
  },
}

export const lzmaFormat: FormatPlugin = {
  id: 'lzma',
  name: 'LZMA-alone (.lzma / LZMA SDK)',
  extensions: ['lzma'],
  eagerLimit: true,
  detect(bytes) {
    // The properties byte must be <= 0xE0, and the range coder's ignored
    // initialization byte (file offset 13) must be zero in any valid stream.
    // FLAC files must be excluded explicitly: 'f' (0x66) is a valid
    // properties byte and their STREAMINFO frame-size fields routinely
    // zero byte 13. GIF files too: 'G' (0x47) is valid and the first
    // global-color-table byte is routinely zero.
    if (
      bytes.length >= 4 &&
      bytes[0] === 0x66 &&
      bytes[1] === 0x4c &&
      bytes[2] === 0x61 &&
      bytes[3] === 0x43
    ) {
      return false
    }
    // MP4 files: a 0x00 first byte (the box size's high byte) is a
    // valid properties byte and byte 13 is routinely zero.
    if (
      bytes.length >= 8 &&
      bytes[4] === 0x66 &&
      bytes[5] === 0x74 &&
      bytes[6] === 0x79 &&
      bytes[7] === 0x70
    ) {
      return false
    }
    // Ogg files (Opus/Vorbis/FLAC-in-Ogg): 'O' (0x4f) is a valid
    // properties byte and the OpusHead packet's payload routinely zeros
    // byte 13.
    if (
      bytes.length >= 4 &&
      bytes[0] === 0x4f &&
      bytes[1] === 0x67 &&
      bytes[2] === 0x67 &&
      bytes[3] === 0x53
    ) {
      return false
    }
    if (
      bytes.length >= 4 &&
      bytes[0] === 0x47 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46
    ) {
      return false
    }
    // 7z files too: '7' (0x37) is a valid properties byte and the
    // NextHeaderOffset routinely zeros byte 13.
    if (
      bytes.length >= 6 &&
      bytes[0] === 0x37 &&
      bytes[1] === 0x7a &&
      bytes[2] === 0xbc &&
      bytes[3] === 0xaf
    ) {
      return false
    }
    // Formats with no plugin of their own (yet) must not be CLAIMED
    // by the permissive LZMA probe: a wrong decoder is worse than an
    // honest "unsupported". These all have magic bytes that can
    // satisfy `first byte <= 0xE0 && byte 13 === 0`.
    const ascii = (at: number, text: string): boolean =>
      bytes.length >= at + text.length &&
      [...text].every((ch, i) => bytes[at + i] === ch.charCodeAt(0))
    // JPEG 2000: the JP2 signature box, or a raw codestream.
    if (
      (bytes.length >= 12 &&
        bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x00 && bytes[3] === 0x0c &&
        bytes[4] === 0x6a && bytes[5] === 0x50 && bytes[6] === 0x20 && bytes[7] === 0x20 &&
        bytes[8] === 0x0d && bytes[9] === 0x0a && bytes[10] === 0x87 && bytes[11] === 0x0a) ||
      (bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0x4f && bytes[2] === 0xff && bytes[3] === 0x51)
    ) {
      return false
    }
    if (ascii(0, 'qoif') || ascii(0, 'MSCF')) return false // QOI / CAB
    if (ascii(257, 'ustar')) return false // tar
    if (ascii(0x8001, 'CD001')) return false // ISO 9660
    return bytes.length >= 18 && bytes[0]! <= 0xe0 && bytes[13] === 0
  },
  decode(bytes, fileName) {
    return decodeLzma(bytes, fileName)
  },
}

export const xzFormat: FormatPlugin = {
  id: 'xz',
  name: 'XZ (LZMA2 / xz file format 1.2)',
  extensions: ['xz'],
  eagerLimit: true,
  detect(bytes) {
    return (
      bytes.length >= 6 &&
      bytes[0] === XZ_HEADER_MAGIC[0] &&
      bytes[1] === XZ_HEADER_MAGIC[1] &&
      bytes[2] === XZ_HEADER_MAGIC[2] &&
      bytes[3] === XZ_HEADER_MAGIC[3] &&
      bytes[4] === XZ_HEADER_MAGIC[4] &&
      bytes[5] === XZ_HEADER_MAGIC[5]
    )
  },
  decode(bytes, fileName) {
    return decodeXz(bytes, fileName)
  },
}

export const flacFormat: FormatPlugin = {
  id: 'flac',
  name: 'FLAC (RFC 9639)',
  extensions: ['flac'],
  detect(bytes) {
    return (
      bytes.length >= 4 &&
      bytes[0] === FLAC_SIGNATURE[0] &&
      bytes[1] === FLAC_SIGNATURE[1] &&
      bytes[2] === FLAC_SIGNATURE[2] &&
      bytes[3] === FLAC_SIGNATURE[3]
    )
  },
  decode(bytes, fileName) {
    return decodeFlac(bytes, fileName)
  },
}

export const opusFormat: FormatPlugin<Promise<LoadedFileModel>> = {
  id: 'opus',
  name: 'Ogg Opus (RFC 7845 — CELT)',
  extensions: ['opus'],
  detect(bytes) {
    // "OggS" page + the first packet must start with "OpusHead"
    return (
      bytes.length >= 27 + 8 &&
      bytes[0] === 0x4f &&
      bytes[1] === 0x67 &&
      bytes[2] === 0x67 &&
      bytes[3] === 0x53 &&
      // Segment table: the first lacing value must cover ≥ the 19-byte
      // OpusHead (19 = exactly the header, 255 = packet continues).
      bytes[26]! >= 1 &&
      bytes[27]! >= 19 &&
      bytes[28] === 0x4f &&
      bytes[29] === 0x70 &&
      bytes[30] === 0x75 &&
      bytes[31] === 0x73 &&
      bytes[32] === 0x48 &&
      bytes[33] === 0x65 &&
      bytes[34] === 0x61 &&
      bytes[35] === 0x64
    )
  },
  async decode(bytes, fileName) {
    const codec = await loadOpusCodec()
    return codec.decode(bytes, fileName)
  },
}

export const vorbisFormat: FormatPlugin = {
  id: 'vorbis',
  name: 'Ogg Vorbis (Vorbis I)',
  extensions: ['ogg', 'oga'],
  detect(bytes) {
    // "OggS" + the first packet starts with 0x01 "vorbis" (the
    // identification header). Compute the payload offset from the
    // segment count rather than assuming a one-segment first page.
    if (bytes.length < 27 + 1 + 7) return false
    if (bytes[0] !== 0x4f || bytes[1] !== 0x67 || bytes[2] !== 0x67 || bytes[3] !== 0x53) {
      return false
    }
    const segmentCount = bytes[26]!
    if (bytes[27]! < 7) return false
    const payload = 27 + segmentCount
    return (
      bytes.length >= payload + 7 &&
      bytes[payload] === 0x01 &&
      bytes[payload + 1] === 0x76 &&
      bytes[payload + 2] === 0x6f &&
      bytes[payload + 3] === 0x72 &&
      bytes[payload + 4] === 0x62 &&
      bytes[payload + 5] === 0x69 &&
      bytes[payload + 6] === 0x73
    )
  },
  decode(bytes, fileName) {
    return decodeVorbis(bytes, fileName)
  },
}

export const bzip2Format: FormatPlugin = {
  id: 'bzip2',
  name: 'bzip2 (RLE1 + BWT + MTF + RLE2 + Huffman)',
  extensions: ['bz2', 'bz'],
  eagerLimit: true,
  detect(bytes) {
    return (
      bytes.length >= 4 &&
      bytes[0] === 0x42 &&
      bytes[1] === 0x5a &&
      bytes[2] === 0x68 &&
      bytes[3]! >= 0x31 &&
      bytes[3]! <= 0x39
    )
  },
  decode(bytes, fileName) {
    return decodeBzip2(bytes, fileName)
  },
}

export const gifFormat: FormatPlugin = {
  id: 'gif',
  name: 'GIF (CompuServe GIF87a/89a — LZW + animation)',
  extensions: ['gif'],
  detect(bytes) {
    return (
      bytes.length >= 6 &&
      bytes[0] === GIF_SIGNATURE[0] &&
      bytes[1] === GIF_SIGNATURE[1] &&
      bytes[2] === GIF_SIGNATURE[2]
    )
  },
  decode(bytes, fileName) {
    return decodeGif(bytes, fileName)
  },
}

export const sevenzFormat: FormatPlugin = {
  id: '7z',
  name: '7z (7-Zip: LZMA/LZMA2 folders, substream files)',
  extensions: ['7z'],
  detect(bytes) {
    return (
      bytes.length >= 6 &&
      bytes[0] === SEVENZ_MAGIC[0] &&
      bytes[1] === SEVENZ_MAGIC[1] &&
      bytes[2] === SEVENZ_MAGIC[2] &&
      bytes[3] === SEVENZ_MAGIC[3] &&
      bytes[4] === SEVENZ_MAGIC[4] &&
      bytes[5] === SEVENZ_MAGIC[5]
    )
  },
  decode(bytes, fileName) {
    return decodeSevenz(bytes, fileName)
  },
}

export const jpegFormat: FormatPlugin = {
  id: 'jpeg',
  name: 'JPEG (T.81 baseline — DCT, Huffman, YCbCr)',
  extensions: ['jpg', 'jpeg'],
  detect(bytes) {
    return bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8
  },
  decode(bytes, fileName) {
    return decodeJpeg(bytes, fileName)
  },
}

/**
 * Brotli has no magic bytes — the only reliable detection is to
 * actually decode the stream. The result is cached so the subsequent
 * decode() call does not repeat the work. Lives at the END of the
 * registry so every magic-based format gets its chance first.
 */
const brotliDetectCache = new WeakMap<Uint8Array, BrotliFileModel>()

export const brotliFormat: FormatPlugin = {
  id: 'brotli',
  name: 'Brotli (RFC 7932)',
  extensions: ['br'],
  eagerLimit: true,
  detect(bytes) {
    const model = decodeBrotli(bytes, 'detect.br')
    if (model.error) return false
    // A stream that decodes cleanly all the way to an ISLAST
    // meta-block is almost certainly brotli. One caveat: any file
    // whose first three bits are 0,1,1 decodes as a VALID but empty
    // brotli stream — require non-empty output to reject that huge
    // false-positive class (a truly empty .br is indistinguishable
    // anyway; load it via the sample library).
    if (model.output.length === 0) return false
    if (!model.result.metablocks.some((mb) => mb.isLast)) return false
    brotliDetectCache.set(bytes, model)
    return true
  },
  decode(bytes, fileName) {
    const cached = brotliDetectCache.get(bytes)
    if (cached) return { ...cached, fileName }
    return decodeBrotli(bytes, fileName)
  },
}

export const lz4Format: FormatPlugin = {
  id: 'lz4',
  name: 'LZ4 (frame format v1.6 — tokens, literal runs, 16-bit offset matches)',
  extensions: ['lz4'],
  eagerLimit: true,
  detect(bytes) {
    if (bytes.length < 7) return false
    // The frame magic (or a skippable-frame magic) starts the file.
    const magic =
      bytes[0]! | (bytes[1]! << 8) | (bytes[2]! << 16) | (bytes[3]! << 24)
    if (magic === (LZ4_MAGIC[0]! | (LZ4_MAGIC[1]! << 8) | (LZ4_MAGIC[2]! << 16) | (LZ4_MAGIC[3]! << 24))) {
      return true
    }
    return magic >= 0x184d2a50 && magic <= 0x184d2a5f
  },
  decode(bytes, fileName) {
    return decodeLz4(bytes, fileName)
  },
}

export const webpFormat: FormatPlugin = {
  id: 'webp',
  name: 'WebP (RIFF/VP8L — lossless)',
  extensions: ['webp'],
  eagerLimit: (bytes) => !isAnimatedWebp(bytes),
  detect(bytes) {
    // "RIFF" + any size + "WEBP" form type. WAV/AVI files carry other
    // form types, so this is unambiguous. Lossy/animated WebPs are
    // detected too — decode() then rejects them with a clear error
    // naming the chunk (better than a generic "unsupported format").
    return (
      bytes.length >= 12 &&
      bytes[0] === 0x52 && // R
      bytes[1] === 0x49 && // I
      bytes[2] === 0x46 && // F
      bytes[3] === 0x46 && // F
      bytes[8] === 0x57 && // W
      bytes[9] === 0x45 && // E
      bytes[10] === 0x42 && // B
      bytes[11] === 0x50 // P
    )
  },
  decode(bytes, fileName) {
    return decodeWebp(bytes, fileName)
  },
}

export const aacFormat: FormatPlugin = {
  id: 'aac',
  name: 'AAC (ADTS / MPEG-4 AAC-LC)',
  extensions: ['aac', 'adts'],
  detect(bytes) {
    const start = id3v2PrefixLength(bytes)
    if (probeAdif(bytes, start) || probeLatm(bytes, start)) return true
    const first = probeAdtsHeader(bytes, start)
    if (!first) return false
    if (first.byteEnd === bytes.length) return true
    // A single frame followed by ID3v1/zero padding is still ADTS.
    if (isAdtsTrailingMetadata(bytes, first.byteEnd)) return true
    // The first header is structurally valid; a following header at
    // its boundary is the strongest confirmation, and a valid frame
    // followed by junk is still an ADTS file the scanner can resync or
    // report honestly.
    return probeAdtsHeader(bytes, first.byteEnd) !== null || first.byteEnd < bytes.length
  },
  decode(bytes, fileName) {
    return decodeAac(bytes, fileName)
  },
}

export const mp3Format: FormatPlugin = {
  id: 'mp3',
  name: 'MP3 (MPEG-1/2/2.5 Layer III)',
  extensions: ['mp3'],
  detect(bytes) {
    // ID3v2 tag followed by (presumably) frames — the leading case for
    // tagged files. Plain frame-sync files start with a valid Layer III
    // header directly (hdrValid checks the sync, layer and field ranges;
    // the layer check needs the frames, which the decode rejects with a
    // clear error if not Layer III).
    if (bytes.length >= 6 && bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
      return true
    }
    return bytes.length >= 4 && hdrValid(bytes, 0)
  },
  decode(bytes, fileName) {
    return decodeMp3(bytes, fileName)
  },
}

export const mkvFormat: FormatPlugin = {
  id: 'mkv',
  name: 'Matroska / WebM (EBML)',
  extensions: ['mkv', 'webm', 'mka'],
  detect(bytes) {
    // The EBML magic: 0x1A45DFA3 (the first element, always present).
    return (
      bytes.length >= 4 &&
      bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3
    )
  },
  decode(bytes, fileName) {
    return decodeMkv(bytes, fileName)
  },
}

/** AVIF/HEIF share the ISO-BMFF `ftyp` box with MP4 but are ITEM-based
 *  image formats, not track-based movies. Claiming them as MP4 shows
 *  an empty box tree with zero tracks — an honest "unsupported" is
 *  better until their item model exists. */
const HEIF_FAMILY_BRANDS = new Set([
  'avif', 'avis',
  'heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'hevo',
  'mif1', 'mif2', 'msf1',
])
function ftypBrands(bytes: Uint8Array): string[] {
  if (bytes.length < 12 || fourCCAt(bytes, 4) !== 'ftyp') return []
  const brandAt = (at: number): string =>
    String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!)
  const brands = [brandAt(8)]
  if (bytes.length < 16) return brands
  // The compatible-brand list lives INSIDE the ftyp box. It used to
  // be scanned to EOF, so every MP4 paid one String.fromCharCode-per-
  // 4-bytes over the whole media payload (11 s on a 333 MB file).
  const declared = bytes[0]! * 0x1000000 + (bytes[1]! << 16) + (bytes[2]! << 8) + bytes[3]!
  const ftypEnd = declared >= 16 && declared <= bytes.length ? declared : Math.min(bytes.length, 16)
  for (let at = 16; at + 4 <= ftypEnd; at += 4) brands.push(brandAt(at))
  return brands
}

function isHeifFamily(bytes: Uint8Array): boolean {
  return ftypBrands(bytes).some((brand) => HEIF_FAMILY_BRANDS.has(brand))
}

const AVIF_BRANDS = new Set(['avif', 'avio', 'avis'])
function isAvifFamily(bytes: Uint8Array): boolean {
  return ftypBrands(bytes).some((brand) => AVIF_BRANDS.has(brand))
}

export const avifFormat: FormatPlugin = {
  id: 'avif',
  name: 'AVIF (AV1 Image File Format)',
  extensions: ['avif'],
  detect(bytes) {
    return isAvifFamily(bytes)
  },
  decode(bytes, fileName) {
    return decodeAvif(bytes, fileName)
  },
}

export const mp4Format: FormatPlugin = {
  id: 'mp4',
  name: 'MP4 / QuickTime (ISO BMFF / AVC)',
  extensions: ['mp4', 'm4v', 'mov'],
  detect(bytes) {
    // An MP4 file starts with a box whose type is 'ftyp'. (A size-0 or
    // 64-bit first box is not ftyp in practice.) AVIF/HEIF also start
    // with ftyp — they are excluded above, not silently claimed.
    return bytes.length >= 8 && fourCCAt(bytes, 4) === 'ftyp' && !isHeifFamily(bytes)
  },
  decode(bytes, fileName) {
    return decodeMp4(bytes, fileName)
  },
}

export const registry: AnyFormatPlugin[] = [
  gzipFormat,
  zipFormat,
  zstdFormat,
  pngFormat,
  webpFormat,
  lzmaFormat,
  xzFormat,
  flacFormat,
  bzip2Format,
  gifFormat,
  sevenzFormat,
  jpegFormat,
  brotliFormat,
  lz4Format,
  opusFormat,
  vorbisFormat,
  aacFormat,
  mp3Format,
  avifFormat,
  mp4Format,
  mkvFormat,
]

/** Find the plugin that recognizes these bytes, or null. */
export function detectFormat(bytes: Uint8Array): AnyFormatPlugin | null {
  for (const plugin of registry) {
    if (plugin.detect(bytes)) return plugin
  }
  return null
}
