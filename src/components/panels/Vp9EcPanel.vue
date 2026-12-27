<script setup lang="ts">
/** VP9 entropy view: the semantic values of the current header /
 *  partition / block / token step over that value's exact boolean
 *  decisions — the VP8/AVC two-subtimeline treatment. Header/partition/
 *  block steps carry their bools; token bools are re-derived on demand
 *  by replaying the frame with recording enabled for just that block
 *  (the hot path stores none). Both subtimelines, the selected-value
 *  anatomy and the bit decoder keep fixed slots. */
import { computed, ref, watch } from 'vue'

import SubstepScrubber from '@/components/SubstepScrubber.vue'
import { BLOCK_NAMES, REF_FRAME_NAMES, TX_SIZE_NAMES, TX_TYPE_NAMES } from '@/lib/vp9/constants'
import { stepDescription } from '@/lib/step-description'
import type { DecodeStep, Vp9BoolRecord, Vp9ValueRow, Vp9TokenStep } from '@/lib/steps'
import { deriveVp9TokenBools } from '@/lib/vp9/ec-replay'
import { resolveVp9PanelFrame } from '@/lib/vp9/model'
import { VP9_SCAN_ORDERS } from '@/lib/vp9/tables'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const resolved = computed(() => {
  const sample = fileStore.activeVp9SampleModel
  return sample ? resolveVp9PanelFrame(sample, timeline.current, fileStore.vp9MemberPin) : null
})
const model = computed(() => resolved.value?.model ?? null)
const cursor = computed(() => resolved.value?.cursor ?? timeline.current)

const currentStep = computed<DecodeStep | null>(() => timeline.steps[cursor.value] ?? null)

const ecStep = computed<DecodeStep | null>(() => {
  const steps = timeline.steps
  const idx = Math.min(cursor.value, steps.length - 1)
  for (let i = idx; i >= 0; i--) {
    const step = steps[i]!
    if (
      step.type === 'vp9:field' ||
      step.type === 'vp9:partition' ||
      step.type === 'vp9:block' ||
      step.type === 'vp9:token'
    ) {
      return step
    }
    if (step.type === 'vp9:uncompressed') break
  }
  return null
})

/** The token steps of the current token's block (contiguous). */
const tokenSteps = computed<Vp9TokenStep[]>(() => {
  const m = model.value
  const step = ecStep.value
  if (!m || !step || step.type !== 'vp9:token') return []
  const block = m.blocks[step.blockIndex]
  if (!block) return []
  const next = m.blocks[block.blockIndex + 1]
  const end = Math.min(next ? next.tokenStepIndex : m.stepEnd, m.stepEnd)
  const out: Vp9TokenStep[] = []
  for (let i = block.tokenStepIndex; i < end && i < m.steps.length; i++) {
    const s = m.steps[i]!
    if (s.type === 'vp9:token' && s.blockIndex === block.blockIndex) out.push(s)
  }
  return out
})

/** Token bools are re-derived per block, then cached. */
const tokenCache = ref<Map<number, Vp9BoolRecord[][]>>(new Map())
const tokenCacheModel = ref<object | null>(null)
const tokenLoading = ref<number | null>(null)
let tokenToken = 0
watch(
  [model, () => (ecStep.value?.type === 'vp9:token' ? ecStep.value.blockIndex : -1)],
  ([m, blockIndex]) => {
    if (!m || blockIndex < 0) return
    if (tokenCacheModel.value !== m) {
      tokenCacheModel.value = m
      tokenCache.value = new Map()
    }
    if (tokenCache.value.has(blockIndex)) return
    const token = ++tokenToken
    tokenLoading.value = blockIndex
    setTimeout(() => {
      try {
        const derived = deriveVp9TokenBools(m, blockIndex)
        if (token !== tokenToken) return
        const next = new Map(tokenCache.value)
        next.set(blockIndex, derived)
        tokenCache.value = next
      } finally {
        if (token === tokenToken) tokenLoading.value = null
      }
    }, 0)
  },
  { immediate: true },
)

const hasTokenBools = computed(() => {
  const step = ecStep.value
  if (!step || step.type !== 'vp9:token') return true
  return tokenCache.value.has(step.blockIndex)
})

interface TokenRow extends Vp9ValueRow {
  step: Vp9TokenStep
  ordinal: number
}

const tokenValueRows = computed<TokenRow[]>(() =>
  tokenSteps.value.map((s, ordinal) => {
    const value =
      s.kind === 'coeff'
        ? `${s.value} × ${s.dequant ?? 1} = ${s.value * (s.dequant ?? 1)}`
        : s.kind === 'zero'
          ? `${s.value} zero${s.value === 1 ? '' : 'es'}`
          : 'end of block'
    const meaning =
      s.kind === 'coeff'
        ? `plane ${s.plane}, TU ${s.tuIndex}, scan ${s.position}: token times dequant`
        : s.kind === 'zero'
          ? `plane ${s.plane}, TU ${s.tuIndex}, scan ${s.position}–${s.position + s.value - 1} are zero`
          : `plane ${s.plane}, TU ${s.tuIndex}, scan ${s.position}–end is zero`
    return {
      field: `${s.plane === 0 ? 'Y' : s.plane === 1 ? 'U' : 'V'} TU ${s.tuIndex}`,
      value,
      meaning,
      boolStart: ordinal,
      boolEnd: ordinal + 1,
      step: s,
      ordinal,
    } satisfies TokenRow
  }),
)

const valueRows = computed<Vp9ValueRow[]>(() => {
  const step = ecStep.value
  if (!step) return []
  if (step.type === 'vp9:token') return tokenValueRows.value
  if (step.type === 'vp9:field') {
    return [
      {
        field: 'frame header field',
        value: stepDescription(step),
        meaning: 'one bool-coded header field; the decisions below are its complete coding',
        boolStart: 0,
        boolEnd: step.bools.length,
      },
    ]
  }
  if (step.type === 'vp9:partition') {
    if (step.values && step.values.length > 0) return step.values
    return [
      {
        field: 'partition',
        value: stepDescription(step),
        meaning: 'one partition-tree decision',
        boolStart: 0,
        boolEnd: step.bools.length,
      },
    ]
  }
  if (step.type === 'vp9:block') {
    if (step.values && step.values.length > 0) return step.values
    return [
      {
        field: 'block',
        value: stepDescription(step),
        meaning: 'all mode-info decisions for this leaf block',
        boolStart: 0,
        boolEnd: step.bools.length,
      },
    ]
  }
  return []
})

const valueCursor = ref(0)
const selected = ref(0)
function firstCodedValue(): number {
  const at = valueRows.value.findIndex((r) => r.boolEnd > r.boolStart)
  return at >= 0 ? at : 0
}
watch(
  () => ecStep.value,
  (step) => {
    if (step?.type === 'vp9:token') {
      const at = tokenSteps.value.findIndex(
        (s) =>
          s === currentStep.value ||
          (s.blockIndex === step.blockIndex &&
            s.position === step.position &&
            s.plane === step.plane &&
            s.tuIndex === step.tuIndex),
      )
      valueCursor.value = at >= 0 ? at : 0
    } else {
      valueCursor.value = firstCodedValue()
    }
    selected.value = 0
  },
)
watch(valueCursor, () => {
  selected.value = 0
})

const selectedValue = computed<Vp9ValueRow | null>(() => valueRows.value[valueCursor.value] ?? null)
const selectedTokenRow = computed<TokenRow | null>(() => {
  if (ecStep.value?.type !== 'vp9:token') return null
  const row = valueRows.value[valueCursor.value]
  return row && 'step' in row ? (row as TokenRow) : null
})

/** The bool records of one value-table row: token rows index their own
 *  re-derived event array; field/partition/block rows slice the step's
 *  recorded records. */
function rowBools(row: Vp9ValueRow, index: number): Vp9BoolRecord[] {
  const step = ecStep.value
  if (!step) return []
  if (step.type === 'vp9:token') {
    return tokenCache.value.get(step.blockIndex)?.[index] ?? []
  }
  if (step.type !== 'vp9:field' && step.type !== 'vp9:partition' && step.type !== 'vp9:block') return []
  return step.bools.slice(row.boolStart, row.boolEnd)
}

const bools = computed<Vp9BoolRecord[]>(() => {
  const row = selectedValue.value
  if (!row) return []
  return rowBools(row, valueCursor.value)
})

function rowBits(row: Vp9ValueRow, index: number): string {
  const bits = rowBools(row, index)
  return bits.length === 0 ? '—' : bits.map((r) => r.bit).join('')
}
function rowBitsDisplay(row: Vp9ValueRow, index: number): string {
  if (ecStep.value?.type === 'vp9:token' && !hasTokenBools.value) return '…'
  return rowBits(row, index)
}

function goValue(delta: number): void {
  valueCursor.value = Math.min(valueRows.value.length - 1, Math.max(0, valueCursor.value + delta))
}
function go(delta: number): void {
  selected.value = Math.min(bools.value.length - 1, Math.max(0, selected.value + delta))
}
const record = computed<Vp9BoolRecord | null>(() => bools.value[selected.value] ?? null)

const interval = computed(() => {
  const r = record.value
  if (!r) return null
  const range = r.rangeBefore
  const splitPct = (r.split / range) * 100
  const valuePosPct = Math.min(100, Math.max(0, (r.valueBefore / (range * 256)) * 100))
  const chosen = r.bit === 0 ? { from: 0, to: splitPct } : { from: splitPct, to: 100 }
  const rangeAfter0 = r.bit === 0 ? r.split : range - r.split
  const share = (rangeAfter0 / range) * 100
  return { valuePosPct, splitPct, chosen, rangeAfter0, share, renormBytes: r.renormBytes }
})
const renormHex = computed<string | null>(() => {
  const r = record.value
  const bytes = fileStore.bytes
  if (!r || r.renormBytes === 0 || !bytes) return null
  const at = Math.floor(r.bitEnd / 8) - r.renormBytes
  if (at < 0 || at + r.renormBytes > bytes.length) return null
  return [...bytes.subarray(at, at + r.renormBytes)].map((b) => b.toString(16).padStart(2, '0')).join(' ')
})
const bitString = computed(() => bools.value.map((r) => r.bit).join(''))
const strip = computed(() =>
  bools.value.map((b, i) => ({
    i,
    bit: b.bit,
    renorm: b.renormBytes > 0,
    height: Math.max(6, Math.round(((b.rangeBefore - 128) / 127) * 100)),
    selected: i === selected.value,
  })),
)

// ---- Selected-value anatomy: the token's TU grid, or a block card. ----
const tokenAnatomy = computed<{
  side: number
  cells: Map<number, number | null>
  current: Set<number>
} | null>(() => {
  const row = selectedTokenRow.value
  if (!row) return null
  const step = row.step
  const side = 4 << step.txSize
  const scan = VP9_SCAN_ORDERS[step.txSize]?.[step.txType]?.scan ?? []
  const cells = new Map<number, number | null>()
  let current = new Set<number>()
  for (let i = 0; i <= valueCursor.value && i < tokenSteps.value.length; i++) {
    const s = tokenSteps.value[i]!
    if (s.plane !== step.plane || s.tuIndex !== step.tuIndex) continue
    const selectedHere = i === valueCursor.value
    if (s.kind === 'coeff') {
      const raster = scan[s.position]
      if (raster !== undefined) {
        const shift = s.txSize === 3 ? 1 : 0
        cells.set(raster, (s.value * (s.dequant ?? 1)) >> shift)
        if (selectedHere) current = new Set([raster])
      }
    } else if (s.kind === 'zero') {
      for (let k = 0; k < s.value; k++) {
        const raster = scan[s.position + k]
        if (raster === undefined) continue
        cells.set(raster, null)
        if (selectedHere) current.add(raster)
      }
    } else {
      for (let k = s.position; k < scan.length; k++) {
        const raster = scan[k]
        if (raster === undefined) continue
        cells.set(raster, null)
        if (selectedHere && k < s.position + 8) current.add(raster)
      }
    }
  }
  return { side, cells, current }
})

const blockAnatomy = computed<{ label: string; value: string }[]>(() => {
  const step = ecStep.value
  if (!step) return []
  if (step.type === 'vp9:partition') {
    return [
      { label: 'superblock node', value: `(${step.miRow}, ${step.miCol})` },
      { label: 'block size', value: BLOCK_NAMES[step.bsize] ?? `${step.bsize}` },
      { label: 'decision', value: stepDescription(step) },
      { label: 'context', value: `${step.context}` },
    ]
  }
  if (step.type === 'vp9:block') {
    return [
      { label: 'block', value: `(${step.miRow}, ${step.miCol}) · ${BLOCK_NAMES[step.bsize] ?? step.bsize}` },
      { label: 'segment', value: `${step.segmentId}` },
      { label: 'mode', value: step.isInter ? `inter ${REF_FRAME_NAMES[step.refFrame] ?? step.refFrame}` : `intra ${step.mode}` },
      { label: 'transform', value: `${TX_SIZE_NAMES[step.txSize] ?? step.txSize} / ${TX_TYPE_NAMES[step.txType] ?? step.txType}` },
      { label: 'skip', value: step.skip ? 'yes (no coefficients)' : 'no' },
    ]
  }
  if (step.type === 'vp9:field') {
    return [{ label: 'header field', value: stepDescription(step) }]
  }
  return []
})
</script>

<template>
  <div data-testid="vp9-ec-panel" class="flex h-full flex-col gap-3 overflow-y-auto p-4">
    <template v-if="model && ecStep">
      <header class="h-[76px] shrink-0 overflow-y-auto">
        <h3 class="text-sm font-bold text-slate-200">The bool decoder, value by value</h3>
        <p class="mt-1 font-mono text-[11px] text-slate-400">
          {{ stepDescription(ecStep) }}
        </p>
        <p class="mt-0.5 text-[11px] text-slate-500">
          {{ valueRows.length }} value{{ valueRows.length === 1 ? '' : 's' }} on this
          {{ ecStep.type === 'vp9:token' ? 'block' : 'step' }} — pick one above, then walk its
          binary decision{{ bools.length === 1 ? '' : 's' }} below.
          <span class="text-slate-600">
            · {{ ecStep.type === 'vp9:token' ? 'token bools re-derived for this block' : 'bools recorded on the step' }}
          </span>
        </p>
      </header>

      <!-- VALUE SUBTIMELINE: the semantic decisions of this step. -->
      <section
        data-testid="vp9-ec-values"
        class="flex h-64 shrink-0 flex-col rounded-lg border border-slate-800 bg-slate-900/40 p-3"
      >
        <div class="flex shrink-0 items-center gap-2">
          <button
            type="button"
            class="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-300 transition-colors hover:bg-slate-800 disabled:opacity-30"
            data-testid="vp9-ec-prev-value"
            :disabled="valueCursor === 0"
            @click="goValue(-1)"
          >
            ← value
          </button>
          <button
            type="button"
            class="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-300 transition-colors hover:bg-slate-800 disabled:opacity-30"
            data-testid="vp9-ec-next-value"
            :disabled="valueCursor >= valueRows.length - 1"
            @click="goValue(1)"
          >
            value →
          </button>
          <SubstepScrubber
            :count="valueRows.length"
            :current="valueCursor"
            noun="value"
            @select="valueCursor = $event"
          />
        </div>
        <div class="mt-2 min-h-0 flex-1 overflow-auto">
          <table class="w-full min-w-[640px] border-collapse text-left font-mono text-[10px]">
            <thead class="sticky top-0 bg-slate-900 text-slate-500">
              <tr>
                <th class="w-8 px-1 py-1 font-normal">#</th>
                <th class="w-32 px-1 py-1 font-normal">field</th>
                <th class="w-40 px-1 py-1 font-normal">decoded value</th>
                <th class="w-36 px-1 py-1 font-normal">bits</th>
                <th class="px-1 py-1 font-normal">what it means</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="(row, i) in valueRows"
                :key="i"
                :data-testid="`vp9-ec-value-${i}`"
                :data-selected="i === valueCursor ? 'true' : 'false'"
                class="cursor-pointer border-t border-slate-800/70"
                :class="i === valueCursor ? 'bg-sky-950/50 text-sky-100' : 'text-slate-300 hover:bg-slate-800/60'"
                @click="valueCursor = i"
              >
                <td class="px-1 py-1 tabular-nums text-slate-500">{{ i + 1 }}</td>
                <td class="px-1 py-1">{{ row.field }}</td>
                <td class="px-1 py-1 text-slate-100">{{ row.value }}</td>
                <td
                  class="max-w-36 truncate px-1 py-1 text-amber-300/80"
                  :title="rowBits(row, i)"
                >
                  {{ rowBitsDisplay(row, i) }}
                </td>
                <td class="px-1 py-1 font-sans text-[10px] text-slate-400">{{ row.meaning }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <!-- SELECTED VALUE ANATOMY: fixed slot, never remounts into a
           different height (the token TU grid and the block card share it). -->
      <section
        data-testid="vp9-ec-anatomy"
        class="h-44 shrink-0 overflow-hidden rounded-lg border border-slate-800 bg-slate-900/40 p-3"
      >
        <p class="text-[10px] uppercase tracking-wider text-slate-500">selected value</p>
        <div class="mt-1 flex h-[calc(100%-1rem)] gap-3">
          <div class="min-w-0 flex-1 overflow-y-auto pr-1">
            <p class="font-mono text-[11px] text-slate-200">
              <span class="text-sky-300">{{ selectedValue?.field }}</span>
              = <span class="text-amber-200">{{ selectedValue?.value }}</span>
            </p>
            <p class="mt-1 text-[11px] text-slate-400">{{ selectedValue?.meaning }}</p>
            <p class="mt-1 font-mono text-[10px] text-slate-500">
              {{ bools.length }} bool{{ bools.length === 1 ? '' : 's' }} ·
              <span class="text-amber-300/80">{{ bitString || '—' }}</span>
              <template v-if="bools.length > 0">
                · input bytes {{ Math.floor((bools[0]?.bitStart ?? 0) / 8) }}–{{ Math.ceil((bools[bools.length - 1]?.bitEnd ?? 0) / 8) }}
              </template>
            </p>
          </div>
          <div class="flex h-[120px] w-[150px] shrink-0 items-center justify-center">
            <div
              v-if="tokenAnatomy"
              class="grid gap-px font-mono text-[7px]"
              :style="{
                gridTemplateColumns: `repeat(${tokenAnatomy.side}, minmax(0, 1fr))`,
                gridTemplateRows: `repeat(${tokenAnatomy.side}, minmax(0, 1fr))`,
                width: '120px',
                height: '120px',
              }"
              data-testid="vp9-ec-tu-grid"
            >
              <div
                v-for="i in tokenAnatomy.side * tokenAnatomy.side"
                :key="i - 1"
                class="flex items-center justify-center rounded-[1px]"
                :class="[
                  tokenAnatomy.current.has(i - 1) ? 'ring-1 ring-sky-300' : '',
                  tokenAnatomy.cells.has(i - 1)
                    ? tokenAnatomy.cells.get(i - 1) === null
                      ? 'bg-slate-700'
                      : 'bg-amber-900/70 text-amber-200'
                    : 'border border-dashed border-slate-800 bg-slate-950',
                ]"
                :title="`TU raster ${i - 1}: ${tokenAnatomy.cells.has(i - 1) ? (tokenAnatomy.cells.get(i - 1) ?? 0) : 'pending'}`"
              >
                <template v-if="tokenAnatomy.side <= 4 && tokenAnatomy.cells.has(i - 1)">
                  {{ tokenAnatomy.cells.get(i - 1) ?? 0 }}
                </template>
              </div>
            </div>
            <div
              v-else-if="blockAnatomy.length > 0"
              class="h-full w-full overflow-y-auto rounded border border-slate-800 bg-slate-950/60 p-2 font-mono text-[9px]"
              data-testid="vp9-ec-block-anatomy"
            >
              <p v-for="row in blockAnatomy" :key="row.label" class="mb-0.5">
                <span class="text-slate-500">{{ row.label }}:</span>
                <span class="text-slate-200"> {{ row.value }}</span>
              </p>
            </div>
            <div
              v-else
              class="flex h-full w-full items-center justify-center rounded border border-dashed border-slate-800 p-2 text-center text-[10px] text-slate-600"
            >
              no visual for this value
            </div>
          </div>
        </div>
      </section>

      <!-- BIT SUBTIMELINE: the bool decoder for the SELECTED value. -->
      <section
        data-testid="vp9-ec-bits"
        class="flex min-h-[260px] flex-1 flex-col rounded-lg border border-slate-800 bg-slate-900/40 p-3"
      >
        <div class="flex shrink-0 items-center gap-2">
          <button
            type="button"
            class="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-300 transition-colors hover:bg-slate-800 disabled:opacity-30"
            data-testid="vp9-ec-prev"
            :disabled="selected === 0 || bools.length === 0"
            @click="go(-1)"
          >
            ← bit
          </button>
          <button
            type="button"
            class="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-300 transition-colors hover:bg-slate-800 disabled:opacity-30"
            data-testid="vp9-ec-next"
            :disabled="selected >= bools.length - 1 || bools.length === 0"
            @click="go(1)"
          >
            bit →
          </button>
          <SubstepScrubber
            :count="bools.length"
            :current="selected"
            noun="decision"
            @select="selected = $event"
          />
        </div>

        <!-- The state strip: range shrinking across the selected value. -->
        <div
          class="mt-2 flex h-10 shrink-0 items-end gap-[2px] overflow-x-auto rounded border border-slate-800 bg-slate-950 p-1"
          data-testid="vp9-ec-strip"
        >
          <button
            v-for="s in strip"
            :key="s.i"
            type="button"
            class="w-[6px] shrink-0 rounded-[1px] transition-colors"
            :style="{ height: `${s.height}%` }"
            :class="s.selected ? 'bg-sky-400' : s.renorm ? 'bg-emerald-600' : s.bit === 1 ? 'bg-amber-600/70' : 'bg-slate-600'"
            :title="`decision ${s.i + 1}: bit ${s.bit}${s.renorm ? ' — pulled a renormalization byte' : ''}`"
            @click="selected = s.i"
          />
          <span v-if="bools.length === 0" class="m-auto text-[10px] text-slate-600">
            no bool decisions for this value
          </span>
        </div>

        <!-- The selected decision: the interval, the meaning. A fixed
             slot: zero-bit (inferred) values show the reason here. -->
        <div class="mt-2 min-h-0 flex-1">
          <div
            v-if="record && interval"
            class="rounded-lg border border-slate-800 bg-slate-950/40 p-3"
          >
            <p class="font-mono text-[11px] text-slate-300">
              <span class="text-sky-300">{{ record.context }}</span>
              — probability {{ record.prob }}/256, decided bit
              <span :class="record.bit === 1 ? 'text-amber-300' : 'text-slate-300'">{{ record.bit }}</span>
            </p>
            <div class="relative mt-2 h-6 rounded bg-slate-950" data-testid="vp9-ec-interval">
              <div
                class="absolute inset-y-0 rounded"
                :class="record.bit === 0 ? 'bg-slate-600/60' : 'bg-amber-600/50'"
                :style="{ left: `${interval.chosen.from}%`, width: `${interval.chosen.to - interval.chosen.from}%` }"
              />
              <div class="absolute inset-y-0 w-px bg-sky-400" :style="{ left: `${interval.splitPct}%` }" />
              <div
                class="absolute top-1/2 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-white"
                :style="{ left: `${Math.min(99.5, interval.valuePosPct)}%` }"
                title="the code's position within the range"
              />
            </div>
            <p class="mt-1 font-mono text-[10px] text-slate-500">
              range {{ record.rangeBefore }} → split {{ record.split }} (bit {{ record.bit }}'s
              {{ interval.share.toFixed(1) }}% of the range kept)
              <template v-if="interval.renormBytes > 0">
                · renormalized ×{{ interval.renormBytes }} byte{{ interval.renormBytes === 1 ? '' : 's' }}
                <span v-if="renormHex" class="text-emerald-400" data-testid="vp9-ec-renorm">({{ renormHex }})</span>
              </template>
              <template v-else>· no renormalization</template>
              · bits {{ record.bitStart }}–{{ record.bitEnd }}
            </p>
          </div>
          <div
            v-else
            class="flex h-full min-h-[92px] items-center justify-center rounded-lg border border-dashed border-slate-800 bg-slate-950/40 p-3 text-center text-[11px] text-slate-500"
            data-testid="vp9-ec-empty"
          >
            <template v-if="ecStep.type === 'vp9:token' && !hasTokenBools">
              re-deriving this block's token bools…
            </template>
            <template v-else-if="ecStep.type === 'vp9:token' && tokenLoading !== null">
              re-deriving this block's token bools…
            </template>
            <template v-else-if="selectedValue">
              {{ selectedValue.field }} = {{ selectedValue.value }} is inferred — no bool decisions
              were read for it.
            </template>
            <template v-else>No value selected.</template>
          </div>
        </div>
      </section>
    </template>
    <p v-else class="rounded-lg border border-slate-800 bg-slate-950 p-4 text-xs text-slate-500">
      Open a VP9 sample and scrub to a header, partition, block or token step.
    </p>
  </div>
</template>
