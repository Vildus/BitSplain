<script setup lang="ts">
import { computed } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useViewStore } from '@/stores/view-store'

const fileStore = useFileStore()
const viewStore = useViewStore()

const xzModel = computed(() => {
  const m = fileStore.scopeModel
  return m?.kind === 'xz' ? m : null
})

const lzmaModel = computed(() => {
  const m = fileStore.scopeModel
  return m?.kind === 'lzma' ? m : null
})

/** The chunk containing the current timeline step. */
const currentChunkKey = computed<string | null>(() => viewStore.selectedBlockKey)

/** The chunk whose step range contains the cursor (ring marker). */
const currentChunkByKey = (key: string): boolean => currentChunkKey.value === key

function selectChunk(blockIndex: number, chunkIndex: number): void {
  viewStore.selectBlock(blockIndex, chunkIndex)
  viewStore.setTab('blocks')
}

function checkBadge(ok: boolean): string {
  return ok
    ? 'bg-emerald-950 text-emerald-400 border-emerald-800'
    : 'bg-red-950 text-red-400 border-red-900'
}
</script>

<template>
  <nav data-testid="xz-sidebar" class="space-y-4 p-3 text-xs" aria-label="File structure">
    <!-- .lzma: a single header card + stream stats -->
    <section v-if="lzmaModel">
      <header class="mb-1 flex items-center gap-2">
        <h3 class="font-bold text-slate-300">LZMA stream</h3>
        <span class="text-[10px] text-slate-500">{{ lzmaModel.fileSize.toLocaleString() }} B file</span>
      </header>
      <p class="mb-2 font-mono text-[11px] text-slate-400">
        lc {{ lzmaModel.header.lc }} · lp {{ lzmaModel.header.lp }} · pb {{ lzmaModel.header.pb }}<br />
        dict {{ lzmaModel.header.dictSize.toLocaleString() }} B ·
        {{
          lzmaModel.header.uncompressedSize === null
            ? 'end-marker terminated'
            : `${lzmaModel.header.uncompressedSize.toLocaleString()} B promised`
        }}
      </p>
      <p v-if="lzmaModel.error" class="rounded border border-red-900 bg-red-950/50 p-2 text-red-300">
        {{ lzmaModel.error }}
      </p>
    </section>

    <!-- .xz: streams → blocks → chunks -->
    <section v-if="xzModel">
      <header class="mb-1 flex items-center gap-2">
        <h3 class="font-bold text-slate-300">xz streams</h3>
        <span class="text-[10px] text-slate-500">{{ xzModel.streams.length }} total</span>
      </header>
      <div v-for="stream in xzModel.streams" :key="stream.index" class="mb-3">
        <p class="mb-1 flex items-center gap-2 font-mono text-[10px] text-slate-500">
          <span class="font-bold text-slate-400">stream #{{ stream.index }}</span>
          <span>{{ stream.checkType }} check</span>
          <span>{{ stream.blocks.length }} block{{ stream.blocks.length === 1 ? '' : 's' }}</span>
        </p>
        <div v-for="block in stream.blocks" :key="block.index" class="mb-1.5 ml-2">
          <p class="mb-0.5 flex items-center gap-1.5 text-[10px]">
            <span class="font-semibold text-slate-400">block #{{ block.index }}</span>
            <span
              v-if="block.check"
              class="rounded border px-1 text-[9px] font-semibold"
              :class="checkBadge(block.check.ok)"
            >
              {{ block.check.type }} {{ block.check.ok ? '✓' : '✗' }}
            </span>
          </p>
          <ul class="space-y-1">
            <li v-for="chunk in block.chunks" :key="`${block.index}-${chunk.index}`">
              <button
                type="button"
                :data-testid="`block-${chunk.memberIndex}-${chunk.index}`"
                class="w-full rounded-lg border px-2 py-1 text-left transition-colors"
                :class="[
                  chunk.kind === 'uncompressed'
                    ? 'bg-teal-950 text-teal-300 border-teal-800'
                    : 'bg-sky-950 text-sky-300 border-sky-800',
                  currentChunkByKey(`${chunk.memberIndex}:${chunk.index}`)
                    ? 'ring-1 ring-amber-400'
                    : 'hover:brightness-125',
                ]"
                :title="`chunk #${chunk.index}: ${chunk.stats.outputBytes.toLocaleString()} bytes — click to jump to its first step`"
                @click="selectChunk(chunk.memberIndex, chunk.index)"
              >
                <span class="flex items-center justify-between gap-2">
                  <span class="font-semibold">
                    chunk #{{ chunk.index }}
                    <span v-if="currentChunkByKey(`${chunk.memberIndex}:${chunk.index}`)" class="text-amber-400">◀ </span>
                  </span>
                  <span class="text-[9px]">{{ chunk.kind === 'uncompressed' ? 'raw' : `L${chunk.resetLevel}` }}</span>
                </span>
                <span class="mt-0.5 flex items-center justify-between text-[10px] opacity-80">
                  <span>
                    {{ chunk.stats.literals }} lit · {{ chunk.stats.matches }} match ·
                    {{ chunk.stats.outputBytes }} B
                  </span>
                </span>
              </button>
            </li>
          </ul>
        </div>
      </div>
      <p v-if="xzModel.error" class="rounded border border-red-900 bg-red-950/50 p-2 text-red-300">
        {{ xzModel.error }}
      </p>
    </section>
  </nav>
</template>
