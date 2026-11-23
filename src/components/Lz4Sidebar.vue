<script setup lang="ts">
import { computed } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useViewStore } from '@/stores/view-store'

const fileStore = useFileStore()
const viewStore = useViewStore()

const model = computed(() => (fileStore.model?.kind === 'lz4' ? fileStore.model : null))

/** The block whose step range contains the cursor (ring marker). */
const isCurrent = (key: string): boolean => viewStore.selectedBlockKey === key

function selectBlock(memberIndex: number, blockIndex: number): void {
  viewStore.selectBlock(memberIndex, blockIndex)
  viewStore.setTab('lz77')
}
</script>

<template>
  <nav v-if="model" data-testid="lz4-sidebar" class="space-y-4 p-3 text-xs" aria-label="File structure">
    <section>
      <header class="mb-1 flex items-center gap-2">
        <h3 class="font-bold text-slate-300">frames</h3>
        <span class="text-[10px] text-slate-500">{{ model.frames.length }} total</span>
      </header>

      <div v-for="frame in model.frames" :key="frame.index" class="mb-3">
        <p class="mb-1 flex flex-wrap items-center gap-x-2 font-mono text-[10px] text-slate-500">
          <span class="font-bold text-slate-400">frame #{{ frame.index }}</span>
          <span>{{ (frame.blockMaxSize / 1024).toFixed(0) }} KB blocks</span>
          <span>{{ frame.blockIndependence ? 'independent' : 'dependent' }}</span>
          <span
            v-if="frame.contentChecksum"
            class="rounded border px-1 font-semibold"
            :class="
              frame.contentChecksum.ok
                ? 'border-emerald-800 bg-emerald-950 text-emerald-400'
                : 'border-red-900 bg-red-950 text-red-400'
            "
          >
            xxh32 {{ frame.contentChecksum.ok ? '✓' : '✗' }}
          </span>
        </p>

        <ul class="space-y-1">
          <li v-for="block in frame.blocks" :key="block.index">
            <button
              type="button"
              :data-testid="`block-${block.memberIndex}-${block.index}`"
              class="w-full rounded-lg border bg-blue-950/60 px-2 py-1.5 text-left text-blue-200/90 border-blue-900/70 transition-colors"
              :class="isCurrent(`${block.memberIndex}:${block.index}`) ? 'ring-1 ring-amber-400' : 'hover:brightness-125'"
              :title="`block #${block.index}: ${block.outputEnd - block.outputStart} B out — click to jump to its first step`"
              @click="selectBlock(block.memberIndex, block.index)"
            >
              <span class="flex items-center justify-between gap-2">
                <span class="font-mono font-bold">block #{{ block.index }}</span>
                <span
                  class="rounded border px-1 text-[9px] font-semibold"
                  :class="
                    block.stored
                      ? 'border-cyan-800 bg-cyan-950 text-cyan-300'
                      : 'border-blue-800 bg-blue-950 text-blue-300'
                  "
                >
                  {{ block.stored ? 'stored' : 'compressed' }}
                </span>
              </span>
              <span class="mt-0.5 flex items-center justify-between gap-2 font-mono text-[10px] text-slate-500">
                <span>{{ (block.outputEnd - block.outputStart).toLocaleString() }} B out</span>
                <span v-if="block.checksumOk !== null" :class="block.checksumOk ? 'text-emerald-400/80' : 'text-red-400'">
                  xxh32 {{ block.checksumOk ? '✓' : '✗' }}
                </span>
                <span v-else>{{ block.compressedSize.toLocaleString() }} B in</span>
              </span>
            </button>
          </li>
        </ul>
      </div>
    </section>
  </nav>
</template>
