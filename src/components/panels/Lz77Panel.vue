<script setup lang="ts">
import { computed } from 'vue'

import Lz77Window from '@/components/Lz77Window.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const output = computed(() => fileStore.model?.output ?? new Uint8Array(0))

const match = computed(() => {
  const step = timeline.currentStep
  if (step?.type === 'deflate:token:match') {
    return { distance: step.distance, length: step.length, outputStart: step.outputStart }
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
