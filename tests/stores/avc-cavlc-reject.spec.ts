/**
 * The AVC CAVLC inter path through the STORE: clicking a P frame of a
 * baseline (CAVLC) video now OPENS — the named rejection became a
 * real decode (S3.5). The click must produce the inter payload (the
 * Motion tab's data), not an error state.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

import { useFileStore } from '@/stores/file-store'
import { ensureCorpus, runScript } from '../helpers/corpus'

const dir = ensureCorpus('mp4-corpus', () => {
  runScript('make-mp4-corpus.py')
})

describe('CAVLC inter clicks open (S3.5)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('a P-frame click on a baseline (CAVLC) video opens the inter walk', () => {
    const bytes = new Uint8Array(readFileSync(join(dir, 'baseline-cavlc.mp4')))
    const fileStore = useFileStore()
    fileStore.loadBytes(bytes, 'b.mp4')
    // The I frame opens fine.
    fileStore.openAvcSampleAt(0)
    expect(fileStore.avcSampleOk).toBe(true)
    // The P frame: formerly the named "CAVLC P slices are not
    // decoded yet" rejection — now a full inter decode.
    fileStore.openAvcSampleAt(1)
    expect(fileStore.avcSampleOk).toBe(true)
    expect(fileStore.activeAvcSampleIndex).toBe(1)
    // No error state, and the inter payload is real.
    if (fileStore.model?.kind === 'mp4') {
      expect(fileStore.model.error).toBeUndefined()
    }
    expect(fileStore.activeAvcFrame!.mbs.some((mb) => mb.inter)).toBe(true)
    // The Motion tab's data source (the frame's reference lists).
    expect(fileStore.avcSampleInter).not.toBeNull()
  })
})
