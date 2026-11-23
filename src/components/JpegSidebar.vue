<script setup lang="ts">
import { computed } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => {
  const m = fileStore.model
  return m?.kind === 'jpeg' ? m : null
})

const isCurrentScan = (index: number): boolean => fileStore.activeJpegScan?.index === index

function scanBadgeLabel(scan: { kind: string }): string {
  if (scan.kind === 'dc-first') return 'DC first'
  if (scan.kind === 'dc-refine') return 'DC refine'
  if (scan.kind === 'ac-first') return 'AC first'
  if (scan.kind === 'ac-refine') return 'AC refine'
  return ''
}

function scanBadge(kind: string): string {
  if (kind === 'dc-first' || kind === 'dc-refine') return 'border-sky-800 bg-sky-950 text-sky-300'
  return 'border-violet-800 bg-violet-950 text-violet-300'
}

function selectScan(scanIndex: number): void {
  timeline.pause()
  fileStore.openJpegScanAt(scanIndex)
  const scan = fileStore.activeJpegScan
  if (scan) timeline.goTo(scan.stepStart)
}

const SAMPLING_NAMES: Record<string, string> = {
  '1x1': 'grayscale',
  '2x2+1x1+1x1': '4:2:0',
  '2x1+1x1+1x1': '4:2:2',
  '1x1+1x1+1x1': '4:4:4',
}

const samplingName = computed(() => {
  const m = model.value
  if (!m) return ''
  const key = m.container.components.map((c) => `${c.h}x${c.v}`).join('+')
  return SAMPLING_NAMES[key] ?? key
})
</script>

<template>
  <nav data-testid="jpeg-sidebar" class="space-y-4 p-3 text-xs" aria-label="File structure">
    <section v-if="model">
      <header class="mb-1 flex items-center gap-2">
        <h3 class="font-bold text-slate-300">JPEG</h3>
        <span class="text-[10px] text-slate-500">
          {{ model.container.width }}×{{ model.container.height }}, {{ samplingName }},
          {{ model.container.scans.length }} scan{{ model.container.scans.length === 1 ? '' : 's' }}
        </span>
      </header>
      <p class="mb-2 font-mono text-[10px] text-slate-500">
        {{
          model.container.jfif
            ? `JFIF ${model.container.jfif.major}.${model.container.jfif.minor} · density ${model.container.jfif.xDensity}×${model.container.jfif.yDensity}`
            : 'no JFIF header'
        }}
        · {{ model.fileSize.toLocaleString() }} B
      </p>

      <!-- Scans. -->
      <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">scans</p>
      <ul class="mb-3 space-y-1">
        <li v-for="scan of model.container.scans" :key="scan.index">
          <button
            type="button"
            :data-testid="`block-0-${scan.index}`"
            class="w-full rounded-lg border px-2 py-1.5 text-left transition-colors"
            :class="[
              isCurrentScan(scan.index)
                ? 'border-orange-700 bg-orange-950/50 text-orange-200 ring-1 ring-amber-400'
                : 'border-slate-800 bg-slate-900/70 text-slate-300 hover:brightness-125',
            ]"
            :title="`scan ${scan.index}: ${scan.mcuCount.toLocaleString()} MCUs — click to decode and jump`"
            @click="selectScan(scan.index)"
          >
            <span class="flex items-center justify-between gap-2">
              <span class="font-semibold">
                scan #{{ scan.index }}
                <span
                  v-if="scan.kind !== 'baseline'"
                  class="ml-1 rounded border px-1 py-px text-[9px] font-semibold"
                  :class="scanBadge(scan.kind)"
                >
                  {{ scanBadgeLabel(scan) }}
                </span>
                <span v-if="isCurrentScan(scan.index)" class="text-amber-400">◀</span>
              </span>
              <span class="font-mono text-[10px]">{{ scan.mcuCount.toLocaleString() }} MCUs</span>
            </span>
            <span class="mt-0.5 flex items-center justify-between text-[10px] opacity-80">
              <span>{{
                scan.kind === 'baseline'
                  ? `${scan.components.length} component${scan.components.length === 1 ? '' : 's'}${scan.interleaved ? ' interleaved' : ''}`
                  : `${scan.ss === 0 ? 'DC' : `AC ${scan.ss}-${scan.se}`}${scan.al > 0 ? ` · Al=${scan.al}` : ''}${scan.ah > 0 ? ' · refine' : ''}`
              }}</span>
              <span>{{ scan.restartInterval ? `RST every ${scan.restartInterval}` : 'no restarts' }}</span>
            </span>
          </button>
        </li>
      </ul>

      <!-- Segment summary. -->
      <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">structure</p>
      <ul class="space-y-0.5 font-mono text-[10px]">
        <li class="flex justify-between text-slate-400">
          <span>quant tables</span>
          <span>{{ [...model.container.quantTables.keys()].map((id) => `DQT ${id}`).join(', ') || '—' }}</span>
        </li>
        <li class="flex justify-between text-slate-400">
          <span>huffman tables</span>
          <span>
            {{ [...model.container.huffmanTables.values()].map((t) => `${t.tc === 0 ? 'DC' : 'AC'}${t.th}`).join(', ') }}
          </span>
        </li>
        <li class="flex justify-between text-slate-400">
          <span>comments</span>
          <span>{{ model.container.comments.length }}</span>
        </li>
      </ul>

      <p v-if="model.error" class="mt-2 rounded border border-red-900 bg-red-950/50 p-2 text-red-300">
        {{ model.error }}
      </p>
    </section>
  </nav>
</template>
