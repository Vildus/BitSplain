<script setup lang="ts">
/**
 * The AVC codes view (Blocks & Codes tab): the entropy decoder's
 * decisions for the current timeline step.
 *
 * - An avc:mb step: the macroblock's own codes (mb_type, the mode
 *   signals, chroma mode, CBP through Table 9-4, qp delta) — walked
 *   one at a time with a local cursor + the shared substep scrubber
 *   (the main timeline owns the arrows), each code's ANATOMY shown:
 *   the bit decomposition (the flag+rem split, the Exp-Golomb
 *   leading-zeros/terminating-1/suffix) and what it maps through
 *   (Table 7-11, Table 9-4, the se mapping, the intra-mode
 *   derivation from the neighbors).
 * - An avc:cavlc step (one VLC read): that code's anatomy — the nC
 *   derivation for coeff_tokens, the level code's structured
 *   decomposition for levels — plus the block's other codes for
 *   context.
 * - The VLC tables (the JPEG DCT-tab treatment): one table view that
 *   never disappears — family chips (coeff_token / total_zeros /
 *   run_before) + variant chips (the nC column, the totalCoeff
 *   sub-table, the zerosLeft bucket), amber = the step's own, slate =
 *   pinned, sticky last-used; the shared HuffmanTableView (sorting,
 *   filtering) and the HuffmanTree with the matched code's path.
 *   CAVLC is not Huffman (the tables are fixed in the spec and
 *   context-selected) but every variant is a complete prefix code.
 *
 * At stage S5 this becomes the CABAC view's sibling: same tab, the
 * arithmetic engine instead of the VLC tables.
 */
import { computed, ref, watch } from 'vue'

import HuffmanTableView from '@/components/HuffmanTableView.vue'
import HuffmanTree from '@/components/HuffmanTree.vue'
import SubstepScrubber from '@/components/SubstepScrubber.vue'
import AutoFollowChip from '@/components/AutoFollowChip.vue'
import { useTimelineStore } from '@/stores/timeline-store'
import type { AvcCavlcStep, AvcMbStep, DecodeStep } from '@/lib/steps'
import { CBP_INTRA } from '@/lib/avc/cavlc-tables'
import {
  CAVLC_VARIANTS,
  FAMILY_LABELS,
  variantOfStep,
  type CavlcFamily,
  type CavlcVariant,
} from '@/lib/avc/cavlc-views'
import { INTRA_16x16_MODES, INTRA_4x4_MODES, INTRA_CHROMA_MODES } from '@/lib/avc/mb-layer'

const timeline = useTimelineStore()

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

/** The code kinds' badges (the list + the scrubber tooltips). */
const KIND_BADGES: Record<string, { label: string; cls: string }> = {
  ue: { label: 'ue(v)', cls: 'text-slate-400' },
  se: { label: 'se(v)', cls: 'text-amber-300' },
  me: { label: 'me(v)', cls: 'text-violet-300' },
  u: { label: 'u(n)', cls: 'text-sky-300' },
  cabac: { label: 'bins', cls: 'text-emerald-300' },
}

/** The selected MB code's Exp-Golomb decomposition (ue/se/me):
 *  leading zeros + the terminating 1 + the suffix bits → codeNum. */
const golomb = computed<{ zeros: number; suffixBits: string; codeNum: number } | null>(() => {
  const c = currentCode.value
  if (!c || !c.kind || c.kind === 'u') return null
  const bits = c.bits
  const zeros = bits.indexOf('1')
  if (zeros < 0) return null
  const suffixBits = bits.slice(zeros + 1)
  const codeNum = (1 << zeros) - 1 + (suffixBits ? Number.parseInt(suffixBits, 2) : 0)
  return { zeros, suffixBits, codeNum }
})

/** The selected MB code's flag+rem split (the intra-mode codes):
 *  bit 0 = prev flag, the rest = the u(3) rem. */
const flagRem = computed<{ flag: string; remBits: string | null; rem: number } | null>(() => {
  const c = currentCode.value
  if (!c || !/^intra[48]x[48]_pred_mode\[/.test(c.field)) return null
  const flag = c.bits[0] ?? '?'
  const remBits = c.bits.length > 1 ? c.bits.slice(1) : null
  return { flag, remBits, rem: c.value }
})

/** The mb_type mapping (Table 7-11, I-slices). */
const MB_TYPE_ROWS: { codeNum: number; type: string; detail: string }[] = [
  { codeNum: 0, type: 'I_NxN', detail: '4×4 (or 8×8) intra — the modes follow per block' },
  ...Array.from({ length: 24 }, (_, i) => i + 1).map((x) => ({
    codeNum: x,
    type: 'I_16x16',
    detail: `${INTRA_16x16_MODES[(x - 1) % 4]} prediction · chroma CPM ${((x - 1) >> 2) % 3} · luma AC ${x >= 13 ? 'on' : 'off'}`,
  })),
  { codeNum: 25, type: 'I_PCM', detail: 'the samples follow raw' },
]

/** The se mapping (mb_qp_delta): codeNum k → 0, +m, −m alternating. */
function seOfCodeNum(k: number): number {
  return k === 0 ? 0 : k % 2 === 1 ? (k + 1) / 2 : -k / 2
}

/** The mode names for the derivation display. */
function modeName(kind: '4x4' | '8x8', mode: number): string {
  return (kind === '4x4' ? INTRA_4x4_MODES : INTRA_4x4_MODES)[mode] ?? `mode ${mode}`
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

const isChromaDc = computed(() => {
  const s = cavlcStep.value
  return (s?.isDc ?? false) && s !== null && (s.plane === 1 || s.plane === 2)
})

// ---- the level code's structured decomposition (no table — a
// leading-zeros prefix, a suffix of ADAPTIVE length, the parity sign). ----

/** The nC derivation's honest sentence (where nC came from). */
const nCDerivation = computed<string | null>(() => {
  const s = cavlcStep.value
  if (!s || s.kind !== 'coeff-token' || s.nC === undefined) return null
  if (s.nCLeft === undefined) return null
  if (s.nCLeft !== null && s.nCTop !== null) {
    return `(left ${s.nCLeft} + top ${s.nCTop} + 1) >> 1 — the neighbor blocks' totalCoeff counts, averaged`
  }
  if (s.nCLeft !== null || s.nCTop !== null) {
    const side = s.nCLeft !== null ? `left ${s.nCLeft}` : `top ${s.nCTop}`
    return `the ${side} neighbor alone stands (the other side is unavailable)`
  }
  return 'no neighbors available → 0 (the first block of the picture)'
})

const levelAnatomy = computed<{ prefix: string; suffix: string; suffixBits: number; total: number } | null>(() => {
  const s = cavlcStep.value
  if (!s || s.kind !== 'level') return null
  const prefixZeros = s.levelPrefix ?? 0
  const suffixLen =
    prefixZeros === 14 && s.suffixLength === 0
      ? 4
      : prefixZeros >= 15
        ? prefixZeros - 3
        : (s.suffixLength ?? 0)
  const prefix = '0'.repeat(prefixZeros) + '1'
  const suffix = s.levelSuffix === undefined ? '' : s.levelSuffix.toString(2).padStart(suffixLen, '0')
  return { prefix, suffix, suffixBits: suffixLen, total: s.codeLen }
})

// ---- the VLC table system (the JPEG DCT-tab treatment): chips to
// pin, a sticky last-used fallback, a reason caption. ----

/** The table the current read used (null on t1/level — raw bits and
 *  structured codes, no table). */
const stepVariant = computed<CavlcVariant | null>(() => {
  const step = cavlcStep.value
  if (!step) return null
  return variantOfStep(step, isChromaDc.value, blockToken.value?.totalCoeff)
})

/** A manually pinned variant (chip click), or null = follow the step. */
const pinnedKey = ref<string | null>(null)

/** The last step-driven selection — the sticky fallback. */
const lastVariantKey = ref<string | null>(null)
watch(
  stepVariant,
  (v) => {
    if (v) lastVariantKey.value = v.key
  },
  { immediate: true },
)

/** The variant the view shows. */
const activeVariant = computed<CavlcVariant | null>(() => {
  if (CAVLC_VARIANTS.length === 0) return null
  const key = pinnedKey.value ?? lastVariantKey.value ?? CAVLC_VARIANTS[0]!.key
  return CAVLC_VARIANTS.find((v) => v.key === key) ?? CAVLC_VARIANTS[0]!
})

/** Whether the VLC table section renders — the SLOT SWAP: table-coded
 *  reads (and steps without VLC context, where the sticky last table
 *  explains itself) show it; a t1/level read HIDES it and lets its own
 *  explainer take the slot (right below the dl — on screen, not below
 *  a table it doesn't use). A PINNED table overrides: browsing wins,
 *  the explainer then drops below it. */
const showTable = computed(
  () =>
    activeVariant.value !== null &&
    (cavlcStep.value === null || stepVariant.value !== null || pinnedKey.value !== null),
)

/** Why this table is shown — the caption spells out the rule. (On
 *  t1/level reads the table is hidden unless pinned — those branches
 *  can only show a pin.) */
const activeReason = computed(() => {
  const step = cavlcStep.value
  if (pinnedKey.value) return 'pinned — click auto to follow the decode again'
  if (!step) return mbStep.value ? 'the macroblock codes are Exp-Golomb, not table reads — the last table stays' : 'no table context at this step'
  return 'the current read decodes from it'
})

/** The variants of the active family (the sub-row). */
const familyVariants = computed(() =>
  CAVLC_VARIANTS.filter((v) => v.family === activeVariant.value?.family),
)

function selectFamily(family: CavlcFamily): void {
  // Pin that family (its last-followed variant, or its first).
  const inFamily = CAVLC_VARIANTS.filter((v) => v.family === family)
  const target =
    inFamily.find((v) => v.key === lastVariantKey.value) ?? inFamily[0] ?? null
  pinnedKey.value = target?.key ?? null
}

function selectVariant(key: string): void {
  pinnedKey.value = key
}

/** The active family's alphabet (the shared view's meaning column). */
const ALPHABETS: Record<CavlcFamily, 'avc-token' | 'avc-total-zeros' | 'avc-run-before'> = {
  token: 'avc-token',
  'total-zeros': 'avc-total-zeros',
  'run-before': 'avc-run-before',
}

/** The highlighted entry: the current read's symbol, when the shown
 *  table is the one it decoded from. */
const highlightSymbol = computed<number | undefined>(() => {
  const step = cavlcStep.value
  if (!step || !stepVariant.value || stepVariant.value.key !== activeVariant.value?.key) return undefined
  if (step.kind === 'coeff-token') return ((step.totalCoeff ?? 0) << 2) | (step.trailingOnes ?? 0)
  if (step.kind === 'total-zeros') return step.totalZeros ?? 0
  if (step.kind === 'run-before') return step.run ?? 0
  return undefined
})

/** The tree's highlighted code path (binary string, MSB first). */
const highlightCode = computed<string | undefined>(() => {
  const step = cavlcStep.value
  if (!step || step.code === undefined || !stepVariant.value || stepVariant.value.key !== activeVariant.value?.key) {
    return undefined
  }
  return step.codeLen === 0 ? '' : (step.code >>> 0).toString(2).padStart(step.codeLen, '0')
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
          <span class="w-32 shrink-0 text-center font-mono text-slate-500">{{ c.bits }}</span>
          <span
            v-if="c.kind && KIND_BADGES[c.kind]"
            class="shrink-0 font-mono text-[10px]"
            :class="i === codeCursor ? '' : KIND_BADGES[c.kind]!.cls"
          >{{ KIND_BADGES[c.kind]!.label }}</span>
          <span class="truncate">{{ c.meaning }}</span>
        </li>
      </ol>

      <!-- The selected code's anatomy: the bits, and what they map
           through. -->
      <div class="space-y-2 rounded-lg border border-slate-800 bg-slate-900/40 p-3" data-testid="avc-mb-code-anatomy">
        <p class="font-mono text-[11px] text-slate-300">
          <span class="text-sky-300">{{ currentCode.field }}</span> — bits
          <span class="font-mono">{{ currentCode.bits }}</span>
          <span class="text-slate-500">({{ currentCode.bitEnd - currentCode.bitStart }})</span>
        </p>

        <!-- The intra-mode codes: the flag bit + the rem bits, then
             the derivation from the neighbors. -->
        <template v-if="flagRem">
          <p class="text-[11px] leading-relaxed text-slate-400">
            bit 0 = <span class="font-mono text-sky-300">{{ flagRem.flag }}</span> — the
            prev_intra_pred_mode flag
            <template v-if="flagRem.remBits">
              · bits 1–3 = <span class="font-mono text-amber-300">{{ flagRem.remBits }}</span> — the
              rem, u(3)
            </template>
            <template v-else> alone: the predicted mode, no rem bits follow</template>
          </p>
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
                · rem <span class="text-amber-300">{{ currentCode.derivation.rem }}</span> → the
                {{ currentCode.derivation.rem }}-th of the modes that are NOT the predicted →
                mode <span class="text-emerald-300">{{ currentCode.derivation.mode }}</span>
                ({{ modeName('4x4', currentCode.derivation.mode) }})
              </template>
              <template v-else>
                · the flag said "predicted" → mode
                <span class="text-emerald-300">{{ currentCode.derivation.mode }}</span>
                ({{ modeName('4x4', currentCode.derivation.mode) }})
              </template>
            </p>
            <p class="mt-1 text-slate-500">
              the rem enumerates the 8 (4×4) / 33 (8×8) modes that aren't the predicted one —
              "use the predicted" costs a single flag bit, everything else costs the flag + 3
            </p>
          </div>
        </template>

        <!-- The Exp-Golomb codes: the leading-zeros decomposition. -->
        <template v-else-if="golomb">
          <p class="text-[11px] leading-relaxed text-slate-400">
            <span class="font-mono">{{ '0'.repeat(golomb.zeros) }}</span> = {{ golomb.zeros }} leading
            zero{{ golomb.zeros === 1 ? '' : 's' }} · the terminating
            <span class="font-mono text-sky-300">1</span> ·
            <span class="font-mono text-amber-300">{{ golomb.suffixBits || '—' }}</span> = the
            {{ golomb.zeros }}-bit suffix → codeNum
            <span class="text-emerald-300">{{ golomb.codeNum }}</span>
            <span v-if="currentCode.kind === 'se'">
              · se(v): codeNum {{ currentCode.codeNum }} → {{ seOfCodeNum(currentCode.codeNum ?? 0) }}
            </span>
            <span v-else-if="currentCode.kind === 'me'">
              · me(v): mapped through Table 9-4 below
            </span>
          </p>
        </template>

        <!-- What the code maps through: the per-kind table. -->
        <div v-if="currentCode.field === 'mb_type'" class="max-h-40 overflow-y-auto rounded border border-slate-800" data-testid="avc-mbtype-table">
          <table class="w-full text-xs">
            <thead class="sticky top-0 bg-slate-900 text-slate-500">
              <tr><th class="px-2 py-1 text-left font-medium">codeNum</th><th class="px-2 py-1 text-left font-medium">mb_type</th><th class="px-2 py-1 text-left font-medium">meaning (Table 7-11)</th></tr>
            </thead>
            <tbody>
              <tr
                v-for="row in MB_TYPE_ROWS"
                :key="row.codeNum"
                :class="row.codeNum === currentCode.codeNum ? 'bg-cyan-950 text-cyan-200' : 'text-slate-400'"
              >
                <td class="px-2 py-0.5 font-mono">{{ row.codeNum }}</td>
                <td class="px-2 py-0.5 font-mono">{{ row.type }}</td>
                <td class="px-2 py-0.5">{{ row.detail }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else-if="currentCode.field === 'coded_block_pattern'" class="max-h-40 overflow-y-auto rounded border border-slate-800" data-testid="avc-cbp-table">
          <table class="w-full text-xs">
            <thead class="sticky top-0 bg-slate-900 text-slate-500">
              <tr><th class="px-2 py-1 text-left font-medium">codeNum</th><th class="px-2 py-1 text-left font-medium">CBP</th><th class="px-2 py-1 text-left font-medium">luma AC blocks</th><th class="px-2 py-1 text-left font-medium">chroma</th></tr>
            </thead>
            <tbody>
              <tr
                v-for="(cbp, i) in CBP_INTRA"
                :key="i"
                :class="i === currentCode.codeNum ? 'bg-cyan-950 text-cyan-200' : 'text-slate-400'"
              >
                <td class="px-2 py-0.5 font-mono">{{ i }}</td>
                <td class="px-2 py-0.5 font-mono">{{ cbp }}</td>
                <td class="px-2 py-0.5 font-mono">0x{{ (cbp & 0x0f).toString(16) }}</td>
                <td class="px-2 py-0.5">{{ cbp >> 4 === 0 ? 'none' : cbp >> 4 === 1 ? 'DC only' : 'DC + AC' }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <div v-else-if="currentCode.field === 'intra_chroma_pred_mode'" class="rounded border border-slate-800" data-testid="avc-chroma-table">
          <table class="w-full text-xs">
            <thead class="bg-slate-900 text-slate-500">
              <tr><th class="px-2 py-1 text-left font-medium">codeNum</th><th class="px-2 py-1 text-left font-medium">chroma mode</th></tr>
            </thead>
            <tbody>
              <tr
                v-for="(name, i) in INTRA_CHROMA_MODES"
                :key="i"
                :class="i === currentCode.codeNum ? 'bg-cyan-950 text-cyan-200' : 'text-slate-400'"
              >
                <td class="px-2 py-0.5 font-mono">{{ i }}</td>
                <td class="px-2 py-0.5">{{ name }}</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p v-else-if="currentCode.field === 'mb_qp_delta'" class="text-[11px] text-slate-500">
          se(v) maps the codeNum by alternating sign: 0 → 0, 1 → +1, 2 → −1, 3 → +2, 4 → −2 …
          (codeNum {{ currentCode.codeNum }} → {{ seOfCodeNum(currentCode.codeNum ?? 0) }}, applied
          CUMULATIVELY within the slice)
        </p>
      </div>
      <p class="text-xs text-slate-500">
        bit {{ currentCode.bitStart }}–{{ currentCode.bitEnd }} of the file — the Bit Stream view
        highlights the timeline step; these codes are its internals.
      </p>
    </section>

    <!-- One VLC read: the code's anatomy. -->
    <section v-if="cavlcStep" data-testid="avc-code-anatomy" class="space-y-3">
      <!-- The block's codes, current one highlighted (the block is
           these steps, contiguous on the timeline). NEVER wraps — a
           horizontal scroller when long (wrapping at the top of the
           section would shove everything below down). -->
      <div class="flex gap-1 overflow-x-auto pb-1 text-[10px]" data-testid="avc-block-chips">
        <span
          v-for="(s, i) in blockSteps"
          :key="i"
          class="shrink-0 whitespace-nowrap rounded border px-1.5 py-0.5 font-mono"
          :class="s === cavlcStep ? 'border-cyan-600 bg-cyan-950 text-cyan-200' : 'border-slate-700 text-slate-500'"
          :title="KIND_LABELS[s.kind]"
        >{{ KIND_LABELS[s.kind] }}{{ s.kind === 'level' || s.kind === 't1' ? ` ${s.value}` : s.kind === 'coeff-token' ? ` ${s.totalCoeff}c` : '' }}</span>
      </div>

      <!-- The anatomy rows — a FIXED set (six rows, always rendered),
           the non-applicable ones DISABLED (dimmed, with a placeholder
           naming why): stepping between read kinds never changes this
           block's height (§4.2's deactivation rule). -->
      <dl class="grid grid-cols-[auto_1fr] items-baseline gap-x-3 gap-y-1 text-xs" data-testid="avc-code-rows">
        <dt class="text-slate-500">code</dt>
        <dd class="font-mono text-slate-200">
          {{ cavlcStep.code !== undefined ? binary(cavlcStep.code, cavlcStep.codeLen) : `${cavlcStep.codeLen} bits` }}
          <span class="text-slate-500">({{ cavlcStep.codeLen }} bits)</span>
        </dd>

        <template v-if="cavlcStep.kind === 'coeff-token'">
          <dt class="text-slate-500">nC</dt>
          <dd>
            {{ cavlcStep.nC }} — {{ cavlcStep.totalCoeff }} coefficients, {{ cavlcStep.trailingOnes }} trailing ones
            <span v-if="nCDerivation" class="text-slate-500">{{ nCDerivation }}</span>
            <span v-else-if="(cavlcStep.nC ?? 0) < 0" class="text-slate-500">
              (the chroma DC blocks have no neighbors — a fixed table)
            </span>
          </dd>
        </template>
        <template v-else>
          <dt class="text-slate-600">nC</dt>
          <dd class="text-slate-600">only the coeff_token read uses the neighbor context</dd>
        </template>

        <template v-if="cavlcStep.kind === 'level'">
          <dt class="text-slate-500">level_prefix</dt>
          <dd>{{ cavlcStep.levelPrefix }} zeros + the terminating 1, then {{ cavlcStep.suffixLength }} suffix bits</dd>
        </template>
        <template v-else>
          <dt class="text-slate-600">level_prefix</dt>
          <dd class="text-slate-600">only level codes are structured (a leading-zeros prefix + a suffix)</dd>
        </template>

        <template v-if="cavlcStep.kind === 'level' || cavlcStep.kind === 't1'">
          <dt class="text-slate-500">value</dt>
          <dd class="font-mono text-slate-200">
            {{ cavlcStep.value }}<span v-if="cavlcStep.kind === 't1'" class="text-slate-500"> — the ±1's sign (0 = +1, 1 = −1)</span>
          </dd>
        </template>
        <template v-else>
          <dt class="text-slate-600">value</dt>
          <dd class="text-slate-600">this read's value is its code's meaning (the table)</dd>
        </template>

        <template v-if="cavlcStep.kind === 'total-zeros'">
          <dt class="text-slate-500">total_zeros</dt>
          <dd>{{ cavlcStep.totalZeros }}</dd>
        </template>
        <template v-else>
          <dt class="text-slate-600">total_zeros</dt>
          <dd class="text-slate-600">read between the levels and the runs</dd>
        </template>

        <template v-if="cavlcStep.kind === 'run-before'">
          <dt class="text-slate-500">run</dt>
          <dd>{{ cavlcStep.run }} zeros — the coefficient lands at zigzag {{ cavlcStep.zigzag }} ({{ cavlcStep.zerosLeft }} were left)</dd>
        </template>
        <template v-else>
          <dt class="text-slate-600">run</dt>
          <dd class="text-slate-600">read after total_zeros, walking the zero runs</dd>
        </template>
      </dl>
    </section>

    <!-- The VLC tables — one view (the JPEG DCT-tab treatment: chips
         pin, the caption says why). The SLOT SWAP: this section hides
         on t1/level reads (their explainer takes the slot) unless a
         table is PINNED — browsing wins, the explainer then drops
         below. The chip rows NEVER wrap (a horizontal scroller — the
         total_zeros family has 18 variants; wrapping would change
         the section's height when the family switches). -->
    <section v-if="showTable && activeVariant" class="space-y-2" data-testid="avc-vlc-table">
      <div class="flex gap-1 overflow-x-auto pb-1">
        <AutoFollowChip
          :active="pinnedKey === null"
          active-class="rounded border border-transparent bg-sky-600 px-1.5 py-0.5 text-[10px] text-white"
          idle-class="rounded border border-transparent bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400 hover:bg-slate-700"
          title="Follow whichever table the timeline is currently decoding"
          @select="pinnedKey = null"
        />
        <button
          v-for="(label, family) in FAMILY_LABELS"
          :key="family"
          type="button"
          class="shrink-0 whitespace-nowrap rounded border px-1.5 py-0.5 text-[10px]"
          :class="
            family === activeVariant.family
              ? pinnedKey
                ? 'border-transparent bg-slate-600 font-semibold text-slate-100'
                : 'border-amber-500 bg-slate-800 text-amber-300'
              : 'border-transparent bg-slate-800 text-slate-400 hover:bg-slate-700'
          "
          :data-testid="`avc-family-${family}`"
          :title="`show the ${label} tables`"
          @click="selectFamily(family as CavlcFamily)"
        >
          {{ label }}
        </button>
      </div>
      <div class="flex gap-1 overflow-x-auto pb-1">
        <button
          v-for="v in familyVariants"
          :key="v.key"
          type="button"
          class="shrink-0 whitespace-nowrap rounded border px-1.5 py-0.5 text-[10px]"
          :class="
            v.key === activeVariant.key
              ? pinnedKey
                ? 'border-transparent bg-slate-600 font-semibold text-slate-100'
                : 'border-amber-500 bg-slate-800 text-amber-300'
              : 'border-transparent bg-slate-800 text-slate-400 hover:bg-slate-700'
          "
          :data-testid="`avc-variant-${v.key}`"
          :title="pinnedKey === v.key ? 'pinned — click auto to follow the decode again' : `show ${v.spec}, ${v.label}`"
          @click="selectVariant(v.key)"
        >
          {{ v.label }}
        </button>
      </div>
      <p class="text-[10px] text-slate-500">
        CAVLC's tables are fixed in the spec and selected by context — not Huffman trees built
        from this file · {{ activeVariant.info.alphabet }} — {{ activeVariant.spec }} ·
        {{ activeReason }}
      </p>
      <div class="flex flex-wrap items-start gap-4">
        <div class="min-w-[22rem] flex-1">
          <HuffmanTableView
            :key="activeVariant.key"
            :table="activeVariant.info"
            :alphabet="ALPHABETS[activeVariant.family]"
            :highlight-symbol="highlightSymbol"
          />
        </div>
        <div class="min-w-0 flex-1">
          <HuffmanTree :table="activeVariant.info" :highlight-code="highlightCode" />
        </div>
      </div>
    </section>

    <!-- The conditional explainers, at the BOTTOM (the §4.2 rule: a
         variable-height block appearing mid-panel shoves everything
         below it down — here only the page's own scroll height
         changes). -->
    <div
      v-if="levelAnatomy"
      class="space-y-1 rounded-lg border border-slate-800 bg-slate-900/40 p-3"
      data-testid="avc-level-anatomy"
    >
      <p class="font-mono text-sm tracking-widest">
        <span class="text-slate-500">{{ levelAnatomy.prefix.slice(0, -1) }}</span><span class="text-sky-300">1</span><span class="text-amber-300">{{ levelAnatomy.suffix }}</span>
        <span class="ml-2 text-[10px] tracking-normal text-slate-500">
          {{ levelAnatomy.prefix.length - 1 }} leading zero{{ levelAnatomy.prefix.length - 1 === 1 ? '' : 's' }} + the 1
          + {{ levelAnatomy.suffixBits }} suffix bit{{ levelAnatomy.suffixBits === 1 ? '' : 's' }}
        </span>
      </p>
      <p class="text-[11px] leading-relaxed text-slate-400">
        Levels are NOT table-coded: a run of leading zeros names the magnitude's prefix, the
        terminating 1 ends it, and the suffix bits carry the rest —
        levelCode = (min(15, prefix) << suffixLength) + suffix, the sign from levelCode's parity
        (±, the first level after few trailing ones gets +2). The suffixLength is the block's
        ADAPTIVE state: it starts at
        {{ (blockToken?.totalCoeff ?? 0) > 10 && (blockToken?.trailingOnes ?? 0) < 3 ? 1 : 0 }},
        increments after a large level (|level| > 3 << (suffixLength − 1)), never passes 6 — the
        encoder and decoder track it identically, bit by bit.
      </p>
    </div>
    <p
      v-else-if="cavlcStep?.kind === 't1'"
      class="rounded-lg border border-slate-800 bg-slate-950 p-2 text-[11px] text-slate-500"
      data-testid="avc-t1-anatomy"
    >
      A RAW SIGN BIT — not a code, no table: the trailing ±1's magnitude is known (one), only
      its sign is read (0 = +1, 1 = −1). This one: {{ cavlcStep.value! > 0 ? '+1' : '−1' }}.
    </p>
  </div>

  <p v-else data-testid="avc-codes-empty" class="p-4 text-xs text-slate-500">
    Scrub the timeline to a macroblock or one of its CAVLC codes — this view walks the entropy
    decoder's decisions (the codes tab's AVC view; CABAC gets its own here at stage S5).
  </p>
</template>
