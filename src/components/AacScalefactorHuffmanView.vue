<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'

import HuffmanTableView from '@/components/HuffmanTableView.vue'
import HuffmanTree from '@/components/HuffmanTree.vue'
import { AAC_SCALEFACTOR_BITS, AAC_SCALEFACTOR_CODES } from '@/lib/aac/tables'
import { aacScalefactorSymbolLabel } from '@/lib/aac/aac-codebook-labels'
import type { DecodeStep } from '@/lib/steps'
import type { HuffmanTableInfo } from '@/lib/huffman'

const props = withDefaults(
  defineProps<{ step: Extract<DecodeStep, { type: 'aac:scalefactor' }>; part?: 'all' | 'table' | 'tree' }>(),
  { part: 'all' },
)
const root = ref<HTMLElement | null>(null)

const rows = computed(() =>
  AAC_SCALEFACTOR_CODES.map((code, symbol) => ({
    symbol,
    code,
    codeLen: AAC_SCALEFACTOR_BITS[symbol] ?? 0,
  })),
)

const tableInfo = computed<HuffmanTableInfo>(() => ({
  entries: rows.value.map((r) => ({
    symbol: r.symbol,
    codeBinary: r.code.toString(2).padStart(r.codeLen, '0'),
    codeLength: r.codeLen,
  })),
  symbolCount: rows.value.length,
  complete: true,
  empty: false,
  alphabet: 'AAC scalefactor',
}))

const highlightCode = computed(() =>
  props.step.codeLen > 0 ? props.step.code.toString(2).padStart(props.step.codeLen, '0') : '',
)
const isNoisePreamble = computed(() => props.step.noisePreamble === true)

/** The symbol the table should highlight (the 9-bit noise preamble has none). */
const currentSymbol = computed(() => (isNoisePreamble.value ? undefined : props.step.symbol))

watch(
  () => [props.step.code, props.step.codeLen, props.step.symbol],
  async () => {
    await nextTick()
    const row = root.value?.querySelector('[data-current-code="true"]')
    if (row && typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest' })
  },
  { immediate: true },
)
</script>

<template>
  <div
    ref="root"
    :data-testid="part === 'all' ? 'aac-scalefactor-huffman' : `aac-scalefactor-huffman-${part}`"
    class="space-y-2"
  >
    <div v-if="part !== 'tree'" class="flex flex-wrap items-baseline justify-between gap-2">
      <p class="text-[11px] font-semibold text-slate-300">scalefactor Huffman codebook · 121 symbols</p>
      <p class="font-mono text-[10px] text-sky-300">
        <template v-if="isNoisePreamble">9-bit noise preamble → {{ step.symbol }}</template>
        <template v-else>
          code <span class="font-bold">{{ highlightCode || '(none)' }}</span>
          → {{ aacScalefactorSymbolLabel(step.symbol) }}
        </template>
      </p>
    </div>
    <p v-if="part !== 'tree'" class="text-[10px] leading-relaxed text-slate-500">
      <template v-if="isNoisePreamble">
        The first noise scalefactor is a raw 9-bit value, not a Huffman code. Later noise bands use
        the same scalefactor codebook as ordinary bands.
      </template>
      <template v-else>
        The decoder walks the packed tree to a symbol; the symbol is a delta from the previous
        scalefactor (symbol 60 means Δ 0). The highlighted path and table row are the code just read.
      </template>
    </p>
    <div v-if="part === 'tree'" class="flex flex-wrap items-baseline justify-between gap-2">
      <p class="text-[11px] font-semibold text-slate-300">Huffman tree · scalefactor codebook</p>
      <p class="font-mono text-[10px] text-slate-500">
        path <span class="text-sky-300">{{ highlightCode || '(none)' }}</span>
        → {{ aacScalefactorSymbolLabel(step.symbol) }}
      </p>
    </div>
    <HuffmanTree
      v-if="part !== 'table'"
      :table="tableInfo"
      :highlight-code="isNoisePreamble ? '' : highlightCode"
      scrollable
      :format-symbol="(symbol: number) => `${symbol}`"
    />
    <HuffmanTableView
      v-if="part !== 'tree'"
      :table="tableInfo"
      alphabet="aac-scalefactor"
      :highlight-symbol="currentSymbol"
    />
  </div>
</template>
