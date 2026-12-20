<script setup lang="ts">
/**
 * The CABAC codes view (Blocks & Codes tab for CABAC samples — the
 * entropy-mode sibling of AvcCavlcDetail, dispatched by the file
 * store's avcSampleCabac): the arithmetic decoder's decisions for
 * the current timeline step, with the EC indicator INLINE (the
 * user's call — it changes per substep, so it lives with the
 * substepper, the LZMA EC view's treatment).
 *
 * - An avc:mb step: the macroblock's header codes (mb_type, the mode
 *   signals, chroma mode, CBP, qp delta) walked one at a time with
 *   the shared substep scrubber — each code's anatomy is its BINS
 *   (the context chips with their increments), the binarization, and
 *   what the value maps through (Table 7-11, the mode derivations —
 *   the entropy-independent meanings stay; the CBP is the bin
 *   pattern itself, not Table 9-4).
 * - An avc:cabac step (one residual read): the read's anatomy (the
 *   fixed deactivating rows), the block's reads as chips, and the
 *   same EC strip.
 * - The context table (the tables slot): the context families —
 *   which ctxIdx this element used, its (m, n) init, the state now
 *   (replayed to the cursor — the Contexts tab's shared builder).
 */
import { computed, ref, watch, toRaw } from 'vue'

import SubstepScrubber from '@/components/SubstepScrubber.vue'
import AvcCabacEc from './AvcCabacEc.vue'
import { useTimelineStore } from '@/stores/timeline-store'
import { useFileStore } from '@/stores/file-store'
import type { AvcCabacStep, AvcMbStep, AvcCodeBin, DecodeStep } from '@/lib/steps'
import { INTRA_16x16_MODES, INTRA_4x4_MODES, INTRA_CHROMA_MODES } from '@/lib/avc/mb-layer'
import { buildCabacStates, usedContexts, CABAC_FAMILIES } from '@/lib/avc/cabac-views'

const timeline = useTimelineStore()
const fileStore = useFileStore()

/** The RAW steps array — the views' flattened-timeline cache keys on
 *  it, and the flatten must not walk Vue's reactive proxies (a real
 *  frame's half-million bins through proxies was the 0.5 s/step
 *  freeze). */
const rawSteps = computed<readonly DecodeStep[]>(() => toRaw(timeline.steps))

const mbStep = computed<AvcMbStep | null>(() => {
  const step = timeline.currentStep
  return step && step.type === 'avc:mb' ? step : null
})

const readStep = computed<AvcCabacStep | null>(() => {
  const step = timeline.currentStep
  return step && step.type === 'avc:cabac' ? step : null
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

/** The mb_type mapping (Table 7-11 — entropy-independent). */
const MB_TYPE_ROWS: { codeNum: number; type: string; detail: string }[] = [
  { codeNum: 0, type: 'I_NxN', detail: '4×4 (or 8×8) intra — the modes follow per block' },
  ...Array.from({ length: 24 }, (_, i) => i + 1).map((x) => ({
    codeNum: x,
    type: 'I_16x16',
    detail: `${INTRA_16x16_MODES[(x - 1) % 4]} prediction · chroma CPM ${((x - 1) >> 2) % 3} · luma AC ${x >= 13 ? 'on' : 'off'}`,
  })),
  { codeNum: 25, type: 'I_PCM', detail: 'the samples follow raw' },
]

/** The selected MB code's context-increment derivation — read from
 *  the bins' ctxIdx values (the recorded truth, not a guess). */
const ctxDerivation = computed<string | null>(() => {
  const c = currentCode.value
  const bins = c?.bins ?? []
  if (bins.length === 0) return null
  const firstCtx = bins[0]!.ctxIdx
  if (firstCtx === null) return null
  if (c!.field === 'mb_type') {
    const nctx = firstCtx - 3
    return `ctxIdxInc = ${nctx} — the left ${nctx & 1 ? 'IS' : 'is not'} I_16x16, the top ${nctx >= 2 ? 'IS' : 'is not'} (context ${firstCtx})`
  }
  if (c!.field === 'intra_chroma_pred_mode') {
    const nctx = firstCtx - 64
    return `ctxIdxInc = ${nctx} — the neighbors' chroma modes being non-DC (context ${firstCtx})`
  }
  if (c!.field === 'mb_qp_delta') {
    return firstCtx <= 61
      ? `the first bin's context ${firstCtx}: the previous macroblock changed the quantizer`
      : `the suffix bins' context ${firstCtx} (the unary run)`
  }
  if (c!.field === 'coded_block_pattern') {
    return `one context bin per 8×8 quadrant (73–84), each seeing the neighbors' CBP bits and this pattern's own bits so far`
  }
  if (/^intra[48]x[48]_pred_mode/.test(c!.field)) {
    return `fixed contexts: 68 = the "use the predicted mode" flag, 69 = the 3 rem bits`
  }
  if (c!.field === 'transform_size_8x8_flag') {
    const nctx = firstCtx - 399
    return `ctxIdxInc = ${nctx} — the left/top macroblocks using 8×8 transforms (context ${firstCtx})`
  }
  return null
})

/** The mode names for the derivation display. */
function modeName(kind: '4x4' | '8x8', mode: number): string {
  return (kind === '4x4' ? INTRA_4x4_MODES : INTRA_4x4_MODES)[mode] ?? `mode ${mode}`
}

// ---- the read step's block context: the block's reads are
//      contiguous on the timeline — collect them around the cursor. ----

const blockReads = computed<AvcCabacStep[]>(() => {
  const step = readStep.value
  if (!step) return []
  const steps = timeline.steps
  const out: AvcCabacStep[] = []
  for (let i = timeline.current; i >= 0; i--) {
    const s = steps[i] as DecodeStep
    if (s.type !== 'avc:cabac') break
    if (s.mbIndex !== step.mbIndex || s.plane !== step.plane || s.block !== step.block) break
    out.unshift(s)
  }
  for (let i = timeline.current + 1; i < steps.length; i++) {
    const s = steps[i] as DecodeStep
    if (s.type !== 'avc:cabac') break
    if (s.mbIndex !== step.mbIndex || s.plane !== step.plane || s.block !== step.block) break
    out.push(s)
  }
  return out
})

const READ_LABELS: Record<AvcCabacStep['kind'], string> = {
  cbf: 'cbf',
  sig: 'sig',
  last: 'last',
  level: 'level',
}

/** The read's context-increment derivation (the honest "why this
 *  context" for residual reads). */
const readCtxDerivation = computed<string | null>(() => {
  const s = readStep.value
  if (!s) return null
  if (s.kind === 'cbf') {
    return `ctxIdxInc = ${s.leftCoded ? 1 : 0} + 2 × ${s.topCoded ? 1 : 0} — the left block ${s.leftCoded ? 'carries' : 'is empty'}, the top ${s.topCoded ? 'carries' : 'is empty'} (nnz > 0)`
  }
  if (s.kind === 'sig' || s.kind === 'last') {
    return s.cat === 5
      ? 'the scan position maps through the 8×8 offset table (15 contexts over 64 positions)'
      : `the scan position (position ${s.position} → its own context — low positions are coded more often)`
  }
  return `the level NODE context ${s.nodeCtx} — how big the recent levels were (small levels are common, so the node tracks it)`
})

// ---- the context table (the tables slot): the families, their
//      (m, n) init, the state at the cursor. ----

const frame = computed(() => fileStore.activeAvcFrame)
const sliceQp = computed(() => frame.value?.cabacSliceQp ?? 0)

/** The contexts the current element used (auto-follow) — or ALL
 *  used contexts when nothing is selected. */
const activeCtx = computed<Set<number>>(() => {
  const bins: AvcCodeBin[] = []
  if (readStep.value) bins.push(...readStep.value.bins)
  else if (currentCode.value) bins.push(...(currentCode.value.bins ?? []))
  const used = new Set<number>()
  for (const b of bins) if (b.ctxIdx !== null) used.add(b.ctxIdx)
  return used
})

/** Every context this decode uses (the table's full row set —
 *  cached in the flattened timeline, one walk per scope). */
const usedCtx = computed<Set<number>>(() => usedContexts(rawSteps.value))

/** The states at the cursor (the shared replay — the Contexts tab's
 *  builder, pinned by its own unit test). */
const statesNow = computed(() => {
  if (!frame.value || frame.value.entropy !== 'cabac') return null
  try {
    return buildCabacStates(rawSteps.value, timeline.current, sliceQp.value)
  } catch {
    return null
  }
})

/** The context table rows: only USED contexts, grouped by family. */
const contextRows = computed(() =>
  CABAC_FAMILIES.map((f) => ({
    family: f,
    rows: Array.from({ length: f.to - f.from + 1 }, (_, i) => f.from + i)
      .filter((ctxIdx) => usedCtx.value.has(ctxIdx))
      .map((ctxIdx) => ({ ctxIdx })),
  })).filter((g) => g.rows.length > 0),
)

const planeName = (plane: 0 | 1 | 2): string => (plane === 0 ? 'luma' : plane === 1 ? 'Cb' : 'Cr')
</script>

<template>
  <div v-if="mbStep || readStep" data-testid="avc-cabac-panel" class="space-y-4">
    <header class="flex items-baseline gap-3">
      <h3 class="text-sm font-bold text-slate-200">CABAC</h3>
      <span v-if="mbStep" class="text-xs text-slate-500">
        the bins of macroblock ({{ mbStep.mbRow }},{{ mbStep.mbCol }}) — {{ mbStep.codes.length }} header elements
      </span>
      <span v-else-if="readStep" class="text-xs text-slate-500">
        {{ READ_LABELS[readStep.kind] }} of {{ planeName(readStep.plane) }} block {{ readStep.block }}{{ readStep.isDc ? ' DC' : '' }} (MB {{ readStep.mbRow }},{{ readStep.mbCol }})
      </span>
    </header>

    <!-- The macroblock's header codes: a scrub. -->
    <section v-if="mbStep && currentCode" data-testid="avc-cabac-mb-codes" class="space-y-3">
      <div class="flex items-center gap-2">
        <button
          class="rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-xs text-slate-300 hover:bg-slate-700"
          :disabled="codeCursor === 0"
          @click="stepCode(-1)"
        >← prev</button>
        <button
          class="rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-xs text-slate-300 hover:bg-slate-700"
          :disabled="codeCursor === mbStep.codes.length - 1"
          @click="stepCode(1)"
        >next →</button>
        <SubstepScrubber
          :count="mbStep.codes.length"
          :current="codeCursor"
          noun="code"
          @select="codeCursor = $event"
        />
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
          <span class="w-32 shrink-0 text-center font-mono text-emerald-300" title="the decoded bins, not file bits">{{ c.bits || '—' }}</span>
          <span class="truncate">{{ c.meaning }}</span>
        </li>
      </ol>

      <!-- The selected code's anatomy: the bins ARE the code. -->
      <div class="space-y-2 rounded-lg border border-slate-800 bg-slate-900/40 p-3" data-testid="avc-cabac-code-anatomy">
        <p class="font-mono text-[11px] text-slate-300">
          <span class="text-sky-300">{{ currentCode.field }}</span> —
          {{ currentCode.bins?.length ?? 0 }} bin{{ (currentCode.bins?.length ?? 0) === 1 ? '' : 's' }}
          <span class="text-emerald-300">{{ currentCode.bits }}</span>
          → {{ currentCode.value }} — {{ currentCode.meaning }}
        </p>
        <p v-if="ctxDerivation" class="text-[11px] text-slate-400" data-testid="avc-cabac-ctx-derivation">
          {{ ctxDerivation }}
        </p>

        <!-- The intra-mode codes: the mpm derivation (flag + rem). -->
        <div
          v-if="currentCode.derivation"
          class="rounded border border-slate-800 bg-slate-950 p-2 font-mono text-[11px] text-slate-400"
          data-testid="avc-mode-derivation"
        >
          <p>
            left neighbor A:
            <span class="text-slate-200">{{
              currentCode.derivation.a === null ? '— unavailable' : `mode ${currentCode.derivation.a} (${modeName('4x4', currentCode.derivation.a)})`
            }}</span>
            · top neighbor B:
            <span class="text-slate-200">{{
              currentCode.derivation.b === null ? '— unavailable' : `mode ${currentCode.derivation.b} (${modeName('4x4', currentCode.derivation.b)})`
            }}</span>
          </p>
          <p class="mt-1">
            predicted = min(A, B) = <span class="text-sky-300">{{ currentCode.derivation.pred }}</span>
            <template v-if="currentCode.derivation.rem >= 0">
              · rem <span class="text-amber-300">{{ currentCode.derivation.rem }}</span> →
              mode <span class="text-emerald-300">{{ currentCode.derivation.mode }}</span>
              ({{ modeName('4x4', currentCode.derivation.mode) }})
            </template>
            <template v-else>
              · the flag said "predicted" → mode
              <span class="text-emerald-300">{{ currentCode.derivation.mode }}</span>
            </template>
          </p>
        </div>

        <!-- mb_type: the Table 7-11 mapping (entropy-independent). -->
        <div v-if="currentCode.field === 'mb_type'" class="max-h-40 overflow-y-auto rounded border border-slate-800" data-testid="avc-mbtype-table">
          <table class="w-full text-xs">
            <thead class="sticky top-0 bg-slate-900 text-slate-500">
              <tr><th class="px-2 py-1 text-left font-medium">mb_type</th><th class="px-2 py-1 text-left font-medium">meaning (Table 7-11)</th></tr>
            </thead>
            <tbody>
              <tr
                v-for="row in MB_TYPE_ROWS"
                :key="row.codeNum"
                :class="row.codeNum === currentCode.value ? 'bg-cyan-950 text-cyan-200' : 'text-slate-400'"
              >
                <td class="px-2 py-0.5 font-mono">{{ row.codeNum }} — {{ row.type }}</td>
                <td class="px-2 py-0.5">{{ row.detail }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <!-- The chroma mode mapping. -->
        <div v-else-if="currentCode.field === 'intra_chroma_pred_mode'" class="rounded border border-slate-800" data-testid="avc-chroma-table">
          <table class="w-full text-xs">
            <thead class="bg-slate-900 text-slate-500">
              <tr><th class="px-2 py-1 text-left font-medium">chroma mode</th></tr>
            </thead>
            <tbody>
              <tr
                v-for="(name, i) in INTRA_CHROMA_MODES"
                :key="i"
                :class="i === currentCode.value ? 'bg-cyan-950 text-cyan-200' : 'text-slate-400'"
              >
                <td class="px-2 py-0.5 font-mono">{{ i }} — {{ name }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <!-- The CBP: the bins ARE the pattern (no Table 9-4 in CABAC). -->
        <p v-else-if="currentCode.field === 'coded_block_pattern'" class="text-[11px] leading-relaxed text-slate-500">
          The bins ARE the pattern: one context bin per 8×8 quadrant (bit 0 = top-left … bit 3 = bottom-right),
          then the chroma pair (0 = none, 10 = DC only, 11 = DC + AC). No table maps them — each bin IS its bit.
        </p>
        <!-- The qp delta: the UEG0 binarization. -->
        <p v-else-if="currentCode.field === 'mb_qp_delta'" class="text-[11px] leading-relaxed text-slate-500">
          UEG0 binarization: the first bin says "nonzero", the unary run counts the magnitude
          (codeNum k → the k-th of +1, −1, +2, −2 …), applied CUMULATIVELY within the slice.
          This read: {{ currentCode.value >= 0 ? '+' : '−' }}{{ Math.abs(currentCode.value) }}.
        </p>
      </div>

      <!-- The EC strip, inline with the substepper (the user's call). -->
      <AvcCabacEc
        v-if="currentCode.bins && currentCode.bins.length > 0"
        :bins="currentCode.bins"
        :range-after="currentCode.rangeAfter ?? 0"
        :offset-after="currentCode.offsetAfter ?? 0"
      />
    </section>

    <!-- One residual read: the anatomy. -->
    <section v-if="readStep" data-testid="avc-cabac-read-anatomy" class="space-y-3">
      <!-- The block's reads, current one highlighted (contiguous on
           the timeline; NEVER wraps — a horizontal scroller). -->
      <div class="flex gap-1 overflow-x-auto pb-1 text-[10px]" data-testid="avc-cabac-block-chips">
        <span
          v-for="(s, i) in blockReads"
          :key="i"
          class="shrink-0 whitespace-nowrap rounded border px-1.5 py-0.5 font-mono"
          :class="s === readStep ? 'border-cyan-600 bg-cyan-950 text-cyan-200' : 'border-slate-700 text-slate-500'"
          :title="`${READ_LABELS[s.kind]}${s.position !== undefined ? `[${s.position}]` : ''}`"
        >{{ READ_LABELS[s.kind] }}{{ s.kind === 'level' ? ` ${s.value}` : s.value === 1 ? '' : '₀' }}</span>
      </div>

      <!-- The anatomy rows — a FIXED set, the non-applicable ones
           DISABLED (dimmed, with the reason). -->
      <dl class="grid grid-cols-[auto_1fr] items-baseline gap-x-3 gap-y-1 text-xs" data-testid="avc-cabac-read-rows">
        <dt class="text-slate-500">read</dt>
        <dd class="font-mono text-slate-200">
          <template v-if="readStep.kind === 'cbf'">coded_block_flag = {{ readStep.value }}</template>
          <template v-else-if="readStep.kind === 'sig'">significant_coeff_flag[{{ readStep.position }}] = {{ readStep.value }}</template>
          <template v-else-if="readStep.kind === 'last'">last_significant_coeff_flag[{{ readStep.position }}] = {{ readStep.value }}</template>
          <template v-else>level[{{ readStep.position }}] = {{ readStep.value }}</template>
        </dd>

        <dt class="text-slate-500">decided</dt>
        <dd class="text-slate-300">
          <template v-if="readStep.kind === 'cbf'">{{ readStep.value === 1 ? 'the block carries coefficients — the significance map follows' : 'the block is empty — nothing follows' }}</template>
          <template v-else-if="readStep.kind === 'sig'">{{ readStep.value === 1 ? `a coefficient exists at scan position ${readStep.position}` : 'no coefficient here — the scan moves on' }}</template>
          <template v-else-if="readStep.kind === 'last'">{{ readStep.value === 1 ? `position ${readStep.position} is the LAST coefficient — the levels follow` : 'more significant positions follow' }}</template>
          <template v-else>the coefficient at scan position {{ readStep.position }} is {{ readStep.value }}</template>
        </dd>

        <dt class="text-slate-500">block</dt>
        <dd class="text-slate-300">{{ planeName(readStep.plane) }} {{ readStep.block }}{{ readStep.isDc ? ' DC' : '' }} — category {{ readStep.cat }} ({{ ['luma DC16', 'luma AC16', 'luma 4×4', 'chroma DC', 'chroma AC', 'luma 8×8'][readStep.cat] }})</dd>

        <template v-if="readStep.bins.some((b) => b.ctxIdx !== null)">
          <dt class="text-slate-500">context</dt>
          <dd class="text-slate-300">
            {{ readStep.bins.filter((b) => b.ctxIdx !== null).map((b) => b.ctxIdx).join(', ') }}
            <span v-if="readCtxDerivation" class="text-slate-500"> — {{ readCtxDerivation }}</span>
          </dd>
        </template>
        <template v-else>
          <dt class="text-slate-600">context</dt>
          <dd class="text-slate-600">a bypass read — equal probability, no context models these bins</dd>
        </template>

        <dt class="text-slate-500">bins</dt>
        <dd class="font-mono text-emerald-300">{{ readStep.bins.map((b) => b.bin).join('') }}</dd>
      </dl>

      <!-- The EC strip, inline (the same view the MB codes get). -->
      <AvcCabacEc :bins="readStep.bins" :range-after="readStep.rangeAfter" :offset-after="readStep.offsetAfter" />
    </section>

    <!-- The context table (the tables slot): the spec's fixed context
         set, the init (m, n), the state NOW (replayed to the cursor).
         Auto-follow: the current element's contexts highlighted. -->
    <section v-if="statesNow" class="space-y-2" data-testid="avc-context-table">
      <h4 class="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
        the context set — the spec's fixed table, initialized at the slice QP ({{ sliceQp }}), adapted by every bin
      </h4>
      <div class="max-h-56 space-y-3 overflow-y-auto rounded border border-slate-800 p-2">
        <div v-for="group of contextRows" :key="group.family.key">
          <p class="mb-1 font-mono text-[10px] text-slate-500">
            {{ group.family.label }}
            <span class="text-slate-600">· {{ group.family.inc }}</span>
          </p>
          <div class="flex flex-wrap gap-1">
            <span
              v-for="row of group.rows"
              :key="row.ctxIdx"
              class="rounded border px-1.5 py-0.5 font-mono text-[10px]"
              :class="activeCtx.has(row.ctxIdx) ? 'border-amber-500 bg-slate-800 text-amber-300' : 'border-slate-700 bg-slate-800 text-slate-400'"
              :title="`context ${row.ctxIdx}: state ${statesNow[row.ctxIdx]?.state} now, valMps ${statesNow[row.ctxIdx]?.valMps}`"
            >{{ row.ctxIdx }}: {{ statesNow[row.ctxIdx]?.state }}{{ statesNow[row.ctxIdx]?.valMps ? '¹' : '⁰' }}</span>
          </div>
        </div>
      </div>
      <p class="text-[10px] text-slate-500">
        state (0 = 50/50 … 63 = near-certain) · ⁰/¹ = the MPS symbol · amber = this element's contexts —
        the full drifting grid is the Contexts tab
      </p>
    </section>
  </div>

  <p v-else data-testid="avc-codes-empty" class="p-4 text-xs text-slate-500">
    Scrub the timeline to a macroblock or one of its reads — this view walks the arithmetic
    decoder's decisions, bin by bin.
  </p>
</template>
