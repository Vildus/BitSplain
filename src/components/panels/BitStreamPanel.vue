<script setup lang="ts">
import { computed } from 'vue'

import BitStream from '@/components/BitStream.vue'
import HexView from '@/components/HexView.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const bytes = computed(() => fileStore.bytes ?? new Uint8Array(0))

const currentStep = computed(() => timeline.currentStep)

const highlight = computed<[number, number]>(() => {
  const step = currentStep.value
  if (!step || !bytes.value.length) return [0, 0]
  return [Math.floor(step.bitStart / 8), Math.ceil(step.bitEnd / 8)]
})
</script>

<template>
  <div data-testid="bitstream-panel" class="space-y-4 p-4">
    <section>
      <h3 class="mb-2 text-sm font-bold text-slate-200">
        Bit-level view
        <span class="ml-2 text-[11px] font-normal text-slate-500">
          the exact bits the current step consumes, in DEFLATE's read order
        </span>
      </h3>
      <BitStream
        :bytes="bytes"
        :bit-start="currentStep?.bitStart ?? 0"
        :bit-end="currentStep?.bitEnd ?? 0"
        :msb-first="fileStore.isZstd || fileStore.isLzma || fileStore.isXz"
        :range-coder="fileStore.isLzma || fileStore.isXz"
      />
    </section>
    <section>
      <h3 class="mb-2 text-sm font-bold text-slate-200">
        Hex dump
        <span class="ml-2 text-[11px] font-normal text-slate-500">
          highlighted bytes = current step (scroll follows the timeline)
        </span>
      </h3>
      <HexView
        :bytes="bytes"
        :highlight-start="highlight[0]"
        :highlight-end="highlight[1]"
      />
    </section>
  </div>
</template>
