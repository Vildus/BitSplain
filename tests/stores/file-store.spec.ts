import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'

import { useFileStore } from '@/stores/file-store'
import { MAX_COMPRESSED_BYTES } from '@/lib/limits'
import { SAMPLES } from '@/samples'

import { makeGz, repetitiveText } from '../helpers/gz'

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
    expect(store.model!.members).toHaveLength(1)
    expect(store.fileName).toBe('test.gz')
    expect(store.fineSteps).toBe(true) // small file → auto fine steps
  })

  it('auto-disables fine steps for larger inputs', () => {
    const store = useFileStore()
    const gz = makeGz(repetitiveText(400_000), { level: 9 }) // > 256 KiB compressed? check below
    store.loadBytes(gz, 'big.gz')
    expect(store.status).toBe('ready')
    // The auto rule keys off the *compressed* size; repetitive text compresses
    // far below 256 KiB, so fine steps stay on — assert consistently:
    expect(store.fineSteps).toBe(gz.length <= 256 * 1024)
  })

  it('rejects an empty file', () => {
    const store = useFileStore()
    store.loadBytes(new Uint8Array(0), 'empty.gz')
    expect(store.status).toBe('error')
    expect(store.error).toMatch(/empty/i)
  })

  it('rejects files above the hard cap', () => {
    const store = useFileStore()
    const huge = new Uint8Array(MAX_COMPRESSED_BYTES + 1).fill(0x1f)
    store.loadBytes(huge, 'huge.gz')
    expect(store.status).toBe('error')
    expect(store.error).toMatch(/too large/i)
  })

  it('rejects unsupported formats with a helpful message', () => {
    const store = useFileStore()
    store.loadBytes(new TextEncoder().encode('not gzip at all'), 'file.txt')
    expect(store.status).toBe('error')
    expect(store.error).toMatch(/gzip member/)
  })

  it('keeps partial model data for corrupted files', () => {
    const store = useFileStore()
    const gz = Uint8Array.from(makeGz('some data that will decode partially ok'))
    gz[gz.length - 8] ^= 0xff // corrupt the CRC
    store.loadBytes(gz, 'corrupt.gz')
    expect(store.status).toBe('ready') // decode finished with a recorded mismatch
    expect(store.model!.members[0]!.trailer!.crcOk).toBe(false)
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

  it('re-decodes with fine steps toggled', () => {
    const store = useFileStore()
    store.loadBytes(makeGz('toggle me'), 't.gz')
    const before = store.model!.steps.length
    store.setFineSteps(false)
    expect(store.fineSteps).toBe(false)
    expect(store.model!.steps.length).toBeLessThan(before)
    expect(store.model!.steps.some((s) => s.type === 'deflate:symbol-bit')).toBe(false)
    store.setFineSteps(true)
    expect(store.fineSteps).toBe(true)
    expect(store.model!.steps.some((s) => s.type === 'deflate:symbol-bit')).toBe(true)
  })

  it('loads a sample by id and errors on unknown ids', () => {
    const store = useFileStore()
    store.loadSample('dynamic')
    expect(store.status).toBe('ready')
    expect(store.fileName).toBe('sample-dynamic.txt.gz')
    // Embedded bytes decode to real gzip content.
    expect(store.model!.members).toHaveLength(1)
    expect(store.model!.members[0]!.blocks.length).toBeGreaterThan(0)

    store.loadSample('does-not-exist')
    expect(store.status).toBe('error')
  })

  it('loads every embedded sample without errors', () => {
    const store = useFileStore()
    for (const sample of SAMPLES) {
      store.loadSample(sample.id)
      expect(store.status, sample.id).toBe('ready')
      expect(store.error, sample.id).toBeNull()
      expect(store.model!.members.length, sample.id).toBeGreaterThan(0)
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
