/**
 * The CABAC-click case (found with a real High-profile file,
 * Depression.mp4): clicking its only I-frame must fail VISIBLY (the
 * error banner names stage S5) and the timeline must stay where it
 * is — not silently jump to the end (the bug: the click handler
 * jumped unconditionally, and the clamped goTo landed at the last
 * step). The corpus's high-cabac fixture is the same shape.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createPinia, setActivePinia } from 'pinia'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { ensureCorpus, runScript } from '../helpers/corpus'

describe('opening a CABAC sample', () => {
  it('the error surfaces and the timeline does not jump', () => {
    const dir = ensureCorpus('mp4-corpus', () => {
      runScript('make-mp4-corpus.py')
    })
    const bytes = new Uint8Array(readFileSync(join(dir, 'high-cabac.mp4')))
    const pinia = createPinia()
    setActivePinia(pinia)
    const fileStore = useFileStore()
    fileStore.loadBytes(bytes, 'Depression.mp4')
    const timeline = useTimelineStore()
    const m = fileStore.model
    expect(m?.kind).toBe('mp4')
    if (m?.kind !== 'mp4') return
    expect(m.error).toBeUndefined()
    const before = timeline.steps.length

    // Click the (only) I-frame: the open fails — CABAC is stage S5.
    fileStore.openAvcSampleAt(0)
    expect(m.error).toMatch(/CABAC.*S5/)
    expect(fileStore.activeAvcSampleIndex).toBe(-1)
    // The timeline is UNCHANGED: no new steps, no jump (the sidebar
    // only jumps when the open succeeded).
    expect(timeline.steps.length).toBe(before)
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
