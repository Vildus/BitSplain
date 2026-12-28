/** VP9 scope: lazy state walks, superframe/show-existing opens, and
 *  the per-file reset. Same shape as the VP8 tests, over VP9's own
 *  prefixed state. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import { useFileStore } from '@/stores/file-store'
import { vp9ModelForStep } from '@/lib/vp9/model'
import { getSampleBytes } from '../helpers/sample-bytes'
import { ensureCorpus, runScript } from '../helpers/corpus'

const corpus = ensureCorpus('vp9-corpus', () => {
  runScript('make-vp9-corpus.py')
})

function setup(bytes: Uint8Array, name: string) {
  setActivePinia(createPinia())
  const store = useFileStore()
  store.loadBytes(bytes, name)
  return store
}

describe('VP9 async frame opens', () => {
  it('a near frame opens after the lazy decoder load, a far frame walks with progress', async () => {
    const store = setup(getSampleBytes('webm-vp9-opus')!, 'sample-webm.webm')
    expect(store.vp9TrackPresent).toBe(true)
    expect(store.activeVideoKind).toBe('vp9')
    const near = store.openVp9SampleAtAsync(1)
    expect(store.vp9DecodeProgress).toBeNull()
    await expect(near).resolves.toBe(true)
    expect(store.activeVp9SampleIndex).toBe(1)
    const far = store.openVp9SampleAtAsync(10)
    expect(store.vp9DecodeProgress).not.toBeNull()
    expect(store.vp9DecodeProgress!.sampleIndex).toBe(10)
    expect(store.vp9DecodeProgress!.total).toBeGreaterThan(2)
    await expect(far).resolves.toBe(true)
    expect(store.vp9DecodeProgress).toBeNull()
    expect(store.activeVp9SampleIndex).toBe(10)
    expect(store.activeVp9SampleModel!.header.frameType).toBe('inter')
    expect(store.activeVp9SampleModel!.references).not.toBeNull()
  })

  it('a newer async open supersedes the older one', async () => {
    const store = setup(getSampleBytes('webm-vp9-opus')!, 'sample-webm.webm')
    const first = store.openVp9SampleAtAsync(10)
    const second = store.openVp9SampleAtAsync(12)
    await expect(first).resolves.toBe(false)
    await expect(second).resolves.toBe(true)
    expect(store.activeVp9SampleIndex).toBe(12)
    expect(store.vp9DecodeProgress).toBeNull()
  })

  it('superframe samples combine their steps; show_existing opens the referenced picture', async () => {
    const bytes = new Uint8Array(readFileSync(join(corpus, 'vp9-superframe.webm')))
    const store = setup(bytes, 'vp9-superframe.webm')
    expect(store.vp9TrackPresent).toBe(true)
    const superframe = store.vp9VideoTracks[0]!.track.samples.find((s) => s.frames.length > 1)!
    await expect(store.openVp9SampleAtAsync(superframe.index)).resolves.toBe(true)
    expect(store.activeVp9SampleModel!.steps.length).toBeGreaterThan(0)
    const members = store.activeVp9SampleModel!.members
    expect(members?.length).toBeGreaterThan(1)
    // A superframe's members keep their own block models and step
    // ranges: scrubbing into a hidden member must not borrow the
    // visible member's blocks.
    const first = vp9ModelForStep(store.activeVp9SampleModel!, members![0]!.stepStart)
    const last = vp9ModelForStep(store.activeVp9SampleModel!, members![members!.length - 1]!.stepStart)
    expect(first).not.toBe(last)
    expect(first.blocks[0]?.blockIndex).toBe(0)
    expect(last.header.showFrame).toBe(true)
    const showExisting = store.vp9VideoTracks[0]!.track.samples.find((s) => s.vp9ShowExisting)!
    await expect(store.openVp9SampleAtAsync(showExisting.index)).resolves.toBe(true)
    expect(store.activeVp9SampleModel!.header.showExistingFrame).toBe(true)
    expect(store.activeVp9SampleModel!.pixels.length).toBe(96 * 64 * 4)
    expect(store.scopeTrail.at(-1)?.label).toContain(`sample ${showExisting.index + 1}`)
  })

  it('a new file clears the VP9 scope and state cache', async () => {
    const store = setup(getSampleBytes('webm-vp9-opus')!, 'sample-webm.webm')
    await store.openVp9SampleAtAsync(3)
    expect(store.activeVp9SampleIndex).toBe(3)
    store.loadBytes(new Uint8Array(readFileSync(join(corpus, 'vp9-inter.webm'))), 'vp9-inter.webm')
    expect(store.activeVp9SampleIndex).toBe(-1)
    expect(store.activeVp9SampleModel).toBeNull()
    expect(store.vp9DecodeProgress).toBeNull()
    expect(store.vp9RefView).toBeNull()
    expect(store.scopeTrail.at(-1)?.label).not.toContain('sample 4')
  })
})
