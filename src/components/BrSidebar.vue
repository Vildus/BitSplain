<script setup lang="ts">
import { computed } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useViewStore } from '@/stores/view-store'

const fileStore = useFileStore()
const viewStore = useViewStore()

const model = computed(() => (fileStore.model?.kind === 'brotli' ? fileStore.model : null))

/** The block whose step range contains the cursor (ring marker). */
const isCurrent = (key: string): boolean => viewStore.selectedBlockKey === key

function selectBlock(memberIndex: number, blockIndex: number): void {
  viewStore.selectBlock(memberIndex, blockIndex)
  viewStore.setTab('blocks')
}

function kindBadge(mb: { isLast: boolean; isEmpty: boolean; isUncompressed: boolean; isMetadata: boolean }): {
  label: string
  classes: string
} {
  if (mb.isEmpty) return { label: 'empty last', classes: 'bg-slate-800 text-slate-400 border-slate-700' }
  if (mb.isMetadata) return { label: 'metadata', classes: 'bg-violet-950 text-violet-300 border-violet-800' }
  if (mb.isUncompressed) return { label: 'uncompressed', classes: 'bg-cyan-950 text-cyan-300 border-cyan-800' }
  return { label: 'compressed', classes: 'bg-sky-950 text-sky-300 border-sky-800' }
}
</script>

<template>
  <nav v-if="model" data-testid="br-sidebar" class="space-y-4 p-3 text-xs" aria-label="File structure">
    <section>
      <header class="mb-1 flex items-center gap-2">
        <h3 class="font-bold text-slate-300">meta-blocks</h3>
        <span class="text-[10px] text-slate-500">{{ model.blocks.length }} total</span>
      </header>
      <p class="mb-2 font-mono text-[10px] text-slate-500">
        WBITS {{ model.result.windowBits }} · {{ (1 << model.result.windowBits).toLocaleString() }} B window
      </p>

      <ul class="space-y-1">
        <li v-for="block in model.blocks" :key="block.index">
          <button
            type="button"
            :data-testid="`block-${block.memberIndex}-${block.index}`"
            class="w-full rounded-lg border bg-sky-950/60 px-2 py-1.5 text-left text-sky-200/90 border-sky-900/70 transition-colors"
            :class="isCurrent(`${block.memberIndex}:${block.index}`) ? 'ring-1 ring-amber-400' : 'hover:brightness-125'"
            :title="`meta-block #${block.index}: ${block.dataLength.toLocaleString()} bytes — click to jump to its first step`"
            @click="selectBlock(block.memberIndex, block.index)"
          >
            <span class="flex items-center justify-between gap-2">
              <span class="font-mono font-bold">meta-block #{{ block.index }}</span>
              <span
                class="rounded border px-1 text-[9px] font-semibold"
                :class="kindBadge(block).classes"
              >
                {{ kindBadge(block).label }}
              </span>
            </span>
            <span class="mt-0.5 flex items-center justify-between gap-2 font-mono text-[10px] text-slate-500">
              <span>{{ (block.isMetadata || block.isEmpty ? 0 : block.dataLength).toLocaleString() }} B</span>
              <span v-if="block.isLast" class="text-amber-400/80">ISLAST</span>
              <span v-else>{{ block.stepEnd - block.stepStart }} steps</span>
            </span>
          </button>
        </li>
      </ul>
    </section>
  </nav>
</template>
