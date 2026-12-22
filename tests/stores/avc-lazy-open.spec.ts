/**
 * The AVC far-click path (the lazy reference closure): a click whose
 * ancestry is small opens synchronously (the historical behavior);
 * a click depending on MORE than a handful of reference pictures —
 * the P frames of a real video reference a dozen each, so a mid-GOP
 * frame's closure is genuinely large — decodes in CHUNKS with the
 * progress state, never freezing the UI for the whole ancestry.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { useFileStore } from '@/stores/file-store'

const dir = ensureCorpus('mp4-corpus', () => {
  runScript('make-mp4-corpus.py')
})

function loadLong(): void {
  const bytes = new Uint8Array(readFileSync(join(dir, 'high-cabac-long.mp4')))
  const fileStore = useFileStore()
  fileStore.loadBytes(bytes, 'long.mp4')
}

/** Await the async open's completion (the chunked decode yields via
 *  setTimeout — real timers, advanced by awaiting). */
async function settle(): Promise<void> {
  for (let i = 0; i < 200; i++) {
    await new Promise((r) => setTimeout(r, 5))
    const fileStore = useFileStore()
    if (!fileStore.avcDecodeProgress && fileStore.avcSampleOk) return
  }
  throw new Error('the chunked open never completed')
}

describe('AVC far-click opens (the lazy reference closure)', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('a far click decodes its ancestry in chunks with progress, then opens', async () => {
    loadLong()
    const fileStore = useFileStore()
    // A near click (the first P frame, closure of 1) is synchronous:
    // no progress state, the frame opens immediately.
    fileStore.openAvcSampleAt(1)
    expect(fileStore.avcSampleOk).toBe(true)
    expect(fileStore.avcDecodeProgress).toBeNull()

    // A far click (sample 48's closure is ~30 pictures — more than
    // the sync limit): the chunked path runs, the progress appears,
    // and the frame opens when it completes.
    fileStore.openAvcSampleAt(48)
    expect(fileStore.avcDecodeProgress).not.toBeNull()
    expect(fileStore.avcDecodeProgress!.total).toBeGreaterThan(6)
    await settle()
    expect(fileStore.avcSampleOk).toBe(true)
    expect(fileStore.activeAvcSampleIndex).toBe(48)
    expect(fileStore.avcDecodeProgress).toBeNull()

    // The opened frame is a real decode (macroblock steps present).
    expect(fileStore.activeAvcFrame!.mbs.length).toBe(6 * 4)
  })

  it('a superseding click drops the in-flight chunked open', async () => {
    loadLong()
    const fileStore = useFileStore()
    fileStore.openAvcSampleAt(48)
    expect(fileStore.avcDecodeProgress).not.toBeNull()
    // A new click mid-decode supersedes it.
    fileStore.openAvcSampleAt(2)
    // The sync open for sample 2 wins (its closure is cached).
    expect(fileStore.activeAvcSampleIndex).toBe(2)
    await settle()
    // The stale completion was dropped: sample 2 stays open.
    expect(fileStore.activeAvcSampleIndex).toBe(2)
    expect(fileStore.avcDecodeProgress).toBeNull()
  })

  it('a far NON-REFERENCE B frame opens on the FIRST click (the target is never its own closure)', async () => {
    // A non-ref target (nal_ref_idc 0 — B frames typically are) with
    // a large uncached closure: the chunked pre-decode must decode
    // only the DEPENDENCIES. The first version walked the closure
    // from the TARGET ITSELF — a non-reference frame never enters the
    // picture cache, so the pre-decode threw "produced no reference
    // picture", and the SECOND click worked only because the failed
    // attempt had cached every dependency (the "closure" then
    // collapsed to the target alone, under the sync threshold).
    const bytes = new Uint8Array(readFileSync(join(dir, 'high-cabac-bt-long.mp4')))
    const fileStore = useFileStore()
    fileStore.loadBytes(bytes, 'bt-long.mp4')
    // Sample 50: refIdc 0, closure of 31 (fresh) — the async path.
    fileStore.openAvcSampleAt(50)
    expect(fileStore.avcDecodeProgress).not.toBeNull()
    await settle()
    // The FIRST click opens — no error, the frame is real.
    expect(fileStore.avcSampleOk).toBe(true)
    expect(fileStore.activeAvcSampleIndex).toBe(50)
    expect(fileStore.avcDecodeProgress).toBeNull()
    if (fileStore.model?.kind === 'mp4') {
      expect(fileStore.model.error).toBeUndefined()
    }
    expect(fileStore.activeAvcFrame!.mbs.length).toBe(6 * 4)
  })
})
