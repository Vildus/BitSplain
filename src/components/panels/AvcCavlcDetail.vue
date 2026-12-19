<script setup lang="ts">
/**
 * The AVC codes view (Blocks & Codes tab): the entropy decoder's
 * decisions for the current timeline step.
 *
 * - An avc:mb step: the macroblock's own codes (mb_type, the mode
 *   signals, chroma mode, CBP through Table 9-4, qp delta) — walked
 *   one at a time with a local cursor (the main timeline owns the
 *   arrows), like the VP8 bool-decoder view.
 * - An avc:cavlc step (one VLC read): that code's anatomy — which
 *   table matched (the nC-selected coeff_token column, the
 *   total_zeros tzVlcIndex, the run_before zerosLeft column) with the
 *   matched entry highlighted, plus the block's other codes for
 *   context.
 *
 * At stage S5 this becomes the CABAC view's sibling: same tab, the
 * arithmetic engine instead of the VLC tables.
 */
import { computed, ref, watch } from 'vue'

import { useTimelineStore } from '@/stores/timeline-store'
import type { AvcCavlcStep, AvcMbStep, DecodeStep } from '@/lib/steps'
import {
  TOKEN_01, TOKEN_23, TOKEN_4p, TOKEN_8p, TOKEN_m1,
  TOTAL_ZEROS, TOTAL_ZEROS_CHROMA_DC, RUN_BEFORE,
} from '@/lib/avc/cavlc-tables'

const timeline = useTimelineStore()

const TABLE_NAMES: Record<string, string> = {
  '01': 'nC 0–1', '23': 'nC 2–3', '4p': 'nC 4–7', '8p': 'nC 8+', m1: 'chroma DC (nC −1)',
}

const mbStep = computed<AvcMbStep | null>(() => {
  const step = timeline.currentStep
  return step && step.type === 'avc:mb' ? step : null
})

const cavlcStep = computed<AvcCavlcStep | null>(() => {
  const step = timeline.currentStep
  return step && step.type === 'avc:cavlc' ? step : null
})

// ---- the MB's codes: a local cursor over step.codes ----

const codeCursor = ref(0)
watch(
  () => mbStep.value?.mbIndex ?? -1,
  () => {
    codeCursor.value = 0
  },
)

const currentCode = computed(() => mbStep.value?.codes[codeCursor.value] ?? null)

function stepCode(delta: number): void {
  const codes = mbStep.value?.codes
  if (!codes) return
  codeCursor.value = Math.min(codes.length - 1, Math.max(0, codeCursor.value + delta))
}

// ---- the VLC step's block context: the block's codes are
// contiguous on the timeline — collect them around the cursor. ----

const blockSteps = computed<AvcCavlcStep[]>(() => {
  const step = cavlcStep.value
  if (!step) return []
  const steps = timeline.steps
  const out: AvcCavlcStep[] = []
  for (let i = timeline.current; i >= 0; i--) {
    const s = steps[i] as DecodeStep
    if (s.type !== 'avc:cavlc') break
    if (s.mbIndex !== step.mbIndex || s.plane !== step.plane || s.block !== step.block) break
    out.unshift(s)
  }
  for (let i = timeline.current + 1; i < steps.length; i++) {
    const s = steps[i] as DecodeStep
    if (s.type !== 'avc:cavlc') break
    if (s.mbIndex !== step.mbIndex || s.plane !== step.plane || s.block !== step.block) break
    out.push(s)
  }
  return out
})

/** The block's coeff_token step (the block's opening read). */
const blockToken = computed(
  () => blockSteps.value.find((s) => s.kind === 'coeff-token') ?? null,
)

const isChromaDc = computed(() => cavlcStep.value?.isDc && (cavlcStep.value.plane === 1 || cavlcStep.value.plane === 2))

/** The table the current code read from, and its matched entry. */
const tableInfo = computed<null | {
  title: string
  entries: readonly (readonly number[])[]
  codeIndex: number
  columns: string[]
}>(() => {
  const step = cavlcStep.value
  if (!step) return null
  if (step.kind === 'coeff-token') {
    const tables: Record<string, readonly (readonly number[])[]> = {
      '01': TOKEN_01, '23': TOKEN_23, '4p': TOKEN_4p, '8p': TOKEN_8p, m1: TOKEN_m1,
    }
    const entries = tables[step.table ?? '01'] ?? TOKEN_01
    const codeIndex = entries.findIndex((e) => e[0] === step.code && e[1] === step.codeLen)
    return { title: `Table 9-5, the ${TABLE_NAMES[step.table ?? '01']} column`, entries, codeIndex, columns: ['code', 'trailing ones', 'total coefficients'] }
  }
  if (step.kind === 'total-zeros' && blockToken.value) {
    const entries = isChromaDc.value
      ? TOTAL_ZEROS_CHROMA_DC[blockToken.value.totalCoeff ?? 0] ?? []
      : TOTAL_ZEROS[blockToken.value.totalCoeff ?? 0] ?? []
    const codeIndex = entries.findIndex((e) => e[0] === step.code && e[1] === step.codeLen)
    return {
      title: isChromaDc.value
        ? `Table 9-9(a), chroma DC, totalCoeff ${blockToken.value.totalCoeff}`
        : `Table ${blockToken.value.totalCoeff! > 7 ? '9-8' : '9-7'}, tzVlcIndex ${blockToken.value.totalCoeff}`,
      entries,
      codeIndex,
      columns: ['code', '', 'total_zeros'],
    }
  }
  if (step.kind === 'run-before') {
    const entries = RUN_BEFORE[Math.min(step.zerosLeft ?? 1, 7)] ?? []
    const codeIndex = entries.findIndex((e) => e[0] === step.code && e[1] === step.codeLen)
    return { title: `Table 9-10, the zerosLeft ${step.zerosLeft! > 6 ? '> 6' : step.zerosLeft} column`, entries, codeIndex, columns: ['code', '', 'run_before'] }
  }
  return null
})

function binary(code: number | undefined, len: number): string {
  if (code === undefined) return ''
  return len === 0 ? '' : (code >>> 0).toString(2).padStart(len, '0')
}

const KIND_LABELS: Record<AvcCavlcStep['kind'], string> = {
  'coeff-token': 'token',
  t1: 't1 sign',
  level: 'level',
  'total-zeros': 'total_zeros',
  'run-before': 'run_before',
}
</script>

<template>
  <div v-if="mbStep || cavlcStep" data-testid="avc-codes-panel" class="space-y-4">
    <header class="flex items-baseline gap-3">
      <h3 class="text-sm font-bold text-slate-200">CAVLC</h3>
      <span v-if="mbStep" class="text-xs text-slate-500">
        the codes of macroblock ({{ mbStep.mbRow }},{{ mbStep.mbCol }}) — {{ mbStep.codes.length }} reads
      </span>
      <span v-else-if="cavlcStep" class="text-xs text-slate-500">
        {{ KIND_LABELS[cavlcStep.kind] }} of {{ cavlcStep.plane === 0 ? 'luma' : cavlcStep.plane === 1 ? 'Cb' : 'Cr' }}
        block {{ cavlcStep.block }}{{ cavlcStep.isDc ? ' DC' : '' }} (MB {{ cavlcStep.mbRow }},{{ cavlcStep.mbCol }})
      </span>
    </header>

    <!-- The macroblock's own codes: a scrub. -->
    <section v-if="mbStep && currentCode" data-testid="avc-mb-codes" class="space-y-3">
      <div class="flex items-center gap-2">
        <button
          class="rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-xs text-slate-300 hover:bg-slate-700"
          :disabled="codeCursor === 0"
          @click="stepCode(-1)"
        >← prev</button>
        <span class="text-xs text-slate-500">code {{ codeCursor + 1 }} of {{ mbStep.codes.length }}</span>
        <button
          class="rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-xs text-slate-300 hover:bg-slate-700"
          :disabled="codeCursor === mbStep.codes.length - 1"
          @click="stepCode(1)"
        >next →</button>
      </div>
      <ol class="max-h-64 space-y-0.5 overflow-y-auto text-xs">
        <li
          v-for="(c, i) in mbStep.codes"
          :key="i"
          class="flex cursor-pointer items-baseline gap-2 rounded px-1 py-0.5"
          :class="i === codeCursor ? 'bg-cyan-950 text-cyan-200' : 'text-slate-400 hover:bg-slate-800'"
          @click="codeCursor = i"
        >
          <span class="w-44 shrink-0 truncate font-mono">{{ c.field }}</span>
          <span class="w-32 shrink-0 text-center font-mono text-slate-500">{{ c.bits }}</span>
          <span class="truncate">{{ c.meaning }}</span>
        </li>
      </ol>
      <p class="text-xs text-slate-500">
        bit {{ currentCode.bitStart }}–{{ currentCode.bitEnd }} of the file — the Bit Stream view
        highlights the timeline step; these codes are its internals.
      </p>
    </section>

    <!-- One VLC read: the code's anatomy. -->
    <section v-if="cavlcStep" data-testid="avc-code-anatomy" class="space-y-3">
      <!-- The block's codes, current one highlighted (the block is
           these steps, contiguous on the timeline). -->
      <div v-if="blockSteps.length" class="flex flex-wrap gap-1 text-[10px]">
        <span
          v-for="(s, i) in blockSteps"
          :key="i"
          class="rounded border px-1.5 py-0.5 font-mono"
          :class="s === cavlcStep ? 'border-cyan-600 bg-cyan-950 text-cyan-200' : 'border-slate-700 text-slate-500'"
          :title="KIND_LABELS[s.kind]"
        >{{ KIND_LABELS[s.kind] }}{{ s.kind === 'level' || s.kind === 't1' ? ` ${s.value}` : s.kind === 'coeff-token' ? ` ${s.totalCoeff}c` : '' }}</span>
      </div>

      <dl class="grid grid-cols-[auto_1fr] items-baseline gap-x-3 gap-y-1 text-xs">
        <dt class="text-slate-500">code</dt>
        <dd class="font-mono text-slate-200">
          {{ cavlcStep.code !== undefined ? binary(cavlcStep.code, cavlcStep.codeLen) : `${cavlcStep.codeLen} bits` }}
          <span class="text-slate-500">({{ cavlcStep.codeLen }} bits)</span>
        </dd>
        <template v-if="cavlcStep.kind === 'coeff-token'">
          <dt class="text-slate-500">nC</dt>
          <dd>{{ cavlcStep.nC }} — {{ cavlcStep.totalCoeff }} coefficients, {{ cavlcStep.trailingOnes }} trailing ones</dd>
        </template>
        <template v-if="cavlcStep.kind === 'level'">
          <dt class="text-slate-500">level_prefix</dt>
          <dd>{{ cavlcStep.levelPrefix }} zeros + the terminating 1, then {{ cavlcStep.suffixLength }} suffix bits</dd>
          <dt class="text-slate-500">value</dt>
          <dd>{{ cavlcStep.value }}</dd>
        </template>
        <template v-if="cavlcStep.kind === 'total-zeros'">
          <dt class="text-slate-500">total_zeros</dt>
          <dd>{{ cavlcStep.totalZeros }}</dd>
        </template>
        <template v-if="cavlcStep.kind === 'run-before'">
          <dt class="text-slate-500">run</dt>
          <dd>{{ cavlcStep.run }} zeros — the coefficient lands at zigzag {{ cavlcStep.zigzag }} ({{ cavlcStep.zerosLeft }} were left)</dd>
        </template>
      </dl>

      <!-- The table the code came from, the matched entry highlighted. -->
      <div v-if="tableInfo" data-testid="avc-vlc-table" class="space-y-1">
        <h4 class="text-[10px] font-bold uppercase tracking-wider text-slate-500">{{ tableInfo.title }}</h4>
        <div class="max-h-48 overflow-y-auto rounded border border-slate-800">
          <table class="w-full text-xs">
            <thead class="sticky top-0 bg-slate-900 text-slate-500">
              <tr>
                <th v-for="c in tableInfo.columns" :key="c" class="px-2 py-1 text-left font-medium">{{ c }}</th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="(e, i) in tableInfo.entries"
                :key="i"
                :class="i === tableInfo.codeIndex ? 'bg-cyan-950 text-cyan-200' : 'text-slate-400'"
              >
                <td class="px-2 py-0.5 font-mono">{{ binary(e[0] as number, e[1] as number) }}</td>
                <td class="px-2 py-0.5">{{ e[2] }}</td>
                <td class="px-2 py-0.5">{{ e[3] ?? e[2] }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </section>
  </div>

  <p v-else data-testid="avc-codes-empty" class="p-4 text-xs text-slate-500">
    Scrub the timeline to a macroblock or one of its CAVLC codes — this view walks the entropy
    decoder's decisions (the codes tab's AVC view; CABAC gets its own here at stage S5).
  </p>
</template>
