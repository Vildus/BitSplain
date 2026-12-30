<script setup lang="ts">
import { computed } from 'vue'

import type { StepCategory } from '@/lib/steps'
import { stepDescription } from '@/lib/step-description'
import { stepFields } from '@/lib/step-fields'
import { useTimelineStore } from '@/stores/timeline-store'

const timeline = useTimelineStore()

const rows = computed(() => (timeline.currentStep ? stepFields(timeline.currentStep) : []))

const categoryLabels: Record<StepCategory, string> = {
  gzipHeader: 'gzip header',
  gzipTrailer: 'gzip trailer',
  zipContainer: 'zip container',
  zstdContainer: 'zstd container',
  pngContainer: 'png chunk',
  lzmaHeader: 'lzma header',
  xzContainer: 'xz container',
  probability: 'model bit',
  flacContainer: 'flac container',
  bzContainer: 'bzip2 container',
  gifContainer: 'gif container',
  '7zContainer': '7z container',
  'oggContainer': 'ogg container',
  vorbisContainer: 'vorbis container',
  vorbis: 'vorbis decode',
  'celt': 'celt entropy coder',
  'silk': 'silk decoder',
  jpegContainer: 'jpeg container',
  brContainer: 'brotli container',
  lz4Container: 'lz4 container',
  webpContainer: 'webp container',
    mp4Container: 'mp4 container',
  avifContainer: 'avif items',
  mkvContainer: 'mkv container',
    avcHeader: 'avc header',
    avc: 'avc macroblocks',
  vp8Header: 'vp8 header',
  vp8: 'vp8',
  vp9Header: 'vp9 header',
  vp9: 'vp9',
  av1Header: 'av1 header',
  av1: 'av1',
  mp3Container: 'mp3 container',
  aacContainer: 'aac container',
  aac: 'aac decode',
  structure: 'structure',
  blockHeader: 'block header',
  table: 'huffman table',
  token: 'token',
  literal: 'literal',
  sequence: 'sequence',
  error: 'error',
}

const categoryClasses: Record<StepCategory, string> = {
  gzipHeader: 'bg-fuchsia-950 text-fuchsia-300 border-fuchsia-800',
  gzipTrailer: 'bg-fuchsia-950 text-fuchsia-300 border-fuchsia-800',
  zipContainer: 'bg-orange-950 text-orange-300 border-orange-800',
  zstdContainer: 'bg-orange-950 text-orange-300 border-orange-800',
  pngContainer: 'bg-cyan-950 text-cyan-300 border-cyan-800',
  lzmaHeader: 'bg-teal-950 text-teal-300 border-teal-800',
  xzContainer: 'bg-teal-950 text-teal-300 border-teal-800',
  probability: 'bg-indigo-950 text-indigo-300 border-indigo-800',
  flacContainer: 'bg-pink-950 text-pink-300 border-pink-800',
  bzContainer: 'bg-yellow-950 text-yellow-300 border-yellow-800',
  gifContainer: 'bg-lime-950 text-lime-300 border-lime-800',
  '7zContainer': 'bg-indigo-950 text-indigo-300 border-indigo-800',
  'oggContainer': 'bg-sky-950 text-sky-300 border-sky-800',
  vorbisContainer: 'bg-sky-950 text-sky-300 border-sky-800',
  vorbis: 'bg-teal-950 text-teal-300 border-teal-800',
  'celt': 'bg-teal-950 text-teal-300 border-teal-800',
  'silk': 'bg-rose-950 text-rose-300 border-rose-800',
  jpegContainer: 'bg-orange-950 text-orange-300 border-orange-800',
  brContainer: 'bg-sky-950 text-sky-300 border-sky-800',
  lz4Container: 'bg-blue-950 text-blue-300 border-blue-800',
  webpContainer: 'bg-cyan-950 text-cyan-300 border-cyan-800',
  mp4Container: 'bg-cyan-950 text-cyan-300 border-cyan-800',
  avifContainer: 'bg-teal-950 text-teal-300 border-teal-800',
  mkvContainer: 'bg-teal-950 text-teal-300 border-teal-800',
  avcHeader: 'bg-cyan-950 text-cyan-300 border-cyan-800',
  avc: 'bg-cyan-950 text-cyan-300 border-cyan-800',
  vp8Header: 'bg-orange-950 text-orange-300 border-orange-800',
  vp8: 'bg-orange-400',
  vp9Header: 'bg-violet-950 text-violet-300 border-violet-800',
  vp9: 'bg-violet-400',
  av1Header: 'bg-indigo-950 text-indigo-300 border-indigo-800',
  av1: 'bg-indigo-400',
  mp3Container: 'bg-teal-950 text-teal-300 border-teal-800',
  aacContainer: 'bg-amber-950 text-amber-300 border-amber-800',
  aac: 'bg-amber-950 text-amber-300 border-amber-800',
  structure: 'bg-slate-800 text-slate-300 border-slate-700',
  blockHeader: 'bg-amber-950 text-amber-300 border-amber-800',
  table: 'bg-violet-950 text-violet-300 border-violet-800',
  token: 'bg-emerald-950 text-emerald-300 border-emerald-800',
  literal: 'bg-emerald-950 text-emerald-300 border-emerald-800',
  sequence: 'bg-amber-950 text-amber-300 border-amber-800',
  error: 'bg-red-950 text-red-300 border-red-800',
}
</script>

<template>
  <section
    v-if="timeline.currentStep"
    data-testid="step-inspector"
    class="flex h-full flex-col"
    aria-label="Current step"
  >
    <header class="shrink-0 space-y-2 border-b border-slate-800 px-4 py-3">
      <div class="flex items-center gap-2">
        <span
          class="rounded border px-1.5 py-0.5 text-[10px] font-semibold uppercase tracking-wide"
          :class="categoryClasses[timeline.currentStep.category]"
        >
          {{ categoryLabels[timeline.currentStep.category] }}
        </span>
        <span class="truncate text-[11px] text-slate-500">
          {{ timeline.currentStep.type }}
        </span>
      </div>
      <p class="text-sm leading-snug text-slate-200" data-testid="step-description">
        {{ stepDescription(timeline.currentStep) }}
      </p>
      <p class="text-[11px] tabular-nums text-slate-600">
        step {{ (timeline.current + 1).toLocaleString() }} of
        {{ timeline.steps.length.toLocaleString() }} ·
        {{ timeline.visibleRank + 1 }}/{{ timeline.visibleStepIndices.length.toLocaleString() }} visible
      </p>
    </header>

    <div class="min-h-0 flex-1 overflow-y-auto px-4 py-3">
      <dl class="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-0.5 text-xs">
        <template v-for="row in rows" :key="row.label">
          <dt class="whitespace-nowrap text-slate-500">{{ row.label }}</dt>
          <dd class="break-all text-slate-300">{{ row.value }}</dd>
        </template>
      </dl>
    </div>
  </section>
</template>
