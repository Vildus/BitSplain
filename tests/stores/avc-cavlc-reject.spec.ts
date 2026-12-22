/**
 * The CAVLC inter rejection through the STORE (the user-visible
 * path): clicking a P frame of a baseline (CAVLC) video must fail
 * VISIBLY — the named error lands in the model and the sidebar
 * renders it — never silently ("nothing happens").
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

describe('CAVLC inter clicks fail visibly', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('a P-frame click on a baseline (CAVLC) video surfaces the named error', () => {
    const bytes = new Uint8Array(readFileSync(join(dir, 'baseline-cavlc.mp4')))
    const fileStore = useFileStore()
    fileStore.loadBytes(bytes, 'b.mp4')
    // The I frame opens fine.
    fileStore.openAvcSampleAt(0)
    expect(fileStore.avcSampleOk).toBe(true)
    // The P frame: CAVLC inter is out of scope — the failure must be
    // NAMED in the model (the sidebar renders model.error), never a
    // silent no-op.
    fileStore.openAvcSampleAt(1)
    expect(fileStore.avcSampleOk).toBe(false)
    expect(fileStore.model?.kind).toBe('mp4')
    if (fileStore.model?.kind === 'mp4') {
      expect(fileStore.model.error).toMatch(/CAVLC P slices are not decoded yet/)
    }
  })
})
