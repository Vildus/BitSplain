<script setup lang="ts">
import { computed, ref } from 'vue'

import { SAMPLE_GROUPS, SAMPLES, type SampleGroup } from '@/samples'

const emit = defineEmits<{ sample: [id: string] }>()

type Selection = 'all' | SampleGroup

const chips: { id: Selection; label: string }[] = [
  { id: 'all', label: 'all' },
  ...SAMPLE_GROUPS,
]

/** Single-select category filter. "all" is the default; clicking the
 *  selected chip again does nothing (no toggle-unpin, no auto mode). */
const selected = ref<Selection>('all')
const visibleSamples = computed(() =>
  selected.value === 'all' ? SAMPLES : SAMPLES.filter((s) => s.group === selected.value),
)
</script>

<template>
  <div data-testid="sample-picker" class="space-y-4">
    <div
      class="flex flex-wrap gap-1"
      role="group"
      aria-label="Sample category"
      data-testid="sample-group-chips"
    >
      <button
        v-for="chip in chips"
        :key="chip.id"
        type="button"
        :data-testid="`sample-group-${chip.id}`"
        :aria-pressed="selected === chip.id"
        class="rounded-full border px-2.5 py-0.5 text-[11px] transition-colors"
        :class="
          selected === chip.id
            ? 'border-sky-400 bg-sky-600 text-white'
            : 'border-slate-700 text-slate-400 hover:border-slate-600 hover:bg-slate-800'
        "
        @click="selected = chip.id"
      >
        {{ chip.label }}
      </button>
    </div>

    <div class="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
      <button
        v-for="sample in visibleSamples"
        :key="sample.id"
        :data-testid="`sample-${sample.id}`"
        data-sample-card
        type="button"
        class="flex flex-col items-start gap-2 rounded-xl border border-slate-800 bg-slate-900/60 p-4 text-left transition-colors hover:border-sky-600 hover:bg-slate-900"
        @click="emit('sample', sample.id)"
      >
        <span class="flex items-center gap-2">
          <span class="text-sm font-bold text-slate-200">{{ sample.title }}</span>
        </span>
        <span class="text-xs leading-relaxed text-slate-500">{{ sample.description }}</span>
        <span class="mt-1 flex flex-wrap gap-1">
          <span
            v-for="tag in sample.tags"
            :key="tag"
            class="rounded-full bg-slate-800 px-2 py-0.5 text-[10px] font-medium tracking-wide text-slate-400"
          >
            {{ tag }}
          </span>
        </span>
      </button>
    </div>
  </div>
</template>