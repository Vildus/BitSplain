<script setup lang="ts">
import { computed } from 'vue'

import type { ZstdBlockModel } from '@/lib/zstd/zstd-model'
import type { ZstdFileModel } from '@/lib/zstd/zstd-model'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const viewStore = useViewStore()

const model = computed<ZstdFileModel | null>(() => {
  const m = fileStore.scopeModel
  return m?.kind === 'zstd' ? m : null
})

const typeBadge = (block: ZstdBlockModel): string => {
  switch (block.type) {
    case 'raw':
      return 'bg-teal-950 text-teal-400 border-teal-800'
    case 'rle':
      return 'bg-amber-950 text-amber-300 border-amber-800'
    default:
      return 'bg-sky-950 text-sky-300 border-sky-800'
  }
}

const statsLine = (block: ZstdBlockModel): string => {
  if (block.type === 'raw') return `${block.stats.outputBytes} B raw`
  if (block.type === 'rle') return `${block.stats.outputBytes} B RLE`
  return `${block.stats.sequences} seq · ${block.stats.literalBytes} lit · ${block.stats.matchBytes} match B`
}

function blockKey(block: ZstdBlockModel): string {
  return `${block.frameIndex}:${block.index}`
}

function isCurrentStepInBlock(block: ZstdBlockModel): boolean {
  const index = timeline.current
  return index >= block.stepStart && index < block.stepEnd
}
</script>

<template>
  <nav data-testid="zstd-sidebar" class="space-y-4 p-3 text-xs" aria-label="File structure">
    <section v-for="frame in model?.frames ?? []" :key="frame.index">
      <header class="mb-1 flex items-center gap-2">
        <h3 class="font-bold text-slate-300">Frame #{{ frame.index }}</h3>
        <span class="text-[10px] text-slate-500">
          bytes {{ frame.byteStart }}–{{ frame.byteEnd }}
        </span>
        <span
          v-if="frame.error"
          class="rounded bg-red-950 px-1.5 py-0.5 text-[10px] font-semibold text-red-400"
          :title="frame.error"
        >
          error
        </span>
      </header>
      <p class="mb-1 text-[11px] text-slate-500">
        output {{ frame.outputStart }}–{{ frame.outputEnd }} ({{ frame.outputEnd - frame.outputStart }} bytes)
        <template v-if="frame.checksum">
          · XXH64 {{ frame.checksum.ok ? '✓' : '✗' }}
        </template>
        <template v-if="frame.windowSize"> · window {{ frame.windowSize.toLocaleString() }} B </template>
      </p>
      <ul class="space-y-1">
        <li v-for="block in frame.blocks" :key="blockKey(block)">
          <button
            type="button"
            :data-testid="`block-${block.memberIndex}-${block.index}`"
            class="w-full rounded-lg border px-2 py-1.5 text-left transition-colors"
            :class="[
              typeBadge(block),
              viewStore.selectedBlockKey === blockKey(block)
                ? 'ring-1 ring-amber-400'
                : 'hover:brightness-125',
            ]"
            :title="`bits ${block.bitStart}–${block.bitEnd}`"
            @click="viewStore.selectBlock(block.memberIndex, block.index)"
          >
            <span class="flex items-center justify-between gap-2">
              <span class="font-semibold"> block #{{ block.index }} </span>
              <span class="text-[10px]">{{ block.type }}</span>
            </span>
            <span class="mt-0.5 flex items-center justify-between text-[10px] opacity-80">
              <span>{{ statsLine(block) }}</span>
              <span v-if="isCurrentStepInBlock(block)" class="text-amber-400"> ◀ here </span>
            </span>
            <span class="block text-[10px] opacity-60">
              bits {{ block.bitStart.toLocaleString() }}–{{ block.bitEnd.toLocaleString() }}
            </span>
          </button>
        </li>
      </ul>
    </section>
  </nav>
</template>
