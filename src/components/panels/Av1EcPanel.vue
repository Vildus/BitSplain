<script setup lang="ts">
/** AV1 arithmetic-coder inspector (keyframe stage). The timeline's
 *  av1:symbol steps carry the selected symbol's context/probability/
 *  range; full CDF-row replay is a later stage and is named here. */
import { computed, toRaw } from 'vue'

import { av1SymbolFieldName } from '@/lib/av1/field-names'
import type { Av1SymbolStep, DecodeStep } from '@/lib/steps'
import { useTimelineStore } from '@/stores/timeline-store'

const timeline = useTimelineStore()
const current = computed(() => timeline.currentStep)
const symbol = computed<Av1SymbolStep | null>(() =>
  current.value?.type === 'av1:symbol' ? current.value : null,
)

/** Symbol indices, flattened once per raw step array. A cursor move
 *  must not walk a six-figure step log through Vue's proxies (the
 *  deep-proxy rule): the index is a tight typed-array binary search,
 *  cached on the raw array like the CABAC timeline views. */
const symbolIndexCache = new WeakMap<object, Uint32Array>()
function symbolIndices(steps: DecodeStep[]): Uint32Array {
  const cached = symbolIndexCache.get(steps)
  if (cached) return cached
  const found: number[] = []
  for (let i = 0; i < steps.length; i++) {
    if (steps[i]?.type === 'av1:symbol') found.push(i)
  }
  const indices = Uint32Array.from(found)
  symbolIndexCache.set(steps, indices)
  return indices
}

/** The nearest symbol steps around the cursor. */
const nearby = computed(() => {
  const steps = toRaw(timeline.steps) as DecodeStep[]
  const indices = symbolIndices(steps)
  let lo = 0
  let hi = indices.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (indices[mid]! < timeline.current) lo = mid + 1
    else hi = mid
  }
  const from = Math.max(0, lo - 8)
  const to = Math.min(indices.length, lo + 8)
  const out: { index: number; step: Av1SymbolStep }[] = []
  for (let i = from; i < to; i++) {
    const index = indices[i]!
    out.push({ index, step: steps[index] as Av1SymbolStep })
  }
  return out
})

function pct(q15: number): string {
  return `${((q15 / 32768) * 100).toFixed(2)}%`
}
</script>

<template>
  <div data-testid="av1-ec-panel" class="space-y-3 p-4 text-xs">
    <section class="rounded-lg border border-slate-800 bg-slate-950/50 p-3">
      <h3 class="text-[10px] uppercase tracking-wider text-slate-500">arithmetic-coded symbol</h3>
      <template v-if="symbol">
        <p class="mt-2 text-sm text-slate-200" data-testid="av1-ec-field">
          {{ av1SymbolFieldName(symbol.field) }} = {{ symbol.value }}
        </p>
        <dl class="mt-2 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[11px]">
          <dt class="text-slate-500">CDF context</dt><dd class="font-mono text-slate-300">{{ symbol.context }}</dd>
          <dt class="text-slate-500">symbol probability</dt><dd class="font-mono text-slate-300">{{ symbol.cdf }} ({{ pct(symbol.cdf) }})</dd>
          <dt class="text-slate-500">range after symbol</dt><dd class="font-mono text-slate-300">{{ symbol.range }}</dd>
          <dt class="text-slate-500">CDF adaptation count</dt><dd class="font-mono text-slate-300">{{ symbol.count }}</dd>
          <dt class="text-slate-500">tile / block</dt><dd class="font-mono text-slate-300">{{ symbol.tileIndex }} / {{ symbol.blockIndex }}</dd>
          <dt class="text-slate-500">bit usage</dt><dd class="font-mono text-slate-300">{{ symbol.bitStart }}–{{ symbol.bitEnd }}</dd>
        </dl>
      </template>
      <p v-else class="mt-2 text-slate-500" data-testid="av1-ec-empty">
        The cursor is not on an arithmetic-coded syntax element. Scrub to an
        <span class="font-mono">av1:symbol</span> step.
      </p>
    </section>

    <section class="rounded-lg border border-slate-800 bg-slate-950/50 p-3">
      <h3 class="text-[10px] uppercase tracking-wider text-slate-500">nearby symbols</h3>
      <ul class="mt-2 space-y-0.5 font-mono text-[11px]">
        <li v-for="entry in nearby" :key="entry.index">
          <button
            type="button"
            class="w-full rounded px-2 py-0.5 text-left transition-colors"
            :class="entry.index === timeline.current ? 'bg-sky-950/50 text-sky-200' : 'text-slate-400 hover:bg-slate-800'"
            :data-testid="`av1-ec-symbol-${entry.index}`"
            @click="timeline.goTo(entry.index)"
          >
            <span class="text-slate-600">{{ entry.index }}</span>
            {{ av1SymbolFieldName(entry.step.field) }} = {{ entry.step.value }}
            <span class="text-slate-600">· ctx {{ entry.step.context }} · p {{ entry.step.cdf }}</span>
          </button>
        </li>
      </ul>
      <p class="mt-2 text-[10px] text-slate-600">
        CDF-row replay is a later stage; these are the per-symbol facts
        recorded in the step log.
      </p>
    </section>
  </div>
</template>
