<script setup lang="ts">
/** AV1 entropy view: the arithmetic symbols of the current block (or
 *  partition/tile scope) over the selected symbol's exact arithmetic
 *  decision. The full CDF row and range/dif/cnt state are re-derived
 *  on demand by replaying the frame with a trace sink — hot symbol
 *  steps never carry the whole CDF table. */
import { computed, ref, watch } from 'vue'

import SubstepScrubber from '@/components/SubstepScrubber.vue'
import Av1MemberChips from '@/components/panels/Av1MemberChips.vue'
import { traceAv1BlockSymbols } from '@/lib/av1/ec-replay'
import { av1SymbolFieldName } from '@/lib/av1/field-names'
import { resolveAv1PanelFrame, type Av1VideoSampleModel } from '@/lib/av1/model'
import type { Av1SymbolTrace } from '@/lib/av1/decoder-cdf'
import type { Av1SymbolStep } from '@/lib/steps'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const sample = computed(() => fileStore.activeAv1SampleModel)
const resolved = computed(() => {
  const s = sample.value
  return s ? resolveAv1PanelFrame(s, timeline.current, fileStore.av1MemberPin) : null
})
const model = computed(() => resolved.value?.model ?? null)
const cursor = computed(() => resolved.value?.cursor ?? timeline.current)

interface Scope {
  label: string
  blockIndex: number
  start: number
  end: number
}
const scope = computed<Scope | null>(() => {
  const m = model.value
  if (!m) return null
  const steps = m.steps
  const cur = Math.min(Math.max(cursor.value, m.stepStart), Math.max(m.stepStart, m.stepEnd - 1))
  const step = steps[cur]
  const blockScope = (blockIndex: number, label: string): Scope | null => {
    const block = m.blocks[blockIndex]
    if (!block) return null
    const next = m.blocks[blockIndex + 1]
    return {
      label,
      blockIndex,
      start: block.stepIndex,
      end: next ? next.stepIndex : m.stepEnd,
    }
  }
  if (step?.type === 'av1:token') {
    const block = m.blocks[step.blockIndex]
    if (block) {
      // A coefficient token's arithmetic symbols are the reads since
      // the previous token of the SAME transform unit (the eob token
      // starts the TU). Show that exact slice, not the whole block.
      let start = block.stepIndex
      for (let i = cur - 1; i > block.stepIndex; i--) {
        const prev = steps[i]!
        if (
          prev.type === 'av1:token' &&
          prev.blockIndex === step.blockIndex &&
          prev.plane === step.plane &&
          prev.tuIndex === step.tuIndex
        ) {
          start = i + 1
          break
        }
      }
      return {
        label: `block ${step.blockIndex} · ${step.plane === 0 ? 'Y' : step.plane === 1 ? 'U' : 'V'} TU ${step.tuIndex}`,
        blockIndex: step.blockIndex,
        start,
        end: cur,
      }
    }
    return blockScope(step.blockIndex, `block ${step.blockIndex} · transform unit`)
  }
  if (step?.type === 'av1:symbol') {
    const block = m.blocks[step.blockIndex]
    if (block && cur >= block.stepIndex) {
      return blockScope(step.blockIndex, `block ${step.blockIndex} · arithmetic symbols`)
    }
    // Partition/header symbols are read before the block they belong
    // to; keep them in their own local scope instead of borrowing the
    // previous block's mode/coefficient symbols.
    let start = cur
    while (start > m.stepStart && steps[start - 1]?.type === 'av1:symbol') start--
    let end = cur + 1
    while (end < m.stepEnd && steps[end]?.type === 'av1:symbol') end++
    return { label: 'partition symbols', blockIndex: step.blockIndex, start, end }
  }
  if (step?.type === 'av1:block') {
    const index = m.blocks.findIndex((b) => b.stepIndex === cur)
    if (index >= 0) return blockScope(index, `block ${index} · mode and coefficients`)
  }
  if (step?.type === 'av1:partition') {
    // Partition symbols belong to the block that follows; the decoder's
    // sink still carries the previous block index while it reads them.
    const nextIndex = m.blocks.findIndex((b) => b.stepIndex > cur)
    const blockIndex = Math.max(0, (nextIndex < 0 ? m.blocks.length : nextIndex) - 1)
    let end = m.stepEnd
    for (let i = cur + 1; i < m.stepEnd; i++) {
      const t = steps[i]!.type
      if (t === 'av1:block' || t === 'av1:partition' || t === 'av1:row' || t === 'av1:tile') {
        end = i
        break
      }
    }
    return { label: `partition at MI (${step.miRow}, ${step.miCol})`, blockIndex, start: cur, end }
  }
  if (step?.type === 'av1:tile') {
    let end = m.stepEnd
    for (let i = cur + 1; i < m.stepEnd; i++) {
      const t = steps[i]!.type
      if (t === 'av1:block' || t === 'av1:partition' || t === 'av1:row') { end = i; break }
    }
    return { label: 'tile header', blockIndex: 0, start: cur, end }
  }
  // A row/container step: show the nearest symbols without pretending
  // they belong to a block that is not under the cursor.
  let start = cur
  while (start > m.stepStart && steps[start]?.type !== 'av1:symbol') start--
  let end = cur
  while (end < m.stepEnd && steps[end]?.type !== 'av1:symbol') end++
  return { label: 'arithmetic symbols near the cursor', blockIndex: 0, start, end: Math.min(end + 1, m.stepEnd) }
})

const symbolSteps = computed<{ step: Av1SymbolStep; index: number }[]>(() => {
  const m = model.value
  const s = scope.value
  if (!m || !s) return []
  const out: { step: Av1SymbolStep; index: number }[] = []
  for (let i = s.start; i < s.end && i < m.steps.length; i++) {
    const step = m.steps[i]!
    if (step.type === 'av1:symbol') out.push({ step, index: i })
  }
  return out
})

const valueCursor = ref(0)
watch(
  [() => scope.value?.start, () => scope.value?.end, () => cursor.value],
  () => {
    const at = symbolSteps.value.findIndex((entry) => entry.index >= cursor.value)
    valueCursor.value = at >= 0 ? at : Math.max(0, symbolSteps.value.length - 1)
  },
  { immediate: true },
)
const selectedEntry = computed(() => symbolSteps.value[valueCursor.value] ?? null)

// ---- Full-CDF replay, cached per frame model and scope. ----
const traceCache = new WeakMap<Av1VideoSampleModel, Map<string, Av1SymbolTrace[]>>()
const traceVersion = ref(0)
const traceLoading = ref(false)
const traceError = ref('')
let traceToken = 0
const traceKey = computed(() => {
  const s = scope.value
  return s ? `${s.blockIndex}:${s.start}:${s.end}` : ''
})
const traces = computed<Av1SymbolTrace[]>(() => {
  void traceVersion.value
  const m = model.value
  const s = scope.value
  if (!m || !s) return []
  return traceCache.get(m)?.get(traceKey.value) ?? []
})
watch(
  [model, traceKey],
  ([m, key]) => {
    if (!m || !key || !scope.value) return
    let cache = traceCache.get(m)
    if (!cache) {
      cache = new Map()
      traceCache.set(m, cache)
    }
    if (cache.has(key)) {
      traceLoading.value = false
      traceError.value = ''
      return
    }
    const token = ++traceToken
    traceLoading.value = true
    traceError.value = ''
    setTimeout(() => {
      try {
        const records = traceAv1BlockSymbols(m, scope.value!.blockIndex, scope.value!.start, scope.value!.end)
        if (token !== traceToken) return
        const next = new Map(cache)
        next.set(key, records)
        traceCache.set(m, next)
        traceVersion.value++
      } catch (error) {
        if (token === traceToken) traceError.value = error instanceof Error ? error.message : String(error)
      } finally {
        if (token === traceToken) traceLoading.value = false
      }
    }, 0)
  },
  { immediate: true },
)
const selectedTrace = computed<Av1SymbolTrace | null>(() => traces.value[valueCursor.value] ?? null)

function pct(q15: number): string {
  return `${((q15 / 32768) * 100).toFixed(2)}%`
}
function goValue(delta: number): void {
  valueCursor.value = Math.min(symbolSteps.value.length - 1, Math.max(0, valueCursor.value + delta))
}

const cdfRows = computed(() => {
  const t = selectedTrace.value
  if (!t) return []
  const rows: { symbol: number; before: number; after: number; cumulative: number }[] = []
  for (let i = 0; i < t.nsyms; i++) {
    const upper = i > 0 ? t.cdfBefore[i - 1]! : 32768
    const before = upper - t.cdfBefore[i]!
    const upperAfter = i > 0 ? t.cdfAfter[i - 1]! : 32768
    const after = upperAfter - t.cdfAfter[i]!
    rows.push({ symbol: i, before, after, cumulative: t.cdfBefore[i]! })
  }
  return rows
})

const interval = computed(() => {
  const t = selectedTrace.value
  if (!t) return null
  const range = Math.max(1, t.rangeBefore)
  return {
    lowPct: (t.intervalLow / range) * 100,
    widthPct: Math.max(0.2, ((t.intervalHigh - t.intervalLow) / range) * 100),
    codePct: Math.min(100, Math.max(0, ((t.difBefore >>> 16) / range) * 100)),
    share: ((t.intervalHigh - t.intervalLow) / range) * 100,
  }
})
const renormHex = computed<string | null>(() => {
  const t = selectedTrace.value
  const bytes = model.value?.bytes
  if (!t || !bytes || t.renormBytes === 0) return null
  const at = Math.floor(t.bitEnd / 8) - t.renormBytes
  if (at < 0 || at + t.renormBytes > bytes.length) return null
  return [...bytes.subarray(at, at + t.renormBytes)].map((b) => b.toString(16).padStart(2, '0')).join(' ')
})
const strip = computed(() => {
  const rows = symbolSteps.value
  const trace = traces.value
  return rows.map((entry, i) => {
    const t = trace[i]
    const range = t?.rangeBefore ?? entry.step.range
    return {
      i,
      height: Math.max(4, Math.min(100, ((Math.log2(Math.max(1, range)) - 8) / 8) * 100)),
      renorm: (t?.renormBytes ?? 0) > 0,
      selected: i === valueCursor.value,
      value: entry.step.value,
    }
  })
})
</script>

<template>
  <div data-testid="av1-ec-panel" class="flex h-full flex-col gap-3 overflow-y-auto p-4">
    <template v-if="model && scope">
      <header class="h-[76px] shrink-0 overflow-y-auto">
        <h3 class="text-sm font-bold text-slate-200">The arithmetic coder, symbol by symbol</h3>
        <p class="mt-1 font-mono text-[11px] text-slate-400">
          {{ scope.label }} · {{ symbolSteps.length }} arithmetic symbol{{ symbolSteps.length === 1 ? '' : 's' }}
        </p>
        <p class="mt-0.5 text-[11px] text-slate-500">
          Pick a symbol above, then inspect its CDF row and arithmetic interval below.
          <span class="text-slate-600">· full CDF rows re-derived on demand for this scope</span>
        </p>
      </header>

      <Av1MemberChips
        :sample="sample"
        :pin="fileStore.av1MemberPin"
        @update:pin="fileStore.av1MemberPin = $event"
      />

      <!-- VALUE SUBTIMELINE -->
      <section
        data-testid="av1-ec-values"
        class="flex h-64 shrink-0 flex-col rounded-lg border border-slate-800 bg-slate-900/40 p-3"
      >
        <div class="flex shrink-0 items-center gap-2">
          <button
            type="button"
            class="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-300 transition-colors hover:bg-slate-800 disabled:opacity-30"
            data-testid="av1-ec-prev-value"
            :disabled="valueCursor === 0"
            @click="goValue(-1)"
          >← symbol</button>
          <button
            type="button"
            class="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-300 transition-colors hover:bg-slate-800 disabled:opacity-30"
            data-testid="av1-ec-next-value"
            :disabled="valueCursor >= symbolSteps.length - 1"
            @click="goValue(1)"
          >symbol →</button>
          <SubstepScrubber
            :count="symbolSteps.length"
            :current="valueCursor"
            noun="symbol"
            @select="valueCursor = $event"
          />
        </div>
        <div class="mt-2 min-h-0 flex-1 overflow-auto">
          <table class="w-full min-w-[680px] border-collapse text-left font-mono text-[10px]">
            <thead class="sticky top-0 bg-slate-900 text-slate-500">
              <tr>
                <th class="w-8 px-1 py-1 font-normal">#</th>
                <th class="w-36 px-1 py-1 font-normal">field</th>
                <th class="w-20 px-1 py-1 font-normal">value</th>
                <th class="w-16 px-1 py-1 font-normal">context</th>
                <th class="w-28 px-1 py-1 font-normal">probability</th>
                <th class="w-20 px-1 py-1 font-normal">cost</th>
                <th class="px-1 py-1 font-normal">bit range</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="(entry, i) in symbolSteps"
                :key="entry.index"
                :data-testid="`av1-ec-value-${i}`"
                :data-selected="i === valueCursor ? 'true' : 'false'"
                class="cursor-pointer border-t border-slate-800/70"
                :class="i === valueCursor ? 'bg-sky-950/50 text-sky-100' : 'text-slate-300 hover:bg-slate-800/60'"
                @click="valueCursor = i"
              >
                <td class="px-1 py-1 tabular-nums text-slate-500">{{ i + 1 }}</td>
                <td class="px-1 py-1">{{ av1SymbolFieldName(entry.step.field) }}</td>
                <td class="px-1 py-1 text-slate-100">{{ entry.step.value }}</td>
                <td class="px-1 py-1">{{ entry.step.context }}</td>
                <td class="px-1 py-1">{{ pct(entry.step.cdf) }}</td>
                <td class="px-1 py-1">{{ entry.step.cost !== undefined ? `${entry.step.cost.toFixed(2)} bits` : '—' }}</td>
                <td class="px-1 py-1 font-sans text-[10px] text-slate-400">{{ entry.step.bitStart }}–{{ entry.step.bitEnd }}</td>
              </tr>
            </tbody>
          </table>
          <p v-if="symbolSteps.length === 0" class="p-2 text-[11px] text-slate-500">
            no arithmetic symbols in this scope — raw header fields are bit-reader literals, not range-coded decisions.
          </p>
        </div>
      </section>

      <!-- SELECTED VALUE ANATOMY: the full CDF row, fixed slot. -->
      <section
        data-testid="av1-ec-anatomy"
        class="h-52 shrink-0 overflow-hidden rounded-lg border border-slate-800 bg-slate-900/40 p-3"
      >
        <p class="text-[10px] uppercase tracking-wider text-slate-500">selected symbol — CDF row and adaptation</p>
        <div class="mt-1 flex h-[calc(100%-1rem)] gap-3">
          <div class="min-w-0 flex-1 overflow-y-auto pr-1">
            <p class="font-mono text-[11px] text-slate-200" data-testid="av1-ec-field">
              <span class="text-sky-300">{{ selectedEntry ? av1SymbolFieldName(selectedEntry.step.field) : '—' }}</span>
              = <span class="text-amber-200">{{ selectedEntry?.step.value }}</span>
            </p>
            <p class="mt-1 text-[11px] text-slate-400">
              context {{ selectedEntry?.step.context }} · {{ selectedEntry?.step.cdf !== undefined ? pct(selectedEntry.step.cdf) : '—' }}
              · adaptation count {{ selectedEntry?.step.count }}
            </p>
            <p class="mt-1 font-mono text-[10px] text-slate-500">
              bit usage {{ selectedEntry?.step.bitStart }}–{{ selectedEntry?.step.bitEnd }}
              <template v-if="selectedTrace"> · {{ selectedTrace.cost.toFixed(3) }} bits</template>
            </p>
            <p v-if="traceLoading" class="mt-2 text-[10px] text-slate-500">re-deriving this scope's CDF rows…</p>
            <p v-else-if="traceError" class="mt-2 text-[10px] text-rose-300">CDF replay failed: {{ traceError }}</p>
            <p v-else-if="!selectedTrace" class="mt-2 text-[10px] text-slate-600">
              full CDF state is available for arithmetic symbols; this scope has none.
            </p>
          </div>
          <div class="h-full w-[55%] shrink-0 overflow-y-auto rounded border border-slate-800 bg-slate-950/60" data-testid="av1-ec-cdf">
            <table class="w-full border-collapse font-mono text-[9px]">
              <thead class="sticky top-0 bg-slate-900 text-slate-500">
                <tr>
                  <th class="px-1 py-0.5 text-left font-normal">symbol</th>
                  <th class="px-1 py-0.5 text-right font-normal">before</th>
                  <th class="px-1 py-0.5 text-right font-normal">after</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="row in cdfRows"
                  :key="row.symbol"
                  class="border-t border-slate-800/70"
                  :class="selectedTrace && row.symbol === selectedTrace.value ? 'bg-sky-950/60 text-sky-100' : 'text-slate-400'"
                >
                  <td class="px-1 py-0.5">{{ row.symbol }}</td>
                  <td class="px-1 py-0.5 text-right">{{ pct(row.before) }}</td>
                  <td class="px-1 py-0.5 text-right">{{ pct(row.after) }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </section>

      <!-- ARITHMETIC SUBTIMELINE -->
      <section
        data-testid="av1-ec-bits"
        class="flex min-h-[280px] flex-1 flex-col rounded-lg border border-slate-800 bg-slate-900/40 p-3"
      >
        <div class="flex shrink-0 items-center gap-2">
          <span class="text-[10px] uppercase tracking-wider text-slate-500">selected symbol's arithmetic interval</span>
          <span v-if="selectedTrace" class="ml-auto font-mono text-[10px] text-slate-500">
            range {{ selectedTrace.rangeBefore }} → {{ selectedTrace.rangeAfter }} ·
            dif {{ selectedTrace.difBefore >>> 16 }} · cnt {{ selectedTrace.cntBefore }} → {{ selectedTrace.cntAfter }}
          </span>
        </div>

        <div class="mt-2 flex h-10 shrink-0 items-end gap-[2px] overflow-x-auto rounded border border-slate-800 bg-slate-950 p-1" data-testid="av1-ec-strip">
          <button
            v-for="cell in strip"
            :key="cell.i"
            type="button"
            class="w-[6px] shrink-0 rounded-[1px] transition-colors"
            :style="{ height: `${cell.height}%` }"
            :class="cell.selected ? 'bg-sky-400' : cell.renorm ? 'bg-emerald-600' : cell.value === 1 ? 'bg-amber-600/70' : 'bg-slate-600'"
            :title="`symbol ${cell.i + 1}: value ${cell.value}${cell.renorm ? ' — renormalization pulled bytes' : ''}`"
            @click="valueCursor = cell.i"
          />
          <span v-if="strip.length === 0" class="m-auto text-[10px] text-slate-600">no arithmetic decisions in this scope</span>
        </div>

        <div class="mt-2 min-h-0 flex-1">
          <div v-if="selectedTrace && interval" class="rounded-lg border border-slate-800 bg-slate-950/40 p-3" data-testid="av1-ec-interval">
            <div class="relative h-7 rounded bg-slate-950">
              <div class="absolute inset-x-0 top-3 h-2 rounded bg-slate-800" />
              <div
                class="absolute top-3 h-2 rounded bg-sky-600/70"
                :style="{ left: `${interval.lowPct}%`, width: `${interval.widthPct}%` }"
              />
              <div
                class="absolute top-1 h-6 w-0.5 bg-violet-400"
                :style="{ left: `${interval.lowPct}%` }"
                :title="`interval start = ${selectedTrace.intervalLow}`"
              />
              <div
                class="absolute top-1 h-6 w-0.5 bg-violet-400"
                :style="{ left: `${Math.min(100, interval.lowPct + interval.widthPct)}%` }"
                :title="`interval end = ${selectedTrace.intervalHigh}`"
              />
              <div
                class="absolute top-0 h-4 w-0.5 bg-emerald-400"
                :style="{ left: `${interval.codePct}%` }"
                :title="`code window = ${selectedTrace.difBefore >>> 16} of ${selectedTrace.rangeBefore}`"
              />
              <span class="absolute left-0 top-5 font-mono text-[9px] text-slate-500">0</span>
              <span class="absolute right-0 top-5 font-mono text-[9px] text-slate-500">{{ selectedTrace.rangeBefore }}</span>
              <span
                class="absolute top-[-6px] -translate-x-1/2 font-mono text-[9px] text-emerald-400"
                :style="{ left: `${interval.codePct}%` }"
              >code</span>
            </div>
            <p class="mt-2 font-mono text-[11px] leading-relaxed text-slate-400">
              symbol {{ selectedTrace.value }} occupies [{{ selectedTrace.intervalLow }}, {{ selectedTrace.intervalHigh }})
              of {{ selectedTrace.rangeBefore }} ({{ interval.share.toFixed(1) }}% of the range) ·
              probability {{ pct(selectedTrace.probBefore) }}
              <template v-if="selectedTrace.renormBytes > 0">
                · renormalized {{ selectedTrace.renormBytes }} byte{{ selectedTrace.renormBytes === 1 ? '' : 's' }}
                <span v-if="renormHex" class="text-emerald-400" data-testid="av1-ec-renorm">({{ renormHex }})</span>
              </template>
              <template v-else>· no renormalization</template>
            </p>

            <div class="mt-3" data-testid="av1-ec-probability">
              <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">selected symbol probability adapts</p>
              <div class="relative h-6">
                <div class="absolute inset-x-0 top-2 h-2 rounded bg-slate-800" />
                <div
                  class="absolute top-2 h-2 rounded bg-slate-600"
                  :style="{
                    left: `${Math.min(selectedTrace.probBefore, selectedTrace.probAfter) / 32768 * 100}%`,
                    width: `${Math.abs(selectedTrace.probAfter - selectedTrace.probBefore) / 32768 * 100}%`,
                  }"
                />
                <div
                  class="absolute top-0 h-6 w-0.5 bg-slate-400"
                  :style="{ left: `${selectedTrace.probBefore / 32768 * 100}%` }"
                  :title="`before: ${selectedTrace.probBefore}`"
                />
                <div
                  class="absolute top-0 h-6 w-0.5"
                  :class="selectedTrace.probAfter > selectedTrace.probBefore ? 'bg-sky-400' : 'bg-amber-400'"
                  :style="{ left: `${selectedTrace.probAfter / 32768 * 100}%` }"
                  :title="`after: ${selectedTrace.probAfter}`"
                />
                <span class="absolute left-0 top-5 font-mono text-[9px] text-slate-500">0</span>
                <span class="absolute right-0 top-5 font-mono text-[9px] text-slate-500">32768</span>
              </div>
              <p class="mt-1 font-mono text-[10px] text-slate-400">
                {{ selectedTrace.probBefore }} → {{ selectedTrace.probAfter }}
                ({{ selectedTrace.probAfter >= selectedTrace.probBefore ? '+' : '' }}{{ selectedTrace.probAfter - selectedTrace.probBefore }})
              </p>
            </div>
          </div>
          <div
            v-else
            class="flex h-full min-h-[120px] items-center justify-center rounded-lg border border-dashed border-slate-800 bg-slate-950/40 p-3 text-center text-[11px] text-slate-500"
            data-testid="av1-ec-empty"
          >
            <template v-if="traceLoading">re-deriving this scope's CDF rows…</template>
            <template v-else-if="traceError">CDF replay failed: {{ traceError }}</template>
            <template v-else-if="selectedEntry">
              {{ av1SymbolFieldName(selectedEntry.step.field) }} = {{ selectedEntry.step.value }} is a raw literal or has no arithmetic state.
            </template>
            <template v-else>No arithmetic symbol selected.</template>
          </div>
        </div>
      </section>
    </template>
    <p v-else class="rounded-lg border border-slate-800 bg-slate-950 p-4 text-xs text-slate-500">
      Open an AV1 sample and scrub to a block, partition or arithmetic symbol.
    </p>
  </div>
</template>