<script setup lang="ts">
import { computed, ref } from 'vue'

import { DIST_BASE, DIST_EXTRA, LENGTH_BASE, LENGTH_EXTRA } from '@/lib/deflate/constants'
import type { HuffmanTableInfo } from '@/lib/huffman'
import { literalMeaning } from '@/utils/format'

const props = defineProps<{
  table: HuffmanTableInfo
  /** Which alphabet this table decodes — controls the "meaning" column. */
  alphabet: 'litlen' | 'dist' | 'cl'
  highlightSymbol?: number
}>()

const filter = ref('')

const entries = computed(() => {
  const query = filter.value.trim()
  if (!query) return props.table.entries
  return props.table.entries.filter((e) => String(e.symbol).includes(query))
})

function meaning(symbol: number): string {
  if (props.alphabet === 'litlen') {
    if (symbol < 256) return `literal ${literalMeaning(symbol)}`
    if (symbol === 256) return 'end of block'
    const idx = symbol - 257
    if (idx < LENGTH_BASE.length) {
      const extra = LENGTH_EXTRA[idx]!
      return `match length ${LENGTH_BASE[idx]}${extra ? ` +${extra} extra bits` : ''}`
    }
    return 'invalid'
  }
  if (props.alphabet === 'dist') {
    if (symbol < DIST_BASE.length) {
      const extra = DIST_EXTRA[symbol]!
      return `distance ${DIST_BASE[symbol]}${extra ? ` +${extra} extra bits` : ''}`
    }
    return 'invalid'
  }
  if (symbol < 16) return `write code length ${symbol}`
  if (symbol === 16) return 'copy previous length ×3–6'
  if (symbol === 17) return 'repeat zero ×3–10'
  return 'repeat zero ×11–138'
}
</script>

<template>
  <div data-testid="huffman-table" class="flex flex-col gap-2">
    <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
      <p class="text-slate-400">
        <span class="font-bold">{{ table.alphabet }}</span> ·
        {{ table.symbolCount }} codes ·
        <span :class="table.complete ? 'text-emerald-400' : 'text-amber-400'">
          {{ table.complete ? 'complete' : 'incomplete' }}{{ table.empty ? ' (empty)' : '' }}
        </span>
      </p>
      <input
        v-model="filter"
        type="search"
        placeholder="filter by symbol…"
        class="w-36 rounded border border-slate-700 bg-slate-800 px-2 py-1 text-xs text-slate-200 placeholder:text-slate-600"
        aria-label="Filter symbols"
      />
    </div>

    <div class="max-h-72 overflow-y-auto rounded-lg border border-slate-800">
      <table class="w-full font-mono text-xs">
        <thead class="sticky top-0 bg-slate-900 text-slate-500">
          <tr>
            <th class="px-3 py-1.5 text-left font-semibold">symbol</th>
            <th class="px-3 py-1.5 text-left font-semibold">code (MSB first)</th>
            <th class="px-3 py-1.5 text-left font-semibold">len</th>
            <th class="px-3 py-1.5 text-left font-semibold">meaning</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="entry in entries"
            :key="entry.symbol"
            :data-testid="`huffman-row-${entry.symbol}`"
            class="border-t border-slate-800/60"
            :class="entry.symbol === highlightSymbol ? 'bg-sky-900/60' : 'hover:bg-slate-900'"
          >
            <td class="px-3 py-1 text-slate-300">{{ entry.symbol }}</td>
            <td class="px-3 py-1 font-bold tracking-widest text-sky-300">
              {{ entry.codeBinary }}
            </td>
            <td class="px-3 py-1 text-slate-500">{{ entry.codeLength }}</td>
            <td class="px-3 py-1 text-slate-400">{{ meaning(entry.symbol) }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
