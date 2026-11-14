<script setup lang="ts">
import { computed } from 'vue'

import HuffmanTableView from '@/components/HuffmanTableView.vue'
import type { FseTableInfo } from '@/lib/zstd/fse'
import { tableModeName } from '@/lib/zstd/constants'
import type { ZstdBlockModel, ZstdFileModel } from '@/lib/zstd/zstd-model'
import { useFileStore } from '@/stores/file-store'

const props = defineProps<{ block: ZstdBlockModel }>()

const fileStore = useFileStore()

const model = computed<ZstdFileModel | null>(() => {
  const m = fileStore.model
  return m?.kind === 'zstd' ? m : null
})

const frame = computed(() => model.value?.frames[props.block.frameIndex] ?? null)

const literalsTypeName = (type: number | undefined): string => {
  switch (type) {
    case 0:
      return 'raw'
    case 1:
      return 'RLE'
    case 2:
      return 'Huffman'
    case 3:
      return 'Huffman (treeless)'
    default:
      return '—'
  }
}

const fseTables = computed(() => {
  const entries: { which: string; mode: number; modeName: string; table?: FseTableInfo; rleSymbol?: number }[] = []
  for (const which of ['LL', 'OF', 'ML'] as const) {
    const entry = props.block.tables.fse?.[which]
    if (entry) {
      entries.push({ which, mode: entry.mode, modeName: tableModeName(entry.mode), table: entry.table, rleSymbol: entry.rleSymbol })
    }
  }
  return entries
})
</script>

<template>
  <div data-testid="zstd-block-detail" class="space-y-4">
    <!-- Block header card -->
    <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
      <header class="mb-3 flex flex-wrap items-center gap-3">
        <h3 class="text-sm font-bold text-slate-200">Block #{{ block.index }}</h3>
        <span
          class="rounded border px-2 py-0.5 text-[11px] font-semibold"
          :class="block.type === 'raw'
            ? 'bg-teal-950 text-teal-300 border-teal-800'
            : block.type === 'rle'
              ? 'bg-amber-950 text-amber-300 border-amber-800'
              : 'bg-sky-950 text-sky-300 border-sky-800'"
        >
          {{ block.type }} block
        </span>
        <span class="rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-[11px] font-semibold text-slate-300">
          Last_Block = {{ block.last ? '1 (frame ends here)' : '0' }}
        </span>
        <span v-if="frame?.windowSize" class="text-[11px] text-slate-500">
          window {{ frame.windowSize.toLocaleString() }} B
        </span>
      </header>

      <dl class="grid grid-cols-2 gap-x-8 gap-y-1 font-mono text-xs sm:grid-cols-4">
        <div>
          <dt class="text-slate-500">bit range</dt>
          <dd class="text-slate-300">{{ block.bitStart.toLocaleString() }}–{{ block.bitEnd.toLocaleString() }}</dd>
        </div>
        <div>
          <dt class="text-slate-500">byte range</dt>
          <dd class="text-slate-300">{{ Math.floor(block.bitStart / 8) }}–{{ Math.ceil(block.bitEnd / 8) }}</dd>
        </div>
        <div>
          <dt class="text-slate-500">output range</dt>
          <dd class="text-slate-300">{{ block.outputStart }}–{{ block.outputEnd }}</dd>
        </div>
        <div>
          <dt class="text-slate-500">step range</dt>
          <dd class="text-slate-300">#{{ block.stepStart }}–#{{ block.stepEnd - 1 }}</dd>
        </div>
      </dl>

      <dl class="mt-3 grid grid-cols-2 gap-x-8 gap-y-1 font-mono text-xs sm:grid-cols-4">
        <div>
          <dt class="text-slate-500">sequences</dt>
          <dd class="text-amber-400">{{ block.stats.sequences.toLocaleString() }}</dd>
        </div>
        <div>
          <dt class="text-slate-500">literal bytes</dt>
          <dd class="text-emerald-400">{{ block.stats.literalBytes.toLocaleString() }}</dd>
        </div>
        <div>
          <dt class="text-slate-500">match bytes</dt>
          <dd class="text-amber-400">{{ block.stats.matchBytes.toLocaleString() }}</dd>
        </div>
        <div>
          <dt class="text-slate-500">output bytes</dt>
          <dd class="text-sky-300">{{ block.stats.outputBytes.toLocaleString() }}</dd>
        </div>
      </dl>
    </section>

    <!-- Raw / RLE explanation -->
    <section
      v-if="block.type === 'raw'"
      class="rounded-xl border border-teal-900/50 bg-teal-950/20 p-4 text-xs leading-relaxed text-teal-200/80"
    >
      <p class="mb-2 font-semibold">Raw block</p>
      <p>
        Store-only escape hatch (like DEFLATE's BTYPE=00): the block content is copied verbatim —
        the 3-byte header is the only overhead.
      </p>
    </section>
    <section
      v-else-if="block.type === 'rle'"
      class="rounded-xl border border-amber-900/50 bg-amber-950/20 p-4 text-xs leading-relaxed text-amber-200/80"
    >
      <p class="mb-2 font-semibold">RLE block</p>
      <p>
        The entire block is a single byte repeated Block_Size times — the whole block content is
        one byte on disk. Zstd emits this for long runs.
      </p>
    </section>

    <!-- Compressed: literals + FSE tables -->
    <template v-else>
      <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <h4 class="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-500">
          literals section
        </h4>
        <dl class="grid grid-cols-2 gap-x-8 gap-y-1 font-mono text-xs sm:grid-cols-3">
          <div>
            <dt class="text-slate-500">type</dt>
            <dd class="text-slate-300">{{ literalsTypeName(block.tables.literalsType) }}</dd>
          </div>
          <div>
            <dt class="text-slate-500">Huffman max bits</dt>
            <dd class="text-slate-300">{{ block.tables.huffman?.maxBits ?? '—' }}</dd>
          </div>
          <div>
            <dt class="text-slate-500">Huffman symbols</dt>
            <dd class="text-slate-300">{{ block.tables.huffman?.symbolCount ?? '—' }}</dd>
          </div>
        </dl>
      </section>

      <div v-if="block.tables.huffman" class="space-y-2">
        <h4 class="text-xs font-semibold uppercase tracking-wider text-slate-500">
          Huffman table (literals) — weights → code lengths
        </h4>
        <HuffmanTableView
          :table="{
            entries: block.tables.huffman.weights
              .map((weight, symbol) => ({ symbol, weight }))
              .filter((e) => e.weight > 0)
              .map((e) => ({
                symbol: e.symbol,
                codeBinary: '',
                codeLength: block.tables.huffman!.lengths[e.symbol]!,
              })),
            symbolCount: block.tables.huffman.symbolCount,
            complete: true,
            empty: false,
            alphabet: 'zstd literals (weights)',
          }"
          alphabet="litlen"
        />
      </div>

      <section class="space-y-3">
        <h4 class="text-xs font-semibold uppercase tracking-wider text-slate-500">
          FSE tables (sequences) — state machines from normalized counts
        </h4>
        <p class="text-[11px] leading-relaxed text-slate-500">
          Each of the three symbol types (literal length, offset, match length) is decoded by its
          own Finite State Entropy table: every state maps to a symbol plus a baseline and a
          number of bits; the next state is baseline + readBits(nbBits). Repeat mode reuses the
          previous block's table — decoding state carries across blocks.
        </p>
        <div
          v-for="entry in fseTables"
          :key="entry.which"
          class="rounded-xl border border-slate-800 bg-slate-900/40 p-4"
        >
          <header class="mb-2 flex flex-wrap items-center gap-2">
            <h5 class="font-mono text-xs font-bold text-slate-300">{{ entry.which }}</h5>
            <span
              class="rounded border px-1.5 py-0.5 text-[10px] font-semibold"
              :class="
                entry.mode === 0
                  ? 'bg-slate-800 text-slate-300 border-slate-700'
                  : entry.mode === 1
                    ? 'bg-amber-950 text-amber-300 border-amber-800'
                    : entry.mode === 2
                      ? 'bg-violet-950 text-violet-300 border-violet-800'
                      : 'bg-teal-950 text-teal-300 border-teal-800'
              "
            >
              {{ entry.modeName }}
            </span>
            <span v-if="entry.table" class="text-[11px] text-slate-500">
              accuracy log {{ entry.table.accuracyLog }} ·
              {{ entry.table.states.length }} states ·
              {{ entry.table.maxSymbol + 1 }} symbols
            </span>
            <span v-if="entry.rleSymbol !== undefined" class="font-mono text-[11px] text-amber-300">
              symbol {{ entry.rleSymbol }} for every sequence
            </span>
          </header>
          <div v-if="entry.table && entry.table.states.length <= 64" class="overflow-x-auto">
            <table class="w-full font-mono text-xs">
              <thead class="text-slate-500">
                <tr>
                  <th class="px-2 py-1 text-left font-semibold">state</th>
                  <th class="px-2 py-1 text-left font-semibold">symbol</th>
                  <th class="px-2 py-1 text-left font-semibold">nbBits</th>
                  <th class="px-2 py-1 text-left font-semibold">baseline</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="(state, i) in entry.table.states"
                  :key="i"
                  class="border-t border-slate-800/60"
                >
                  <td class="px-2 py-0.5 text-slate-500">{{ i }}</td>
                  <td class="px-2 py-0.5 text-sky-300">{{ state.symbol }}</td>
                  <td class="px-2 py-0.5 text-slate-400">{{ state.nbBits }}</td>
                  <td class="px-2 py-0.5 text-slate-400">{{ state.baseline }}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <p v-else-if="entry.table" class="text-[11px] text-slate-500">
            {{ entry.table.states.length }} states — walk the timeline's "Huffman tables" steps to
            see the table being read from the bitstream.
          </p>
        </div>
      </section>
    </template>
  </div>
</template>
