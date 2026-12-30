/** AV1 steps must render real descriptions and inspector rows — the
 *  UI opens add token steps that the ordinary decoder path does not,
 *  so they need their own audit. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import { stepDescription } from '@/lib/step-description'
import { stepFields } from '@/lib/step-fields'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { corpusPath, ensureCorpus, runScript } from '../helpers/corpus'

const dir = ensureCorpus('av1-modern-corpus', () => {
  runScript('make-av1-corpus.py', [corpusPath('av1-modern-corpus')])
})

describe('AV1 step audit', () => {
  it('every step of an opened temporal unit has a description and inspector rows', async () => {
    setActivePinia(createPinia())
    const store = useFileStore()
    await store.loadBytes(
      new Uint8Array(readFileSync(join(dir, 'av1-modern-inter.webm'))),
      'av1-modern-inter.webm',
    )
    expect(await store.openAv1SampleAt(2)).toBe(true)
    const timeline = useTimelineStore()
    const steps = timeline.steps
    expect(steps.some((s) => s.type === 'av1:token')).toBe(true)
    expect(steps.some((s) => s.type === 'av1:symbol')).toBe(true)
    for (const step of steps) {
      expect(stepDescription(step), step.type).not.toBe(step.type)
      expect(stepFields(step).length, step.type).toBeGreaterThan(2)
    }
  })

  it('every step of a palette frame has a description and inspector rows', async () => {
    setActivePinia(createPinia())
    const store = useFileStore()
    await store.loadBytes(
      new Uint8Array(readFileSync(join(dir, 'av1-palette.webm'))),
      'av1-palette.webm',
    )
    expect(await store.openAv1SampleAt(0)).toBe(true)
    const timeline = useTimelineStore()
    const steps = timeline.steps
    expect(steps.some((s) => s.type === 'av1:block' && (s.paletteY || s.paletteUv))).toBe(true)
    for (const step of steps) {
      expect(stepDescription(step), step.type).not.toBe(step.type)
      expect(stepFields(step).length, step.type).toBeGreaterThan(2)
    }
  })

  it('every step of an intra-block-copy frame has a description and inspector rows', async () => {
    setActivePinia(createPinia())
    const store = useFileStore()
    await store.loadBytes(
      new Uint8Array(readFileSync(join(dir, 'av1-intrabc.webm'))),
      'av1-intrabc.webm',
    )
    expect(await store.openAv1SampleAt(0)).toBe(true)
    const timeline = useTimelineStore()
    const steps = timeline.steps
    expect(steps.some((s) => s.type === 'av1:block' && s.useIntrabc)).toBe(true)
    for (const step of steps) {
      expect(stepDescription(step), step.type).not.toBe(step.type)
      expect(stepFields(step).length, step.type).toBeGreaterThan(2)
    }
  })
})
