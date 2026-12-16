<script setup lang="ts">
import { computed } from 'vue'

import HuffmanTree from '@/components/HuffmanTree.vue'
import type { HuffmanTableInfo } from '@/lib/huffman'
import { bigValueCodes, count1Codes } from '@/lib/mp3/codebook'
import { g_linbits } from '@/lib/mp3/tables'
import type { Mp3Count1Step, Mp3HuffmanStep } from '@/lib/steps'

const props = defineProps<{
  /** The current mp3:huffman or mp3:count1 step. */
  step: Mp3HuffmanStep | Mp3Count1Step
}>()

const isCount1 = computed(() => props.step.type === 'mp3:count1')
const linbits = computed(() => (props.step.type === 'mp3:huffman' ? g_linbits[props.step.table] ?? 0 : 0))

interface Row {
  code: number
  codeLen: number
  /** Big-value: the (x, y) magnitudes. Count1: the quad mask nibble. */
  a: number
  b: number
}

const rows = computed<Row[]>(() => {
  if (props.step.type === 'mp3:huffman') {
    return bigValueCodes(props.step.table).map((c) => ({ code: c.code, codeLen: c.codeLen, a: c.x, b: c.y }))
  }
  if (props.step.type === 'mp3:count1') {
    return count1Codes(props.step.table).map((c) => ({ code: c.code, codeLen: c.codeLen, a: c.mask, b: 0 }))
  }
  return []
})

const tableInfo = computed<HuffmanTableInfo>(() => ({
  entries: rows.value.map((r, i) => ({
    symbol: i,
    codeBinary: r.code.toString(2).padStart(r.codeLen, '0'),
    codeLength: r.codeLen,
  })),
  symbolCount: rows.value.length,
  complete: true,
  empty: false,
  alphabet: 'MP3 Huffman',
}))

const highlightCode = computed(() => {
  const s = props.step
  return s.codeLen > 0 ? s.code.toString(2).padStart(s.codeLen, '0') : ''
})

const currentRow = computed(() => {
  const s = props.step
  const code = s.codeLen > 0 ? s.code.toString(2).padStart(s.codeLen, '0') : '(no bits)'
  if (s.type === 'mp3:huffman') {
    const esc = (v: number, e: number | undefined) => (v === 15 && e !== undefined ? `15+${e}` : `${v}`)
    return { code, result: `x = ${esc(s.x, s.xEscape)}, y = ${esc(s.y, s.yEscape)}` }
  }
  if (s.type === 'mp3:count1') {
    const m = s
    const pattern = [m.v, m.w, m.x, m.y].map((c) => (c === 0 ? '·' : c > 0 ? '+' : '−')).join(' ')
    return { code, result: `quad (v w x y) = ${pattern}` }
  }
  return { code, result: '' }
})

const leafLabel = (symbol: number): string => {
  const row = rows.value[symbol]
  if (!row) return '?'
  return isCount1.value
    ? [8, 4, 2, 1].map((bit) => (row.a & bit ? '1' : '·')).join('')
    : `(${row.a},${row.b})`
}
</script>

<template>
  <div data-testid="mp3-huffman-view" class="space-y-2">
    <div class="flex items-baseline justify-between gap-2">
      <p class="text-[11px] font-semibold text-slate-300">
        <template v-if="isCount1">count1 table {{ step.table ? 'B' : 'A' }}</template>
        <template v-else>big-value table {{ step.table }}<template v-if="linbits"> (linbits {{ linbits }})</template></template>
      </p>
      <p class="font-mono text-[10px] text-sky-300">
        code <span class="font-bold">{{ currentRow.code }}</span> → {{ currentRow.result }}
      </p>
    </div>
    <p class="text-[10px] leading-relaxed text-slate-500">
      The decoder peeks bits and walks this packed tree: 0 = left, 1 = right, until a leaf gives
      the magnitudes (<template v-if="isCount1">which quad components are ±1</template><template v-else>x, y</template>).
      One sign bit follows in the stream for each nonzero component.
    </p>
    <div class="overflow-x-auto rounded-lg border border-slate-800 bg-slate-950 p-2">
      <HuffmanTree
        :table="tableInfo"
        :highlight-code="highlightCode"
        :format-symbol="leafLabel"
      />
    </div>
    <div class="max-h-40 overflow-y-auto rounded-lg border border-slate-800">
      <table class="w-full text-left font-mono text-[10px]">
        <thead class="sticky top-0 bg-slate-950 text-[9px] uppercase tracking-wider text-slate-500">
          <tr>
            <th class="px-2 py-1">code</th>
            <th class="px-2 py-1">len</th>
            <th class="px-2 py-1">{{ isCount1 ? 'quad (v w x y)' : 'x, y' }}</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="(row, i) in rows"
            :key="i"
            class="border-t border-slate-900"
            :class="row.codeLen === step.codeLen && row.code === step.code ? 'bg-sky-950 text-sky-200' : 'text-slate-400'"
          >
            <td class="px-2 py-0.5">{{ row.codeLen === 0 ? '(none)' : row.code.toString(2).padStart(row.codeLen, '0') }}</td>
            <td class="px-2 py-0.5">{{ row.codeLen }}</td>
            <td class="px-2 py-0.5">
              <template v-if="isCount1">{{ [8, 4, 2, 1].map((bit) => (row.a & bit ? '±1' : '·')).join(' ') }}</template>
              <template v-else>{{ row.a }}, {{ row.b }}<template v-if="row.a === 15 || row.b === 15"> (+linbits)</template></template>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
