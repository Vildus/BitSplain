<script setup lang="ts">
/**
 * The VP8 bool-decoder view (the LZMA EC treatment): the current
 * step's binary decisions, walkable one at a time. The main timeline
 * holds one step per field / macroblock / token; the bools live
 * inside the step as records (header fields, macroblock modes) or are
 * re-derived on demand from the row snapshot (tokens — millions per
 * file, never stored). THIS tab is their timeline.
 *
 * The building view shows what the substeps construct: for a
 * macroblock's mode walk, the segment / skip / mode chips and the
 * sixteen 4×4 sub-block mode colors appearing as their trees
 * complete; for a token, the macroblock layout with the decoded
 * block highlighted and its coefficient positions filling.
 */
import { computed, ref, watch } from 'vue'

import SubstepScrubber from '@/components/SubstepScrubber.vue'
import { stepDescription } from '@/lib/step-description'
import type { DecodeStep, Vp8BoolRecord } from '@/lib/steps'
import { BMODE_NAMES, UV_MODE_NAMES, YMODE_NAMES } from '@/lib/webp/vp8/tables'
import { BMODE_COLORS, mbColor, rgbCss } from '@/lib/webp/vp8/colors'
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

// ---- the current step's bools ----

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

/** The token re-derivation, watched: re-derived when the current
 *  token's MACROBLOCK changes (O(row) ≈ 1 ms); the ordinal lookup is
 *  free. Header/macroblock steps read their recorded bools directly. */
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

/** The current token step's ordinal within its macroblock — O(1)
 *  via the model's contiguous token range (the MB's tokens are
 *  [tokenStepIndex, next MB's tokenStepIndex), nothing between). */
const tokenOrdinal = computed(() => {
  const step = ecStep.value
  const m = model.value
  if (!step || step.type !== 'vp8:token' || !m) return -1
  const mb = m.mbs[step.mbRow * m.mbW + step.mbCol]
  if (!mb) return -1
  return timeline.current - mb.tokenStepIndex
})

/** The bools to walk, derived per step kind. */
const bools = computed<Vp8BoolRecord[]>(() => {
  const step = ecStep.value
  if (!step) return []
  if (step.type === 'vp8:field' || step.type === 'vp8:mb') return step.bools ?? []
  if (step.type !== 'vp8:token') return []
  const cached = tokenCache.value
  if (cached && cached.mbRow === step.mbRow && cached.mbCol === step.mbCol) {
    return cached.perEvent[tokenOrdinal.value] ?? []
  }
  return []
})

// The local bit cursor (tab-local — the main timeline owns arrows).
const selected = ref(0)
watch(() => ecStep.value, () => {
  selected.value = 0
})
watch(tokenOrdinal, () => {
  selected.value = 0
})

const record = computed<Vp8BoolRecord | null>(() => bools.value[selected.value] ?? null)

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

/** The state strip across the walk: range shrinking, renorm points. */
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

function go(delta: number): void {
  selected.value = Math.min(bools.value.length - 1, Math.max(0, selected.value + delta))
}

// ---- the building view ----

/** The macroblock whose construction the substeps show. */
const buildMb = computed<WebpVp8MbModel | null>(() => {
  const m = model.value
  const step = ecStep.value
  if (!m || !step) return null
  if (step.type === 'vp8:mb' || step.type === 'vp8:token') {
    return m.mbs[step.mbRow * m.mbW + step.mbCol] ?? null
  }
  return null
})

/** How many bools of the current walk have passed — what's "built". */
const built = computed(() => selected.value + 1)

/** The macroblock's mode state as built by the first `built` bools
 *  (the mode walk's order: segment, skip, luma tree, then 4×4
 *  sub-block trees, then the chroma tree). */
const builtModes = computed(() => {
  const mb = buildMb.value
  const step = ecStep.value
  const records = bools.value.slice(0, built.value)
  if (!mb || !records || (step?.type !== 'vp8:mb' && step?.type !== 'vp8:field')) return null
  const segBools = records.filter((r) => r.context.startsWith('segment'))
  const skipSeen = records.some((r) => r.context.endsWith(' skip') || r.context === 'coefficient skip')
  const lumaDone = records.some(
    (r) => r.context.startsWith('luma mode') || r.context.endsWith(' y mode'),
  )
  const subDone = new Set<number>()
  for (const r of records) {
    const m = /^4×4 #(\d+)/.exec(r.context) ?? / bmode (\d+)$/.exec(r.context)
    if (m) subDone.add(+m[1]!)
  }
  const chromaDone = records.some(
    (r) => r.context.startsWith('chroma mode') || r.context.endsWith(' uv mode'),
  )
  const isInter = (mb.refFrame ?? 0) !== 0
  const refSeen = records.some((r) => r.context.endsWith(' intra?'))
  const interModeSeen = records.some((r) => r.context.includes(' mode context '))
  const mvSeen = records.some(
    (r) => r.context.includes(' mv') || r.context.includes('submv:') || r.context.includes('split:'),
  )
  return { segBools, skipSeen, lumaDone, subDone, chromaDone, isInter, refSeen, interModeSeen, mvSeen }
})

/** For a token step: the block being decoded + the coefficient
 *  positions filled so far in this macroblock (from the token steps
 *  up to the cursor). */
const blockBuild = computed<{
  plane: number
  block: number
  filled: Map<string, number>
} | null>(() => {
  const step = ecStep.value
  const m = model.value
  if (!step || step.type !== 'vp8:token' || !m) return null
  const steps = timeline.steps
  const mb = m.mbs[step.mbRow * m.mbW + step.mbCol]
  if (!mb) return null
  // Walk only this macroblock's token range (O(tokens), not the log).
  const end = Math.min(
    timeline.current + 1,
    m.mbs[step.mbRow * m.mbW + step.mbCol + 1]?.tokenStepIndex ?? steps.length,
  )
  const filled = new Map<string, number>()
  for (let i = mb.tokenStepIndex; i < end; i++) {
    const s = steps[i]!
    if (s.type !== 'vp8:token') continue
    if (s.kind === 'coeff') {
      filled.set(`${s.plane}:${s.block}:${s.position}`, s.value * (s.dequant ?? 1))
    } else if (s.kind === 'zero') {
      for (let k = 0; k < s.value; k++) filled.set(`${s.plane}:${s.block}:${s.position + k}`, 0)
    } else {
      for (let k = s.position; k < 16; k++) filled.set(`${s.plane}:${s.block}:${k}`, 0)
    }
  }
  return { plane: step.plane, block: step.block, filled }
})

/** A 4×4 coefficient grid cell state for the block-build view. */
function cellFilled(plane: number, block: number, position: number): boolean {
  return blockBuild.value?.filled.has(`${plane}:${block}:${position}`) ?? false
}

const PLANE_LABELS = ['Y2', 'Y', 'U', 'V'] as const
const INTER_MODE_NAMES: Record<number, string> = {
  5: 'NEARESTMV',
  6: 'NEARMV',
  7: 'ZEROMV',
  8: 'NEWMV',
  9: 'SPLITMV',
}
</script>

<template>
  <div data-testid="vp8-ec-panel" class="flex h-full flex-col gap-3 overflow-y-auto p-4">
    <template v-if="ecStep && bools.length > 0">
      <header class="shrink-0">
        <h3 class="text-sm font-bold text-slate-200">The bool decoder, bit by bit</h3>
        <p class="mt-1 font-mono text-[11px] text-slate-400">
          {{ stepDescription(ecStep) }}
        </p>
        <p class="mt-0.5 text-[11px] text-slate-500">
          {{ bools.length }} binary decision{{ bools.length === 1 ? '' : 's' }} inside this
          {{ ecStep.type === 'vp8:token' ? 'token' : 'step' }} — one step per
          {{ ecStep.type === 'vp8:token' ? 'token' : 'field/macroblock' }} on the timeline, the
          bits walk here. Click a decision or use the arrows.
        </p>
      </header>

      <div class="flex shrink-0 items-center gap-2">
        <button
          type="button"
          class="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-300 transition-colors hover:bg-slate-800 disabled:opacity-30"
          data-testid="vp8-ec-prev"
          :disabled="selected === 0"
          @click="go(-1)"
        >
          ← bit
        </button>
        <button
          type="button"
          class="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-300 transition-colors hover:bg-slate-800 disabled:opacity-30"
          data-testid="vp8-ec-next"
          :disabled="selected >= bools.length - 1"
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

      <!-- The state strip: range shrinking across the walk. -->
      <div class="flex h-10 shrink-0 items-end gap-[2px] rounded border border-slate-800 bg-slate-950 p-1" data-testid="vp8-ec-strip">
        <button
          v-for="s of strip"
          :key="s.i"
          type="button"
          class="w-[6px] rounded-[1px] transition-colors"
          :style="{ height: `${Math.max(6, s.height)}%` }"
          :class="[
            s.selected ? 'bg-sky-400' : s.renorm ? 'bg-emerald-600' : s.bit === 1 ? 'bg-amber-600/70' : 'bg-slate-600',
          ]"
          :title="`decision ${s.i + 1}: bit ${s.bit}${s.renorm ? ' — pulled a renormalization byte' : ''}`"
          @click="selected = s.i"
        />
      </div>

      <!-- The selected decision: the interval, the meaning. -->
      <section v-if="record && interval" class="shrink-0 space-y-2">
        <div class="rounded-lg border border-slate-800 bg-slate-900/40 p-3">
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
      </section>

      <!-- The building view. -->
      <section v-if="builtModes" class="shrink-0 rounded-lg border border-slate-800 bg-slate-900/40 p-3">
        <p class="mb-2 text-[10px] uppercase tracking-wider text-slate-500">
          the macroblock under construction ({{ built }} / {{ bools.length }} decisions)
        </p>
        <div class="flex flex-wrap items-center gap-2">
          <span
            class="rounded px-2 py-0.5 font-mono text-[10px]"
            :class="builtModes.segBools.length >= 2 ? 'bg-slate-800 text-slate-200' : 'border border-dashed border-slate-700 text-slate-600'"
          >
            segment {{ builtModes.segBools.length >= 2 ? buildMb?.segmentId : '?' }}
          </span>
          <span
            class="rounded px-2 py-0.5 font-mono text-[10px]"
            :class="builtModes.skipSeen ? 'bg-slate-800 text-slate-200' : 'border border-dashed border-slate-700 text-slate-600'"
          >
            {{ builtModes.skipSeen ? (buildMb?.skip ? 'skip: no coefficients' : 'has coefficients') : 'skip: ?' }}
          </span>
          <template v-if="builtModes.isInter">
            <span
              class="rounded px-2 py-0.5 font-mono text-[10px]"
              :class="builtModes.refSeen ? 'bg-slate-800 text-slate-200' : 'border border-dashed border-slate-700 text-slate-600'"
            >
              ref {{ builtModes.refSeen ? (buildMb?.refFrame === 1 ? 'last' : buildMb?.refFrame === 2 ? 'golden' : 'alt-ref') : '?' }}
            </span>
            <span
              class="rounded px-2 py-0.5 font-mono text-[10px]"
              :class="builtModes.interModeSeen ? 'bg-slate-800 text-slate-200' : 'border border-dashed border-slate-700 text-slate-600'"
            >
              mode {{ builtModes.interModeSeen ? (INTER_MODE_NAMES[buildMb?.interMode ?? -1] ?? 'inter') : '?' }}
            </span>
            <span
              class="rounded px-2 py-0.5 font-mono text-[10px]"
              :class="builtModes.mvSeen ? 'bg-slate-800 text-slate-200' : 'border border-dashed border-slate-700 text-slate-600'"
            >
              MV {{ builtModes.mvSeen && buildMb?.mv ? `(${buildMb.mv.row},${buildMb.mv.col})` : '?' }}
            </span>
          </template>
          <template v-else>
            <span
              class="rounded px-2 py-0.5 font-mono text-[10px]"
              :class="builtModes.lumaDone ? 'text-slate-100' : 'border border-dashed border-slate-700 text-slate-600'"
              :style="builtModes.lumaDone && buildMb ? { backgroundColor: rgbCss(mbColor(buildMb, 'ymode')) } : {}"
            >
              luma {{ builtModes.lumaDone ? (buildMb?.ymode === 4 ? '4×4 B_PRED' : YMODE_NAMES[buildMb?.ymode ?? 0]) : '?' }}
            </span>
            <span
              class="rounded px-2 py-0.5 font-mono text-[10px]"
              :class="builtModes.chromaDone ? 'text-slate-100' : 'border border-dashed border-slate-700 text-slate-600'"
              :style="builtModes.chromaDone && buildMb ? { backgroundColor: rgbCss(mbColor(buildMb, 'uvmode')) } : {}"
            >
              chroma {{ builtModes.chromaDone ? UV_MODE_NAMES[buildMb?.uvmode ?? 0] : '?' }}
            </span>
          </template>
        </div>
        <!-- The 4×4 sub-block modes appearing one by one (B_PRED). -->
        <div v-if="buildMb?.ymode === 4" class="mt-2 grid w-fit grid-cols-4 gap-px" data-testid="vp8-ec-subblocks">
          <div
            v-for="(mode, i) in buildMb.bmodes ?? []"
            :key="i"
            class="flex h-8 w-10 items-center justify-center rounded-[1px] text-[8px] font-mono"
            :class="builtModes.subDone.has(i) ? '' : 'border border-dashed border-slate-700 bg-slate-950 text-slate-700'"
            :style="builtModes.subDone.has(i) ? { backgroundColor: rgbCss(BMODE_COLORS[mode] ?? [71, 85, 105]) } : {}"
            :title="`sub-block ${i}: ${BMODE_NAMES[mode]}`"
          >
            {{ builtModes.subDone.has(i) ? i : '' }}
          </div>
        </div>
      </section>

      <!-- The token block-build view: the block highlighted, positions filling. -->
      <section v-if="blockBuild" class="shrink-0 rounded-lg border border-slate-800 bg-slate-900/40 p-3">
        <p class="mb-2 text-[10px] uppercase tracking-wider text-slate-500">
          {{ PLANE_LABELS[blockBuild.plane] === 'Y2' ? 'Y2 (the luma DCs)' : `${PLANE_LABELS[blockBuild.plane]} block ${blockBuild.block}` }}
          — coefficient positions decoded in this macroblock so far
        </p>
        <div
          class="grid w-fit gap-[1px] font-mono text-[8px]"
          style="display: grid; grid-template-columns: repeat(4, 26px); grid-template-rows: repeat(4, 20px)"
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
      </section>
    </template>

    <p
      v-else-if="ecStep"
      class="rounded-lg border border-slate-800 bg-slate-950 p-4 text-xs text-slate-500"
    >
      This step carries no bool-decoder decisions
      <template v-if="ecStep.type === 'vp8:row'">
        — the row reconstruction reuses what the tokens already decoded</template
      >.
    </p>
    <p v-else class="rounded-lg border border-slate-800 bg-slate-950 p-4 text-xs text-slate-500">
      Step onto a VP8 field, macroblock or token step to walk its bool decisions.
    </p>
  </div>
</template>
