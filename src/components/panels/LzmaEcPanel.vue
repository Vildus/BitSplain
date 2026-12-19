<script setup lang="ts">
/**
 * The LZMA range-coder view: the current SYMBOL's binary decisions,
 * walkable one bit at a time. The main timeline holds one step per
 * symbol (a flat bit-per-step log buried it — an 8 KB xz file was
 * 100k steps); the bits live inside the step as rcBits records, and
 * THIS tab is their timeline.
 */
import { computed, ref, watch } from 'vue'

import SubstepScrubber from '@/components/SubstepScrubber.vue'
import { stepDescription } from '@/lib/step-description'
import type { LzmaRcBitRecord } from '@/lib/steps'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

/** The symbol step at (or before) the cursor — the bits to walk. */
const symbolStep = computed(() => {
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

const bits = computed<LzmaRcBitRecord[]>(() => symbolStep.value?.rcBits ?? [])

/** The local bit cursor (tab-local — the main timeline owns arrows). */
const selected = ref(0)
watch(symbolStep, () => {
  selected.value = 0
})

const record = computed<LzmaRcBitRecord | null>(() => bits.value[selected.value] ?? null)

/** The decision's outcome interval: [0, bound) is bit 0, [bound, range) bit 1. */
const interval = computed(() => {
  const r = record.value
  if (!r) return null
  const range = r.rangeBefore
  const code = r.codeBefore
  const bound = r.bound
  const boundPct = range > 0 ? (bound / range) * 100 : 0
  const codePct = range > 0 ? (code / range) * 100 : 0
  // The chosen sub-interval, in percent of the pre-decision range.
  const chosen = r.bit === 0 ? { from: 0, to: boundPct } : { from: boundPct, to: 100 }
  // The state AFTER the decision (before renormalization).
  const rangeAfter0 = r.bit === 0 ? bound : range - bound
  const codeAfter0 = r.bit === 0 ? code : code - bound
  // Renormalization: each pulled byte shifts range and code 8 bits up.
  const rangeAfter = rangeAfter0 * 2 ** (8 * r.renormBytes)
  return { boundPct, codePct, chosen, rangeAfter0, codeAfter0, rangeAfter, share: range > 0 ? (rangeAfter0 / range) * 100 : 0 }
})

/** The probability adaptation bar (11-bit cells, 1..2047). */
const probPct = computed(() => {
  const r = record.value
  if (!r) return null
  return {
    before: (r.probBefore / 2048) * 100,
    after: (r.probAfter / 2048) * 100,
    up: r.probAfter > r.probBefore,
  }
})

/** The renormalized input bytes this decision pulled (hex). */
const renormBytes = computed<string | null>(() => {
  const r = record.value
  const bytes = fileStore.bytes
  if (!r || r.renormBytes === 0 || !bytes) return null
  const at = Math.floor(r.bitEnd / 8) - r.renormBytes
  if (at < 0 || at + r.renormBytes > bytes.length) return null
  return [...bytes.subarray(at, at + r.renormBytes)]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join(' ')
})

/** The state strip across the symbol: range shrinking, renorm points. */
const strip = computed(() =>
  bits.value.map((r, i) => ({
    i,
    // Log scale: bits 24..32 of range → 0..100% of the strip height.
    height: ((Math.log2(r.rangeBefore) - 24) / 8) * 100,
    renorm: r.renormBytes > 0,
    selected: i === selected.value,
    bit: r.bit,
  })),
)

function go(delta: number): void {
  selected.value = Math.min(bits.value.length - 1, Math.max(0, selected.value + delta))
}
</script>

<template>
  <div data-testid="lzma-ec-panel" class="flex h-full flex-col gap-3 overflow-y-auto p-4">
    <template v-if="symbolStep && bits.length > 0">
      <header class="shrink-0">
        <h3 class="text-sm font-bold text-slate-200">The range coder, bit by bit</h3>
        <p class="mt-1 font-mono text-[11px] text-slate-400">
          {{ stepDescription(symbolStep) }}
        </p>
        <p class="mt-0.5 text-[11px] text-slate-500">
          {{ bits.length }} binary decisions inside this symbol — one step per symbol on the
          timeline, the bits walk here. Click a decision or use the arrows.
        </p>
      </header>

      <div class="flex shrink-0 items-center gap-2">
        <button
          type="button"
          class="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-300 transition-colors hover:bg-slate-800 disabled:opacity-30"
          data-testid="lzma-ec-prev"
          :disabled="selected === 0"
          @click="go(-1)"
        >
          ← bit
        </button>
        <button
          type="button"
          class="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-300 transition-colors hover:bg-slate-800 disabled:opacity-30"
          data-testid="lzma-ec-next"
          :disabled="selected >= bits.length - 1"
          @click="go(1)"
        >
          bit →
        </button>
        <SubstepScrubber
          :count="bits.length"
          :current="selected"
          noun="decision"
          @select="selected = $event"
        />
      </div>

      <!-- The selected decision's interval. -->
      <section v-if="record && interval" class="shrink-0 rounded-xl border border-slate-800 bg-slate-900/40 p-3">
        <h4 class="mb-2 flex flex-wrap items-baseline justify-between gap-2 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          <span>the decision's interval — where the code landed</span>
          <span class="font-mono normal-case">
            range {{ record.rangeBefore.toLocaleString() }} · code {{ record.codeBefore.toLocaleString() }} ·
            {{ record.variable }}[{{ record.index }}] = {{ record.probBefore }} / 2048
          </span>
        </h4>
        <div class="relative h-10" data-testid="lzma-ec-interval">
          <!-- The full pre-decision range [0, range). -->
          <div class="absolute inset-x-0 top-3 h-2 rounded bg-slate-800" />
          <!-- The chosen sub-interval: [0, bound) → bit 0, [bound, range) → bit 1. -->
          <div
            class="absolute top-3 h-2 rounded"
            :class="record.bit === 0 ? 'bg-sky-500' : 'bg-amber-500'"
            :style="{ left: `${interval.chosen.from}%`, width: `${interval.chosen.to - interval.chosen.from}%` }"
          />
          <!-- The bound split. -->
          <div
            class="absolute top-1 h-6 w-0.5 bg-violet-400"
            :style="{ left: `${interval.boundPct}%` }"
            :title="`bound = (range >> 11) × prob = ${record.bound.toLocaleString()}`"
          />
          <!-- The code's position. -->
          <div
            class="absolute top-0 h-4 w-0.5 bg-emerald-400"
            :style="{ left: `${interval.codePct}%` }"
            :title="`code = ${record.codeBefore.toLocaleString()}`"
          />
          <span class="absolute left-0 top-7 font-mono text-[9px] text-slate-500">0</span>
          <span class="absolute right-0 top-7 font-mono text-[9px] text-slate-500">
            {{ record.rangeBefore.toLocaleString() }}
          </span>
          <span
            class="absolute top-7 -translate-x-1/2 font-mono text-[9px] text-violet-400"
            :style="{ left: `${interval.boundPct}%` }"
          >
            bound
          </span>
          <span
            class="absolute top-[-6px] -translate-x-1/2 font-mono text-[9px] text-emerald-400"
            :style="{ left: `${interval.codePct}%` }"
          >
            code
          </span>
          <span
            class="absolute top-7 -translate-x-1/2 font-mono text-[10px] font-bold"
            :class="record.bit === 0 ? 'text-sky-400' : 'text-amber-400'"
            :style="{ left: `${(interval.chosen.from + interval.chosen.to) / 2}%` }"
          >
            → bit {{ record.bit }}
          </span>
        </div>
        <p class="mt-2 font-mono text-[11px] leading-relaxed text-slate-400" data-testid="lzma-ec-math">
          bound = (range >> 11) × {{ record.probBefore }} = {{ record.bound.toLocaleString() }} ·
          code {{ record.codeBefore.toLocaleString() }} {{ record.bit === 0 ? '<' : '≥' }} bound →
          bit {{ record.bit }}, range :=
          {{ interval.rangeAfter0.toLocaleString() }} ({{ interval.share < 0.1 ? '<0.1' : interval.share.toFixed(1) }}%
          of the range)
          <template v-if="record.renormBytes > 0">
            · renormalize ×{{ record.renormBytes }}: range &lt;&lt;= {{ 8 * record.renormBytes }},
            code &lt;&lt;= {{ 8 * record.renormBytes }} | byte
            <span class="text-slate-200">{{ renormBytes }}</span>
          </template>
          <template v-else>· no renormalization (range still ≥ 2²⁴)</template>
        </p>
      </section>

      <!-- The probability adaptation. -->
      <section v-if="record && probPct" class="shrink-0 rounded-xl border border-slate-800 bg-slate-900/40 p-3">
        <h4 class="mb-2 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          the probability cell adapts — toward the bit it just saw (±1/32 of the gap to 0/2048)
        </h4>
        <div class="relative h-6" data-testid="lzma-ec-prob">
          <div class="absolute inset-x-0 top-2 h-2 rounded bg-slate-800" />
          <!-- The probability scale: 0 (bit 1 certain) … 2048 (bit 0 certain). -->
          <div
            class="absolute top-2 h-2 rounded bg-slate-600"
            :style="{ left: `${Math.min(probPct.before, probPct.after)}%`, width: `${Math.abs(probPct.after - probPct.before)}%` }"
          />
          <div
            class="absolute top-0 h-6 w-0.5 bg-slate-400"
            :style="{ left: `${probPct.before}%` }"
            :title="`before: ${record.probBefore}`"
          />
          <div
            class="absolute top-0 h-6 w-0.5"
            :class="probPct.up ? 'bg-sky-400' : 'bg-amber-400'"
            :style="{ left: `${probPct.after}%` }"
            :title="`after: ${record.probAfter}`"
          />
          <span class="absolute left-0 top-5 font-mono text-[9px] text-slate-500">0 (bit 1)</span>
          <span class="absolute left-1/2 top-5 -translate-x-1/2 font-mono text-[9px] text-slate-500">1024</span>
          <span class="absolute right-0 top-5 font-mono text-[9px] text-slate-500">2048 (bit 0)</span>
        </div>
        <p class="mt-2 font-mono text-[11px] text-slate-400">
          {{ record.variable }}[{{ record.index }}]:
          {{ record.probBefore }} → {{ record.probAfter }}
          ({{ probPct.up ? '+' : '' }}{{ record.probAfter - record.probBefore }})
          · {{ record.context }}
        </p>
      </section>

      <!-- The state strip: range shrinking across the symbol. -->
      <section class="shrink-0 rounded-xl border border-slate-800 bg-slate-900/40 p-3">
        <h4 class="mb-2 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          the symbol's range — shrinking, renormalizing back up
        </h4>
        <div class="flex h-16 items-end gap-[1px]" data-testid="lzma-ec-strip">
          <div
            v-for="cell of strip"
            :key="cell.i"
            class="group relative w-full cursor-pointer rounded-t-sm transition-opacity"
            :class="[
              cell.bit === 0 ? 'bg-sky-600' : 'bg-amber-600',
              cell.selected ? 'opacity-100 ring-1 ring-slate-300' : 'opacity-50 hover:opacity-80',
            ]"
            :style="{ height: `${Math.max(4, cell.height)}%` }"
            :title="`decision ${cell.i + 1}: range ${bits[cell.i]!.rangeBefore.toLocaleString()} (2^${Math.log2(bits[cell.i]!.rangeBefore).toFixed(1)})${cell.renorm ? `, renormalized ${bits[cell.i]!.renormBytes} byte(s)` : ''}`"
            @click="selected = cell.i"
          />
        </div>
        <p class="mt-1 text-[10px] text-slate-500">
          bar height = log₂(range) from 2²⁴ — every decision narrows it, renormalization
          (<span class="text-slate-300">every byte pulled from the input</span>) restores it.
        </p>
      </section>

      <!-- The bit list: the symbol's decisions. -->
      <section class="min-h-0 flex-1 overflow-y-auto rounded-xl border border-slate-800" data-testid="lzma-ec-bits">
        <table class="w-full font-mono text-[11px]">
          <thead class="sticky top-0 bg-slate-900 text-slate-500">
            <tr>
              <th class="px-2 py-1 text-left font-semibold">#</th>
              <th class="px-2 py-1 text-left font-semibold">context</th>
              <th class="px-2 py-1 text-left font-semibold">cell</th>
              <th class="px-2 py-1 text-left font-semibold">bit</th>
              <th class="px-2 py-1 text-left font-semibold">prob</th>
              <th class="px-2 py-1 text-left font-semibold">renorm</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="(r, i) of bits"
              :key="i"
              class="cursor-pointer border-t border-slate-800/60"
              :class="i === selected ? 'bg-sky-900/60 text-sky-100' : 'text-slate-300 hover:bg-slate-900'"
              @click="selected = i"
            >
              <td class="px-2 py-0.5 text-slate-500">{{ i + 1 }}</td>
              <td class="px-2 py-0.5">{{ r.context }}</td>
              <td class="px-2 py-0.5 text-slate-500">{{ r.variable }}[{{ r.index }}]</td>
              <td class="px-2 py-0.5 font-bold" :class="r.bit === 0 ? 'text-sky-400' : 'text-amber-400'">
                {{ r.bit }}
              </td>
              <td class="px-2 py-0.5">{{ r.probBefore }} → {{ r.probAfter }}</td>
              <td class="px-2 py-0.5 text-slate-500">
                {{ r.renormBytes === 0 ? '—' : `${r.renormBytes} B` }}
              </td>
            </tr>
          </tbody>
        </table>
      </section>
    </template>
    <p v-else class="p-2 text-xs text-slate-500">
      Scrub the timeline to a symbol step (a literal, a match) to walk the range-coder
      decisions inside it.
    </p>
  </div>
</template>
