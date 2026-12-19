/**
 * The step-description audit: every step of every built-in sample (and
 * the MP4 corpus) must render a REAL description and inspector rows —
 * never the bare step type ("bit range / byte range only" was the
 * complaint that motivated this). Hot per-symbol steps derive theirs
 * lazily (stepDescription); cold steps carry them — either way, the
 * user must never see `mp4:field` where a sentence belongs.
 */
import { describe, expect, it } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'

import { stepDescription } from '@/lib/step-description'
import { stepFields } from '@/lib/step-fields'
import { SAMPLES } from '@/samples'
import { getSampleBytes } from '../helpers/sample-bytes'
import { decodeMp4 } from '@/lib/mp4/mp4-model'
import { useFileStore } from '@/stores/file-store'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { ensureCorpus, runScript } from '../helpers/corpus'

describe('the step-description audit', () => {
  it('every step of every sample has a real description and inspector rows', () => {
    const seenTypes = new Set<string>()
    for (const sample of SAMPLES) {
      const bytes = getSampleBytes(sample.id)
      if (!bytes) continue
      // Load through the file store to run the full decode pipeline
      // (scopes, lazy frames) exactly as the app does.
      const pinia = createPinia()
      setActivePinia(pinia)
      const fileStore = useFileStore()
      fileStore.loadBytes(bytes, sample.fileName)
      const m = fileStore.model
      if (!m || m.error) continue // decode failures have their own steps
      for (const step of fileStore.timelineSteps) {
        seenTypes.add(step.type)
        const description = stepDescription(step)
        expect(
          description,
          `${sample.id}: step type ${step.type} must not render as its bare type`,
        ).not.toBe(step.type)
        // The inspector must show more than the generic bit/byte rows.
        const rows = stepFields(step)
        expect(
          rows.length,
          `${sample.id}: ${step.type} must have inspector rows beyond bit/byte range`,
        ).toBeGreaterThan(2)
      }
    }
    // Sanity: the sweep covered a broad set of step types.
    expect(seenTypes.size).toBeGreaterThan(80)

  })

  it('the MP4 corpus fixtures: same bar, container steps included', () => {
    const dir = ensureCorpus('mp4-corpus', () => {
      runScript('make-mp4-corpus.py')
    })
    for (const name of ['baseline-cavlc', 'fragmented', 'with-audio']) {
      const bytes = new Uint8Array(readFileSync(join(dir, `${name}.mp4`)))
      const m = decodeMp4(bytes, `${name}.mp4`)
      expect(m.error).toBeUndefined()
      for (const step of m.steps) {
        const description = stepDescription(step)
        expect(description, `${name}: ${step.type}`).not.toBe(step.type)
        expect(stepFields(step).length, `${name}: ${step.type} rows`).toBeGreaterThan(2)
      }
    }
  })
})
