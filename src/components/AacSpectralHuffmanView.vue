<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'

import HuffmanTree from '@/components/HuffmanTree.vue'
import {
  AAC_SPECTRAL_BITS,
  AAC_SPECTRAL_CODES,
  AAC_SPECTRAL_VECTOR_CODES,
} from '@/lib/aac/tables'
import { aacSpectralShape, aacSpectralTupleCompact, aacSpectralTuplePreview } from '@/lib/aac/aac-codebook-labels'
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
    preview: aacSpectralTuplePreview(cb, vectors[symbol] ?? 0),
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

function isCurrent(row: { code: number; codeLen: number }): boolean {
  return row.code === props.step.code && row.codeLen === props.step.codeLen
}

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
    <div v-if="part !== 'tree'" class="max-h-44 overflow-y-auto rounded-lg border border-slate-800">
      <table class="w-full text-left font-mono text-[10px]">
        <thead class="sticky top-0 bg-slate-950 text-[9px] uppercase tracking-wider text-slate-500">
          <tr>
            <th class="px-2 py-1">code</th>
            <th class="px-2 py-1">len</th>
            <th class="px-2 py-1">vector</th>
            <th class="px-2 py-1">tuple</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="row in rows"
            :key="row.symbol"
            class="border-t border-slate-900"
            :class="isCurrent(row) ? 'bg-sky-950 text-sky-200' : 'text-slate-400'"
            :data-current-code="isCurrent(row) ? 'true' : undefined"
          >
            <td class="px-2 py-0.5">{{ row.code.toString(2).padStart(row.codeLen, '0') }}</td>
            <td class="px-2 py-0.5">{{ row.codeLen }}</td>
            <td class="px-2 py-0.5">{{ row.vectorCode }}</td>
            <td class="px-2 py-0.5">{{ row.preview }}</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
