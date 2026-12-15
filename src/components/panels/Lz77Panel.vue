<script setup lang="ts">
import { computed } from 'vue'

import Lz77Window from '@/components/Lz77Window.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const output = computed(() => fileStore.scopeOutput)

const match = computed(() => {
  const step = timeline.currentStep
  if (step?.type === 'deflate:token:match') {
    return { distance: step.distance, length: step.length, outputStart: step.outputStart }
  }
  if (step?.type === 'zstd:sequence' && step.matchLength > 0) {
    return { distance: step.offset, length: step.matchLength, outputStart: step.outputStart + step.literalsLength }
  }
  if (step?.type === 'lzma:match') {
    return { distance: step.distance + 1, length: step.length, outputStart: step.outputStart }
  }
  if (step?.type === 'br:copy') {
    return { distance: step.distance, length: step.length, outputStart: step.outputStart }
  }
  if (step?.type === 'lz4:match') {
    return { distance: step.offset, length: step.length, outputStart: step.outputStart }
  }
  return null
})

/** Output position of the current step (for the window marker). */
const position = computed(() => {
  const steps = timeline.steps
  for (let i = timeline.current; i >= 0; i--) {
    const step = steps[i]
    if (step?.type === 'deflate:token:literal') return step.outputStart + 1
    if (step?.type === 'deflate:token:match') return step.outputStart + step.length
    if (step?.type === 'deflate:stored-copy') return step.outputStart + step.length
    if (step?.type === 'zstd:sequence') {
      return step.outputStart + step.literalsLength + step.matchLength
    }
    if (step?.type === 'zstd:raw-block') return step.outputStart + step.length
    if (step?.type === 'zstd:rle-block') return step.outputStart + step.count
    if (step?.type === 'zstd:trailing-literals') return step.outputStart + step.length
    if (step?.type === 'lzma:literal') return step.outputStart + 1
    if (step?.type === 'lzma:match') return step.outputStart + step.length
    if (step?.type === 'lzma2:uncompressed-chunk') return step.outputStart + step.length
    if (step?.type === 'br:literal') return step.outputStart + 1
    if (step?.type === 'br:copy') return step.outputStart + step.length
    if (step?.type === 'br:dictionary') return step.outputEnd
    if (step?.type === 'br:uncompressed') return step.outputEnd
    if (step?.type === 'lz4:literals') return step.outputStart + step.length
    if (step?.type === 'lz4:match') return step.outputStart + step.length
    if (step?.type === 'lz4:raw-block') return step.outputStart + step.length
  }
  return 0
})
</script>

<template>
  <div data-testid="lz77-panel" class="p-4">
    <Lz77Window
      :output="output"
      :byte-is-match="fileStore.outputMeta?.byteIsMatch ?? null"
      :match="match"
      :position="position"
    />
  </div>
</template>
