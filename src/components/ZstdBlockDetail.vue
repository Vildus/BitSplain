<script setup lang="ts">
import { computed, ref } from 'vue'

import FseStateGrid from '@/components/FseStateGrid.vue'
import HuffmanTree from '@/components/HuffmanTree.vue'
import { tableModeName } from '@/lib/zstd/constants'
import { literalMeaning } from '@/utils/format'
import type { FseTableInfo } from '@/lib/zstd/fse'
import type { ZstdBlockModel, ZstdFileModel } from '@/lib/zstd/zstd-model'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const props = defineProps<{ block: ZstdBlockModel }>()

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed<ZstdFileModel | null>(() => {
  const m = fileStore.model
  return m?.kind === 'zstd' ? m : null
})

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

// ---------------------------------------------------------------------------
// FSE tables: state grids with progressive reveal + live state highlighting
// ---------------------------------------------------------------------------

interface FseView {
  which: 'LL' | 'OF' | 'ML'
  mode: number
  modeName: string
  table?: FseTableInfo
  rleSymbol?: number
  revealed: number | 'all'
}

/** The current timeline step (if it belongs to this block). */
const currentStepInBlock = computed(() => {
  const steps = fileStore.timelineSteps
  const index = timeline.current
  if (index < props.block.stepStart || index >= props.block.stepEnd) return null
  return steps[index] ?? null
})

const fseViews = computed<FseView[]>(() => {
  const views: FseView[] = []
  for (const which of ['LL', 'OF', 'ML'] as const) {
    const entry = props.block.tables.fse?.[which]
    if (!entry) continue
    views.push({
      which,
      mode: entry.mode,
      modeName: tableModeName(entry.mode),
      table: entry.table,
      rleSymbol: entry.rleSymbol,
      revealed: revealedSymbolsFor(which, entry.mode),
    })
  }
  return views
})

/**
 * How many symbols' probabilities have been read at the current timeline
 * position ('all' once the description walk is complete).
 */
function revealedSymbolsFor(which: 'LL' | 'OF' | 'ML', mode: number): number | 'all' {
  const steps = fileStore.timelineSteps
  const current = timeline.current
  let revealed: number | 'all' = 0
  let seenTableFor = false
  for (let i = props.block.stepStart; i < props.block.stepEnd && i <= current; i++) {
    const step = steps[i]
    if (!step) continue
    if (step.type === 'zstd:fse-table' && step.which === which) {
      seenTableFor = true
      continue
    }
    if (step.type === 'zstd:fse-count' && step.which === which) {
      if (step.kind === 'count') revealed = (step.symbol ?? 0) + 1
      else if (step.kind === 'zero-run') revealed = (step.symbol ?? 0) + (step.runLength ?? 0)
      // 'accuracy' doesn't reveal symbols yet.
    } else if (seenTableFor && step.type !== 'zstd:fse-count') {
      // Any later step for this table's block means the walk is done.
      revealed = 'all'
    }
  }
  // Predefined/RLE/repeat tables have no description walk in the stream.
  if (mode !== 2 && revealed === 0 && seenTableFor) revealed = 'all'
  return revealed
}

/** Live states to highlight per table for the current step. */
const activeStatesFor = computed<Record<'LL' | 'OF' | 'ML', number[]>>(() => {
  const step = currentStepInBlock.value
  if (!step) return { LL: [], OF: [], ML: [] }
  if (step.type === 'zstd:fse-init') {
    return { LL: [step.stateLL], OF: [step.stateOF], ML: [step.stateML] }
  }
  if (step.type === 'zstd:sequence') {
    return { LL: [step.stateLL], OF: [step.stateOF], ML: [step.stateML] }
  }
  return { LL: [], OF: [], ML: [] }
})

/** Symbols that produced the current sequence's codes (soft highlight). */
const activeSymbolsFor = computed<Record<'LL' | 'OF' | 'ML', number[]>>(() => {
  const step = currentStepInBlock.value
  if (step?.type !== 'zstd:sequence') return { LL: [], OF: [], ML: [] }
  return { LL: [step.llCode], OF: [step.ofCode], ML: [step.mlCode] }
})

/**
 * State-transition strip for the current sequence: state → read nbBits →
 * baseline + bits = next state, per table.
 */
const transitions = computed<
  | {
      which: 'LL' | 'OF' | 'ML'
      table: FseTableInfo
      state: number
      entry: { symbol: number; nbBits: number; baseline: number }
      nextState?: number
      extraBits?: number
    }[]
  | null
>(() => {
  const step = currentStepInBlock.value
  if (step?.type !== 'zstd:sequence') return null
  const result = []
  for (const view of fseViews.value) {
    if (!view.table) continue
    const state =
      view.which === 'LL' ? step.stateLL : view.which === 'OF' ? step.stateOF : step.stateML
    const nextState =
      view.which === 'LL'
        ? step.nextStateLL
        : view.which === 'OF'
          ? step.nextStateOF
          : step.nextStateML
    const entry = view.table.states[state]
    if (!entry) continue
    result.push({ which: view.which, table: view.table, state, entry, nextState })
  }
  return result
})

// ---------------------------------------------------------------------------
// Huffman table + tree for literals
// ---------------------------------------------------------------------------

const huffmanSort = ref<'weight' | 'symbol'>('weight')

const huffmanEntries = computed(() => {
  const info = props.block.tables.huffman
  if (!info) return []
  const entries = info.entries.map((e) => ({ ...e }))
  if (huffmanSort.value === 'symbol') {
    entries.sort((a, b) => a.symbol - b.symbol)
  }
  return entries
})

/** The current literal's code (for tree + table highlighting). */
const currentLiteral = computed(() => {
  const step = currentStepInBlock.value
  if (step?.type !== 'zstd:literal') return null
  return step
})

const huffmanTreeTable = computed(() => {
  const info = props.block.tables.huffman
  if (!info) return null
  return {
    entries: info.entries.map((e) => ({
      symbol: e.symbol,
      codeBinary: e.codeBinary,
      codeLength: e.codeLength,
    })),
    symbolCount: info.symbolCount,
    complete: true,
    empty: false,
    alphabet: 'zstd literals',
  }
})

const literalCount = computed(() => {
  const steps = fileStore.timelineSteps
  let count = 0
  for (let i = props.block.stepStart; i < props.block.stepEnd; i++) {
    if (steps[i]?.type === 'zstd:literal') count++
  }
  return count
})

/** The current weight step (row light-up + weight-FSE grid), if any. */
const currentWeightStep = computed(() => {
  const step = currentStepInBlock.value
  if (step?.type === 'zstd:huffman-weight') return step
  return null
})

/**
 * The weights-decode walk: is the timeline currently inside the Huffman
 * tree description (header byte, weights table description, two-state
 * init, or the weight stream itself)?
 */
const inWeightsWalk = computed(() => {
  const step = currentStepInBlock.value
  if (!step) return false
  if (step.type === 'zstd:huffman-weight' || step.type === 'zstd:huffman-weight-raw') return true
  if (step.type === 'zstd:weights-init') return true
  if (step.type === 'zstd:fse-count' && step.which === 'HUF') return true
  if (step.type === 'zstd:huffman-header') return true
  return false
})

/**
 * How many weight-table symbols' probabilities have been read at the
 * current timeline position ('all' once the description walk is past).
 */
const revealedWeights = computed<number | 'all'>(() => {
  const steps = fileStore.timelineSteps
  const current = timeline.current
  let revealed: number | 'all' = 0
  let sawCount = false
  for (let i = props.block.stepStart; i < props.block.stepEnd && i <= current; i++) {
    const step = steps[i]
    if (!step) continue
    if (step.type === 'zstd:fse-count' && step.which === 'HUF') {
      sawCount = true
      if (step.kind === 'count') revealed = (step.symbol ?? 0) + 1
      else if (step.kind === 'zero-run') revealed = (step.symbol ?? 0) + (step.runLength ?? 0)
    } else if (sawCount) {
      // The walk is over (init/weight/… steps follow).
      return 'all'
    }
  }
  // No description walk in the stream (raw/reused) → fully known.
  return sawCount ? revealed : 'all'
})

/**
 * The two interleaved weight streams' states: the live one (whose weight
 * is being decoded) highlighted, the sibling parked at its last state.
 */
const weightStreamStates = computed<{ live: 1 | 2 | null; states: Record<1 | 2, number[]>; parked: Record<1 | 2, number[]> }>(() => {
  const live = currentWeightStep.value?.stateIndex ?? null
  const steps = fileStore.timelineSteps
  const current = timeline.current
  const states: Record<1 | 2, number[]> = { 1: [], 2: [] }
  const parked: Record<1 | 2, number[]> = { 1: [], 2: [] }
  // Walk back for each stream's most recent state: the live stream's
  // pre-state, the sibling's parked (post-)state.
  for (let i = current; i >= props.block.stepStart; i--) {
    const step = steps[i]
    if (!step) continue
    if (step.type === 'zstd:weights-init') {
      if (!states[1].length) states[1] = [step.state1]
      if (!states[2].length) states[2] = [step.state2]
      break
    }
    if (step.type !== 'zstd:huffman-weight') continue
    const stream = step.stateIndex
    if (live === stream && !states[stream].length) {
      states[stream] = [step.state]
    } else if (live !== stream && !parked[stream].length) {
      parked[stream] = [step.nextState]
    }
    if (states[1].length + parked[1].length > 0 && states[2].length + parked[2].length > 0) break
  }
  // On the init step itself: both streams show their initial state.
  if (live === null && currentStepInBlock.value?.type === 'zstd:weights-init') {
    const init = currentStepInBlock.value
    if (init.type === 'zstd:weights-init') {
      states[1] = [init.state1]
      states[2] = [init.state2]
    }
  }
  return { live, states, parked }
})

/**
 * The tree description's region layout: header byte | table description |
 * reverse bitstream — what the header byte's region size covers.
 */
const weightsRegion = computed<{ headerAt: number; desc: [number, number]; stream: [number, number]; total: number } | null>(() => {
  const steps = fileStore.timelineSteps
  let headerAt = -1
  let descStart = -1
  let descEnd = -1
  let streamStart = -1
  let streamEnd = -1
  for (let i = props.block.stepStart; i < props.block.stepEnd; i++) {
    const step = steps[i]
    if (!step) continue
    if (step.type === 'zstd:huffman-header' && headerAt < 0) {
      headerAt = step.bitStart / 8
    } else if (step.type === 'zstd:fse-count' && step.which === 'HUF') {
      if (descStart < 0) descStart = step.bitStart / 8
      descEnd = step.bitEnd / 8
    } else if (step.type === 'zstd:weights-init' || step.type === 'zstd:huffman-weight') {
      if (streamStart < 0) streamStart = step.bitStart / 8
      streamEnd = step.bitEnd / 8
    }
  }
  if (headerAt < 0 || descStart < 0 || streamStart < 0) return null
  return {
    headerAt,
    desc: [descStart, descEnd],
    stream: [streamStart, streamEnd],
    total: streamEnd - headerAt,
  }
})

// Literal meanings use the shared literalMeaning token (format.ts).

/** The weight-compression FSE table (shown while decoding weights). */
const weightsFseTable = computed<FseTableInfo | null>(() => {
  const info = props.block.tables.huffmanWeightsFse
  return info ?? null
})

const frame = computed(() => model.value?.frames[props.block.frameIndex] ?? null)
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
      <!-- ======== literals ======== -->
      <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <h4 class="mb-2 text-xs font-semibold uppercase tracking-wider text-slate-500">
          literals section
        </h4>
        <dl class="grid grid-cols-2 gap-x-8 gap-y-1 font-mono text-xs sm:grid-cols-4">
          <div>
            <dt class="text-slate-500">type</dt>
            <dd class="text-slate-300">{{ literalsTypeName(block.tables.literalsType) }}</dd>
          </div>
          <div>
            <dt class="text-slate-500">literal steps</dt>
            <dd class="text-slate-300">
              {{ literalCount > 0 ? literalCount.toLocaleString() : '—' }}
            </dd>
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
        <p
          v-if="literalCount > 0"
          class="mt-2 text-[11px] leading-relaxed text-slate-500"
        >
          Each Huffman-decoded literal is one timeline step — step through the "tokens" to watch
          codes being read one symbol at a time.
        </p>
      </section>

      <!-- ======== Huffman table + tree ======== -->
      <section v-if="block.tables.huffman" class="space-y-2">
        <h4 class="text-xs font-semibold uppercase tracking-wider text-slate-500">
          Huffman table (literals) — weights → canonical codes
        </h4>
        <div class="flex items-center gap-2 text-[11px] text-slate-500">
          <span>sort:</span>
          <button
            type="button"
            class="rounded px-1.5 py-0.5"
            :class="huffmanSort === 'weight' ? 'bg-sky-600 text-white' : 'bg-slate-800 text-slate-300'"
            data-testid="huffman-sort-weight"
            @click="huffmanSort = 'weight'"
          >
            by weight (canonical)
          </button>
          <button
            type="button"
            class="rounded px-1.5 py-0.5"
            :class="huffmanSort === 'symbol' ? 'bg-sky-600 text-white' : 'bg-slate-800 text-slate-300'"
            data-testid="huffman-sort-symbol"
            @click="huffmanSort = 'symbol'"
          >
            by symbol
          </button>
          <span v-if="currentLiteral" class="text-sky-300">
            current: code "{{ currentLiteral.codeBinary }}" (stream {{ currentLiteral.streamIndex + 1 }})
          </span>
        </div>
        <p class="text-[11px] leading-relaxed text-slate-600">
          Note: zstd assigns canonical codes from the <span class="text-slate-400">top</span> of
          the code space — the shortest (heaviest) codes start with 1 ('111', '1001', …) and the
          longest start with 0s, the mirror image of DEFLATE's assignment. Within each length the
          codes ascend down the table, and the tree reads 0 = left, 1 = right.
        </p>
        <div class="max-h-72 overflow-y-auto rounded-lg border border-slate-800">
          <table class="w-full font-mono text-xs">
            <thead class="sticky top-0 bg-slate-900 text-slate-500">
              <tr>
                <th class="px-3 py-1.5 text-left font-semibold">symbol</th>
                <th class="px-3 py-1.5 text-left font-semibold">weight</th>
                <th class="px-3 py-1.5 text-left font-semibold">code (MSB first)</th>
                <th class="px-3 py-1.5 text-left font-semibold">len</th>
                <th class="px-3 py-1.5 text-left font-semibold">meaning</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="entry in huffmanEntries"
                :key="entry.symbol"
                :data-testid="`zstd-huffman-row-${entry.symbol}`"
                class="border-t border-slate-800/60"
                :class="[
                  currentLiteral?.symbol === entry.symbol
                    ? 'bg-sky-900/60'
                    : currentWeightStep?.weightIndex === entry.symbol
                      ? 'bg-violet-900/60'
                      : 'hover:bg-slate-900',
                ]"
              >
                <td class="px-3 py-1 text-slate-300">{{ entry.symbol }}</td>
                <td class="px-3 py-1 text-slate-500">{{ entry.weight }}</td>
                <td class="px-3 py-1 font-bold tracking-widest text-sky-300">{{ entry.codeBinary }}</td>
                <td class="px-3 py-1 text-slate-500">{{ entry.codeLength }}</td>
                <td class="px-3 py-1 text-slate-400">literal {{ literalMeaning(entry.symbol) }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p
          v-if="currentWeightStep"
          class="text-[11px] text-violet-300"
          data-testid="weight-decode-hint"
        >
          Decoding weight for symbol {{ currentWeightStep.weightIndex }} (row highlighted above) —
          the finished table is shown; the stream is still assembling it.
        </p>
        <HuffmanTree
          v-if="huffmanTreeTable"
          :table="huffmanTreeTable"
          :highlight-code="currentLiteral?.codeBinary"
        />

        <!-- Weight-compression FSE tables: TWO interleaved state streams
             (state1 → weights #0, #2, #4…; state2 → #1, #3, #5…) over the
             SAME table, shown stacked. The live stream's state is bright,
             the sibling's parked state is dim-ringed. -->
        <div
          v-if="inWeightsWalk && weightsFseTable"
          class="rounded-xl border border-violet-900/50 bg-violet-950/20 p-4"
          data-testid="weight-fse-grid"
        >
          <header class="mb-2 flex flex-wrap items-center gap-2">
            <h5 class="font-mono text-xs font-bold text-violet-200">
              weight-compression FSE table — two interleaved state streams
            </h5>
            <span class="text-[11px] text-slate-500">
              accuracy log {{ weightsFseTable.accuracyLog }} ·
              {{ weightsFseTable.states.length }} states
            </span>
            <span v-if="currentWeightStep" class="text-[11px] text-violet-300">
              state{{ currentWeightStep.stateIndex }} = {{ currentWeightStep.state }} → weight
              {{ currentWeightStep.symbol }} → state {{ currentWeightStep.nextState }}
            </span>
          </header>

          <!-- The region layout: what the header byte's size covers. -->
          <div
            v-if="weightsRegion"
            class="mb-3 flex h-6 overflow-hidden rounded border border-violet-900/50 text-[9px] font-mono leading-6"
            data-testid="weights-region-strip"
          >
            <div
              class="shrink-0 bg-slate-600 text-center text-slate-100"
              :style="{ width: '28px' }"
              :title="`the header byte at 0x${weightsRegion.headerAt.toString(16)} — its value is the byte size of everything to its right`"
            >
              hdr
            </div>
            <div
              class="bg-teal-800/70 text-center text-teal-100"
              :style="{ flexGrow: Math.max(weightsRegion.desc[1] - weightsRegion.desc[0], 1) }"
              :title="`table description, read forward: bytes ${weightsRegion.desc[0]}–${weightsRegion.desc[1]} (${weightsRegion.desc[1] - weightsRegion.desc[0]} bytes — accuracy log + normalized counts)`"
            >
              table {{ weightsRegion.desc[1] - weightsRegion.desc[0] }}B
            </div>
            <div
              class="bg-violet-800/70 text-center text-violet-100"
              :style="{ flexGrow: Math.max(weightsRegion.stream[1] - weightsRegion.stream[0], 1) }"
              :title="`weights bitstream, read BACKWARD from its end: bytes ${weightsRegion.stream[0]}–${weightsRegion.stream[1]} (${weightsRegion.stream[1] - weightsRegion.stream[0]} bytes)`"
            >
              bitstream {{ weightsRegion.stream[1] - weightsRegion.stream[0] }}B
            </div>
          </div>

          <div class="grid gap-2 lg:grid-cols-1">
            <div v-for="stream of [1, 2] as const" :key="stream" :data-testid="`weight-stream-${stream}`">
              <p class="mb-1 text-[11px] font-semibold" :class="weightStreamStates.live === stream ? 'text-violet-200' : 'text-slate-500'">
                state{{ stream }} stream — weights #{{ stream === 1 ? '0, 2, 4…' : '1, 3, 5…' }}
                <span v-if="weightStreamStates.live === stream" class="text-amber-300"> ◀ decoding now</span>
                <span v-else-if="weightStreamStates.parked[stream].length" class="text-slate-600">
                  parked at state {{ weightStreamStates.parked[stream][0] }}
                </span>
              </p>
              <FseStateGrid
                :table="weightsFseTable"
                :revealed-symbols="revealedWeights"
                :active-states="weightStreamStates.live === stream ? weightStreamStates.states[stream] : []"
                :parked-states="weightStreamStates.live === stream ? [] : weightStreamStates.parked[stream]"
              />
            </div>
          </div>
          <p class="mt-2 text-[11px] text-slate-500">
            The two states take turns over the SAME table (read backward from the bitstream's
            end): state1 decodes weights for symbols 0, 2, 4…; state2 for symbols 1, 3, 5…
            The bright cell is the live state; the amber-ringed one is where the sibling is
            parked.
          </p>
        </div>
      </section>

      <!-- ======== FSE tables ======== -->
      <section class="space-y-4">
        <h4 class="text-xs font-semibold uppercase tracking-wider text-slate-500">
          FSE tables (sequences) — state machines from normalized counts
        </h4>
        <p class="text-[11px] leading-relaxed text-slate-500">
          Each symbol type (literal length, offset, match length) is decoded by its own Finite
          State Entropy table: every state maps to a symbol, a baseline and a bit count; the next
          state is baseline + readBits(nbBits). The grid starts empty and fills in as the
          normalized counts are read from the bitstream — step through the "Huffman tables"
          steps. The highlighted cell is the live state for the current timeline step.
        </p>

        <div
          v-for="view in fseViews"
          :key="view.which"
          class="rounded-xl border border-slate-800 bg-slate-900/40 p-4"
          :data-testid="`fse-grid-${view.which}`"
        >
          <header class="mb-2 flex flex-wrap items-center gap-2">
            <h5 class="font-mono text-xs font-bold text-slate-300">{{ view.which }}</h5>
            <span
              class="rounded border px-1.5 py-0.5 text-[10px] font-semibold"
              :class="
                view.mode === 0
                  ? 'bg-slate-800 text-slate-300 border-slate-700'
                  : view.mode === 1
                    ? 'bg-amber-950 text-amber-300 border-amber-800'
                    : view.mode === 2
                      ? 'bg-violet-950 text-violet-300 border-violet-800'
                      : 'bg-teal-950 text-teal-300 border-teal-800'
              "
            >
              {{ view.modeName }}
            </span>
            <span v-if="view.table" class="text-[11px] text-slate-500">
              accuracy log {{ view.table.accuracyLog }} ·
              {{ view.table.states.length }} states ·
              {{ view.table.maxSymbol + 1 }} symbols
            </span>
            <span v-if="view.rleSymbol !== undefined" class="font-mono text-[11px] text-amber-300">
              symbol {{ view.rleSymbol }} for every sequence
            </span>
          </header>

          <FseStateGrid
            v-if="view.table"
            :table="view.table"
            :revealed-symbols="view.revealed"
            :active-states="activeStatesFor[view.which] ?? []"
            :active-symbols="activeSymbolsFor[view.which] ?? []"
          />
          <p
            v-if="view.mode === 2 && view.revealed !== 'all'"
            class="mt-2 text-[11px] text-slate-500"
          >
            Revealed {{ view.revealed }} symbols — keep
            stepping through the table description to fill the grid.
          </p>
        </div>

        <!-- Transition strip for the current sequence -->
        <div
          v-if="transitions && transitions.length"
          class="rounded-xl border border-sky-900/50 bg-sky-950/20 p-4"
          data-testid="fse-transitions"
        >
          <h5 class="mb-2 text-xs font-semibold text-sky-200">
            State transitions for the current sequence
          </h5>
          <div class="flex flex-wrap gap-6 font-mono text-xs">
            <div v-for="t in transitions" :key="t.which" class="flex items-center gap-1">
              <span class="text-slate-400">{{ t.which }}:</span>
              <span class="rounded bg-sky-900 px-1.5 py-0.5 text-sky-200">state {{ t.state }}</span>
              <span class="text-slate-500">→</span>
              <span class="text-slate-300">symbol {{ t.entry.symbol }}</span>
              <span class="text-slate-500">→</span>
              <span class="text-slate-400">read {{ t.entry.nbBits }} bits</span>
              <template v-if="t.nextState !== undefined">
                <span class="text-slate-500">→</span>
                <span class="rounded bg-slate-800 px-1.5 py-0.5 text-slate-200">state {{ t.nextState }}</span>
                <span class="text-slate-500">
                  (= {{ t.entry.baseline }} + {{ t.nextState - t.entry.baseline }})
                </span>
              </template>
              <template v-else>
                <span class="text-slate-600">(last sequence — no update)</span>
              </template>
            </div>
          </div>
        </div>
      </section>
    </template>
  </div>
</template>
