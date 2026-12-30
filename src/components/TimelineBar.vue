<script setup lang="ts">
import { computed } from 'vue'

import type { StepCategory } from '@/lib/steps'
import { STEP_CATEGORIES } from '@/lib/steps'
import { useTimelineStore } from '@/stores/timeline-store'
import { PLAY_SPEEDS } from '@/stores/timeline-store'

const timeline = useTimelineStore()

const categoryColors: Record<StepCategory, string> = {
  gzipHeader: 'bg-fuchsia-600',
  gzipTrailer: 'bg-fuchsia-400',
  zipContainer: 'bg-orange-500',
  zstdContainer: 'bg-orange-600',
  pngContainer: 'bg-cyan-500',
  lzmaHeader: 'bg-teal-500',
  xzContainer: 'bg-teal-300',
  probability: 'bg-indigo-500',
  flacContainer: 'bg-pink-500',
  bzContainer: 'bg-yellow-400',
  gifContainer: 'bg-lime-500',
  '7zContainer': 'bg-indigo-500',
  'oggContainer': 'bg-sky-500',
  vorbisContainer: 'bg-sky-500',
  vorbis: 'bg-teal-500',
  'celt': 'bg-teal-500',
  'silk': 'bg-rose-500',
  jpegContainer: 'bg-orange-500',
  brContainer: 'bg-sky-500',
  lz4Container: 'bg-blue-500',
  webpContainer: 'bg-cyan-400',
  mp4Container: 'bg-cyan-400',
  avifContainer: 'bg-teal-400',
  mkvContainer: 'bg-teal-400',
  avcHeader: 'bg-cyan-400',
  avc: 'bg-cyan-400',
  vp8Header: 'bg-orange-400',
  vp8: 'bg-orange-400',
  vp9Header: 'bg-violet-400',
  vp9: 'bg-violet-500',
  av1Header: 'bg-indigo-400',
  av1: 'bg-indigo-500',
  mp3Container: 'bg-teal-400',
  aacContainer: 'bg-amber-400',
  aac: 'bg-amber-500',
  structure: 'bg-slate-500',
  blockHeader: 'bg-amber-500',
  table: 'bg-violet-500',
  token: 'bg-emerald-500',
  literal: 'bg-emerald-400',
  sequence: 'bg-amber-400',
  error: 'bg-red-600',
}

const hasSteps = computed(() => timeline.steps.length > 0)

function onScrub(event: Event): void {
  const value = Number((event.target as HTMLInputElement).value)
  timeline.goToVisibleRank(value)
}

function togglePlay(): void {
  if (timeline.playing) timeline.pause()
  else timeline.play()
}
</script>

<template>
  <div data-testid="timeline-bar" class="shrink-0 border-b border-slate-800 bg-slate-900/80 px-4 py-2">
    <!-- Controls row -->
    <div class="flex flex-wrap items-center gap-3">
      <div class="flex items-center gap-1">
        <button
          type="button"
          class="rounded px-2 py-1 text-sm text-slate-300 hover:bg-slate-800 disabled:opacity-30"
          aria-label="Previous step"
          data-testid="prev-step"
          :disabled="!hasSteps"
          @click="timeline.prev()"
        >
          ⏮
        </button>
        <button
          type="button"
          class="rounded px-2 py-1 text-sm text-slate-300 hover:bg-slate-800 disabled:opacity-30"
          :aria-label="timeline.playing ? 'Pause' : 'Play'"
          data-testid="play-pause"
          :disabled="!hasSteps"
          @click="togglePlay"
        >
          {{ timeline.playing ? '⏸' : '▶' }}
        </button>
        <button
          type="button"
          class="rounded px-2 py-1 text-sm text-slate-300 hover:bg-slate-800 disabled:opacity-30"
          aria-label="Next step"
          data-testid="next-step"
          :disabled="!hasSteps"
          @click="timeline.next()"
        >
          ⏭
        </button>
      </div>

      <input
        type="range"
        data-testid="timeline-scrubber"
        class="h-1.5 min-w-32 flex-1 accent-sky-500"
        min="0"
        :max="Math.max(0, timeline.visibleStepIndices.length - 1)"
        :value="Math.max(0, timeline.visibleRank)"
        :disabled="!hasSteps"
        @input="onScrub"
      />

      <span class="text-xs tabular-nums text-slate-500" data-testid="step-counter">
        <span class="font-bold text-slate-300">{{ Math.max(0, timeline.visibleRank) + 1 }}</span>
        /
        {{ timeline.visibleStepIndices.length.toLocaleString() }} visible ·
        {{ timeline.steps.length.toLocaleString() }} total
      </span>

      <select
        class="rounded border border-slate-700 bg-slate-800 px-1.5 py-1 text-xs text-slate-300"
        aria-label="Playback speed"
        data-testid="speed-select"
        :value="timeline.speedMs"
        @change="timeline.setSpeed(Number(($event.target as HTMLSelectElement).value))"
      >
        <option v-for="speed in PLAY_SPEEDS" :key="speed.ms" :value="speed.ms">
          {{ speed.label }}
        </option>
      </select>
    </div>

    <!-- Filters row: one row, horizontal scroll when the category list
         outgrows the width (wrapping would steal workbench height). -->
    <div class="mt-2 flex items-center gap-x-3 overflow-x-auto whitespace-nowrap pb-0.5 text-[11px] text-slate-500">
      <span class="font-semibold uppercase tracking-wider text-slate-600">show:</span>
      <label
        v-for="cat in STEP_CATEGORIES"
        :key="cat.id"
        class="flex cursor-pointer items-center gap-1.5 select-none hover:text-slate-300"
      >
        <input
          type="checkbox"
          class="accent-sky-500"
          :data-testid="`filter-${cat.id}`"
          :checked="timeline.enabledCategories[cat.id]"
          @change="timeline.toggleCategory(cat.id, ($event.target as HTMLInputElement).checked)"
        />
        <span class="inline-block size-2 rounded-full" :class="categoryColors[cat.id]" />
        {{ cat.label }}
      </label>
    </div>
  </div>
</template>
