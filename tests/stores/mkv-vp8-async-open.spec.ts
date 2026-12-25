/**
 * VP8 async frame opens: a far frame walks the state chain in chunks
 * with a progress state, a near/cached frame opens synchronously, and
 * a newer open supersedes an older one without leaving stale progress.
 */
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import { useFileStore } from '@/stores/file-store'
import { getSampleBytes } from '../helpers/sample-bytes'

function setup() {
  const pinia = createPinia()
  setActivePinia(pinia)
  const fileStore = useFileStore()
  fileStore.loadBytes(getSampleBytes('webm-vp8-opus')!, 'sample-vp8.webm')
  return { fileStore }
}

describe('VP8 async frame opens', () => {
  it('a near frame opens synchronously (no progress flicker)', async () => {
    const { fileStore } = setup()
    const promise = fileStore.openVp8SampleAtAsync(1)
    // The <=2-frame path runs the sync open before returning.
    expect(fileStore.activeVp8SampleIndex).toBe(1)
    expect(fileStore.vp8DecodeProgress).toBeNull()
    await expect(promise).resolves.toBe(true)
  })

  it('a far frame walks with progress, then opens the target', async () => {
    const { fileStore } = setup()
    const promise = fileStore.openVp8SampleAtAsync(10)
    // The first chunk has run synchronously up to its first yield.
    expect(fileStore.vp8DecodeProgress).not.toBeNull()
    expect(fileStore.vp8DecodeProgress!.sampleIndex).toBe(10)
    expect(fileStore.vp8DecodeProgress!.total).toBeGreaterThan(2)
    await expect(promise).resolves.toBe(true)
    expect(fileStore.vp8DecodeProgress).toBeNull()
    expect(fileStore.activeVp8SampleIndex).toBe(10)
    expect(fileStore.activeVp8SampleModel!.header.frameType).toBe('inter')
    expect(fileStore.activeVp8SampleModel!.referencePlanes).toBeDefined()
  })

  it('a newer async open supersedes the older one', async () => {
    const { fileStore } = setup()
    const first = fileStore.openVp8SampleAtAsync(10)
    const second = fileStore.openVp8SampleAtAsync(12)
    await expect(first).resolves.toBe(false)
    await expect(second).resolves.toBe(true)
    expect(fileStore.activeVp8SampleIndex).toBe(12)
    expect(fileStore.vp8DecodeProgress).toBeNull()
  })
})