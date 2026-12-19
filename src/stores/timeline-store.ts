/**
 * timelineStore: position in the step log, playback, and category filters.
 */
import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'

import type { DecodeStep, StepCategory } from '@/lib/steps'
import { STEP_CATEGORIES } from '@/lib/steps'
import { useFileStore } from './file-store'

export const PLAY_SPEEDS = [
  { label: '0.5×', ms: 1000 },
  { label: '1×', ms: 500 },
  { label: '2×', ms: 250 },
  { label: '4×', ms: 100 },
  { label: '16×', ms: 25 },
] as const

export const useTimelineStore = defineStore('timeline', () => {
  const fileStore = useFileStore()

  const current = ref(0)
  const playing = ref(false)
  const speedMs = ref(500)
  const enabledCategories = ref<Record<StepCategory, boolean>>(
    Object.fromEntries(STEP_CATEGORIES.map((c) => [c.id, true])) as Record<StepCategory, boolean>,
  )

  let playTimer: ReturnType<typeof setInterval> | null = null

  const steps = computed<DecodeStep[]>(() => fileStore.timelineSteps)

  /** Indices of steps visible under the current filters (in log order). */
  const visibleStepIndices = computed<number[]>(() => {
    const result: number[] = []
    for (let i = 0; i < steps.value.length; i++) {
      const step = steps.value[i]!
      if (!enabledCategories.value[step.category]) continue
      result.push(i)
    }
    return result
  })

  const currentStep = computed<DecodeStep | null>(() => steps.value[current.value] ?? null)

  /** Rank of the current step among visible steps (for display). */
  const visibleRank = computed<number>(() => {
    const indices = visibleStepIndices.value
    // binary search for current
    let lo = 0
    let hi = indices.length - 1
    while (lo <= hi) {
      const mid = (lo + hi) >> 1
      const v = indices[mid]!
      if (v === current.value) return mid
      if (v < current.value) lo = mid + 1
      else hi = mid - 1
    }
    // current step is hidden: count how many visible steps come before it
    let count = 0
    for (const idx of indices) {
      if (idx >= current.value) break
      count++
    }
    return count - 1 // "between" positions
  })

  function goTo(index: number): void {
    const max = steps.value.length - 1
    current.value = Math.max(0, Math.min(Math.floor(index), max))
  }

  /** Jump so that the n-th visible step becomes current (clamped). */
  function goToVisibleRank(rank: number): void {
    const indices = visibleStepIndices.value
    if (indices.length === 0) return
    const clamped = Math.max(0, Math.min(rank, indices.length - 1))
    current.value = indices[clamped]!
  }

  function nextVisibleFrom(index: number): number | null {
    const indices = visibleStepIndices.value
    for (const idx of indices) {
      if (idx > index) return idx
    }
    return null
  }

  function prevVisibleFrom(index: number): number | null {
    const indices = visibleStepIndices.value
    for (let i = indices.length - 1; i >= 0; i--) {
      if (indices[i]! < index) return indices[i]!
    }
    return null
  }

  function next(): void {
    const target = nextVisibleFrom(current.value)
    if (target !== null) current.value = target
  }

  function prev(): void {
    const target = prevVisibleFrom(current.value)
    if (target !== null) current.value = target
  }

  function stopPlayback(): void {
    if (playTimer !== null) {
      clearInterval(playTimer)
      playTimer = null
    }
    playing.value = false
  }

  function play(): void {
    if (playing.value || steps.value.length === 0) return
    // If at the end, restart from the beginning.
    if (nextVisibleFrom(current.value) === null) current.value = visibleStepIndices.value[0] ?? 0
    playing.value = true
    playTimer = setInterval(() => {
      const target = nextVisibleFrom(current.value)
      if (target === null) {
        stopPlayback()
        return
      }
      current.value = target
    }, speedMs.value)
  }

  function pause(): void {
    stopPlayback()
  }

  function setSpeed(ms: number): void {
    speedMs.value = ms
    if (playing.value) {
      pause()
      play()
    }
  }

  function toggleCategory(category: StepCategory, enabled: boolean): void {
    enabledCategories.value = { ...enabledCategories.value, [category]: enabled }
  }

  function reset(): void {
    stopPlayback()
    current.value = 0
  }

  // New file loaded → rewind to the start. A zip scope change (opening an
  // entry) rewinds too. Payload scopes (opus packets, flac/gif/jpeg)
  // deliberately do NOT rewind — their sidebar clicks position the
  // timeline at the payload's first step instead; an animated WebP's
  // frame switch REPLACES the model (the frame's own), so the watch
  // keys on the file name, not the model object.
  watch(
    () => [fileStore.fileName, fileStore.activeEntry],
    () => {
      stopPlayback()
      current.value = 0
    },
  )

  return {
    current,
    playing,
    speedMs,
    enabledCategories,
    steps,
    visibleStepIndices,
    currentStep,
    visibleRank,
    goTo,
    goToVisibleRank,
    next,
    prev,
    play,
    pause,
    setSpeed,
    toggleCategory,
    reset,
  }
})
