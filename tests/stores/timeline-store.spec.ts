import { createPinia, setActivePinia } from 'pinia'
import { nextTick } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

import { makeGz, repetitiveText } from '../helpers/gz'

function setup(fineSteps = true) {
  setActivePinia(createPinia())
  const fileStore = useFileStore()
  fileStore.loadBytes(makeGz(repetitiveText(3000), { level: 9 }), 't.gz', )
  fileStore.setFineSteps(fineSteps)
  const timeline = useTimelineStore()
  return { fileStore, timeline }
}

describe('timelineStore', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    setActivePinia(createPinia())
  })

  it('starts at step 0 and exposes the current step', () => {
    const { timeline } = setup()
    expect(timeline.current).toBe(0)
    expect(timeline.currentStep).toBe(timeline.steps[0])
  })

  it('goTo clamps to the log bounds', () => {
    const { timeline } = setup()
    timeline.goTo(999_999)
    expect(timeline.current).toBe(timeline.steps.length - 1)
    timeline.goTo(-5)
    expect(timeline.current).toBe(0)
  })

  it('next/prev move through the log', () => {
    const { timeline } = setup()
    timeline.goTo(0)
    timeline.next()
    expect(timeline.current).toBe(1)
    timeline.goTo(10)
    timeline.prev()
    expect(timeline.current).toBeLessThan(10)
  })

  it('filters out fine steps when disabled', () => {
    const { timeline } = setup(true)
    const withFine = timeline.visibleStepIndices.length
    timeline.showFineSteps = false
    const withoutFine = timeline.visibleStepIndices.length
    expect(withoutFine).toBeLessThan(withFine)
    for (const index of timeline.visibleStepIndices) {
      expect(timeline.steps[index]!.fine).toBeFalsy()
    }
  })

  it('filters by category', () => {
    const { timeline } = setup(false)
    const all = timeline.visibleStepIndices.length
    timeline.toggleCategory('token', false)
    expect(timeline.visibleStepIndices.length).toBeLessThan(all)
    for (const index of timeline.visibleStepIndices) {
      expect(timeline.steps[index]!.category).not.toBe('token')
    }
  })

  it('next() skips hidden steps', () => {
    const { timeline } = setup(false)
    timeline.toggleCategory('symbol', false)
    timeline.goTo(0)
    // find first visible index > 0 that is not symbol
    const nextVisible = timeline.visibleStepIndices.find((i) => i > 0)!
    timeline.next()
    expect(timeline.current).toBe(nextVisible)
  })

  it('next/prev stop at the ends of the visible window', () => {
    const { timeline } = setup(false)
    timeline.goTo(0)
    timeline.prev()
    expect(timeline.current).toBe(0)
    timeline.goTo(timeline.steps.length - 1)
    timeline.next()
    expect(timeline.current).toBe(timeline.steps.length - 1)
  })

  it('play advances with the configured speed and stops at the end', () => {
    const { timeline } = setup(false)
    timeline.setSpeed(50)
    timeline.goTo(0)
    timeline.play()
    expect(timeline.playing).toBe(true)
    vi.advanceTimersByTime(200)
    expect(timeline.current).toBeGreaterThanOrEqual(4)
    timeline.pause()
    expect(timeline.playing).toBe(false)
  })

  it('restarts playback from the beginning when at the end', () => {
    const { timeline } = setup(false)
    timeline.goTo(timeline.steps.length - 1)
    timeline.play()
    expect(timeline.current).toBeLessThan(timeline.steps.length - 1)
    timeline.pause()
  })

  it('rewinds when a new file is loaded', async () => {
    const { fileStore, timeline } = setup(false)
    timeline.goTo(10)
    fileStore.loadBytes(makeGz('a different file'), 'other.gz')
    await nextTick()
    expect(timeline.current).toBe(0)
    expect(timeline.playing).toBe(false)
  })

  it('visibleRank counts the position among visible steps', () => {
    const { timeline } = setup(false)
    const indices = timeline.visibleStepIndices
    timeline.goTo(indices[5]!)
    expect(timeline.visibleRank).toBe(5)
  })

  it('goToVisibleRank jumps to the n-th visible step', () => {
    const { timeline } = setup(false)
    const indices = timeline.visibleStepIndices
    timeline.goToVisibleRank(3)
    expect(timeline.current).toBe(indices[3])
    timeline.goToVisibleRank(999_999)
    expect(timeline.current).toBe(indices[indices.length - 1])
  })
})
