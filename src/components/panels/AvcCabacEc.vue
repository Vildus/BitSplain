<script setup lang="ts">
/**
 * The CABAC EC strip — the arithmetic engine's state for one syntax
 * element's bins, inline in the codes tab (the user's call: the EC
 * indicator changes per substep, so it lives with the substepper).
 * The LZMA EC view's treatment: the selected bin's interval (the
 * split, the chosen sub-interval, the offset's position), the
 * context's probability adaptation (the state's LPS share), and the
 * range strip across the whole element.
 */
import { computed, ref, watch } from 'vue'

import SubstepScrubber from '@/components/SubstepScrubber.vue'
import type { AvcCodeBin } from '@/lib/steps'
import { binInterval, lpsProbability, familyOfCtx } from '@/lib/avc/cabac-views'

const props = defineProps<{
  bins: AvcCodeBin[]
  /** The engine state after the element's last bin (the strip's
   *  closing values). */
  rangeAfter: number
  offsetAfter: number
}>()

/** The local bin cursor (the main timeline owns arrows). */
const selected = ref(0)
watch(
  () => props.bins,
  () => {
    selected.value = 0
  },
)

const record = computed<AvcCodeBin | null>(() => props.bins[selected.value] ?? null)
const interval = computed(() => (record.value ? binInterval(record.value) : null))
const family = computed(() =>
  record.value?.ctxIdx !== null && record.value?.ctxIdx !== undefined ? familyOfCtx(record.value.ctxIdx) : null,
)

function go(delta: number): void {
  selected.value = Math.min(props.bins.length - 1, Math.max(0, selected.value + delta))
}

/** The state AFTER this bin (the transition — bins carry before). */
const stateAfter = computed<number | null>(() => {
  const r = record.value
  if (!r || r.ctxIdx === null || r.stateBefore < 0) return null
  // The MPS/LPS transition tables (Table 9-45a/b): the next state.
  const next =
    props.bins[selected.value + 1]?.ctxIdx === r.ctxIdx
      ? props.bins[selected.value + 1]!.stateBefore
      : null
  return next
})

/** The state strip: range (log₂) per bin, renorm marks. */
const strip = computed(() =>
  props.bins.map((b, i) => ({
    i,
    height: ((Math.log2(b.rangeBefore) - 7.5) / 1.3) * 100,
    renorm: b.renormBits > 0,
    selected: i === selected.value,
    bin: b.bin,
  })),
)
</script>

<template>
  <div v-if="bins.length > 0" class="space-y-2 rounded-lg border border-slate-800 bg-slate-900/40 p-3" data-testid="avc-ec-strip">
    <div class="flex items-baseline justify-between gap-2">
      <h4 class="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
        the arithmetic engine — {{ bins.length }} bin{{ bins.length === 1 ? '' : 's' }} this element
      </h4>
      <span class="font-mono text-[10px] normal-case text-slate-500">
        after the last bin: range {{ rangeAfter }} · offset {{ offsetAfter }}
      </span>
    </div>

    <!-- The bin scrubber. -->
    <div class="flex items-center gap-2">
      <button
        type="button"
        class="rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-xs text-slate-300 hover:bg-slate-700 disabled:opacity-30"
        :disabled="selected === 0"
        data-testid="avc-ec-prev"
        @click="go(-1)"
      >← bin</button>
      <button
        type="button"
        class="rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-xs text-slate-300 hover:bg-slate-700 disabled:opacity-30"
        :disabled="selected >= bins.length - 1"
        data-testid="avc-ec-next"
        @click="go(1)"
      >bin →</button>
      <SubstepScrubber :count="bins.length" :current="selected" noun="bin" @select="selected = $event" />
    </div>

    <template v-if="record && interval">
      <!-- The selected bin's interval (the LZMA EC treatment). -->
      <div class="relative h-10" data-testid="avc-ec-interval">
        <!-- The full pre-bin range [0, range). -->
        <div class="absolute inset-x-0 top-3 h-2 rounded bg-slate-800" />
        <!-- The chosen sub-interval: the MPS's lower or the LPS's upper. -->
        <div
          class="absolute top-3 h-2 rounded"
          :class="record.bin === record.valMps ? 'bg-sky-500' : 'bg-amber-500'"
          :style="{ left: `${interval.chosenFrom}%`, width: `${interval.chosenTo - interval.chosenFrom}%` }"
        />
        <!-- The MPS/LPS split. -->
        <div
          class="absolute top-1 h-6 w-0.5 bg-violet-400"
          :style="{ left: `${interval.boundPct}%` }"
          :title="`the split: range − rLPS = ${record.rangeBefore - record.rLps}`"
        />
        <!-- The offset's position. -->
        <div
          class="absolute top-0 h-4 w-0.5 bg-emerald-400"
          :style="{ left: `${interval.offsetPct}%` }"
          :title="`offset = ${record.offsetBefore} of range ${record.rangeBefore}`"
        />
        <span class="absolute left-0 top-7 font-mono text-[9px] text-slate-500">0</span>
        <span class="absolute right-0 top-7 font-mono text-[9px] text-slate-500">{{ record.rangeBefore }}</span>
        <span
          class="absolute top-[-6px] -translate-x-1/2 font-mono text-[9px] text-emerald-400"
          :style="{ left: `${interval.offsetPct}%` }"
        >offset</span>
        <span
          class="absolute top-7 -translate-x-1/2 font-mono text-[10px] font-bold"
          :class="record.bin === record.valMps ? 'text-sky-400' : 'text-amber-400'"
          :style="{ left: `${(interval.chosenFrom + interval.chosenTo) / 2}%` }"
        >→ {{ record.bin === record.valMps ? 'MPS' : 'LPS' }}</span>
      </div>

      <!-- The math line. -->
      <p class="font-mono text-[11px] leading-relaxed text-slate-400" data-testid="avc-ec-math">
        <template v-if="record.ctxIdx !== null">
          context <span class="text-slate-200">{{ record.ctxIdx }}</span>
          <template v-if="family"> ({{ family.label }})</template> · state {{ record.stateBefore }}
          (P(LPS) ≈ {{ (lpsProbability(record.stateBefore) * 100).toFixed(1) }}%) · MPS = {{ record.valMps }}
        </template>
        <template v-else>
          <span class="text-slate-200">bypass</span> — equal probability, no context · the interval halves
        </template>
        · bin <span :class="record.bin === record.valMps ? 'text-sky-300' : 'text-amber-300'">{{ record.bin }}</span>
        → the {{ record.bin === record.valMps ? 'MPS' : 'LPS' }} sub-interval
        ({{ (interval.share * 100).toFixed(1) }}% of the range)
        <template v-if="record.renormBits > 0">
          · renormalize ×{{ record.renormBits }}: range &lt;&lt;= {{ record.renormBits }}
        </template>
        <template v-else>· no renormalization (range still ≥ 256)</template>
      </p>

      <!-- The state's adaptation: before → after on the LPS-probability
           scale (the LZMA probability block's analog). -->
      <div v-if="record.ctxIdx !== null && stateAfter !== null" class="relative h-6" data-testid="avc-ec-state">
        <div class="absolute inset-x-0 top-2 h-2 rounded bg-slate-800" />
        <!-- The two states' LPS probabilities (state 0 = 50%, 63 = ~0.4%). -->
        <div
          class="absolute top-2 h-2 rounded bg-slate-600"
          :style="{
            left: `${Math.min(lpsProbability(record.stateBefore), lpsProbability(stateAfter)) * 200}%`,
            width: `${Math.abs(lpsProbability(stateAfter) - lpsProbability(record.stateBefore)) * 200}%`,
          }"
        />
        <div
          class="absolute top-0 h-6 w-0.5 bg-slate-400"
          :style="{ left: `${lpsProbability(record.stateBefore) * 200}%` }"
          :title="`state before: ${record.stateBefore}`"
        />
        <div
          class="absolute top-0 h-6 w-0.5"
          :class="stateAfter > record.stateBefore ? 'bg-sky-400' : 'bg-amber-400'"
          :style="{ left: `${lpsProbability(stateAfter) * 200}%` }"
          :title="`state after: ${stateAfter}`"
        />
        <span class="absolute left-0 top-5 font-mono text-[9px] text-slate-500">state 0 (50/50)</span>
        <span class="absolute right-0 top-5 font-mono text-[9px] text-slate-500">state 63 (certain)</span>
      </div>
      <p v-else-if="record.ctxIdx !== null" class="font-mono text-[10px] text-slate-600" data-testid="avc-ec-state-static">
        the context state after this bin is on the next bin's record (or the read's end)
      </p>
    </template>

    <!-- The range strip across the element. -->
    <div class="flex h-14 items-end gap-[1px]" data-testid="avc-ec-rangestrip">
      <div
        v-for="cell of strip"
        :key="cell.i"
        class="group relative w-full cursor-pointer rounded-t-sm transition-opacity"
        :class="[
          cell.bin === 1 ? 'bg-sky-600' : 'bg-amber-600',
          cell.selected ? 'opacity-100 ring-1 ring-slate-300' : 'opacity-50 hover:opacity-80',
        ]"
        :style="{ height: `${Math.max(4, cell.height)}%` }"
        :title="`bin ${cell.i + 1}: ${cell.bin}${cell.renorm ? `, renormalized ×${bins[cell.i]!.renormBits}` : ''}`"
        @click="selected = cell.i"
      />
    </div>
    <p class="text-[10px] text-slate-500">
      bar height = log₂(range) — every bin narrows it, renormalization
      (<span class="text-slate-300">the shifts that consume input bits</span>) restores it toward 510.
      Click a bin to walk it.
    </p>
  </div>
</template>
