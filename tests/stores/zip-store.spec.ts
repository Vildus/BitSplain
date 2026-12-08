import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import { beforeEach, describe, expect, it } from 'vitest'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { getSampleBytes } from '../helpers/sample-bytes'

import { buildZip } from '../helpers/zip'

const enc = new TextEncoder()

function setupZip(entries: { name: string; data: Uint8Array; method?: number }[]) {
  setActivePinia(createPinia())
  const fileStore = useFileStore()
  fileStore.loadBytes(buildZip(entries), 'test.zip')
  const timeline = useTimelineStore()
  return { fileStore, timeline }
}

describe('fileStore zip scopes', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('parses the container on load without decoding entries', () => {
    const { fileStore } = setupZip([
      { name: 'a.txt', data: enc.encode('first file') },
      { name: 'b.txt', data: enc.encode('second file') },
    ])
    expect(fileStore.isZip).toBe(true)
    expect(fileStore.status).toBe('ready')
    expect(fileStore.model?.kind === 'zip' ? fileStore.model.entries.length : 0).toBe(2)
    // Laziness: nothing decoded yet.
    const model = fileStore.model
    if (model?.kind !== 'zip') throw new Error('expected zip')
    expect(model.entries.every((e) => e.decoded === undefined)).toBe(true)
    // Timeline shows container steps only.
    expect(fileStore.timelineSteps.some((s) => s.type === 'zip:cd-entry')).toBe(true)
    expect(fileStore.timelineSteps.some((s) => s.type === 'deflate:block-start')).toBe(false)
  })

  it('openEntry decodes on demand and switches the timeline scope', async () => {
    const { fileStore, timeline } = setupZip([
      { name: 'a.txt', data: enc.encode('first file, first file, first file') },
      { name: 'b.txt', data: enc.encode('second file') },
    ])
    // Move into the middle of the container steps first.
    timeline.goTo(3)
    expect(timeline.current).toBe(3)

    fileStore.openEntry(0)
    await nextTick()

    // Only entry 0 is decoded.
    const model = fileStore.model
    if (model?.kind !== 'zip') throw new Error('expected zip')
    expect(model.entries[0]!.decoded).toBeDefined()
    expect(model.entries[1]!.decoded).toBeUndefined()

    // The timeline now walks entry 0's steps and rewound to the start.
    expect(fileStore.timelineSteps).toBe(model.entries[0]!.decoded!.steps)
    expect(timeline.current).toBe(0)
    expect(fileStore.scopeOutput.length).toBe(enc.encode('first file, first file, first file').length)
    expect(fileStore.scopeBlocks.length).toBeGreaterThan(0)
  })

  it('closeEntry returns to the container scope', async () => {
    const { fileStore, timeline } = setupZip([{ name: 'a.txt', data: enc.encode('x'.repeat(100)) }])
    fileStore.openEntry(0)
    await nextTick()
    timeline.goTo(10)
    fileStore.closeEntry()
    await nextTick()
    expect(fileStore.timelineSteps.some((s) => s.type === 'zip:cd-entry')).toBe(true)
    expect(timeline.current).toBe(0)
    expect(fileStore.scopeOutput.length).toBe(0)
    expect(fileStore.scopeBlocks.length).toBe(0)
    // The decoded entry stays cached.
    const model = fileStore.model
    if (model?.kind !== 'zip') throw new Error('expected zip')
    expect(model.entries[0]!.decoded).toBeDefined()
  })

  it('opening an unsupported-method entry surfaces its error', async () => {
    // PPMd (98) has no decoder — unlike bzip2 (12), which used to be the
    // "unsupported" example and is now a supported inner codec.
    const { fileStore } = setupZip([{ name: 'p.txt', data: enc.encode('ppmd content'), method: 98 }])
    fileStore.openEntry(0)
    await nextTick()
    const model = fileStore.model
    if (model?.kind !== 'zip') throw new Error('expected zip')
    expect(model.entries[0]!.decodeError).toMatch(/unsupported compression method/)
    // Steps are still walkable (partial: header + error step).
    expect(fileStore.timelineSteps.length).toBeGreaterThan(0)
    expect(fileStore.timelineSteps.some((s) => s.type === 'decode:error')).toBe(true)
  })

  it('openEntry on a gzip file is a no-op', () => {
    setActivePinia(createPinia())
    const fileStore = useFileStore()
    fileStore.loadBytes(getSampleBytes('dynamic')!, 'd.gz')
    expect(() => fileStore.openEntry(0)).not.toThrow()
    expect(fileStore.activeEntry).toBeNull()
  })

  it('the zip sample files load and list entries', async () => {
    for (const id of ['zip-mixed', 'zip-streamed']) {
      const fileStore = useFileStore()
      await fileStore.loadSample(id)
      expect(fileStore.status, id).toBe('ready')
      expect(fileStore.error, id).toBeNull()
      const model = fileStore.model
      if (model?.kind !== 'zip') throw new Error(`sample ${id} is not a zip`)
      expect(model.entries.length, id).toBeGreaterThan(0)
      expect(model.error, id).toBeUndefined()
    }
  })
})
