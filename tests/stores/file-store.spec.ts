import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'

import { useFileStore } from '@/stores/file-store'
import { decodeFlac } from '@/lib/flac/flac-model'
import { parseFrameHeader } from '@/lib/flac/frame-header'
import { MAX_COMPRESSED_BYTES } from '@/lib/limits'
import { SAMPLES } from '@/samples'

import { makeGz, repetitiveText } from '../helpers/gz'
import { getSampleBytes } from '../helpers/sample-bytes'
import { gzipModel } from '../helpers/store-helpers'

describe('fileStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('starts idle', () => {
    const store = useFileStore()
    expect(store.status).toBe('idle')
    expect(store.model).toBeNull()
  })

  it('loads a valid gzip file and becomes ready', () => {
    const store = useFileStore()
    store.loadBytes(makeGz('hello world'), 'test.gz')
    expect(store.status).toBe('ready')
    expect(store.error).toBeNull()
    expect(gzipModel(store).members).toHaveLength(1)
    expect(store.fileName).toBe('test.gz')
  })

  it('decodes larger inputs without per-bit instrumentation steps', () => {
    const store = useFileStore()
    const gz = makeGz(repetitiveText(400_000), { level: 9 })
    store.loadBytes(gz, 'big.gz')
    expect(store.status).toBe('ready')
    // Steps are token/table-level only — roughly one per output byte at most.
    expect(gzipModel(store).steps.length).toBeLessThan(gzipModel(store).output.length + 1000)
  })

  it('rejects an empty file', () => {
    const store = useFileStore()
    store.loadBytes(new Uint8Array(0), 'empty.gz')
    expect(store.status).toBe('error')
    expect(store.error).toMatch(/empty/i)
  })

  it('rejects files above the hard cap when the format opts in', () => {
    const store = useFileStore()
    const huge = new Uint8Array(MAX_COMPRESSED_BYTES + 1)
    huge.set([0x1f, 0x8b, 8])
    store.loadBytes(huge, 'huge.gz')
    expect(store.status).toBe('error')
    expect(store.error).toMatch(/too large/i)
  })

  it('rejects unsupported formats with a helpful message', () => {
    const store = useFileStore()
    store.loadBytes(new TextEncoder().encode('not gzip at all'), 'file.txt')
    expect(store.status).toBe('error')
    expect(store.error).toMatch(/no format matched/i)
    expect(store.error).toContain('gzip')
  })

  it('keeps partial model data for corrupted files', () => {
    const store = useFileStore()
    const gz = Uint8Array.from(makeGz('some data that will decode partially ok'))
    gz[gz.length - 8] ^= 0xff // corrupt the CRC
    store.loadBytes(gz, 'corrupt.gz')
    expect(store.status).toBe('ready') // decode finished with a recorded mismatch
    expect(gzipModel(store).members[0]!.trailer!.crcOk).toBe(false)
  })

  it('warns (dismissibly) for large outputs', () => {
    const store = useFileStore()
    const gz = makeGz(new Uint8Array(1_100_000)) // incompressible-ish zeros compress well
    store.loadBytes(gz, 'warn.gz')
    expect(store.status).toBe('ready')
    expect(store.warning).toMatch(/Large file/)
    store.clearWarning()
    expect(store.warning).toBeNull()
  })

  it('loads a sample by id and errors on unknown ids', async () => {
    const store = useFileStore()
    await store.loadSample('dynamic')
    expect(store.status).toBe('ready')
    expect(store.fileName).toBe('sample-dynamic.txt.gz')
    // Embedded bytes decode to real gzip content.
    expect(gzipModel(store).members).toHaveLength(1)
    expect(gzipModel(store).members[0]!.blocks.length).toBeGreaterThan(0)

    await store.loadSample('does-not-exist')
    expect(store.status).toBe('error')
  })

  it('surfaces a lazy FLAC segment failure instead of hanging', () => {
    const original = getSampleBytes('flac-chords')!
    const probe = decodeFlac(original, 'probe.flac')
    const frame = probe.container.frames[0]!
    const header = parseFrameHeader(original, frame.byteOffset, original.length, {
      sampleRate: probe.container.streamInfo.sampleRate,
      bitDepth: probe.container.streamInfo.bitDepth,
      channels: probe.container.streamInfo.channels,
      maxBlockSize: probe.container.streamInfo.maxBlockSize,
    })
    const bytes = original.slice()
    // Subframe header: padding 0, reserved type 000010, wasted-bits flag 0.
    bytes[header.headerEnd + 1] = 0b00000100

    const store = useFileStore()
    expect(() => store.loadBytes(bytes, 'broken.flac')).not.toThrow()
    expect(store.status).toBe('ready')
    expect(store.activeFlacSegment).toBeNull()
    expect(store.flacOpenError).toMatch(/invalid subframe type 0b10/)
  })

  it('loads every sample file without errors', async () => {
    const store = useFileStore()
    for (const sample of SAMPLES) {
      await store.loadSample(sample.id)
      expect(store.status, sample.id).toBe('ready')
      expect(store.error, sample.id).toBeNull()
      const model = store.model
      const count =
        model?.kind === 'zip'
          ? model.entries.length
          : model?.kind === 'zstd'
            ? model.frames.length
            : model?.kind === 'png'
              ? model.chunks.length
              : model?.kind === 'lzma'
                ? 1
                : model?.kind === 'xz'
                  ? model.streams.length
                  : model?.kind === 'flac'
                    ? model.container.frames.length
                    : model?.kind === 'bzip2'
                      ? model.blocks.length
                      : model?.kind === 'gif'
                        ? model.container.frames.length
                        : model?.kind === '7z'
                          ? model.info.files.length
                          : model?.kind === 'jpeg'
                            ? model.container.scans.length
                            : model?.kind === 'brotli'
                              ? model.result.metablocks.length
                              : model?.kind === 'lz4'
                                ? model.blocks.length
                                : model?.kind === 'webp'
                                  ? model.lossy
                                    ? model.steps.filter((s) => s.type === 'vp8:mb').length
                                    : model.groups.length
                                  : model?.kind === 'opus'
                                    ? model.container.audioPackets.length
                                    : model?.kind === 'mp3'
                                      ? model.frames.length
                                      : model?.kind === 'aac'
                                        ? model.accessUnits.length
                                        : model?.kind === 'mp4'
                                        ? model.boxes.length
                                        : model?.kind === 'mkv'
                                          ? model.tracks.length
                                          : model?.kind === 'vorbis'
                                            ? model.audioPackets.length
                                            : model?.kind === 'avif'
                                              ? model.items.length
                                              : gzipModel(store).members.length
      expect(count, sample.id).toBeGreaterThan(0)
    }
  })

  it('resets to idle', () => {
    const store = useFileStore()
    store.loadBytes(makeGz('x'), 'x.gz')
    store.reset()
    expect(store.status).toBe('idle')
    expect(store.model).toBeNull()
    expect(store.bytes).toBeNull()
  })
})
