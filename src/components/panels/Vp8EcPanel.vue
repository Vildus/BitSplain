<script setup lang="ts">
/**
 * The VP8 bool-decoder view — the AVC two-level treatment.
 *
 * The main timeline holds one step per field / macroblock / token. The
 * top subtimeline walks the SEMANTIC VALUES that step decoded (segment,
 * skip, reference, mode, MV, one 4×4 sub-block, one token); the bottom
 * one walks the actual bool decisions of the SELECTED value. Header
 * fields and macroblocks carry their bool records on the step; token
 * bools are re-derived on demand from the row snapshot (millions per
 * file, never stored).
 *
 * No Cumulative Layout Shift: both subtimelines, the selected-value
 * anatomy and the bit decoder keep fixed slots. Inferred values (an
 * inherited segment, a disabled skip bit, a neighbor-derived MV) stay
 * in the table with an empty bool range and deactivate the decoder
 * below with the reason.
 */
import { computed, ref, watch } from 'vue'

import SubstepScrubber from '@/components/SubstepScrubber.vue'
import { stepDescription } from '@/lib/step-description'
import type { DecodeStep, Vp8BoolRecord, Vp8TokenStep, Vp8ValueRow } from '@/lib/steps'
import { BMODE_COLORS, rgbCss } from '@/lib/webp/vp8/colors'
import { deriveVp8TokenBools } from '@/lib/webp/vp8/ec-replay'
import type { WebpVp8MbModel } from '@/lib/webp/webp-model'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => {
  // The VP8 video scope's frame (an MKV track) takes precedence; the
  // WebP container's own lossy image is the fallback.
  const scope = fileStore.activeVp8SampleModel
  if (scope) return scope
  const m = fileStore.model
  return m?.kind === 'webp' ? (m.vp8 ?? null) : null
})

// ---- the current step and its value rows ----

/** The timeline step under the cursor — a row reconstruction carries
 *  no bool decisions even though the EC walk can see the previous
 *  token step. */
const currentStep = computed<DecodeStep | null>(() => timeline.steps[timeline.current] ?? null)

/** The step at (or before) the cursor that carries EC decisions. */
const ecStep = computed<DecodeStep | null>(() => {
  const steps = timeline.steps
  const idx = Math.min(timeline.current, steps.length - 1)
  for (let i = idx; i >= 0; i--) {
    const step = steps[i]!
    if (step.type === 'vp8:field' || step.type === 'vp8:mb' || step.type === 'vp8:token') {
      return step
    }
    // Container steps and the row reconstruction have no bools.
    if (step.type === 'webp:signature' || step.type === 'webp:chunk' || step.type === 'vp8:uncompressed') {
      break
    }
  }
  return null
})

/** The macroblock whose token events (or sub-block modes) the value
 *  table lists. */
const buildMb = computed<WebpVp8MbModel | null>(() => {
  const m = model.value
  const step = ecStep.value
  if (!m || !step) return null
  if (step.type === 'vp8:mb' || step.type === 'vp8:token') {
    return m.mbs[step.mbRow * m.mbW + step.mbCol] ?? null
  }
  return null
})

/** The token re-derivation, watched: re-derived when the current
 *  token's MACROBLOCK changes (O(row) ≈ 1 ms); selecting another
 *  token row is then free. Header/macroblock steps read their
 *  recorded bools directly. */
const tokenCache = ref<{ mbRow: number; mbCol: number; perEvent: Vp8BoolRecord[][] } | null>(null)

watch(
  () => {
    const step = ecStep.value
    if (!step || step.type !== 'vp8:token') return null
    return `${step.mbRow}:${step.mbCol}`
  },
  () => {
    const step = ecStep.value
    const m = model.value
    const bytes = fileStore.bytes
    tokenCache.value = null
    if (!step || step.type !== 'vp8:token' || !m || !bytes) return
    const snapshot = m.rowSnapshots[step.mbRow]
    if (!snapshot) return
    const derived = deriveVp8TokenBools(bytes, m.header, m.mbs, m.mbW, snapshot, step.mbCol)
    if (derived) {
      tokenCache.value = { mbRow: step.mbRow, mbCol: step.mbCol, perEvent: derived.perEvent }
    }
  },
  { immediate: true },
)

/** Every token step of the current token's macroblock, in decode
 *  order. The model's tokenStepIndex ranges are contiguous, so this
 *  is an O(tokens-in-MB) walk, never a scan of the whole step log. */
const tokenSteps = computed<Vp8TokenStep[]>(() => {
  const step = ecStep.value
  const m = model.value
  if (!step || step.type !== 'vp8:token' || !m) return []
  const mb = m.mbs[step.mbRow * m.mbW + step.mbCol]
  if (!mb) return []
  const next = m.mbs[step.mbRow * m.mbW + step.mbCol + 1]?.tokenStepIndex ?? timeline.steps.length
  const out: Vp8TokenStep[] = []
  for (let i = mb.tokenStepIndex; i < next; i++) {
    const s = timeline.steps[i]
    if (s?.type === 'vp8:token' && s.mbRow === step.mbRow && s.mbCol === step.mbCol) out.push(s)
  }
  return out
})

const PLANE_LABELS = ['Y2', 'Y', 'U', 'V'] as const

interface TokenValueRow extends Vp8ValueRow {
  step: Vp8TokenStep
  ordinal: number
}

/** The top table: all tokens of the current macroblock. */
const tokenValues = computed<TokenValueRow[]>(() =>
  tokenSteps.value.map((s, ordinal) => {
    const bits = tokenCache.value?.perEvent[ordinal] ?? []
    const plane = PLANE_LABELS[s.plane] ?? `${s.plane}`
    const field = s.plane === 0 ? 'Y2 DCs' : `${plane} block ${s.block}`
    const dequant = s.dequant ?? 1
    const value =
      s.kind === 'coeff'
        ? `${s.value} × ${dequant} = ${s.value * dequant}`
        : s.kind === 'zero'
          ? `${s.value} zero${s.value === 1 ? '' : 'es'}`
          : 'end of block'
    const meaning =
      s.kind === 'coeff'
        ? `zigzag position ${s.position}: the token value times the dequant factor`
        : s.kind === 'zero'
          ? `zigzag positions ${s.position}–${s.position + s.value - 1} are zero`
          : `zigzag positions ${s.position}–15 are zero — this block is done`
    return {
      field,
      value,
      meaning,
      boolStart: 0,
      boolEnd: bits.length,
      step: s,
      ordinal,
    }
  }),
)

/** The top table's rows for the CURRENT step. Macroblocks carry
 *  their recorded value rows; a header field is one value; a token
 *  step lists every token of its macroblock. */
const valueRows = computed<Vp8ValueRow[]>(() => {
  const step = ecStep.value
  if (!step) return []
  if (step.type === 'vp8:token') return tokenValues.value
  if (step.type === 'vp8:field') {
    return [
      {
        field: 'frame header field',
        value: stepDescription(step),
        meaning: 'one bool-coded frame-header field; the bits below are its complete coding',
        boolStart: 0,
        boolEnd: step.bools.length,
      },
    ]
  }
  if (step.type !== 'vp8:mb') return []
  if (step.values && step.values.length > 0) return step.values
  // Older/hand-built steps: one honest row over all their bools.
  return [
    {
      field: 'macroblock',
      value: 'all decisions',
      meaning: 'this step carries no value boundaries — the whole bool walk is shown',
      boolStart: 0,
      boolEnd: step.bools?.length ?? 0,
    },
  ]
})

/** The top subtimeline cursor: which semantic value is selected. */
const valueCursor = ref(0)

function firstCodedValue(): number {
  const rows = valueRows.value
  const at = rows.findIndex((r) => r.boolEnd > r.boolStart)
  return at >= 0 ? at : 0
}

watch(
  () => ecStep.value,
  (step) => {
    if (step?.type === 'vp8:token') {
      const at = tokenValues.value.findIndex((r) => r.step === step)
      valueCursor.value = at >= 0 ? at : 0
    } else {
      valueCursor.value = firstCodedValue()
    }
    selected.value = 0
  },
)

const selectedValue = computed<Vp8ValueRow | null>(() => valueRows.value[valueCursor.value] ?? null)

/** The bools of a value-table row. Token rows index their own
 *  re-derived event array; field/MB rows slice the step's records. */
function rowBools(row: Vp8ValueRow, index: number): Vp8BoolRecord[] {
  const step = ecStep.value
  if (!step) return []
  if (step.type === 'vp8:token') {
    const cached = tokenCache.value
    if (!cached || cached.mbRow !== step.mbRow || cached.mbCol !== step.mbCol) return []
    return cached.perEvent[index] ?? []
  }
  if (step.type !== 'vp8:field' && step.type !== 'vp8:mb') return []
  return step.bools.slice(row.boolStart, row.boolEnd)
}

/** The bottom subtimeline: the selected value's bool decisions. */
const bools = computed<Vp8BoolRecord[]>(() => {
  const row = selectedValue.value
  if (!row) return []
  return rowBools(row, valueCursor.value)
})

function goValue(delta: number): void {
  valueCursor.value = Math.min(valueRows.value.length - 1, Math.max(0, valueCursor.value + delta))
}

// The local bit cursor (tab-local — the main timeline owns arrows).
const selected = ref(0)
watch(valueCursor, () => {
  selected.value = 0
})

const record = computed<Vp8BoolRecord | null>(() => bools.value[selected.value] ?? null)

function go(delta: number): void {
  selected.value = Math.min(bools.value.length - 1, Math.max(0, selected.value + delta))
}

/** The decision's outcome interval: [0, split) is bit 0, [split,
 *  range) bit 1 — the VP8 bool decoder's split is
 *  1 + ((range−1)·prob >> 8), compared against value >> 8. */
const interval = computed(() => {
  const r = record.value
  if (!r) return null
  const range = r.rangeBefore
  const valuePos = (r.valueBefore >> 8) / range // 0..1 within the range
  const splitPct = (r.split / range) * 100
  const chosen = r.bit === 0 ? { from: 0, to: splitPct } : { from: splitPct, to: 100 }
  const rangeAfter0 = r.bit === 0 ? r.split : range - r.split
  const share = (rangeAfter0 / range) * 100
  return { valuePosPct: valuePos * 100, splitPct, chosen, rangeAfter0, share, renormBytes: r.renormBytes }
})

/** The renormalized input bytes this decision pulled (hex). */
const renormHex = computed<string | null>(() => {
  const r = record.value
  const bytes = fileStore.bytes
  if (!r || r.renormBytes === 0 || !bytes) return null
  const at = Math.floor(r.bitEnd / 8) - r.renormBytes
  if (at < 0 || at + r.renormBytes > bytes.length) return null
  return [...bytes.subarray(at, at + r.renormBytes)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join(' ')
})

/** The state strip across the selected value's bools. */
const strip = computed(() =>
  bools.value.map((r, i) => ({
    i,
    // Log scale: range 32..256 → 0..100% of the strip height.
    height: ((Math.log2(r.rangeBefore) - 5) / 3) * 100,
    renorm: r.renormBytes > 0,
    selected: i === selected.value,
    bit: r.bit,
  })),
)

const bitString = computed(() => bools.value.map((r) => r.bit).join(''))

function rowBits(row: Vp8ValueRow, index: number): string {
  const bits = rowBools(row, index)
  return bits.length === 0 ? '—' : bits.map((r) => r.bit).join('')
}

// ---- the selected value's anatomy ----

/** A 4×4 sub-block row (B_PRED mode or SPLITMV MV) — the cell to
 *  highlight in the anatomy grid. */
const subBlockIndex = computed<number | null>(() => {
  const field = selectedValue.value?.field
  if (!field) return null
  const m = /^4×4 #(\d+)(?: MV)?$/.exec(field)
  return m ? Number(m[1]) : null
})

/** The selected token's block, with every coefficient position the
 *  macroblock's tokens up to the selected row have filled. */
const blockBuild = computed<{
  plane: number
  block: number
  filled: Map<string, number>
} | null>(() => {
  const step = ecStep.value
  if (!step || step.type !== 'vp8:token') return null
  const row = tokenValues.value[valueCursor.value]
  if (!row) return null
  const filled = new Map<string, number>()
  for (let i = 0; i <= valueCursor.value && i < tokenValues.value.length; i++) {
    const s = tokenValues.value[i]!.step
    if (s.kind === 'coeff') {
      filled.set(`${s.plane}:${s.block}:${s.position}`, s.value * (s.dequant ?? 1))
    } else if (s.kind === 'zero') {
      for (let k = 0; k < s.value; k++) filled.set(`${s.plane}:${s.block}:${s.position + k}`, 0)
    } else {
      for (let k = s.position; k < 16; k++) filled.set(`${s.plane}:${s.block}:${k}`, 0)
    }
  }
  return { plane: row.step.plane, block: row.step.block, filled }
})

/** A 4×4 coefficient grid cell state for the token anatomy. */
function cellFilled(plane: number, block: number, position: number): boolean {
  return blockBuild.value?.filled.has(`${plane}:${block}:${position}`) ?? false
}
</script>

<template>
  <div data-testid="vp8-ec-panel" class="flex h-full flex-col gap-3 overflow-y-auto p-4">
    <p
      v-if="currentStep?.type === 'vp8:row'"
      class="rounded-lg border border-slate-800 bg-slate-950 p-4 text-xs text-slate-500"
    >
      This step carries no bool-decoder decisions — the row reconstruction reuses what the tokens
      already decoded.
    </p>
    <template v-else-if="ecStep">
      <header class="h-[76px] shrink-0 overflow-y-auto">
        <h3 class="text-sm font-bold text-slate-200">The bool decoder, value by value</h3>
        <p class="mt-1 font-mono text-[11px] text-slate-400">
          {{ stepDescription(ecStep) }}
        </p>
        <p class="mt-0.5 text-[11px] text-slate-500">
          {{ valueRows.length }} value{{ valueRows.length === 1 ? '' : 's' }} on this
          {{ ecStep.type === 'vp8:token' ? 'macroblock' : 'step' }} — pick one above, then walk its
          binary decision{{ bools.length === 1 ? '' : 's' }} below.
        </p>
      </header>

      <!-- VALUE SUBTIMELINE: the semantic decisions of this step. -->
      <section
        data-testid="vp8-ec-values"
        class="flex h-64 shrink-0 flex-col rounded-lg border border-slate-800 bg-slate-900/40 p-3"
      >
        <div class="flex shrink-0 items-center gap-2">
          <button
            type="button"
            class="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-300 transition-colors hover:bg-slate-800 disabled:opacity-30"
            data-testid="vp8-ec-value-prev"
            :disabled="valueCursor === 0"
            @click="goValue(-1)"
          >
            ← value
          </button>
          <button
            type="button"
            class="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-300 transition-colors hover:bg-slate-800 disabled:opacity-30"
            data-testid="vp8-ec-value-next"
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
                data-testid="vp8-ec-value-row"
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
                  {{ rowBits(row, i) }}
                </td>
                <td class="px-1 py-1 font-sans text-[10px] text-slate-400">{{ row.meaning }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>

      <!-- SELECTED VALUE ANATOMY: fixed slot, never remounts into a
           different height (the token grid and the 4×4 sub-block grid
           share it). -->
      <section
        data-testid="vp8-ec-anatomy"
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
            <!-- Token: the selected block's coefficient positions. -->
            <div
              v-if="ecStep.type === 'vp8:token' && blockBuild"
              class="grid gap-[1px] font-mono text-[8px]"
              style="grid-template-columns: repeat(4, 26px); grid-template-rows: repeat(4, 20px)"
              data-testid="vp8-ec-blockgrid"
            >
              <div
                v-for="i in 16"
                :key="i"
                class="flex items-center justify-center rounded-[1px]"
                :class="
                  cellFilled(blockBuild.plane, blockBuild.block, i - 1)
                    ? 'bg-amber-900/70 text-amber-200'
                    : 'border border-dashed border-slate-800 bg-slate-950 text-transparent'
                "
                :title="`zigzag position ${i - 1}${cellFilled(blockBuild.plane, blockBuild.block, i - 1) ? ' — decoded' : ' — pending'}`"
              >
                {{ i - 1 }}
              </div>
            </div>
            <!-- B_PRED / SPLITMV: the selected 4×4 sub-block. -->
            <div
              v-else-if="subBlockIndex !== null"
              class="grid grid-cols-4 gap-px"
              data-testid="vp8-ec-subblock-anatomy"
            >
              <div
                v-for="i in 16"
                :key="i"
                class="flex h-6 w-8 items-center justify-center rounded-[1px] font-mono text-[8px]"
                :class="
                  i - 1 === subBlockIndex
                    ? 'ring-2 ring-sky-300 text-slate-100'
                    : 'text-slate-400'
                "
                :style="
                  buildMb?.ymode === 4 && buildMb.bmodes[i - 1] !== undefined
                    ? { backgroundColor: rgbCss(BMODE_COLORS[buildMb.bmodes[i - 1]!] ?? [71, 85, 105]) }
                    : { backgroundColor: '#0f172a' }
                "
                :title="`4×4 #${i - 1}`"
              >
                {{ i - 1 }}
              </div>
            </div>
            <div
              v-else
              class="flex h-full w-full items-center justify-center rounded border border-dashed border-slate-800 p-2 text-center text-[10px] text-slate-600"
            >
              no sub-block or coefficient grid for this value
            </div>
          </div>
        </div>
      </section>

      <!-- BIT SUBTIMELINE: the bool decoder for the SELECTED value. -->
      <section
        data-testid="vp8-ec-bits"
        class="flex min-h-[260px] flex-1 flex-col rounded-lg border border-slate-800 bg-slate-900/40 p-3"
      >
        <div class="flex shrink-0 items-center gap-2">
          <button
            type="button"
            class="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-300 transition-colors hover:bg-slate-800 disabled:opacity-30"
            data-testid="vp8-ec-prev"
            :disabled="selected === 0 || bools.length === 0"
            @click="go(-1)"
          >
            ← bit
          </button>
          <button
            type="button"
            class="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-300 transition-colors hover:bg-slate-800 disabled:opacity-30"
            data-testid="vp8-ec-next"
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
          data-testid="vp8-ec-strip"
        >
          <button
            v-for="s of strip"
            :key="s.i"
            type="button"
            class="w-[6px] shrink-0 rounded-[1px] transition-colors"
            :style="{ height: `${Math.max(6, s.height)}%` }"
            :class="[
              s.selected ? 'bg-sky-400' : s.renorm ? 'bg-emerald-600' : s.bit === 1 ? 'bg-amber-600/70' : 'bg-slate-600',
            ]"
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
            <div class="relative mt-2 h-6 rounded bg-slate-950" data-testid="vp8-ec-interval">
              <!-- The chosen sub-interval. -->
              <div
                class="absolute inset-y-0 rounded"
                :class="record.bit === 0 ? 'bg-slate-600/60' : 'bg-amber-600/50'"
                :style="{ left: `${interval.chosen.from}%`, width: `${interval.chosen.to - interval.chosen.from}%` }"
              />
              <!-- The split. -->
              <div class="absolute inset-y-0 w-px bg-sky-400" :style="{ left: `${interval.splitPct}%` }" />
              <!-- The value's position. -->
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
                <span v-if="renormHex" class="text-emerald-400">({{ renormHex }})</span>
              </template>
              <template v-else>· no renormalization</template>
            </p>
          </div>
          <div
            v-else
            class="flex h-full min-h-[92px] items-center justify-center rounded-lg border border-dashed border-slate-800 bg-slate-950/40 p-3 text-center text-[11px] text-slate-500"
            data-testid="vp8-ec-no-bits"
          >
            <template v-if="selectedValue">
              {{ selectedValue.field }} = {{ selectedValue.value }} is inferred — no bool decisions
              were read for it.
            </template>
            <template v-else>No value selected.</template>
          </div>
        </div>
      </section>
    </template>

    <p v-else class="rounded-lg border border-slate-800 bg-slate-950 p-4 text-xs text-slate-500">
      Step onto a VP8 field, macroblock or token step to walk its bool decisions.
    </p>
  </div>
</template>