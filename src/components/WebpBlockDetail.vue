<script setup lang="ts">
/**
 * The Blocks & Codes view for a WebP prefix code group: the five codes
 * (green + length + cache, red, blue, alpha, distance) with their real
 * codes and meanings, plus a summary of the code-reading steps.
 */
import { computed } from 'vue'

import HuffmanTableView from '@/components/HuffmanTableView.vue'
import type { WebpGroupModel } from '@/lib/webp/webp-model'
import { CODE_WHICH_NAMES } from '@/lib/webp/constants'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const props = defineProps<{ block: WebpGroupModel }>()

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => {
  const m = fileStore.model
  return m?.kind === 'webp' ? m : null
})

const WHICH_ORDER = ['green', 'red', 'blue', 'alpha', 'dist'] as const

const tables = computed(() =>
  WHICH_ORDER.map((which) => {
    const stepIndex = props.block.tableSteps[which]
    const step =
      stepIndex !== undefined ? (model.value?.steps[stepIndex] ?? null) : null
    return {
      which,
      alphabet:
        which === 'green'
          ? ('webp-green' as const)
          : which === 'dist'
            ? ('webp-dist' as const)
            : ('webp-literal' as const),
      table: step?.type === 'webp:code-table' ? step.table : null,
      stepIndex,
    }
  }),
)

/** The group's code-reading steps (for the step-count summary). */
const stepCount = computed(() => props.block.stepEnd - props.block.stepStart)
</script>

<template>
  <div data-testid="webp-block-detail" class="flex flex-col gap-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <p class="text-sm text-slate-300">
        Prefix code group <span class="font-bold text-sky-300">#{{ block.index }}</span>
        <span class="text-slate-500"> · {{ stepCount }} steps building its five codes</span>
      </p>
      <button
        type="button"
        class="rounded border border-slate-700 px-2 py-1 text-xs text-slate-400 transition-colors hover:bg-slate-800"
        @click="timeline.pause(); timeline.goTo(block.stepStart)"
      >
        jump to the code reading
      </button>
    </div>

    <p class="text-xs text-slate-500">
      Every pixel decodes through five prefix codes, in bitstream order: green
      (doubling as the length/cache selector), then red, blue and alpha for
      literals — the distance code only for backward references. A group with
      a single-leaf code reads those symbols with <em>zero</em> bits.
    </p>

    <div class="grid gap-4 xl:grid-cols-2">
      <div v-for="t in tables" :key="t.which" class="flex flex-col gap-1">
        <h4 class="text-[11px] uppercase tracking-wider text-slate-500">
          {{ CODE_WHICH_NAMES[t.which] }}
        </h4>
        <HuffmanTableView v-if="t.table" :table="t.table" :alphabet="t.alphabet" />
        <p v-else class="rounded-lg border border-red-900/40 bg-red-950/20 p-3 text-xs text-red-300">
          No code-table step found (internal error).
        </p>
      </div>
    </div>
  </div>
</template>
