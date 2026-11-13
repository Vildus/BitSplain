<script setup lang="ts">
import { SAMPLES } from '@/samples'

const emit = defineEmits<{ sample: [id: string] }>()
</script>

<template>
  <div data-testid="sample-picker" class="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
    <button
      v-for="sample in SAMPLES"
      :key="sample.id"
      :data-testid="`sample-${sample.id}`"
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
</template>
