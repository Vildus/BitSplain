<script setup lang="ts">
import { computed } from 'vue'

import OutputView from '@/components/OutputView.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const output = computed(() => fileStore.model?.output ?? new Uint8Array(0))

const highlight = computed<[number, number]>(() => {
  const step = timeline.currentStep
  if (!step) return [0, 0]
  switch (step.type) {
    case 'deflate:token:literal':
      return [step.outputStart, step.outputStart + 1]
    case 'deflate:token:match':
      return [step.outputStart, step.outputStart + step.length]
    case 'deflate:stored-copy':
      return [step.outputStart, step.outputStart + step.length]
    default: {
      // Non-token step: highlight the output position it relates to.
      const steps = timeline.steps
      for (let i = timeline.current; i >= 0; i--) {
        const s = steps[i]
        if (s?.type === 'deflate:token:literal') return [s.outputStart, s.outputStart + 1]
        if (s?.type === 'deflate:token:match') return [s.outputStart, s.outputStart + s.length]
        if (s?.type === 'deflate:stored-copy') return [s.outputStart, s.outputStart + s.length]
      }
      return [0, 0]
    }
  }
})

function jump(stepIndex: number): void {
  timeline.goTo(stepIndex)
}
</script>

<template>
  <div data-testid="output-panel" class="p-4">
    <OutputView
      :output="output"
      :byte-is-match="fileStore.outputMeta?.byteIsMatch ?? null"
      :highlight-start="highlight[0]"
      :highlight-end="highlight[1]"
      :byte-step-index="fileStore.outputMeta?.byteStepIndex ?? null"
      @jump="jump"
    />
  </div>
</template>
