<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'

import HuffmanTableView from '@/components/HuffmanTableView.vue'
import HuffmanTree from '@/components/HuffmanTree.vue'
import {
  AAC_SPECTRAL_BITS,
  AAC_SPECTRAL_CODES,
  AAC_SPECTRAL_VECTOR_CODES,
} from '@/lib/aac/tables'
import { aacSpectralShape, aacSpectralTupleCompact } from '@/lib/aac/aac-codebook-labels'
import type { DecodeStep } from '@/lib/steps'
import type { HuffmanTableInfo } from '@/lib/huffman'

const props = withDefaults(
  defineProps<{ step: Extract<DecodeStep, { type: 'aac:spectral' }>; part?: 'all' | 'table' | 'tree' }>(),
  { part: 'all' },
)
const root = ref<HTMLElement | null>(null)

const rows = computed(() => {
  const cb = props.step.codebook
  const codes = AAC_SPECTRAL_CODES[cb - 1] ?? []
  const bits = AAC_SPECTRAL_BITS[cb - 1] ?? []
  const vectors = AAC_SPECTRAL_VECTOR_CODES[cb - 1] ?? []
  return codes.map((code, symbol) => ({
    symbol,
    code,
    codeLen: bits[symbol] ?? 0,
    vectorCode: vectors[symbol] ?? 0,
  }))
})

const tableInfo = computed<HuffmanTableInfo>(() => ({
  entries: rows.value.map((r) => ({
    symbol: r.symbol,
    codeBinary: r.code.toString(2).padStart(r.codeLen, '0'),
    codeLength: r.codeLen,
  })),
  symbolCount: rows.value.length,
  complete: true,
  empty: false,
  alphabet: `AAC spectral codebook ${props.step.codebook}`,
}))

const highlightCode = computed(() =>
  props.step.codeLen > 0 ? props.step.code.toString(2).padStart(props.step.codeLen, '0') : '',
)
const currentRow = computed(() => rows.value.find((r) => r.code === props.step.code && r.codeLen === props.step.codeLen))
const shape = computed(() => aacSpectralShape(props.step.codebook))
const signNote = computed(() => {
  const cb = props.step.codebook
  if (cb === 1 || cb === 2 || cb === 5 || cb === 6) return 'the tuple carries its own signs'
  if (cb === 11) return 'nonzero components have sign bits; escape magnitudes follow when marked'
  return 'nonzero components have one sign bit each in the stream'
})

watch(
  () => [props.step.code, props.step.codeLen, props.step.codebook],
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
    :data-testid="part === 'all' ? 'aac-spectral-huffman' : `aac-spectral-huffman-${part}`"
    class="space-y-2"
  >
    <div v-if="part !== 'tree'" class="flex flex-wrap items-baseline justify-between gap-2">
      <p class="text-[11px] font-semibold text-slate-300">
        spectral codebook {{ step.codebook }} · {{ shape }} · {{ rows.length }} codes
      </p>
      <p class="font-mono text-[10px] text-sky-300">
        code <span class="font-bold">{{ highlightCode || '(none)' }}</span>
        → [{{ step.quantized.join(', ') }}]
      </p>
    </div>
    <p v-if="part !== 'tree'" class="text-[10px] leading-relaxed text-slate-500">
      The decoder walks the packed tree: 0 = left, 1 = right, until a leaf gives the
      {{ shape }}'s magnitudes. {{ signNote }}. The current code's path is sky-blue; the table row
      below is the same decision. Wide codebooks scroll horizontally.
    </p>
    <div v-if="part === 'tree'" class="flex flex-wrap items-baseline justify-between gap-2">
      <p class="text-[11px] font-semibold text-slate-300">
        Huffman tree · spectral codebook {{ step.codebook }} · {{ shape }}
      </p>
      <p class="font-mono text-[10px] text-slate-500">
        path <span class="text-sky-300">{{ highlightCode || '(none)' }}</span> → [{{ step.quantized.join(', ') }}]
      </p>
    </div>
    <HuffmanTree
      v-if="part !== 'table'"
      :table="tableInfo"
      :highlight-code="highlightCode"
      scrollable
      :format-symbol="(symbol: number) => aacSpectralTupleCompact(step.codebook, rows[symbol]?.vectorCode ?? 0)"
    />
    <p v-if="part !== 'tree'" class="font-mono text-[10px] text-slate-500">
      dequantized: [{{ step.values.map((v) => v.toFixed(3)).join(', ') }}]
      <template v-if="step.escape"> · escape magnitude present</template>
      <template v-if="currentRow"> · vector {{ currentRow.vectorCode }}</template>
    </p>
    <HuffmanTableView
      v-if="part !== 'tree'"
      :table="tableInfo"
      alphabet="aac-spectral"
      :codebook="step.codebook"
      :highlight-symbol="currentRow?.symbol"
    />
  </div>
</template>
