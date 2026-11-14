<script setup lang="ts">
import { computed } from 'vue'

import OutputView from '@/components/OutputView.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const output = computed(() => fileStore.scopeOutput)

/** The output range + nature of the current step. */
const highlight = computed<{
  start: number
  end: number
  isMatch: boolean
  sourceStart: number
  sourceEnd: number
}>(() => {
  const step = timeline.currentStep
  if (!step) return { start: 0, end: 0, isMatch: false, sourceStart: 0, sourceEnd: 0 }
  switch (step.type) {
    case 'deflate:token:literal':
      return { start: step.outputStart, end: step.outputStart + 1, isMatch: false, sourceStart: 0, sourceEnd: 0 }
    case 'deflate:token:match': {
      const sourceStart = step.outputStart - step.distance
      return {
        start: step.outputStart,
        end: step.outputStart + step.length,
        isMatch: true,
        sourceStart,
        sourceEnd: sourceStart + step.length,
      }
    }
    case 'deflate:stored-copy':
      return { start: step.outputStart, end: step.outputStart + step.length, isMatch: false, sourceStart: 0, sourceEnd: 0 }
    case 'zstd:sequence': {
      const matchStart = step.outputStart + step.literalsLength
      const sourceStart = matchStart - step.offset
      return {
        start: step.outputStart,
        end: matchStart + step.matchLength,
        isMatch: step.matchLength > 0,
        sourceStart,
        sourceEnd: sourceStart + step.matchLength,
      }
    }
    case 'zstd:raw-block':
      return { start: step.outputStart, end: step.outputStart + step.length, isMatch: false, sourceStart: 0, sourceEnd: 0 }
    case 'zstd:rle-block':
      return { start: step.outputStart, end: step.outputStart + step.count, isMatch: false, sourceStart: 0, sourceEnd: 0 }
    case 'zstd:trailing-literals':
      return { start: step.outputStart, end: step.outputStart + step.length, isMatch: false, sourceStart: 0, sourceEnd: 0 }
    default: {
      // Non-token step: highlight the output position it relates to.
      const steps = timeline.steps
      for (let i = timeline.current; i >= 0; i--) {
        const s = steps[i]
        if (s?.type === 'deflate:token:literal') {
          return { start: s.outputStart, end: s.outputStart + 1, isMatch: false, sourceStart: 0, sourceEnd: 0 }
        }
        if (s?.type === 'deflate:token:match') {
          const sourceStart = s.outputStart - s.distance
          return {
            start: s.outputStart,
            end: s.outputStart + s.length,
            isMatch: true,
            sourceStart,
            sourceEnd: sourceStart + s.length,
          }
        }
        if (s?.type === 'deflate:stored-copy') {
          return { start: s.outputStart, end: s.outputStart + s.length, isMatch: false, sourceStart: 0, sourceEnd: 0 }
        }
        if (s?.type === 'zstd:sequence') {
          const matchStart = s.outputStart + s.literalsLength
          const sourceStart = matchStart - s.offset
          return {
            start: s.outputStart,
            end: matchStart + s.matchLength,
            isMatch: s.matchLength > 0,
            sourceStart,
            sourceEnd: sourceStart + s.matchLength,
          }
        }
        if (s?.type === 'zstd:raw-block') {
          return { start: s.outputStart, end: s.outputStart + s.length, isMatch: false, sourceStart: 0, sourceEnd: 0 }
        }
        if (s?.type === 'zstd:rle-block') {
          return { start: s.outputStart, end: s.outputStart + s.count, isMatch: false, sourceStart: 0, sourceEnd: 0 }
        }
        if (s?.type === 'zstd:trailing-literals') {
          return { start: s.outputStart, end: s.outputStart + s.length, isMatch: false, sourceStart: 0, sourceEnd: 0 }
        }
      }
      return { start: 0, end: 0, isMatch: false, sourceStart: 0, sourceEnd: 0 }
    }
  }
})

function jump(stepIndex: number): void {
  timeline.goTo(stepIndex)
}
</script>

<template>
  <div data-testid="output-panel" class="flex h-full flex-col p-4">
    <OutputView
      :output="output"
      :byte-is-match="fileStore.outputMeta?.byteIsMatch ?? null"
      :highlight-start="highlight.start"
      :highlight-end="highlight.end"
      :highlight-is-match="highlight.isMatch"
      :source-start="highlight.sourceStart"
      :source-end="highlight.sourceEnd"
      :byte-step-index="fileStore.outputMeta?.byteStepIndex ?? null"
      @jump="jump"
    />
  </div>
</template>
