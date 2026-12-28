/**
 * The file-size limit policy is OPT-IN: a format declares `eagerLimit`
 * only when opening it decodes the whole stream up front. Everything
 * else (MP4, animated WebP/APNG, FLAC, GIF, JPEG, MP3, AAC, Opus,
 * Vorbis, ZIP, MKV, 7z) has NO refusal — big files get a dismissible
 * note instead. A registry test pins the exact opt-in set so a new
 * lazy format cannot be caught by a forgotten allowlist entry.
 */
import { describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

import { useFileStore } from '@/stores/file-store'
import { pngFormat, registry, webpFormat } from '@/formats/registry'
import { getSampleBytes } from '../helpers/sample-bytes'

function store() {
  const pinia = createPinia()
  setActivePinia(pinia)
  return useFileStore()
}

/** A >10 MiB MP4: the real sample plus a trailing 'free' box of
 *  padding (the walk only reads the boxes' headers — the padding is
 *  never touched). */
function bigMp4(): Uint8Array {
  const src = getSampleBytes('mp4-baseline')!
  const pad = 22 * 1024 * 1024 // sample ≈ 7 KB → total > 10 MiB
  const out = new Uint8Array(src.length + 8 + pad)
  out.set(src)
  const at = src.length
  out[at] = pad >>> 24
  out[at + 1] = (pad >>> 16) & 0xff
  out[at + 2] = (pad >>> 8) & 0xff
  out[at + 3] = pad & 0xff
  out[at + 4] = 0x66 // 'free'
  out[at + 5] = 0x72
  out[at + 6] = 0x65
  out[at + 7] = 0x65
  return out
}

/** A >10 MiB Opus file: the real sample plus trailing bytes. The limit
 *  check runs before decode, so this proves the format is not refused;
 *  the Ogg walk may still complain about the trailing garbage. */
function bigOpus(): Uint8Array {
  const src = getSampleBytes('opus-tone')!
  const out = new Uint8Array(12 * 1024 * 1024)
  out.set(src)
  return out
}

/** A >10 MiB APNG: the real sample plus trailing bytes after IEND. */
function bigApng(): Uint8Array {
  const src = getSampleBytes('png-apng')!
  const out = new Uint8Array(11 * 1024 * 1024)
  out.set(src)
  return out
}

describe('the file-size limit policy', () => {
  it('only whole-file formats opt into the eager limit', () => {
    const eager = registry
      .filter((format) => format.eagerLimit === true)
      .map((format) => format.id)
      .sort()
    expect(eager).toEqual(['brotli', 'bzip2', 'gzip', 'lz4', 'lzma', 'xz', 'zstd'])

    const pngEager = pngFormat.eagerLimit as (bytes: Uint8Array) => boolean
    expect(pngEager(getSampleBytes('png-photo')!)).toBe(true)
    expect(pngEager(getSampleBytes('png-apng')!)).toBe(false)

    const webpEager = webpFormat.eagerLimit as (bytes: Uint8Array) => boolean
    expect(webpEager(getSampleBytes('webp-photo')!)).toBe(true)
    expect(webpEager(getSampleBytes('webp-anim')!)).toBe(false)
  })

  it('an Opus file above 10 MiB is not refused (packet/segment decode is lazy)', async () => {
    const s = store()
    await s.loadBytes(bigOpus(), 'big.opus')
    expect(s.error ?? '').not.toMatch(/too large/i)
    expect(s.model?.kind).toBe('opus')
  })

  it('an APNG above 10 MiB is not refused (frames decode lazily)', () => {
    const s = store()
    s.loadBytes(bigApng(), 'big-apng.png')
    expect(s.error ?? '').not.toMatch(/too large/i)
    expect(s.model?.kind).toBe('png')
  })
  it('a 32 MiB MP4 loads — no refusal for lazily-decoded formats', () => {
    const s = store()
    s.loadBytes(bigMp4(), 'big.mp4')
    expect(s.status).toBe('ready')
    expect(s.error).toBeNull()
    const m = s.model
    expect(m?.kind).toBe('mp4')
    if (m?.kind === 'mp4') {
      expect(m.error).toBeUndefined()
      expect(m.videoTrack?.samples.length).toBe(4)
    }
  })

  it('a >64 MiB lazy file shows the dismissible note instead of refusing', () => {
    const s = store()
    const bytes = new Uint8Array(65 * 1024 * 1024)
    // A big (fake-header) MP4: the refusal path must not fire; the
    // decode then fails on the garbage payload — but the LIMIT did
    // not refuse, and the note was shown.
    bytes.set(getSampleBytes('mp4-baseline')!, 0)
    s.loadBytes(bytes, 'huge.mp4')
    expect(s.error ?? '').not.toMatch(/too large/i)
    expect(s.warning ?? '').toMatch(/decoding is lazy/)
    // The note dismisses.
    s.clearWarning()
    expect(s.warning).toBeNull()
  })

  it('an animated WebP above the eager limit loads (the VP8X peek)', () => {
    const s = store()
    // The animation sample, padded past 10 MiB — the VP8X flag makes
    // it lazy, and the container walk reads only the headers... but
    // the frame walk stops at the file end (the padding sits inside
    // the last chunk's declared sizes, so the parse stays valid).
    const src = getSampleBytes('webp-anim')!
    const out = new Uint8Array(11 * 1024 * 1024)
    out.set(src)
    // Grow the RIFF size + the last chunk (ANMF) so the walk covers
    // the padding without tripping.
    const view = new DataView(out.buffer)
    view.setUint32(4, out.length - 8, true)
    // Find the last chunk and grow it.
    let at = 12
    let last = -1
    while (at + 8 <= src.length) {
      const size = view.getUint32(at + 4, true)
      last = at
      at += 8 + size + (size % 2)
    }
    if (last >= 0) {
      const v = out.length - last - 8
      view.setUint32(last + 4, v, true)
    }
    s.loadBytes(out, 'big.webp')
    expect(s.error ?? '').not.toMatch(/too large/i)
  })

  it('eager formats keep the refusal', () => {
    const s = store()
    const huge = new Uint8Array(10 * 1024 * 1024 + 1)
    // A valid gzip magic + compression method: the format is detected,
    // so its opt-in eagerLimit applies before the decode starts.
    huge.set([0x1f, 0x8b, 8])
    s.loadBytes(huge, 'huge.gz')
    expect(s.status).toBe('error')
    expect(s.error).toMatch(/too large/i)
    expect(s.error).toMatch(/decodes the whole stream up front/i)
  })
})
