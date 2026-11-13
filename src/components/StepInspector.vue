<script setup lang="ts">
import { computed } from 'vue'

import type { StepCategory } from '@/lib/steps'
import { stepFields } from '@/lib/step-fields'
import { useTimelineStore } from '@/stores/timeline-store'

const timeline = useTimelineStore()

const rows = computed(() => (timeline.currentStep ? stepFields(timeline.currentStep) : []))

const categoryLabels: Record<StepCategory, string> = {
  gzipHeader: 'gzip header',
  gzipTrailer: 'gzip trailer',
  structure: 'structure',
  blockHeader: 'block header',
  table: 'huffman table',
  symbol: 'symbol bits',
  token: 'token',
  error: 'error',
}

const categoryClasses: Record<StepCategory, string> = {
  gzipHeader: 'bg-fuchsia-950 text-fuchsia-300 border-fuchsia-800',
  gzipTrailer: 'bg-fuchsia-950 text-fuchsia-300 border-fuchsia-800',
  structure: 'bg-slate-800 text-slate-300 border-slate-700',
  blockHeader: 'bg-amber-950 text-amber-300 border-amber-800',
  table: 'bg-violet-950 text-violet-300 border-violet-800',
  symbol: 'bg-sky-950 text-sky-300 border-sky-800',
  token: 'bg-emerald-950 text-emerald-300 border-emerald-800',
  error: 'bg-red-950 text-red-300 border-red-800',
}
</script>

<template>
  <section
    v-if="timeline.currentStep"
    data-testid="step-inspector"
    class="max-h-56 overflow-y-auto border-t border-slate-800 bg-slate-950 px-4 py-2"
  >
    <div class="flex items-center gap-3">
      <span
        class="rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide"
        :class="categoryClasses[timeline.currentStep.category]"
      >
        {{ categoryLabels[timeline.currentStep.category] }}
      </span>
      <span class="text-[11px] text-slate-500">
        step {{ (timeline.current + 1).toLocaleString() }} ·
        {{ timeline.currentStep.type }}
      </span>
    </div>
    <p class="mt-1 text-sm leading-snug text-slate-200" data-testid="step-description">
      {{ timeline.currentStep.description }}
    </p>
    <dl class="mt-2 grid grid-cols-[max-content_1fr] gap-x-6 gap-y-0.5 text-xs">
      <template v-for="row in rows" :key="row.label">
        <dt class="text-slate-500">{{ row.label }}</dt>
        <dd class="break-all text-slate-300">{{ row.value }}</dd>
      </template>
    </dl>
  </section>
</template>
