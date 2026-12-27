<script setup lang="ts">
/** VP9 entropy view: the semantic values of the current header /
 *  partition / block / token step over that value's exact boolean
 *  decisions. Header/partition/block steps carry their bools; token
 *  bools are re-derived on demand by replaying the frame with
 *  recording enabled for just that block (the hot path stores none).
 *  Both subtimelines are fixed slots; an inferred value keeps its row
 *  and deactivates the bit decoder with the reason. */
import { computed, ref, watch } from 'vue'

import SubstepScrubber from '@/components/SubstepScrubber.vue'
import { stepDescription } from '@/lib/step-description'
import type { DecodeStep, Vp9BoolRecord, Vp9ValueRow, Vp9TokenStep } from '@/lib/steps'
import { deriveVp9TokenBools } from '@/lib/vp9/ec-replay'
import { vp9ModelForStep } from '@/lib/vp9/model'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const model = computed(() => {
  const sample = fileStore.activeVp9SampleModel
  return sample ? vp9ModelForStep(sample, timeline.current) : null
})

const currentStep = computed<DecodeStep | null>(() => timeline.steps[timeline.current] ?? null)

const ecStep = computed<DecodeStep | null>(() => {
  const steps = timeline.steps
  const idx = Math.min(timeline.current, steps.length - 1)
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

interface TokenRow extends Vp9ValueRow {
  step: Vp9TokenStep
  ordinal: number
}

const valueRows = computed<Vp9ValueRow[]>(() => {
  const step = ecStep.value
  if (!step) return []
  if (step.type === 'vp9:token') {
    return tokenSteps.value.map((s, ordinal) => {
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
    })
  }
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
        (s) => s === currentStep.value || (s.blockIndex === step.blockIndex && s.position === step.position && s.plane === step.plane && s.tuIndex === step.tuIndex),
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
const bools = computed<Vp9BoolRecord[]>(() => {
  const step = ecStep.value
  const row = selectedValue.value
  if (!step || !row) return []
  if (step.type === 'vp9:token') {
    const cached = tokenCache.value.get(step.blockIndex)
    return cached?.[row.boolStart] ?? []
  }
  if (step.type !== 'vp9:field' && step.type !== 'vp9:partition' && step.type !== 'vp9:block') return []
  return step.bools.slice(row.boolStart, row.boolEnd)
})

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
  const splitPct = ((r.split << 8) / 65536) * 100
  const valuePosPct = (r.valueBefore / 65536) * 100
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
const strip = computed(() =>
  bools.value.map((b, i) => ({
    i,
    bit: b.bit,
    renorm: b.renormBytes > 0,
    height: Math.max(8, Math.round((b.rangeBefore / 255) * 100)),
    selected: i === selected.value,
  })),
)
const hasTokenBools = computed(() => {
  const step = ecStep.value
  if (!step || step.type !== 'vp9:token') return true
  return tokenCache.value.has(step.blockIndex)
})
</script>

<template>
  <div data-testid="vp9-ec-panel" class="flex h-full min-h-0 flex-col gap-3 p-4">
    <template v-if="model && ecStep">
      <div class="flex items-center gap-2">
        <h3 class="text-sm font-bold text-slate-200">
          VP9 entropy decoder
          <span class="ml-2 text-[11px] font-normal text-slate-500">{{ stepDescription(ecStep) }}</span>
        </h3>
        <span class="ml-auto text-[10px] text-slate-600">
          {{ ecStep.type === 'vp9:token' ? 'token bools re-derived for this block' : 'bools recorded on the step' }}
        </span>
      </div>

      <section class="flex min-h-0 flex-1 flex-col rounded-lg border border-slate-800 bg-slate-950/60">
        <div class="flex items-center gap-2 border-b border-slate-800 px-3 py-2">
          <span class="text-[10px] uppercase tracking-wider text-slate-500">semantic values</span>
          <SubstepScrubber :count="valueRows.length" :current="valueCursor" noun="value" @select="valueCursor = $event" />
          <button type="button" class="rounded border border-slate-700 px-1.5 text-[11px] text-slate-400" @click="goValue(-1)">←</button>
          <button type="button" class="rounded border border-slate-700 px-1.5 text-[11px] text-slate-400" @click="goValue(1)">→</button>
        </div>
        <div class="min-h-0 flex-1 overflow-auto">
          <table class="w-full min-w-[640px] border-collapse text-left font-mono text-[10px]">
            <thead class="sticky top-0 bg-slate-900 text-slate-500">
              <tr>
                <th class="w-8 px-1 py-1 font-normal">#</th>
                <th class="w-32 px-1 py-1 font-normal">field</th>
                <th class="w-40 px-1 py-1 font-normal">decoded value</th>
                <th class="w-24 px-1 py-1 font-normal">bools</th>
                <th class="px-1 py-1 font-normal">what it means</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="(row, i) in valueRows"
                :key="i"
                class="cursor-pointer border-t border-slate-900"
                :class="i === valueCursor ? 'bg-sky-950/50 text-sky-200' : 'text-slate-400 hover:bg-slate-900'"
                :data-testid="`vp9-ec-value-${i}`"
                @click="valueCursor = i"
              >
                <td class="px-1 py-1">{{ i }}</td>
                <td class="px-1 py-1">{{ row.field }}</td>
                <td class="px-1 py-1">{{ row.value }}</td>
                <td class="px-1 py-1">{{ row.boolEnd - row.boolStart }}</td>
                <td class="px-1 py-1">{{ row.meaning }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <section class="flex min-h-[220px] shrink-0 flex-col rounded-lg border border-slate-800 bg-slate-950/60">
        <div class="flex items-center gap-2 border-b border-slate-800 px-3 py-2">
          <span class="text-[10px] uppercase tracking-wider text-slate-500">bool decisions</span>
          <span v-if="selectedValue" class="text-[10px] text-slate-500">{{ selectedValue.field }}</span>
          <SubstepScrubber :count="bools.length" :current="selected" noun="decision" @select="selected = $event" />
          <button type="button" class="rounded border border-slate-700 px-1.5 text-[11px] text-slate-400" @click="go(-1)">←</button>
          <button type="button" class="rounded border border-slate-700 px-1.5 text-[11px] text-slate-400" @click="go(1)">→</button>
        </div>
        <div v-if="bools.length" class="min-h-0 flex-1 overflow-auto p-3">
          <div class="flex items-center gap-3 font-mono text-[11px] text-slate-300">
            <span>decision {{ selected + 1 }}/{{ bools.length }}</span>
            <span>bit {{ record?.bit }}</span>
            <span>prob {{ record?.prob }}/32767</span>
            <span>range {{ record?.rangeBefore }}</span>
            <span v-if="interval">split {{ interval.splitPct.toFixed(1) }}%</span>
            <span v-if="interval">renorm {{ interval.renormBytes }} B</span>
          </div>
          <div v-if="interval" class="mt-2">
            <div class="relative h-4 overflow-hidden rounded border border-slate-700 bg-slate-900">
              <div
                class="absolute inset-y-0"
                :class="record?.bit === 0 ? 'bg-sky-700/70' : 'bg-amber-700/70'"
                :style="{ left: `${interval.chosen.from}%`, width: `${interval.chosen.to - interval.chosen.from}%` }"
              />
              <div class="absolute inset-y-0 w-px bg-white" :style="{ left: `${interval.valuePosPct}%` }" />
            </div>            <p class="mt-1 text-[10px] text-slate-500">
              value {{ interval.valuePosPct.toFixed(1) }}% · chosen interval
              {{ interval.chosen.from.toFixed(1) }}–{{ interval.chosen.to.toFixed(1) }}% ·
              {{ interval.share.toFixed(1) }}% of the range survives
            </p>
          </div>
          <div class="mt-2 flex h-12 items-end gap-[2px] overflow-x-auto rounded border border-slate-800 bg-slate-950 p-1" data-testid="vp9-ec-strip">
            <button
              v-for="s in strip"
              :key="s.i"
              type="button"
              class="w-[6px] shrink-0 rounded-[1px]"
              :style="{ height: `${s.height}%` }"
              :class="s.selected ? 'bg-sky-400' : s.renorm ? 'bg-emerald-600' : s.bit === 1 ? 'bg-amber-600/70' : 'bg-slate-600'"
              @click="selected = s.i"
            />
          </div>
          <p v-if="renormHex" class="mt-2 font-mono text-[10px] text-emerald-300" data-testid="vp9-ec-renorm">
            renormalization bytes: {{ renormHex }}
          </p>
          <p v-if="record" class="mt-1 text-[10px] text-slate-500">
            {{ record.context }} · bit range {{ record.bitStart }}–{{ record.bitEnd }}
          </p>
        </div>
        <div v-else class="flex flex-1 items-center justify-center p-4 text-xs text-slate-500" data-testid="vp9-ec-empty">
          <template v-if="ecStep.type === 'vp9:token' && !hasTokenBools">
            re-deriving this block's token bools…
          </template>
          <template v-else-if="ecStep.type === 'vp9:token' && tokenLoading !== null">
            re-deriving this block's token bools…
          </template>
          <template v-else>
            this value is inferred (no bool decisions) — the decoder deactivates for it
          </template>
        </div>
      </section>
    </template>
    <p v-else class="rounded-lg border border-slate-800 bg-slate-950 p-4 text-xs text-slate-500">
      Open a VP9 sample and scrub to a header, partition, block or token step.
    </p>
  </div>
</template>
