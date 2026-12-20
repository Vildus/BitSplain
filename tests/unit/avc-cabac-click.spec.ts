/**
 * The CABAC-click case (found with a real High-profile file, kept in
 * the gitignored debug folder): clicking its only I-frame used to fail VISIBLY
 * (before S5, the error banner named the stage) — the bug was that
 * the click handler jumped unconditionally, and the clamped goTo
 * landed at the last step. Now that CABAC decodes (S5), the same
 * click must OPEN: the scope replaces the container, the MB walk
 * runs, and the timeline still never lies. The corpus's high-cabac
 * fixture is the same shape.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createPinia, setActivePinia } from 'pinia'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { ensureCorpus, runScript } from '../helpers/corpus'

describe('opening a CABAC sample', () => {
  it('the CABAC keyframe opens and the timeline jumps to ITS walk', () => {
    const dir = ensureCorpus('mp4-corpus', () => {
      runScript('make-mp4-corpus.py')
    })
    const bytes = new Uint8Array(readFileSync(join(dir, 'high-cabac.mp4')))
    const pinia = createPinia()
    setActivePinia(pinia)
    const fileStore = useFileStore()
    fileStore.loadBytes(bytes, 'cabac.mp4')
    const timeline = useTimelineStore()
    const m = fileStore.model
    expect(m?.kind).toBe('mp4')
    if (m?.kind !== 'mp4') return
    expect(m.error).toBeUndefined()
    const containerSteps = timeline.steps.length

    // Click the (only) I-frame: the CABAC walk opens (S5).
    fileStore.openAvcSampleAt(0)
    expect(m.error).toBeUndefined()
    expect(fileStore.activeAvcSampleIndex).toBe(0)
    // The scope REPLACES the container: the sample's own steps —
    // NALs, slice fields, the MB walk, and the residual reads (one
    // avc:cabac step per coded_block_flag / significance-map flag /
    // level — exactly where CAVLC's avc:cavlc reads sit).
    expect(timeline.steps.some((s) => s.type === 'mp4:box')).toBe(false)
    expect(timeline.steps.some((s) => s.type === 'avc:mb')).toBe(true)
    expect(timeline.steps.some((s) => s.type === 'avc:cabac')).toBe(true)
    expect(timeline.steps.every((s) => s.type === 'avc:nal' || s.type === 'avc:field' || s.type === 'avc:mb' || s.type === 'avc:cabac' || s.type === 'avc:row')).toBe(true)
    expect(timeline.current).toBe(0)

    // The breadcrumb returns to the container.
    fileStore.closeAvcSample()
    expect(fileStore.activeAvcSampleIndex).toBe(-1)
    expect(timeline.steps.length).toBe(containerSteps)
    expect(m.error).toBeUndefined()
  })

  it('a CAVLC file opens cleanly and the scope REPLACES the container', () => {
    // The same flow on the working fixture: the sample's steps
    // replace (not append to) the container's.
    const bytes = new Uint8Array(
      readFileSync('.corpus/mp4-corpus/baseline-cavlc.mp4'),
    )
    const pinia = createPinia()
    setActivePinia(pinia)
    const fileStore = useFileStore()
    fileStore.loadBytes(bytes, 'b.mp4')
    const timeline = useTimelineStore()
    const m = fileStore.model
    if (m?.kind !== 'mp4') throw new Error('expected mp4')
    const containerSteps = m.steps.length
    expect(containerSteps).toBeGreaterThan(20)

    fileStore.openAvcSampleAt(0)
    expect(m.error).toBeUndefined()
    expect(fileStore.activeAvcSampleIndex).toBe(0)
    // REPLACED: the scope is only the sample's steps — NALs, slice
    // fields, and the macroblock walk (MB + residual steps). No
    // container boxes remain.
    expect(timeline.steps.some((s) => s.type === 'mp4:box')).toBe(false)
    expect(timeline.steps.some((s) => s.type === 'avc:mb')).toBe(true)
    expect(timeline.steps.every((s) => s.type === 'avc:nal' || s.type === 'avc:field' || s.type === 'avc:mb' || s.type === 'avc:cavlc' || s.type === 'avc:row')).toBe(true)

    // The breadcrumb returns to the container.
    fileStore.closeAvcSample()
    expect(fileStore.activeAvcSampleIndex).toBe(-1)
    expect(timeline.steps.length).toBe(containerSteps)
    expect(m.error).toBeUndefined()
  })
})
