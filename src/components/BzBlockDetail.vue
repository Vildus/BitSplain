<script setup lang="ts">
import { computed } from 'vue'

import { runDigits } from '@/lib/bzip2/mtf'
import type { BzBlockModel } from '@/lib/bzip2/bzip2-model'
import { replayBzBlock } from '@/lib/bzip2/replay'
import { useTimelineStore } from '@/stores/timeline-store'

const props = defineProps<{ block: BzBlockModel }>()

const timeline = useTimelineStore()

const TABLE_COLORS = ['#38bdf8', '#a78bfa', '#34d399', '#fb7185', '#fbbf24', '#2dd4bf']

/** Symbol semantics: RUNA/RUNB, MTF positions, EOB. */
function symbolMeaning(symbol: number): string {
  if (symbol === 0) return 'RUNA — run digit 1'
  if (symbol === 1) return 'RUNB — run digit 2'
  if (symbol === props.block.nInUse + 1) return 'EOB — end of block'
  const initial = props.block.usedBytes[symbol - 2]
  return `MTF position ${symbol - 1} (0x${(initial ?? 0).toString(16).padStart(2, '0')} at block start)`
}

const alphaSize = computed(() => props.block.nInUse + 2)
const eobSymbol = computed(() => props.block.nInUse + 1)

/**
 * Per table: how many code lengths are revealed at the cursor (the
 * bz:code-length steps fill them one by one).
 */
const revealed = computed<number[]>(() => {
  const counts = new Array<number>(props.block.tables.length).fill(0)
  const end = Math.min(timeline.current, props.block.stepEnd - 1)
  for (let i = props.block.stepStart; i <= end; i++) {
    const step = timeline.steps[i]
    if (step?.type === 'bz:code-length' && step.blockIndex === props.block.blockIndex) {
      counts[step.tableIndex]!++
    }
  }
  return counts
})

/** The code-length step under the cursor, if any (cell highlight). */
const activeLength = computed(() => {
  const step = timeline.currentStep
  if (step?.type === 'bz:code-length' && step.blockIndex === props.block.blockIndex) {
    return { tableIndex: step.tableIndex, symbolIndex: step.symbolIndex }
  }
  return null
})

/** Symbol currently being decoded (for table cell + selector highlight). */
const activeSymbol = computed<number | null>(() => {
  const step = timeline.currentStep
  if (!step || !('blockIndex' in step) || step.blockIndex !== props.block.blockIndex) return null
  if (step.type === 'bz:mtf') return step.position + 1
  if (step.type === 'bz:run') {
    const digits = runDigits(step.runCount)
    return digits.length > 0 ? (digits[0] === 1 ? 0 : 1) : 0
  }
  if (step.type === 'bz:eob') return eobSymbol.value
  return null
})

/** Which Huffman table decodes the symbol at the cursor. */
const activeTable = computed<number | null>(() => {
  const step = timeline.currentStep
  if (!step || !('blockIndex' in step) || step.blockIndex !== props.block.blockIndex) return null
  if (step.type === 'bz:mtf' || step.type === 'bz:run' || step.type === 'bz:eob') {
    return replayBzBlock(props.block, timeline.steps, timeline.current).tableIndex
  }
  return null
})

/** Selector schedule readout: group index of the cursor. */
const schedule = computed(() => replayBzBlock(props.block, timeline.steps, timeline.current))

const tableUseCounts = computed(() => {
  const counts = new Array<number>(props.block.tables.length).fill(0)
  for (const s of props.block.selectors) counts[s]!++
  return counts
})

function lengthColor(length: number): string {
  // Shorter codes get the lighter, more visible blue; long codes fade
  // toward gray.
  const shades = [
    'bg-sky-400 text-slate-950',
    'bg-sky-500 text-slate-950',
    'bg-sky-600 text-white',
    'bg-sky-700 text-white',
    'bg-sky-800 text-sky-100',
    'bg-sky-900 text-sky-200',
    'bg-slate-800 text-slate-300',
  ]
  return shades[Math.min(length - 1, shades.length - 1)]!
}
</script>

<template>
  <section data-testid="bz-block-detail" class="space-y-4">
    <header class="flex flex-wrap items-baseline gap-x-3">
      <h3 class="text-sm font-bold text-slate-200">
        Block #{{ block.blockIndex }}
        <span class="ml-2 text-[11px] font-normal text-slate-500">stream #{{ block.streamIndex }}</span>
      </h3>
      <span
        class="rounded border px-1.5 text-[10px] font-semibold"
        :class="block.crcOk ? 'bg-emerald-950 text-emerald-400 border-emerald-800' : 'bg-red-950 text-red-400 border-red-900'"
      >
        CRC {{ block.crcOk ? '✓' : '✗' }}
      </span>
    </header>

    <dl class="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-0.5 text-xs">
      <dt class="text-slate-500">origPtr</dt>
      <dd class="font-mono text-slate-300">{{ block.origPtr.toLocaleString() }}</dd>
      <dt class="text-slate-500">alphabet</dt>
      <dd class="font-mono text-slate-300">
        {{ block.nInUse }} used byte values → {{ alphaSize }} symbols (RUNA, RUNB, …, EOB)
      </dd>
      <dt class="text-slate-500">selectors</dt>
      <dd class="font-mono text-slate-300">
        {{ block.selectors.length.toLocaleString() }} (one per {{ 50 }} symbols)
      </dd>
      <dt class="text-slate-500">MTF values</dt>
      <dd class="font-mono text-slate-300">{{ block.nMtf.toLocaleString() }}</dd>
      <dt class="text-slate-500">output</dt>
      <dd class="font-mono text-slate-300">
        {{ (block.outputEnd - block.outputStart).toLocaleString() }} B
        ({{ block.bwt.length.toLocaleString() }} after BWT, before RLE1)
      </dd>
      <dt class="text-slate-500">file bytes</dt>
      <dd class="font-mono text-slate-300">
        {{ block.byteStart.toLocaleString() }}–{{ Math.floor(block.bitEnd / 8).toLocaleString() }}
      </dd>
      <dt class="text-slate-500">steps</dt>
      <dd class="font-mono text-slate-300">{{ block.stepStart.toLocaleString() }}–{{ block.stepEnd.toLocaleString() }}</dd>
    </dl>

    <!-- Symbol map: which of the 256 byte values the block uses. -->
    <div class="rounded-lg border border-slate-800 bg-slate-900/60 p-3">
      <p class="mb-2 text-[10px] uppercase tracking-wider text-slate-500">
        symbol map — {{ block.nInUse }} of 256 byte values used
      </p>
      <div class="grid w-max grid-cols-32 gap-[2px]" data-testid="bz-symbol-map">
        <div
          v-for="(_, i) in 256"
          :key="i"
          class="h-2.5 w-2.5 rounded-[2px]"
          :class="block.usedBytes.includes(i) ? 'bg-yellow-500/80' : 'bg-slate-800/80'"
          :title="`0x${i.toString(16).padStart(2, '0')} — ${block.usedBytes.includes(i) ? 'used' : 'unused'}`"
        />
      </div>
    </div>

    <!-- Selector schedule: which table decodes which 50-symbol group. -->
    <div class="rounded-lg border border-slate-800 bg-slate-900/60 p-3">
      <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
        selector schedule — one cell per 50 symbols
      </p>
      <p class="mb-2 text-[11px] text-slate-500">
        The selectors are themselves MTF-coded; each names the Huffman table for the next 50
        symbol reads.
        <span v-if="activeTable !== null" class="text-slate-300">
          Cursor: table {{ activeTable }} (group {{ Math.floor(schedule.symbolReads / 50) }},
          symbol {{ schedule.groupPosition + 1 }} of 50).
        </span>
      </p>
      <div class="flex h-5 w-full overflow-hidden rounded" data-testid="bz-selector-strip">
        <div
          v-for="(table, i) in block.selectors"
          :key="i"
          class="h-full min-w-[3px] flex-1"
          :style="{ backgroundColor: TABLE_COLORS[table % TABLE_COLORS.length] }"
          :class="activeTable === table && Math.floor(schedule.symbolReads / 50) === i ? 'ring-2 ring-slate-950 z-10' : ''"
          :title="`group ${i}: table ${table}`"
        />
      </div>
      <div class="mt-2 flex flex-wrap gap-2 text-[10px]">
        <span
          v-for="(count, t) in tableUseCounts"
          :key="t"
          class="flex items-center gap-1 text-slate-400"
        >
          <span class="h-2.5 w-2.5 rounded-[2px]" :style="{ backgroundColor: TABLE_COLORS[t % TABLE_COLORS.length] }" />
          table {{ t }}: {{ count }} group{{ count === 1 ? '' : 's' }}
        </span>
      </div>
    </div>

    <!-- Huffman tables: code lengths fill in as the delta-coded steps decode. -->
    <div
      v-for="(table, t) in block.tables"
      :key="t"
      class="rounded-lg border p-3"
      :class="activeTable === t ? 'border-amber-700 bg-amber-950/20' : 'border-slate-800 bg-slate-900/60'"
      :data-testid="`bz-table-${t}`"
    >
      <p class="mb-2 flex items-center gap-2 text-[10px] uppercase tracking-wider text-slate-500">
        <span class="h-2.5 w-2.5 rounded-[2px]" :style="{ backgroundColor: TABLE_COLORS[t % TABLE_COLORS.length] }" />
        huffman table {{ t }} — lengths {{ table.minLen }}–{{ table.maxLen }} bits
      </p>
      <div class="flex flex-wrap gap-[3px]">
        <div
          v-for="(length, s) in table.lengths"
          :key="s"
          class="flex h-6 w-7 items-center justify-center rounded font-mono text-[10px]"
          :class="[
            s < revealed[t]!
              ? lengthColor(length)
              : 'border border-dashed border-slate-800 bg-slate-950 text-transparent',
            activeLength && activeLength.tableIndex === t && activeLength.symbolIndex === s
              ? 'ring-2 ring-amber-400'
              : '',
            activeSymbol === s && activeTable === t ? 'outline outline-2 outline-amber-400' : '',
          ]"
          :title="`symbol ${s}: ${symbolMeaning(s)}${s < revealed[t]! ? ` — code ${table.codes[s]} (${length} bits)` : ' — not yet read'}`"
        >
          {{ s < revealed[t]! ? length : '·' }}
        </div>
      </div>
    </div>

    <p class="text-[11px] leading-relaxed text-slate-500">
      Each table's code lengths are delta-coded: a 5-bit starting length, then "10" = +1,
      "11" = −1, "0" = next symbol. The cells above fill in as those steps decode; amber
      outlines mark the symbol under the timeline cursor and the table its group is using.
    </p>
  </section>
</template>
