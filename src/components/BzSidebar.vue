<script setup lang="ts">
import { computed } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useViewStore } from '@/stores/view-store'

const fileStore = useFileStore()
const viewStore = useViewStore()

const bzModel = computed(() => {
  const m = fileStore.scopeModel
  return m?.kind === 'bzip2' ? m : null
})

/** The block whose step range contains the cursor (ring marker). */
const isCurrent = (key: string): boolean => viewStore.selectedBlockKey === key

function selectBlock(memberIndex: number, blockIndex: number): void {
  viewStore.selectBlock(memberIndex, blockIndex)
  viewStore.setTab('blocks')
}

function crcBadge(ok: boolean): string {
  return ok
    ? 'bg-emerald-950 text-emerald-400 border-emerald-800'
    : 'bg-red-950 text-red-400 border-red-900'
}
</script>

<template>
  <nav data-testid="bz-sidebar" class="space-y-4 p-3 text-xs" aria-label="File structure">
    <section v-if="bzModel">
      <header class="mb-1 flex items-center gap-2">
        <h3 class="font-bold text-slate-300">bzip2 streams</h3>
        <span class="text-[10px] text-slate-500">{{ bzModel.streams.length }} total</span>
      </header>

      <div v-for="stream in bzModel.streams" :key="stream.streamIndex" class="mb-3">
        <p class="mb-1 flex items-center gap-2 font-mono text-[10px] text-slate-500">
          <span class="font-bold text-slate-400">stream #{{ stream.streamIndex }}</span>
          <span>BZh{{ stream.level }} ({{ stream.level * 100 }} KB blocks)</span>
          <span
            class="rounded border px-1 text-[9px] font-semibold"
            :class="crcBadge(stream.combinedCrc.ok)"
          >
            combined CRC {{ stream.combinedCrc.ok ? '✓' : '✗' }}
          </span>
        </p>

        <ul class="space-y-1">
          <li v-for="block in bzModel.blocks.filter((b) => b.streamIndex === stream.streamIndex)" :key="block.blockIndex">
            <button
              type="button"
              :data-testid="`block-${block.memberIndex}-${block.index}`"
              class="w-full rounded-lg border bg-yellow-950/60 px-2 py-1.5 text-left text-yellow-200/90 border-yellow-900/70 transition-colors"
              :class="isCurrent(`${block.memberIndex}:${block.index}`) ? 'ring-1 ring-amber-400' : 'hover:brightness-125'"
              :title="`block #${block.blockIndex}: ${block.output.length.toLocaleString()} bytes — click to jump to its first step`"
              @click="selectBlock(block.memberIndex, block.index)"
            >
              <span class="flex items-center justify-between gap-2">
                <span class="font-semibold">
                  block #{{ block.blockIndex }}
                  <span v-if="isCurrent(`${block.memberIndex}:${block.index}`)" class="text-amber-400">◀</span>
                </span>
                <span
                  class="rounded border px-1 text-[9px] font-semibold"
                  :class="crcBadge(block.crcOk)"
                >
                  CRC {{ block.crcOk ? '✓' : '✗' }}
                </span>
              </span>
              <span class="mt-0.5 flex items-center justify-between text-[10px] opacity-80">
                <span>{{ (block.outputEnd - block.outputStart).toLocaleString() }} B out</span>
                <span>{{ block.nInUse }} symbols · {{ block.selectors.length }} selectors</span>
              </span>
              <span class="block text-[10px] opacity-60">
                origPtr {{ block.origPtr.toLocaleString() }} · {{ block.nMtf.toLocaleString() }} MTF values
              </span>
            </button>
          </li>
        </ul>
      </div>

      <p v-if="bzModel.error" class="rounded border border-red-900 bg-red-950/50 p-2 text-red-300">
        {{ bzModel.error }}
      </p>
    </section>
  </nav>
</template>
