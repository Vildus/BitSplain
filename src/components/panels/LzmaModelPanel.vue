<script setup lang="ts">
import { computed, ref } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import type { DecodeStep } from '@/lib/steps'

const fileStore = useFileStore()
const timeline = useTimelineStore()

/**
 * The LZMA model is adaptive state — to show it at any timeline position we
 * replay every probability update from the step log up to `current`.
 * Steps carry variable + index + probAfter, so the replay is exact.
 */
interface ModelSnapshot {
  lc: number
  lp: number
  pb: number
  state: number
  reps: [number, number, number, number]
  position: number
  lastLitState: number
  isMatch: Uint16Array
  isRep: Uint16Array
  isRepG0: Uint16Array
  isRepG1: Uint16Array
  isRepG2: Uint16Array
  isRep0Long: Uint16Array
  literal: Uint16Array
  posSlot: Uint16Array
  specPos: Uint16Array
  align: Uint16Array
  len: ProbSet
  repLen: ProbSet
}

interface ProbSet {
  choice: Uint16Array
  choice2: Uint16Array
  low: Uint16Array
  mid: Uint16Array
  high: Uint16Array
}

const PROB_SET = (): ProbSet => ({
  choice: new Uint16Array(1).fill(1024),
  choice2: new Uint16Array(1).fill(1024),
  low: new Uint16Array(16 * 8).fill(1024),
  mid: new Uint16Array(16 * 8).fill(1024),
  high: new Uint16Array(256).fill(1024),
})

function literalTransition(state: number): number {
  return state < 4 ? 0 : state < 10 ? state - 3 : state - 6
}

function buildSnapshot(steps: DecodeStep[], upto: number): ModelSnapshot {
  const snap: ModelSnapshot = {
    lc: 3,
    lp: 0,
    pb: 2,
    state: 0,
    reps: [0, 1, 2, 3],
    position: 0,
    lastLitState: 0,
    isMatch: new Uint16Array(12 * 16).fill(1024),
    isRep: new Uint16Array(12).fill(1024),
    isRepG0: new Uint16Array(12).fill(1024),
    isRepG1: new Uint16Array(12).fill(1024),
    isRepG2: new Uint16Array(12).fill(1024),
    isRep0Long: new Uint16Array(12 * 16).fill(1024),
    literal: new Uint16Array(0x300 << 3).fill(1024),
    posSlot: new Uint16Array(4 * 64).fill(1024),
    specPos: new Uint16Array(115).fill(1024),
    align: new Uint16Array(16).fill(1024),
    len: PROB_SET(),
    repLen: PROB_SET(),
  }

  const arrays: Record<string, Uint16Array | ProbSet> = {
    isMatch: snap.isMatch,
    isRep: snap.isRep,
    isRepG0: snap.isRepG0,
    isRepG1: snap.isRepG1,
    isRepG2: snap.isRepG2,
    isRep0Long: snap.isRep0Long,
    literal: snap.literal,
    posSlot: snap.posSlot,
    specPos: snap.specPos,
    align: snap.align,
    len: snap.len,
    repLen: snap.repLen,
  }

  const resetProbs = () => {
    for (const value of Object.values(arrays)) {
      if (value instanceof Uint16Array) value.fill(1024)
      else for (const a of Object.values(value)) a.fill(1024)
    }
  }

  /** Apply one range-coder record's probability adaptation. */
  const applyRecord = (record: { variable: string; index: number; probAfter: number }): void => {
    const target = arrays[record.variable]
    if (target instanceof Uint16Array) {
      if (record.index < target.length) target[record.index] = record.probAfter
      return
    }
    // Length-coder variables (lenLow / lenMid / lenHigh / lenChoice /
    // repLen…) have no direct arrays entry — the set/kind in the NAME
    // maps into the ProbSet. (Dead since the panel's birth, twice: the
    // lookup used the full variable name against arrays['len']-style
    // keys, and the kind extraction matched a capital-L "Len" the
    // decoder never emits — 'lenMid' — so every length record fell
    // through to the high tree. The length grids sat at 1024 forever.)
    if (record.variable.startsWith('len') || record.variable.startsWith('repLen')) {
      const set = record.variable.startsWith('repLen') ? snap.repLen : snap.len
      const kind = record.variable.replace(/^repLen/, '').replace(/^len/, '')
      const arr =
        kind === 'Choice' ? set.choice : kind === 'Choice2' ? set.choice2 : kind === 'Low' ? set.low : kind === 'Mid' ? set.mid : set.high
      if (record.index < arr.length) arr[record.index] = record.probAfter
    }
  }

  for (let i = 0; i <= upto && i < steps.length; i++) {
    const step = steps[i]!
    switch (step.type) {
      case 'lzma:header-field':
        if (step.field === 'properties' && typeof step.value === 'number') {
          const props = decodeProps(step.value)
          snap.lc = props.lc
          snap.lp = props.lp
          snap.pb = props.pb
          snap.literal = new Uint16Array(0x300 << (props.lc + props.lp)).fill(1024)
          arrays.literal = snap.literal
        }
        break
      case 'lzma2:props':
        snap.lc = step.lc
        snap.lp = step.lp
        snap.pb = step.pb
        snap.literal = new Uint16Array(0x300 << (step.lc + step.lp)).fill(1024)
        arrays.literal = snap.literal
        break
      case '7z:coder-props':
        snap.lc = step.lc
        snap.lp = step.lp
        snap.pb = step.pb
        snap.literal = new Uint16Array(0x300 << (step.lc + step.lp)).fill(1024)
        arrays.literal = snap.literal
        break
      case 'lzma2:chunk-header':
        if (step.resetLevel >= 1) {
          snap.state = 0
          snap.reps = [0, 1, 2, 3]
          resetProbs()
        }
        if (step.resetLevel === 3 || (step.kind === 'uncompressed' && step.control === 1)) {
          snap.position = 0
        }
        break
      case 'lzma2:uncompressed-chunk':
        snap.position += step.length
        break
      case 'lzma:literal':
        // The bit decisions live INSIDE the symbol step (the EC tab
        // walks them); the probability state advances with each.
        for (const record of step.rcBits) applyRecord(record)
        snap.state = literalTransition(snap.state)
        snap.position++
        snap.lastLitState = step.litState
        break
      case 'lzma:match':
        for (const record of step.rcBits) applyRecord(record)
        snap.state = step.stateAfter
        snap.reps = [...step.repsAfter]
        snap.position += step.length
        break
      case 'lzma:eos':
        for (const record of step.rcBits) applyRecord(record)
        break
    }
  }
  return snap
}

function decodeProps(props: number): { lc: number; lp: number; pb: number } {
  const lc = props % 9
  const rest = (props - lc) / 9
  const lp = rest % 5
  const pb = (rest - lp) / 5
  return { lc, lp, pb }
}

const snapshot = computed(() => buildSnapshot(timeline.steps, timeline.current))

/** The current (or most recent) symbol step — whose cells we outline. */
const currentSymbol = computed(() => {
  const steps = timeline.steps
  const idx = Math.min(timeline.current, steps.length - 1)
  for (let i = idx; i >= 0; i--) {
    const step = steps[i]!
    if (step.type === 'lzma:literal' || step.type === 'lzma:match' || step.type === 'lzma:eos') {
      return step
    }
  }
  return null
})

/** The cells the current symbol's decisions touched: variable → a set
 *  of indices (one symbol touches many cells — its fingerprint
 *  across the model, outlined everywhere it appears). */
const touched = computed(() => {
  const map = new Map<string, Set<number>>()
  const step = currentSymbol.value
  if (!step) return map
  for (const record of step.rcBits) {
    const set = map.get(record.variable) ?? new Set<number>()
    set.add(record.index)
    map.set(record.variable, set)
  }
  return map
})

const touchedCount = computed(() => {
  let n = 0
  for (const set of touched.value.values()) n += set.size
  return n
})

const isTouched = (variable: string, index: number): boolean =>
  touched.value.get(variable)?.has(index) ?? false

// --- the literal context switcher (the webp view-chips pattern:
//     auto follows the decode, manual selection browses) ---
const litAuto = ref(true)
const litManual = ref(0)
/** The literal context shown: auto = the decode's last one. */
const litStateShown = computed(() => (litAuto.value ? snapshot.value.lastLitState : litManual.value))
const litStateCount = computed(() => 1 << (snapshot.value.lc + snapshot.value.lp))

// --- the length-coder posState switcher (low/mid trees are
//     per-posState; previously not shown at all) ---
const posAuto = ref(true)
const posManual = ref(0)
/** The current symbol's posState (position & pb mask). */
const currentPosState = computed(() => {
  const snap = snapshot.value
  return snap.position & ((1 << snap.pb) - 1)
})
const posStateShown = computed(() => (posAuto.value ? currentPosState.value : posManual.value))
const posStateCount = computed(() => 1 << snapshot.value.pb)

/** Cell color for a probability: red (bit 1 likely) ↔ blue (bit 0 likely). */
function probColor(p: number): string {
  const stops: [number, number, number][] = [
    [239, 68, 68], // #ef4444 at p = 0
    [51, 65, 85], // #334155 at p = 1024 (neutral)
    [59, 130, 246], // #3b82f6 at p = 2048
  ]
  // p is P(bit 0) in [0, 2048]: t spans two halves — red→gray, gray→blue.
  // (The old Math.min(1, …) clamp pinned t at 1, so the blue half —
  // probabilities above 1/2 — never rendered, only gray.)
  const t = Math.max(0, Math.min(2, p / 1024))
  const [a, b] = t <= 1 ? [stops[0]!, stops[1]!] : [stops[1]!, stops[2]!]
  const local = t <= 1 ? t : t - 1
  const r = Math.round(a[0] + (b[0] - a[0]) * local)
  const g = Math.round(a[1] + (b[1] - a[1]) * local)
  const bl = Math.round(a[2] + (b[2] - a[2]) * local)
  return `rgb(${r}, ${g}, ${bl})`
}

const literalGrid = computed(() => {
  const base = litStateShown.value * 0x300
  return Array.from({ length: 0x300 }, (_, i) => ({
    index: base + i,
    prob: snapshot.value.literal[base + i]!,
  }))
})

const matchGrid = computed(() =>
  Array.from({ length: 12 * 16 }, (_, i) => ({ index: i, prob: snapshot.value.isMatch[i]! })),
)

const rep0LongGrid = computed(() =>
  Array.from({ length: 12 * 16 }, (_, i) => ({ index: i, prob: snapshot.value.isRep0Long[i]! })),
)

const posSlotGrid = computed(() =>
  Array.from({ length: 4 * 64 }, (_, i) => ({ index: i, prob: snapshot.value.posSlot[i]! })),
)

const specPosCells = computed(() =>
  Array.from({ length: 115 }, (_, i) => ({ index: i, prob: snapshot.value.specPos[i]! })),
)

const alignCells = computed(() =>
  Array.from({ length: 16 }, (_, i) => ({ index: i, prob: snapshot.value.align[i]! })),
)

const highCells = computed(() =>
  Array.from({ length: 256 }, (_, i) => ({ index: i, prob: snapshot.value.len.high[i]! })),
)

/** The per-posState low/mid trees for the shown posState (both the
 *  match and rep length coders). */
const lenLowMidCells = computed(() => {
  const ps = posStateShown.value
  return {
    lenLow: Array.from({ length: 8 }, (_, i) => ({ index: ps * 8 + i, prob: snapshot.value.len.low[ps * 8 + i]! })),
    lenMid: Array.from({ length: 8 }, (_, i) => ({ index: ps * 8 + i, prob: snapshot.value.len.mid[ps * 8 + i]! })),
    repLenLow: Array.from({ length: 8 }, (_, i) => ({ index: ps * 8 + i, prob: snapshot.value.repLen.low[ps * 8 + i]! })),
    repLenMid: Array.from({ length: 8 }, (_, i) => ({ index: ps * 8 + i, prob: snapshot.value.repLen.mid[ps * 8 + i]! })),
  }
})

const repRow = (name: 'isRep' | 'isRepG0' | 'isRepG1' | 'isRepG2') =>
  Array.from({ length: 12 }, (_, i) => ({
    index: i,
    prob: snapshot.value[name][i]!,
  }))

const props = computed(() => {
  const m = fileStore.scopeModel
  if (m?.kind === 'lzma') return m.header
  return null
})
</script>

<template>
  <div data-testid="model-panel" class="space-y-6 p-4 text-xs">
    <header class="flex flex-wrap items-baseline gap-x-6 gap-y-1">
      <h3 class="text-sm font-bold text-slate-200">
        LZMA model
        <span class="ml-2 text-[11px] font-normal text-slate-500">
          the adaptive probabilities — cells drift toward the bits they see
        </span>
      </h3>
      <span class="font-mono text-[11px] text-slate-400">
        lc {{ snapshot.lc }} · lp {{ snapshot.lp }} · pb {{ snapshot.pb }} · state
        <span class="font-bold text-amber-300">{{ snapshot.state }}</span> · reps
        {{ snapshot.reps.map((r) => r + 1).join(' / ') }}
      </span>
      <span
        v-if="currentSymbol"
        class="ml-auto font-mono text-[11px] text-sky-400"
        data-testid="model-symbol-readout"
      >
        current symbol: {{ currentSymbol.rcBits.length }} decisions,
        {{ touchedCount }} cells touched (outlined below)
      </span>
    </header>

    <!-- is_match: the packet-header decision, 12 states × 16 posStates -->
    <section>
      <h4 class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
        is_match — literal or match? (12 states × 16 pos_states)
      </h4>
      <div class="inline-grid gap-px" style="grid-template-columns: repeat(16, minmax(1.1rem, 1fr)); width: fit-content">
        <template v-for="(cell, i) in matchGrid" :key="cell.index">
          <div
            class="flex h-4 items-center justify-center rounded-[1px] text-[8px] font-bold text-black/60"
            :class="{ 'outline outline-2 outline-sky-300': isTouched('isMatch', cell.index) }"
            :style="{ backgroundColor: probColor(cell.prob) }"
            :title="`is_match[${Math.floor(i / 16)}][${i % 16}] = ${cell.prob}`"
          />
        </template>
      </div>
    </section>

    <!-- rep decisions -->
    <section class="space-y-1">
      <h4 class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
        rep decisions (12 states each)
      </h4>
      <div
        v-for="row in [
          { name: 'is_rep', cells: repRow('isRep') },
          { name: 'is_rep_g0', cells: repRow('isRepG0') },
          { name: 'is_rep_g1', cells: repRow('isRepG1') },
          { name: 'is_rep_g2', cells: repRow('isRepG2') },
        ]"
        :key="row.name"
        class="flex items-center gap-1"
      >
        <span class="w-16 font-mono text-[10px] text-slate-500">{{ row.name }}</span>
        <div
          v-for="cell in row.cells"
          :key="cell.index"
          class="h-4 w-4 rounded-[1px]"
          :class="{ 'outline outline-2 outline-sky-300': isTouched(
            row.name === 'is_rep' ? 'isRep' : row.name === 'is_rep_g0' ? 'isRepG0' : row.name === 'is_rep_g1' ? 'isRepG1' : 'isRepG2',
            cell.index,
          ) }"
          :style="{ backgroundColor: probColor(cell.prob) }"
          :title="`${row.name}[${cell.index}] = ${cell.prob}`"
        />
      </div>
      <!-- is_rep0_long -->
      <div class="flex items-start gap-1 pt-1">
        <span class="w-16 pt-1 font-mono text-[10px] text-slate-500">is_rep0_long</span>
        <div
          class="inline-grid gap-px"
          style="grid-template-columns: repeat(16, minmax(1.1rem, 1fr)); width: fit-content"
        >
          <div
            v-for="(cell, i) in rep0LongGrid"
            :key="cell.index"
            class="h-4 rounded-[1px]"
            :class="{ 'outline outline-2 outline-sky-300': isTouched('isRep0Long', cell.index) }"
            :style="{ backgroundColor: probColor(cell.prob) }"
            :title="`is_rep0_long[${Math.floor(i / 16)}][${i % 16}] = ${cell.prob}`"
          />
        </div>
      </div>
    </section>

    <!-- literal grid: auto-follows the decode's context, or browse
         them manually (the webp view-chips pattern). -->
    <section>
      <h4 class="mb-1 flex flex-wrap items-center gap-2 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
        <span>
          literal probabilities — 0x300 cells per context (litState
          {{ litStateShown }} of {{ litStateCount }})
        </span>
        <span class="flex items-center gap-1 font-normal normal-case" data-testid="model-lit-switcher">
          <button
            type="button"
            class="rounded border border-slate-700 px-1.5 py-0.5 text-[10px] transition-colors"
            :class="litAuto ? 'bg-amber-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
            title="Follow the decode — the last literal's context is shown"
            @click="litAuto = true"
          >
            auto
          </button>
          <select
            v-model.number="litManual"
            class="rounded border border-slate-700 bg-slate-900 px-1 py-0.5 text-[10px] text-slate-300"
            :title="litAuto ? 'manual browsing — picking a context turns auto off' : 'the shown literal context'"
            @change="litAuto = false"
          >
            <option v-for="c of litStateCount" :key="c" :value="c - 1">litState {{ c - 1 }}</option>
          </select>
        </span>
      </h4>
      <div class="inline-grid gap-px" style="grid-template-columns: repeat(48, minmax(0.75rem, 1fr)); width: fit-content">
        <div
          v-for="cell in literalGrid"
          :key="cell.index"
          class="h-3 rounded-[1px]"
          :class="{ 'outline outline-2 outline-sky-300': isTouched('literal', cell.index) }"
          :style="{ backgroundColor: probColor(cell.prob) }"
          :title="`literal[${cell.index}] = ${cell.prob}`"
        />
      </div>
    </section>

    <!-- distance coder -->
    <section class="space-y-1">
      <h4 class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
        distance coder — pos_slot (4 × 64), spec_pos (115), align (16)
      </h4>
      <div class="inline-grid gap-px" style="grid-template-columns: repeat(32, minmax(0.85rem, 1fr)); width: fit-content">
        <div
          v-for="cell in posSlotGrid"
          :key="cell.index"
          class="h-3.5 rounded-[1px]"
          :class="{ 'outline outline-2 outline-sky-300': isTouched('posSlot', cell.index) }"
          :style="{ backgroundColor: probColor(cell.prob) }"
          :title="`pos_slot[${Math.floor(cell.index / 64)}][${cell.index % 64}] = ${cell.prob}`"
        />
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <div class="flex flex-wrap gap-px">
          <div
            v-for="cell in specPosCells"
            :key="cell.index"
            class="h-3 w-3 rounded-[1px]"
            :class="{ 'outline outline-2 outline-sky-300': isTouched('specPos', cell.index) }"
            :style="{ backgroundColor: probColor(cell.prob) }"
            :title="`spec_pos[${cell.index}] = ${cell.prob}`"
          />
        </div>
        <div class="flex gap-px">
          <div
            v-for="cell in alignCells"
            :key="cell.index"
            class="h-3.5 w-3.5 rounded-[1px]"
            :class="{ 'outline outline-2 outline-sky-300': isTouched('align', cell.index) }"
            :style="{ backgroundColor: probColor(cell.prob) }"
            :title="`align[${cell.index}] = ${cell.prob}`"
          />
        </div>
      </div>
    </section>

    <!-- length coder: the shared high tree + the per-posState low/mid
         trees (auto-follows the decode's posState, or browse). -->
    <section class="space-y-2">
      <h4 class="mb-1 flex flex-wrap items-center gap-2 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
        <span>length coder — high tree (256), low/mid trees per posState</span>
        <span class="flex items-center gap-1 font-normal normal-case" data-testid="model-pos-switcher">
          <button
            type="button"
            class="rounded border border-slate-700 px-1.5 py-0.5 text-[10px] transition-colors"
            :class="posAuto ? 'bg-amber-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
            title="Follow the decode — the current position's posState is shown"
            @click="posAuto = true"
          >
            auto
          </button>
          <select
            v-model.number="posManual"
            class="rounded border border-slate-700 bg-slate-900 px-1 py-0.5 text-[10px] text-slate-300"
            :title="posAuto ? 'manual browsing — picking a posState turns auto off' : 'the shown posState'"
            @change="posAuto = false"
          >
            <option v-for="ps of posStateCount" :key="ps" :value="ps - 1">posState {{ ps - 1 }}</option>
          </select>
        </span>
      </h4>
      <div class="inline-grid gap-px" style="grid-template-columns: repeat(32, minmax(0.85rem, 1fr)); width: fit-content">
        <div
          v-for="cell in highCells"
          :key="cell.index"
          class="h-3.5 rounded-[1px]"
          :class="{ 'outline outline-2 outline-sky-300': isTouched('lenHigh', cell.index) }"
          :style="{ backgroundColor: probColor(cell.prob) }"
          :title="`len_high[${cell.index}] = ${cell.prob}`"
        />
      </div>
      <div class="flex flex-wrap items-center gap-4 font-mono text-[10px]">
        <div
          v-for="(cells, label) of { 'len_low': lenLowMidCells.lenLow, 'len_mid': lenLowMidCells.lenMid, 'rep_len_low': lenLowMidCells.repLenLow, 'rep_len_mid': lenLowMidCells.repLenMid }"
          :key="label"
          class="flex items-center gap-1"
        >
          <span class="text-slate-500">{{ label }}</span>
          <div class="flex gap-px">
            <div
              v-for="cell in cells"
              :key="cell.index"
              class="h-3.5 w-3.5 rounded-[1px]"
              :class="{
                'outline outline-2 outline-sky-300': isTouched(
                  label === 'len_low' ? 'lenLow' : label === 'len_mid' ? 'lenMid' : label === 'rep_len_low' ? 'repLenLow' : 'repLenMid',
                  cell.index,
                ),
              }"
              :style="{ backgroundColor: probColor(cell.prob) }"
              :title="`${label}[${cell.index}] = ${cell.prob}`"
            />
          </div>
        </div>
      </div>
    </section>

    <p class="text-[10px] leading-relaxed text-slate-600">
      Red cells predict bit 1, blue cells predict bit 0, slate is undecided (1024 ≈ ½). Every
      range-coder decision shifts its cell by ±1/32 toward the observed bit — scrub the timeline
      and watch the model learn. The outlined cells are the CURRENT SYMBOL's decisions — its
      fingerprint across the model (walk them bit by bit on the EC tab).
      <template v-if="props">
        This .lzma stream: lc {{ props.lc }}, lp {{ props.lp }}, pb {{ props.pb }},
        {{ props.uncompressedSize === null ? 'end-marker terminated' : 'size-terminated' }}.
      </template>
    </p>
  </div>
</template>
