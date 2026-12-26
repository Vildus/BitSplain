<script setup lang="ts">
import { computed } from 'vue'

import type { BlockModel } from '@/lib/model'
import type { ZipEntryModel } from '@/lib/zip/zip-model'
import { isZipMethodSupported, methodName } from '@/lib/zip/decode-zip'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const viewStore = useViewStore()

const entries = computed<ZipEntryModel[]>(() => {
  const model = fileStore.model
  return model?.kind === 'zip' ? model.entries : []
})

const methodBadge = (entry: ZipEntryModel): string => {
  if (!isZipMethodSupported(entry.method)) {
    return 'bg-red-950 text-red-400 border-red-800'
  }
  switch (entry.method) {
    case 0:
      return 'bg-teal-950 text-teal-400 border-teal-800'
    case 8:
      return 'bg-sky-950 text-sky-300 border-sky-800'
    default:
      // The inner codecs open into their own decoder's world.
      return 'bg-violet-950 text-violet-300 border-violet-800'
  }
}

const methodLabel = (entry: ZipEntryModel): string =>
  methodName(entry.method)
    .replace(' (no compression)', '')
    .replace(' (deprecated method ID 20)', '')

function openEntry(index: number): void {
  fileStore.openEntry(index)
  viewStore.setTab('blocks')
}

function blockKey(block: BlockModel): string {
  return `${block.memberIndex}:${block.index}`
}

function isCurrentStepInBlock(block: BlockModel): boolean {
  const index = timeline.current
  return index >= block.stepStart && index < block.stepEnd
}
</script>

<template>
  <nav data-testid="zip-sidebar" class="space-y-3 p-3 text-xs" aria-label="Archive structure">
    <!-- Container scope -->
    <button
      type="button"
      data-testid="zip-container-button"
      class="w-full rounded-lg border px-2 py-1.5 text-left transition-colors"
      :class="
        fileStore.activeEntry === null
          ? 'ring-1 ring-amber-400 border-slate-700 bg-slate-800'
          : 'border-slate-700 bg-slate-900 hover:brightness-125'
      "
      @click="fileStore.closeEntry()"
    >
      <span class="flex items-center justify-between gap-2">
        <span class="font-semibold text-slate-200">📦 container</span>
        <span class="text-[10px] text-slate-500">{{ entries.length }} entries</span>
      </span>
      <span class="block text-[10px] opacity-60">
        EOCD + central directory · {{ fileStore.timelineSteps.length.toLocaleString() }} steps
      </span>
    </button>

    <!-- Entries -->
    <ul class="space-y-1">
      <li v-for="entry in entries" :key="entry.index">
        <button
          type="button"
          :data-testid="`zip-entry-${entry.index}`"
          class="w-full rounded-lg border border-slate-800 bg-slate-900/60 px-2 py-1.5 text-left transition-colors hover:brightness-125"
          :class="{ 'ring-1 ring-amber-400': fileStore.activeEntry === entry.index }"
          :title="`${entry.name} — ${methodName(entry.method)}, ${entry.compressedSize} → ${entry.uncompressedSize} bytes`"
          @click="openEntry(entry.index)"
        >
          <span class="flex items-center justify-between gap-2">
            <span class="truncate font-semibold text-slate-300">
              {{ entry.isDirectory ? '📁' : '📄' }} {{ entry.name }}
            </span>
            <span
              class="shrink-0 rounded border px-1 py-0.5 text-[10px] font-semibold"
              :class="methodBadge(entry)"
              :data-testid="`zip-method-${entry.index}`"
              :data-supported="isZipMethodSupported(entry.method) ? 'true' : 'false'"
            >
              {{ methodLabel(entry) }}
            </span>
          </span>
          <span class="mt-0.5 flex items-center justify-between text-[10px] opacity-70">
            <span>
              {{ entry.compressedSize.toLocaleString() }} →
              {{ entry.uncompressedSize.toLocaleString() }} B
            </span>
            <span v-if="entry.decodeError" class="text-red-400" :title="entry.decodeError">
              ✗ error
            </span>
            <span v-else-if="entry.decoded" class="text-emerald-400">
              {{ entry.decoded.steps.length.toLocaleString() }} steps
            </span>
            <span v-else class="text-slate-500">not decoded</span>
          </span>
        </button>

        <!-- Blocks of the open entry -->
        <ul
          v-if="fileStore.activeEntry === entry.index && entry.decoded"
          class="mt-1 ml-3 space-y-1 border-l border-slate-800 pl-2"
        >
          <li v-for="block in entry.decoded.blocks" :key="blockKey(block)">
            <button
              type="button"
              :data-testid="`block-${block.memberIndex}-${block.index}`"
              class="w-full rounded-lg border px-2 py-1 text-left transition-colors"
              :class="[
                block.type === 'stored'
                  ? 'bg-teal-950 text-teal-400 border-teal-800'
                  : block.type === 'fixed'
                    ? 'bg-violet-950 text-violet-300 border-violet-800'
                    : 'bg-sky-950 text-sky-300 border-sky-800',
                viewStore.selectedBlockKey === blockKey(block)
                  ? 'ring-1 ring-amber-400'
                  : 'hover:brightness-125',
              ]"
              @click="viewStore.selectBlock(block.memberIndex, block.index)"
            >
              <span class="flex items-center justify-between gap-2">
                <span class="font-semibold"> block #{{ block.index }} </span>
                <span class="text-[10px]">{{ block.type }}</span>
              </span>
              <span class="mt-0.5 flex items-center justify-between text-[10px] opacity-70">
                <span>
                  {{ block.stats.literals }} lit · {{ block.stats.matches }} match ·
                  {{ block.stats.outputBytes }} B
                </span>
                <span v-if="isCurrentStepInBlock(block)" class="text-amber-400"> ◀ </span>
              </span>
            </button>
          </li>
        </ul>
      </li>
    </ul>
  </nav>
</template>
