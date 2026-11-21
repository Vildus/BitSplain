<script setup lang="ts">
import { computed } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => {
  const m = fileStore.model
  return m?.kind === 'gif' ? m : null
})

const DISPOSAL_NAMES = ['keep', 'keep', 'to background', 'to previous']

/** The frame whose step range contains the cursor (ring marker). */
const isCurrent = (index: number): boolean => fileStore.activeGifFrame?.index === index

function totalDuration(frames: { gce: { delayCs: number } | null }[]): number {
  return frames.reduce((n, f) => n + (f.gce?.delayCs ?? 0), 0) / 100
}

function selectFrame(frameIndex: number): void {
  timeline.pause()
  fileStore.openGifFrameAt(frameIndex)
  // Jump the timeline to the frame's first step.
  const frame = fileStore.activeGifFrame
  if (frame) timeline.goTo(frame.stepStart)
}

const globalColors = computed(() => {
  const gct = model.value?.container.globalColorTable
  if (!gct) return []
  const out: string[] = []
  for (let i = 0; i + 2 < gct.length; i += 3) {
    const r = gct[i]!.toString(16).padStart(2, '0')
    const g = gct[i + 1]!.toString(16).padStart(2, '0')
    const b = gct[i + 2]!.toString(16).padStart(2, '0')
    out.push(`#${r}${g}${b}`)
  }
  return out
})
</script>

<template>
  <nav data-testid="gif-sidebar" class="space-y-4 p-3 text-xs" aria-label="File structure">
    <section v-if="model">
      <header class="mb-1 flex items-center gap-2">
        <h3 class="font-bold text-slate-300">GIF{{ model.container.version }}</h3>
        <span class="text-[10px] text-slate-500">
          {{ model.container.width }}×{{ model.container.height }},
          {{ model.container.frames.length }} frame{{ model.container.frames.length === 1 ? '' : 's' }}
        </span>
      </header>
      <p class="mb-2 font-mono text-[10px] text-slate-500">
        loop: {{ model.container.loopCount === null ? 'none' : model.container.loopCount === 0 ? 'forever' : `${model.container.loopCount}×` }}
        · duration: {{ totalDuration(model.container.frames).toFixed(2) }}s
      </p>
      <p v-if="globalColors.length" class="mb-3">
        <span class="text-[10px] uppercase tracking-wider text-slate-500">global palette ({{ globalColors.length }})</span>
        <span class="mt-0.5 flex h-3 flex-wrap gap-[1px] overflow-hidden" data-testid="gif-gct-swatches">
          <span
            v-for="(color, i) in globalColors"
            :key="i"
            class="h-3 w-3 shrink-0 rounded-[1px]"
            :style="{ backgroundColor: color }"
            :title="`index ${i}: ${color}`"
          />
        </span>
      </p>

      <ul class="space-y-1">
        <li v-for="entry in model.container.frames" :key="entry.index">
          <button
            type="button"
            :data-testid="`block-0-${entry.index}`"
            class="w-full rounded-lg border px-2 py-1.5 text-left transition-colors"
            :class="[
              isCurrent(entry.index)
                ? 'border-lime-700 bg-lime-950/50 text-lime-200 ring-1 ring-amber-400'
                : 'border-slate-800 bg-slate-900/70 text-slate-300 hover:brightness-125',
            ]"
            :title="`frame ${entry.index}: ${entry.width}×${entry.height} at (${entry.left},${entry.top}) — click to decode it and jump to its steps`"
            @click="selectFrame(entry.index)"
          >
            <span class="flex items-center justify-between gap-2">
              <span class="font-semibold">
                frame #{{ entry.index }}
                <span v-if="isCurrent(entry.index)" class="text-amber-400">◀</span>
              </span>
              <span class="font-mono text-[10px]">
                {{ (entry.gce?.delayCs ?? 0) / 100 < 10 ? ((entry.gce?.delayCs ?? 0) / 100).toFixed(2) : ((entry.gce?.delayCs ?? 0) / 100).toFixed(1) }}s
              </span>
            </span>
            <span class="mt-0.5 flex items-center justify-between text-[10px] opacity-80">
              <span>{{ entry.width }}×{{ entry.height }} @ {{ entry.left }},{{ entry.top }}</span>
              <span class="flex items-center gap-1">
                <span v-if="entry.interlaced" class="rounded bg-violet-950 px-1 text-violet-300">interlaced</span>
                <span v-if="entry.localColorTable" class="rounded bg-sky-950 px-1 text-sky-300">local</span>
                <span
                  v-if="entry.gce"
                  class="rounded bg-slate-800 px-1 text-slate-300"
                  :title="`disposal ${entry.gce.disposal}`"
                >
                  {{ DISPOSAL_NAMES[entry.gce.disposal] ?? '?' }}
                </span>
              </span>
            </span>
            <span class="block text-[10px] opacity-60">
              {{ (entry.payload.length / (entry.width * entry.height)).toFixed(2) }} bits/px ·
              {{ model.frames.get(entry.index) ? 'decoded ✓' : `${entry.payload.length.toLocaleString()} B LZW` }}
            </span>
          </button>
        </li>
      </ul>

      <p v-if="model.error" class="mt-2 rounded border border-red-900 bg-red-950/50 p-2 text-red-300">
        {{ model.error }}
      </p>
    </section>
  </nav>
</template>
