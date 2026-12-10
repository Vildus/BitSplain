<script setup lang="ts">
import { computed } from 'vue'

import type { FseTableInfo } from '@/lib/zstd/fse'

const props = defineProps<{
  table: FseTableInfo
  /** How many symbols' probabilities have been read so far ('all' = fully revealed). */
  revealedSymbols: number | 'all'
  /** States to highlight (the live FSE states for the current timeline step). */
  activeStates: number[]
  /** Extra hint: symbols that produced the current sequence. */
  activeSymbols?: number[]
  /** Parked states: alive but not currently decoding (the interleaved sibling stream). */
  parkedStates?: number[]
}>()

const activeSet = computed(() => new Set(props.activeStates))
const activeSymbolSet = computed(() => new Set(props.activeSymbols ?? []))
const parkedSet = computed(() => new Set(props.parkedStates ?? []))

/** A cell is filled once its symbol's probability has been read. */
function isRevealed(symbol: number): boolean {
  if (props.revealedSymbols === 'all') return true
  return symbol < props.revealedSymbols
}

function cellClasses(stateIndex: number, symbol: number): string[] {
  const classes = ['relative', 'flex', 'h-8', 'flex-col', 'items-center', 'justify-center', 'rounded-sm', 'border']
  if (!isRevealed(symbol)) {
    classes.push('border-slate-800/60', 'bg-slate-900/40')
    return classes
  }
  const isActive = activeSet.value.has(stateIndex)
  const isParked = parkedSet.value.has(stateIndex)
  const isCurrentSymbol = activeSymbolSet.value.has(symbol)
  if (isActive) {
    classes.push('border-sky-200', 'ring-2', 'ring-sky-400', 'z-10')
  } else if (isParked) {
    classes.push('border-amber-300/70', 'ring-1', 'ring-amber-400/50')
  } else if (isCurrentSymbol) {
    classes.push('border-sky-600/60')
  } else {
    classes.push('border-black/40')
  }
  return classes
}

function cellStyle(stateIndex: number, symbol: number): Record<string, string> {
  const hue = (symbol * 137.508) % 360
  if (!isRevealed(symbol)) return {}
  const isActive = activeSet.value.has(stateIndex)
  const isParked = parkedSet.value.has(stateIndex)
  const isCurrentSymbol = activeSymbolSet.value.has(symbol)
  return {
    backgroundColor: isActive
      ? `hsl(${hue}, 75%, 42%)`
      : isParked
        ? `hsl(${hue}, 55%, 32%)`
        : isCurrentSymbol
          ? `hsl(${hue}, 55%, 26%)`
          : `hsl(${hue}, 45%, 17%)`,
    color: `hsl(${hue}, 80%, ${isActive || isParked ? 90 : 78}%)`,
  }
}
</script>

<template>
  <div
    class="grid gap-px"
    style="grid-template-columns: repeat(auto-fill, minmax(26px, 1fr))"
    data-testid="fse-state-grid"
  >
    <div
      v-for="(state, i) in table.states"
      :key="i"
      :data-testid="`fse-cell-${i}`"
      :class="cellClasses(i, state.symbol)"
      :style="cellStyle(i, state.symbol)"
      :title="`state ${i} → symbol ${state.symbol}, read ${state.nbBits} bits, next state = ${state.baseline} + bits`"
    >
      <template v-if="isRevealed(state.symbol)">
        <span class="absolute left-0.5 top-0 text-[6px] leading-none opacity-60">{{ i }}</span>
        <span class="text-[11px] font-bold leading-none">{{ state.symbol }}</span>
        <span class="text-[6px] leading-none opacity-80">{{ state.nbBits }}b·{{ state.baseline }}</span>
      </template>
      <template v-else>
        <span class="absolute left-0.5 top-0 text-[6px] leading-none text-slate-700">{{ i }}</span>
      </template>
    </div>
  </div>
</template>
