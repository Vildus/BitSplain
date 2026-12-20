<script setup lang="ts">
/**
 * The CABAC contexts view (the Contexts tab, for CABAC AVC samples —
 * the LZMA model panel's treatment): every context this decode
 * uses, as a grid of cells that drifts as the decode adapts them.
 * The states replay from the slice-QP init to the timeline cursor
 * (buildCabacStates — the bins carry their stateBefore, so the
 * replay is exact and self-checking). Clicking a cell jumps the
 * timeline to the context's NEXT use (its next bin).
 */
import { computed, toRaw } from 'vue'

import { useTimelineStore } from '@/stores/timeline-store'
import { useFileStore } from '@/stores/file-store'
import type { DecodeStep } from '@/lib/steps'
import { buildCabacStates, usedContexts, CABAC_FAMILIES, lpsProbability } from '@/lib/avc/cabac-views'

const timeline = useTimelineStore()
const fileStore = useFileStore()

const frame = computed(() => fileStore.activeAvcFrame)
const sliceQp = computed(() => frame.value?.cabacSliceQp ?? 0)

/** The RAW steps (see AvcCabacDetail — the flatten must not walk the
 *  reactive proxies). */
const rawSteps = computed<readonly DecodeStep[]>(() => toRaw(timeline.steps))

/** The contexts used — cached in the flattened timeline. */
const usedCtx = computed<Set<number>>(() => usedContexts(rawSteps.value))

const statesNow = computed(() => {
  if (!frame.value || frame.value.entropy !== 'cabac') return null
  try {
    return buildCabacStates(rawSteps.value, timeline.current, sliceQp.value)
  } catch {
    return null
  }
})

/** The context families with their used cells. */
const groups = computed(() => {
  const used = usedCtx.value
  if (!statesNow.value) return []
  return CABAC_FAMILIES.map((f) => ({
    family: f,
    cells: Array.from({ length: f.to - f.from + 1 }, (_, i) => f.from + i)
      .filter((ctxIdx) => used.has(ctxIdx))
      .map((ctxIdx) => {
        const ctx = statesNow.value![ctxIdx]!
        return {
          ctxIdx,
          state: ctx.state,
          valMps: ctx.valMps,
          /** The cell color: the LPS probability (0.5 → amber,
           *  toward 0 → sky). */
          pLps: lpsProbability(ctx.state),
        }
      }),
  })).filter((g) => g.cells.length > 0)
})

/** The contexts the CURRENT step is using (highlight). */
const activeCtx = computed<Set<number>>(() => {
  const step = timeline.currentStep
  const used = new Set<number>()
  if (step?.type === 'avc:cabac') {
    for (const b of step.bins) if (b.ctxIdx !== null) used.add(b.ctxIdx)
  } else if (step?.type === 'avc:mb') {
    for (const c of step.codes) for (const b of c.bins ?? []) if (b.ctxIdx !== null) used.add(b.ctxIdx)
  }
  return used
})

/** Jump to the context's next use from the cursor (its next bin). */
function jumpToNext(ctxIdx: number): void {
  const steps = rawSteps.value
  for (let i = timeline.current; i < steps.length; i++) {
    const s = steps[i] as DecodeStep
    if (s.type === 'avc:cabac') {
      if (s.bins.some((b) => b.ctxIdx === ctxIdx)) {
        timeline.goTo(i)
        return
      }
    } else if (s.type === 'avc:mb') {
      for (const c of s.codes) {
        if ((c.bins ?? []).some((b) => b.ctxIdx === ctxIdx)) {
          timeline.goTo(i)
          return
        }
      }
    }
  }
}
</script>

<template>
  <div v-if="statesNow" data-testid="avc-contexts-panel" class="flex h-full flex-col gap-3 overflow-y-auto p-4">
    <header>
      <h3 class="text-sm font-bold text-slate-200">The context set, learning</h3>
      <p class="mt-1 text-[11px] text-slate-500">
        {{ usedCtx.size }} contexts this decode uses, initialized at the slice QP
        ({{ sliceQp }}) and adapted by every bin — the grid below is their state at the timeline cursor.
        Scrub the timeline and watch them drift. Click a cell to jump to its next use.
      </p>
    </header>

    <section v-for="group of groups" :key="group.family.key" class="rounded-xl border border-slate-800 bg-slate-900/40 p-3">
      <h4 class="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <span class="text-[10px] font-semibold uppercase tracking-wider text-slate-500">{{ group.family.label }}</span>
        <span class="font-mono text-[10px] normal-case text-slate-500">{{ group.cells.length }} contexts</span>
      </h4>
      <p class="mb-2 text-[10px] text-slate-500">
        increment: {{ group.family.inc }}
      </p>
      <div class="flex flex-wrap gap-1" :data-testid="`avc-contexts-${group.family.key}`">
        <button
          v-for="cell of group.cells"
          :key="cell.ctxIdx"
          type="button"
          class="h-8 w-10 rounded border font-mono text-[9px] leading-none"
          :class="[
            activeCtx.has(cell.ctxIdx) ? 'border-slate-300 ring-1 ring-slate-300' : 'border-slate-700 hover:border-slate-500',
          ]"
          :style="{
            backgroundColor: `color-mix(in oklab, ${cell.pLps > 0.25 ? 'rgb(217 119 6)' : 'rgb(14 165 233)'} ${Math.max(8, (1 - cell.pLps * 2) * 62)}%, rgb(15 23 42))`,
          }"
          :title="`context ${cell.ctxIdx}: state ${cell.state}, MPS = ${cell.valMps}, P(LPS) ≈ ${(cell.pLps * 100).toFixed(1)}% — click to jump to its next use`"
          :data-testid="`avc-ctx-${cell.ctxIdx}`"
          @click="jumpToNext(cell.ctxIdx)"
        >
          <span class="block text-slate-300">{{ cell.ctxIdx }}</span>
          <span class="block text-slate-400">{{ cell.state }}{{ cell.valMps ? '¹' : '⁰' }}</span>
        </button>
      </div>
    </section>

    <p class="text-[10px] text-slate-500">
      cell color = the state's estimated P(LPS) (Table 9-44's rLps over the widest range: state 0 ≈ 50%
      → amber, state 63 ≈ 0.4% → deep sky) · ⁰/¹ = the MPS symbol · the ring marks the current step's contexts.
    </p>
  </div>

  <p v-else data-testid="avc-contexts-empty" class="p-4 text-xs text-slate-500">
    The context grid follows a CABAC decode — open a CABAC-coded video sample first.
  </p>
</template>
