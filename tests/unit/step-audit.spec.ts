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
import { decodeMkv } from '@/lib/mkv/mkv-model'
import { decodeVp8VideoFrame } from '@/lib/webp/vp8/video-frame'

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

  it('VP8 inter frames: the same bar for modes, tokens, rows, and inter fields', () => {
    const dir = ensureCorpus('mkv-corpus', () => {
      runScript('make-mkv-corpus.py')
    })
    for (const [name, target] of [
      ['webm-vp8-opus', 1],
      ['webm-vp8-parts', 18],
      ['webm-vp8-altref', 13],
    ] as const) {
      const bytes = new Uint8Array(readFileSync(join(dir, `${name}.webm`)))
      const model = decodeMkv(bytes, `${name}.webm`)
      const track = model.tracks.find((t) => t.codecId === 'V_VP8')!
      let state
      let steps: import('@/lib/steps').DecodeStep[] = []
      for (let i = 0; i <= target; i++) {
        const s = track.samples[i]!
        const decoded = decodeVp8VideoFrame(bytes, s.byteStart, s.byteStart + s.size, state, i)
        state = decoded.state
        steps = decoded.steps
      }
      expect(steps.length).toBeGreaterThan(100)
      for (const step of steps) {
        const description = stepDescription(step)
        expect(description, `${name}: ${step.type}`).not.toBe(step.type)
        expect(stepFields(step).length, `${name}: ${step.type} rows`).toBeGreaterThan(2)
      }
      // The inter MBs really took the inter inspector branch.
      const inter = steps.find((s) => s.type === 'vp8:mb' && (s.refFrame ?? 0) !== 0)
      expect(inter).toBeDefined()
      expect(stepFields(inter!).some((f) => f.label === 'motion vector')).toBe(true)
    }
  })

  it('Matroska A_VORBIS: setup steps and the open packet scope', () => {
    const bytes = getSampleBytes('mkv-vp8-vorbis')!
    const pinia = createPinia()
    setActivePinia(pinia)
    const fileStore = useFileStore()
    fileStore.loadBytes(bytes, 'sample-mkv-vorbis.mkv')
    const m = fileStore.model
    if (m?.kind !== 'mkv') throw new Error('expected mkv')
    const index = m.tracks.findIndex((t) => t.codecId === 'A_VORBIS')
    expect(index).toBeGreaterThanOrEqual(0)
    fileStore.openMkvAudioTrack(index)
    expect(fileStore.scopeKind).toBe('vorbis')
    const steps = fileStore.timelineSteps
    expect(steps.some((s) => s.type === 'vorbis:setup')).toBe(true)
    expect(steps.some((s) => s.type === 'vorbis:codebook')).toBe(true)
    expect(steps.some((s) => s.type === 'vorbis:synthesis')).toBe(true)
    for (const step of steps) {
      const description = stepDescription(step)
      expect(description, `mkv vorbis: ${step.type}`).not.toBe(step.type)
      expect(stepFields(step).length, `mkv vorbis: ${step.type} rows`).toBeGreaterThan(2)
    }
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
