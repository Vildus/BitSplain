/** AV1 sample scopes: the lazy codec entry is the only path to the
 *  decoder; the container timeline is replaced by the sample's steps,
 *  inter samples decode through the reference chain, and a new file
 *  clears the scope. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { createPinia, setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it } from 'vitest'

import { stepDescription } from '@/lib/step-description'
import { stepFields } from '@/lib/step-fields'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { ensureCorpus, runScript } from '../helpers/corpus'

const dir = ensureCorpus('av1-corpus', () => runScript('make-av1-corpus.py'))
const corpus = (name: string) => new Uint8Array(readFileSync(join(dir, name)))

describe('AV1 sample scope', () => {
  beforeEach(() => setActivePinia(createPinia()))

  it('opens a WebM keyframe lazily and replaces the container timeline', async () => {
    const store = useFileStore()
    await store.loadBytes(corpus('av1-keyframe.webm'), 'av1-keyframe.webm')
    expect(store.model?.kind).toBe('mkv')
    expect(store.activeVideoKind).toBe('av1')
    expect(store.av1TrackPresent).toBe(true)
    expect(store.activeAv1VideoTrack?.track.samples.length).toBe(10)

    const ok = await store.openAv1SampleAt(0)
    expect(store.av1OpenError).toBeNull()
    expect(ok).toBe(true)
    const sample = store.activeAv1SampleModel!
    expect(sample.width).toBe(160)
    expect(sample.height).toBe(120)
    expect(sample.blocks.length).toBeGreaterThan(0)
    expect(sample.color).toBeDefined()
    expect(sample.steps.length).toBeGreaterThan(100)

    const timeline = useTimelineStore()
    expect(timeline.steps.length).toBe(sample.steps.length)
    expect(timeline.steps[sample.blocks[0]!.stepIndex]).toMatchObject({ type: 'av1:block' })
    // Every step — including the hot symbol steps — renders real text
    // and inspector rows through the core field-name table.
    for (const step of sample.steps) {
      expect(stepDescription(step).length).toBeGreaterThan(0)
      expect(stepFields(step).length).toBeGreaterThan(0)
    }
  })

  it('opens an MP4 av01 keyframe', async () => {
    const store = useFileStore()
    await store.loadBytes(corpus('av1-keyframe.mp4'), 'av1-keyframe.mp4')
    expect(store.model?.kind).toBe('mp4')
    expect(store.activeVideoKind).toBe('av1')
    expect(store.activeAv1VideoTrack?.track.av1C).toBeDefined()
    expect(await store.openAv1SampleAt(0)).toBe(true)
    expect(store.activeAv1SampleModel?.width).toBe(160)
  })

  it('opens an inter sample through the sequential reference chain', async () => {
    const store = useFileStore()
    await store.loadBytes(corpus('av1-inter.webm'), 'av1-inter.webm')
    const ok = await store.openAv1SampleAt(1)
    expect(ok).toBe(true)
    expect(store.av1OpenError).toBeNull()
    expect(store.activeAv1SampleIndex).toBe(1)
    const sample = store.activeAv1SampleModel!
    expect(sample.header.frameType).toBe('inter')
    expect(sample.blocks.some((block) => block.isInter)).toBe(true)
    expect(sample.blocks.some((block) => block.isInter && (block.mv.row !== 0 || block.mv.col !== 0))).toBe(true)
    expect(store.timelineSteps.length).toBe(sample.steps.length)
  })

  it('closing the scope and loading another file clear the AV1 state', async () => {
    const store = useFileStore()
    await store.loadBytes(corpus('av1-keyframe.webm'), 'av1-keyframe.webm')
    expect(await store.openAv1SampleAt(0)).toBe(true)
    const sampleSteps = store.activeAv1SampleModel!.steps.length
    store.closeAv1Sample()
    expect(store.activeAv1SampleModel).toBeNull()
    expect(store.activeAv1SampleIndex).toBe(-1)
    const containerSteps = store.model?.kind === 'mkv' ? store.model.steps.length : -1
    expect(containerSteps).not.toBe(sampleSteps)
    expect(store.timelineSteps.length).toBe(containerSteps)

    expect(await store.openAv1SampleAt(0)).toBe(true)
    await store.loadBytes(corpus('av1-inter.webm'), 'av1-inter.webm')
    expect(store.activeAv1SampleModel).toBeNull()
    expect(store.activeAv1SampleIndex).toBe(-1)
    expect(store.av1OpenError).toBeNull()
  })
})
