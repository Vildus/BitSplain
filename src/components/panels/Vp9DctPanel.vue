<script setup lang="ts">
/** VP9 DCT/quant tab, the VP8 DCT tab's shape: per-segment quant
 *  cards, every transform unit's dequantized coefficients in natural
 *  order, and the followed TU's prediction → residual →
 *  reconstruction → loop-filtered pipeline. Values arrive with the
 *  token steps; the reconstructed block view stays. */
import { computed, ref, watch } from 'vue'

import AutoFollowChip from '@/components/AutoFollowChip.vue'
import RgbaThumb from '@/components/RgbaThumb.vue'
import { BLOCK_NAMES, INTRA_MODE_NAMES, REF_FRAME_NAMES, TX_SIZE_NAMES, TX_TYPE_NAMES } from '@/lib/vp9/constants'
import type { Vp9DecodedBlock } from '@/lib/vp9/block-walk'
import { resolveVp9PanelFrame } from '@/lib/vp9/model'
import { vp9PipelineViewsFor, type Vp9PipelineViews } from '@/lib/vp9/pipeline-views'
import type { Vp9TuResidual } from '@/lib/vp9/tokens'
import { VP9_SCAN_ORDERS } from '@/lib/vp9/tables'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const resolved = computed(() => {
  const sample = fileStore.activeVp9SampleModel
  return sample ? resolveVp9PanelFrame(sample, timeline.current, fileStore.vp9MemberPin) : null
})
const model = computed(() => resolved.value?.model ?? null)
const cursor = computed(() => resolved.value?.cursor ?? timeline.current)

const block = computed<Vp9DecodedBlock | null>(() => {
  const m = model.value
  if (!m) return null
  const step = timeline.steps[cursor.value]
  if (step?.type === 'vp9:token') {
    const byIndex = m.blocks[step.blockIndex]
    if (byIndex) return byIndex
  }
  let found: Vp9DecodedBlock | null = null
  for (const b of m.blocks) {
    if (b.modeStepIndex <= cursor.value) found = b
    else break
  }
  return found
})

/** All token steps of the selected block (its token range is
 *  contiguous in the step log). */
const tokenSteps = computed(() => {
  const m = model.value
  const b = block.value
  if (!m || !b) return []
  const next = m.blocks[b.blockIndex + 1]
  const end = Math.min(next ? next.tokenStepIndex : m.stepEnd, m.stepEnd)
  const out: { step: import('@/lib/steps').Vp9TokenStep; index: number }[] = []
  for (let i = b.tokenStepIndex; i < end && i < m.steps.length; i++) {
    const s = m.steps[i]!
    if (s.type === 'vp9:token' && s.blockIndex === b.blockIndex) out.push({ step: s, index: i })
  }
  return out
})

interface TuValues {
  plane: number
  tuIndex: number
  txSize: number
  txType: number
  eob: number
  /** raster position → decoded dequantized value; null = zero. */
  values: Map<number, number | null>
  /** raster positions the timeline has reached. */
  known: Set<number>
}

const tuValues = computed<Map<string, TuValues>>(() => {
  const map = new Map<string, TuValues>()
  const b = block.value
  if (!b) return map
  for (const residual of b.residuals) {
    map.set(`${residual.plane}:${residual.tuIndex}`, {
      plane: residual.plane,
      tuIndex: residual.tuIndex,
      txSize: residual.txSize,
      txType: residual.txType,
      eob: residual.eob,
      values: new Map(),
      known: new Set(),
    })
  }
  const cur = cursor.value
  for (const { step, index } of tokenSteps.value) {
    if (index > cur) break
    const key = `${step.plane}:${step.tuIndex}`
    let tu = map.get(key)
    if (!tu) {
      tu = {
        plane: step.plane,
        tuIndex: step.tuIndex,
        txSize: step.txSize,
        txType: step.txType,
        eob: 0,
        values: new Map(),
        known: new Set(),
      }
      map.set(key, tu)
    }
    const scan = VP9_SCAN_ORDERS[step.txSize]?.[step.txType]?.scan ?? []
    const put = (scanPos: number, value: number | null): void => {
      const raster = scan[scanPos]
      if (raster === undefined) return
      tu!.values.set(raster, value)
      tu!.known.add(raster)
    }
    if (step.kind === 'coeff') {
      const shift = step.txSize === 3 ? 1 : 0
      put(step.position, (step.value * (step.dequant ?? 1)) >> shift)
    } else if (step.kind === 'zero') {
      for (let k = 0; k < step.value; k++) put(step.position + k, null)
    } else {
      for (let k = step.position; k < scan.length; k++) put(k, null)
    }
  }
  return map
})

const tuList = computed(() => {
  const b = block.value
  if (!b) return []
  return b.residuals.map((r) => ({ key: `${r.plane}:${r.tuIndex}`, residual: r }))
})
const tuPlanes = computed(() =>
  [0, 1, 2].map((plane) => ({
    plane,
    label: plane === 0 ? 'Y' : plane === 1 ? 'U' : 'V',
    entries: tuList.value.filter((entry) => entry.residual.plane === plane),
  })),
)
/** Default: only the followed TU's plane grid. The all-planes toggle
 *  restores the full grouped Y/U/V wall (the other formats' layout). */
const showAllPlanes = ref(false)
const visiblePlaneGroups = computed(() => {
  if (showAllPlanes.value) {
    return tuPlanes.value.filter((group) => group.entries.length > 0)
  }
  const entry = selectedEntry.value
  if (!entry) return []
  const label = entry.residual.plane === 0 ? 'Y' : entry.residual.plane === 1 ? 'U' : 'V'
  return [{ plane: entry.residual.plane, label, entries: [entry] }]
})

/** Auto follows the TU of the current token step, else the first TU
 *  with coefficients. Clicking a TU pins it; auto is the way back. */
const autoTu = computed(() => {
  const list = tuList.value
  if (list.length === 0) return 0
  const step = timeline.steps[cursor.value]
  if (step?.type === 'vp9:token') {
    const idx = list.findIndex(
      (entry) => entry.residual.plane === step.plane && entry.residual.tuIndex === step.tuIndex,
    )
    if (idx >= 0) return idx
  }
  const coded = list.findIndex((entry) => entry.residual.eob > 0)
  return coded >= 0 ? coded : 0
})
const pinnedTu = ref<number | null>(null)
watch(block, () => {
  pinnedTu.value = null
})
const selectedTu = computed(() => {
  const last = Math.max(0, tuList.value.length - 1)
  return Math.min(pinnedTu.value ?? autoTu.value, last)
})
const selectedEntry = computed(() => tuList.value[selectedTu.value] ?? null)
/** The selected TU's last token step — the exactness boundary for
 *  the calculation pipeline (before it, the residual is pending). */
const selectedTuLastStep = computed(() => {
  const entry = selectedEntry.value
  if (!entry) return -1
  let last = -1
  for (const { step, index } of tokenSteps.value) {
    if (step.plane === entry.residual.plane && step.tuIndex === entry.residual.tuIndex) last = index
  }
  return last
})
const tuComplete = computed(() => {
  const entry = selectedEntry.value
  if (!entry) return false
  return selectedTuLastStep.value >= 0 && selectedTuLastStep.value <= cursor.value
})

function cellValue(entry: { key: string; residual: Vp9TuResidual }, raster: number): { known: boolean; value: number | null } {
  const values = tuValues.value.get(entry.key)
  if (!values || !values.known.has(raster)) return { known: false, value: null }
  return { known: true, value: values.values.get(raster) ?? null }
}
function coeffClass(v: number | null): string {
  if (v === null) return 'bg-slate-900 text-slate-600'
  if (v === 0) return 'bg-slate-800 text-slate-500'
  const a = Math.min(1, Math.log2(1 + Math.abs(v)) / 10)
  if (a < 0.33) return 'bg-amber-950/70 text-amber-300'
  if (a < 0.66) return 'bg-amber-900/80 text-amber-100'
  return 'bg-amber-700/80 text-white'
}

// ---- Per-segment quant cards (VP8's layout). ----
const segments = computed(() => {
  const m = model.value
  if (!m) return []
  const byId = new Map<number, { id: number; mbs: number; dequant: Vp9DecodedBlock['dequant'] }>()
  for (const b of m.blocks) {
    let s = byId.get(b.segmentId)
    if (!s) {
      s = { id: b.segmentId, mbs: 0, dequant: b.dequant }
      byId.set(b.segmentId, s)
    }
    s.mbs++
  }
  return [...byId.values()].sort((a, b) => a.id - b.id)
})

const reconstructed = computed(() => {
  const m = model.value
  const b = block.value
  if (!m || !b) return null
  const x0 = b.miCol * 8
  const y0 = b.miRow * 8
  const w = Math.min(b.bw * 8, m.width - x0)
  const h = Math.min(b.bh * 8, m.height - y0)
  if (w <= 0 || h <= 0) return null
  const pixels = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const src = ((y0 + y) * m.width + x0 + x) * 4
      const dst = (y * w + x) * 4
      pixels[dst] = m.pixels[src]!
      pixels[dst + 1] = m.pixels[src + 1]!
      pixels[dst + 2] = m.pixels[src + 2]!
      pixels[dst + 3] = 255
    }
  }
  return { pixels, w, h }
})

// ---- The followed TU's calculation pipeline. The prediction is the
//      corrected zero-residual picture (intra neighbours come from
//      the reconstructed pre-filter, not from other predictions);
//      residual = pre-filter − prediction, so the identity is exact. ----
const pipeline = ref<Vp9PipelineViews | null>(null)
const pipelineLoading = ref(false)
let pipelineRequest = 0
watch(
  model,
  (m) => {
    pipeline.value = null
    const request = ++pipelineRequest
    if (!m) {
      pipelineLoading.value = false
      return
    }
    pipelineLoading.value = true
    setTimeout(() => {
      try {
        const views = vp9PipelineViewsFor(m)
        if (request === pipelineRequest) pipeline.value = views
      } finally {
        if (request === pipelineRequest) pipelineLoading.value = false
      }
    }, 0)
  },
  { immediate: true },
)

interface TuPipeline {
  w: number
  h: number
  prediction: number[]
  residual: number[]
  reconstruction: number[]
  filtered: number[]
  changed: boolean[]
}
const tuPipeline = computed<TuPipeline | null>(() => {
  const m = model.value
  const entry = selectedEntry.value
  const views = pipeline.value
  if (!m || !entry || !views || !tuComplete.value) return null
  const r = entry.residual
  const ss = r.plane > 0 ? 1 : 0
  const side = 4 << r.txSize
  const x0 = ((block.value!.miCol * 8) >> ss) + r.x * 4
  const y0 = ((block.value!.miRow * 8) >> ss) + r.y * 4
  const pw = ss ? (m.width + 1) >> 1 : m.width
  const ph = ss ? (m.height + 1) >> 1 : m.height
  const w = Math.min(side, pw - x0)
  const h = Math.min(side, ph - y0)
  if (w <= 0 || h <= 0) return null
  const pred = views.predictionPlanes
  const pre = m.preFilterPlanes
  const post = m.planes
  const predPlane = r.plane === 0 ? pred.y : r.plane === 1 ? pred.u : pred.v
  const prePlane = r.plane === 0 ? pre.y : r.plane === 1 ? pre.u : pre.v
  const postPlane = r.plane === 0 ? post.y : r.plane === 1 ? post.u : post.v
  const prediction: number[] = []
  const residual: number[] = []
  const reconstruction: number[] = []
  const filtered: number[] = []
  const changed: boolean[] = []
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const at = (y0 + y) * pw + x0 + x
      const p = predPlane[at]!
      const actual = prePlane[at]!
      const out = postPlane[at]!
      prediction.push(p)
      residual.push(actual - p)
      reconstruction.push(actual)
      filtered.push(out)
      changed.push(out !== actual)
    }
  }
  return { w, h, prediction, residual, reconstruction, filtered, changed }
})

function gridStyle(side: number): Record<string, string> {
  return {
    gridTemplateColumns: `repeat(${side}, minmax(1.75rem, 1fr))`,
    minWidth: `${side * 2}rem`,
  }
}
</script>

<template>
  <div data-testid="vp9-dct-panel" class="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-4">
    <template v-if="model && block">
      <div class="flex flex-wrap items-baseline gap-2">
        <h3 class="text-sm font-bold text-slate-200">
          block ({{ block.miRow }},{{ block.miCol }}) · {{ BLOCK_NAMES[block.bsize] }}
          <span class="ml-2 text-[11px] font-normal text-slate-500">
            <template v-if="block.isInter">
              inter {{ REF_FRAME_NAMES[block.refFrame] }} · MV ({{ block.mv.row }},{{ block.mv.col }})
            </template>
            <template v-else>{{ INTRA_MODE_NAMES[block.mode] }} luma · UV {{ INTRA_MODE_NAMES[block.uvMode ?? 0] }}</template>
          </span>
        </h3>
        <span class="ml-auto text-[11px] text-slate-500">
          {{ TX_SIZE_NAMES[block.txSize] }} · {{ TX_TYPE_NAMES[block.txType] }} ·
          {{ block.skip ? 'skip (no coefficients)' : `${block.residuals.length} transform unit${block.residuals.length === 1 ? '' : 's'}` }}
        </span>
      </div>

      <section class="rounded-lg border border-slate-800 bg-slate-900/40 p-3">
        <h3 class="mb-1 text-sm font-bold text-slate-200">What you are looking at</h3>
        <p class="text-xs leading-relaxed text-slate-400">
          VP9 codes each leaf block as a <span class="text-slate-200">prediction</span> (intra neighbors or
          motion-compensated references) plus a <span class="text-slate-200">residual</span>: the transform of the
          difference, quantized and token-coded. Transform sizes range from 4×4 to 32×32 and the transform type can
          vary per block. Reconstruction is prediction + the inverse transform of the dequantized coefficients;
          the loop filter then smooths block edges. Follow the timeline: the coefficient grids fill in token by
          token, and the followed TU's pipeline shows the exact prediction, residual, reconstruction and filtered
          samples.
        </p>
      </section>

      <!-- Quantization and the reconstructed block share one top row
           (the VP9 grid layout): the segment cards stay left and the
           reconstructed crop sits beside them, visible even on skip. -->
      <div class="grid grid-cols-[minmax(0,1fr)_auto] items-stretch gap-3" data-testid="vp9-dct-top">
        <section class="min-h-[8.5rem] rounded-lg border border-slate-800 bg-slate-900/40 p-3">
          <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
            quantization (per segment — the block's quality tier)
          </p>
          <div class="flex flex-wrap gap-2">
            <div
              v-for="s in segments"
              :key="s.id"
              class="rounded-lg border p-2 font-mono text-[11px]"
              :class="block.segmentId === s.id ? 'border-rose-600 bg-rose-950/40' : 'border-slate-800 bg-slate-900/40'"
              :data-testid="`vp9-segment-${s.id}`"
            >
              <p class="text-slate-300">segment {{ s.id }} <span class="text-slate-500">· {{ s.mbs }} blocks</span></p>
              <table class="mt-1 w-full" data-testid="vp9-dct-quant">
                <tbody>
                  <tr v-for="(row, pi) in [['Y', s.dequant[0]], ['U', s.dequant[1]], ['V', s.dequant[2]]] as const" :key="pi" class="text-slate-400">
                    <td class="pr-2">{{ row[0] }}</td>
                    <td class="text-right">DC {{ row[1][0] }}</td>
                    <td class="pl-3 text-right">AC {{ row[1][1] }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
          <p class="mt-1 text-[10px] text-slate-600">
            base qindex {{ model.header.quant.baseQindex }}
            <template v-if="model.header.quant.yDcDeltaQ || model.header.quant.uvDcDeltaQ || model.header.quant.uvAcDeltaQ">
              · deltas Y-DC {{ model.header.quant.yDcDeltaQ }}, UV-DC {{ model.header.quant.uvDcDeltaQ }}, UV-AC {{ model.header.quant.uvAcDeltaQ }}
            </template>
          </p>
        </section>
        <section
          class="flex w-44 shrink-0 flex-col rounded-lg border border-slate-800 bg-slate-900/40 p-3"
          data-testid="vp9-dct-reconstructed"
        >
          <h4 class="mb-2 text-[10px] uppercase tracking-wider text-slate-500">reconstructed block</h4>
          <div class="flex h-24 items-center justify-center">
            <RgbaThumb v-if="reconstructed" :pixels="reconstructed.pixels" :width="reconstructed.w" :height="reconstructed.h" :height-css="96" />
            <span v-else class="text-[10px] text-slate-600">outside the visible frame</span>
          </div>
        </section>
      </div>

      <template v-if="tuList.length > 0">
        <!-- TU auto/pin selector: auto follows the token under the
             cursor; a concrete TU pins it. The all-planes toggle sits
             in a stable slot and only swaps the grid contents. -->
        <div class="flex h-8 shrink-0 items-center gap-2">
          <AutoFollowChip
            :active="pinnedTu === null"
            active-class="rounded border border-transparent bg-sky-600 px-1.5 py-0.5 text-[10px] text-white"
            idle-class="rounded border border-transparent bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400 hover:bg-slate-700"
            title="Follow the transform unit under the timeline cursor"
            @select="pinnedTu = null"
          />
          <div class="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto overflow-y-hidden py-1" data-testid="vp9-dct-selector">
            <button
              v-for="(entry, i) in tuList"
              :key="entry.key"
              type="button"
              class="shrink-0 rounded border px-2 py-0.5 font-mono text-[10px]"
              :class="
                pinnedTu === i
                  ? 'border-sky-500 bg-sky-600 text-white'
                  : selectedTu === i
                    ? 'border-sky-400 text-sky-200'
                    : 'border-slate-700 text-slate-400 hover:bg-slate-800'
              "
              :data-testid="`vp9-dct-tu-${i}`"
              @click="pinnedTu = i"
            >
              {{ entry.residual.plane === 0 ? 'Y' : entry.residual.plane === 1 ? 'U' : 'V' }}#{{ entry.residual.tuIndex }}
              ({{ TX_SIZE_NAMES[entry.residual.txSize] }}, {{ TX_TYPE_NAMES[entry.residual.txType] }})
            </button>
          </div>
          <button
            type="button"
            class="shrink-0 rounded border px-2 py-0.5 text-[10px] transition-colors"
            :class="
              showAllPlanes
                ? 'border-sky-500 bg-sky-600 text-white'
                : 'border-slate-700 text-slate-400 hover:bg-slate-800'
            "
            :aria-pressed="showAllPlanes"
            data-testid="vp9-dct-all-planes"
            title="Show every plane's transform-unit grids at once instead of only the followed TU"
            @click="showAllPlanes = !showAllPlanes"
          >all planes</button>
        </div>

        <!-- Coefficient grids in a fixed-height slot: the single-TU
             default and the all-planes wall share it, so switching the
             selector or toggling never changes the panel height. -->
        <section
          class="flex h-[22rem] shrink-0 flex-col rounded-lg border border-slate-800 bg-slate-900/40"
          data-testid="vp9-dct-coeffs"
        >
          <div class="flex shrink-0 items-center justify-between gap-2 border-b border-slate-800 px-3 py-2">
            <p class="text-[10px] uppercase tracking-wider text-slate-500">dequantized coefficients (natural order)</p>
            <span class="text-[10px] text-slate-600">
              {{ showAllPlanes ? 'all planes' : selectedEntry ? `followed TU · ${selectedEntry.residual.plane === 0 ? 'Y' : selectedEntry.residual.plane === 1 ? 'U' : 'V'}#${selectedEntry.residual.tuIndex}` : '' }}
            </span>
          </div>
          <div class="min-h-0 flex-1 overflow-auto p-3">
            <div class="flex flex-wrap items-start gap-3">
              <div v-for="group in visiblePlaneGroups" :key="group.plane" class="flex flex-col gap-2">
                <p class="text-[10px] uppercase tracking-wider text-slate-500">{{ group.label }} plane</p>
                <div class="flex flex-wrap items-start gap-3">
                  <div v-for="entry in group.entries" :key="entry.key" class="flex flex-col gap-1">
                    <div
                      class="grid gap-px font-mono text-[8px]"
                      :style="gridStyle(4 << entry.residual.txSize)"
                      :data-testid="`vp9-dct-grid-${entry.key}`"
                    >
                      <div
                        v-for="raster in (4 << entry.residual.txSize) * (4 << entry.residual.txSize)"
                        :key="raster - 1"
                        class="flex h-5 items-center justify-center rounded-[1px]"
                        :class="cellValue(entry, raster - 1).known ? coeffClass(cellValue(entry, raster - 1).value) : 'border border-dashed border-slate-800 bg-slate-950 text-transparent'"
                        :title="`${group.label} TU ${entry.residual.tuIndex} natural (${(raster - 1) % (4 << entry.residual.txSize)}, ${Math.floor((raster - 1) / (4 << entry.residual.txSize))}): ${cellValue(entry, raster - 1).known ? (cellValue(entry, raster - 1).value ?? 0) : 'pending'}`"
                      >
                        {{ cellValue(entry, raster - 1).known ? (cellValue(entry, raster - 1).value ?? '·') : '' }}
                      </div>
                    </div>
                    <p class="text-center text-[9px] text-slate-500">
                      {{ group.label }}{{ entry.residual.tuIndex }} · {{ TX_SIZE_NAMES[entry.residual.txSize] }} · {{ TX_TYPE_NAMES[entry.residual.txType] }}
                    </p>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        <!-- The followed TU's pipeline in a fixed slot: loading,
             incomplete-token and loaded states swap inside the same
             frame so the outer page never jumps. -->
        <section
          class="flex h-[22rem] shrink-0 flex-col rounded-lg border border-slate-800 bg-slate-900/40 p-3"
          data-testid="vp9-dct-pipeline"
        >
          <p class="shrink-0 text-[10px] uppercase tracking-wider text-slate-500">
            the followed transform unit —
            <template v-if="selectedEntry">
              {{ selectedEntry.residual.plane === 0 ? 'Y' : selectedEntry.residual.plane === 1 ? 'U' : 'V' }}#{{ selectedEntry.residual.tuIndex }}
              · {{ TX_SIZE_NAMES[selectedEntry.residual.txSize] }}/{{ TX_TYPE_NAMES[selectedEntry.residual.txType] }}
            </template>
            <span v-if="pipelineLoading" class="text-slate-600"> · computing prediction…</span>
          </p>
          <p v-if="selectedEntry" class="mb-2 min-h-[1rem] shrink-0 text-[11px] text-slate-500" data-testid="vp9-dct-tu-info">
            plane {{ selectedEntry.residual.plane === 0 ? 'Y' : selectedEntry.residual.plane === 1 ? 'U' : 'V' }} ·
            TU {{ selectedEntry.residual.tuIndex }} · EOB {{ selectedEntry.residual.eob }} ·
            {{ TX_SIZE_NAMES[selectedEntry.residual.txSize] }}/{{ TX_TYPE_NAMES[selectedEntry.residual.txType] }} —
            coefficients are shown in natural order; the token steps reveal them in scan order.
          </p>
          <div class="min-h-0 flex-1 overflow-auto">
            <div v-if="tuPipeline" class="flex flex-wrap items-start gap-4">
              <div class="flex flex-col gap-1">
                <div class="grid gap-px font-mono text-[9px]" :style="gridStyle(tuPipeline.w)" data-testid="vp9-dct-prediction">
                  <div
                    v-for="(v, i) in tuPipeline.prediction"
                    :key="i"
                    class="flex h-6 items-center justify-center rounded-[1px] bg-slate-800/70 text-slate-200"
                    :title="`prediction (${i % tuPipeline.w}, ${Math.floor(i / tuPipeline.w)}): ${v}`"
                  >{{ v }}</div>
                </div>
                <p class="text-center text-[10px] text-slate-500">prediction</p>
              </div>
              <div class="flex flex-col gap-1">
                <div class="grid gap-px font-mono text-[9px]" :style="gridStyle(tuPipeline.w)" data-testid="vp9-dct-residual-calc">
                  <div
                    v-for="(v, i) in tuPipeline.residual"
                    :key="i"
                    class="flex h-6 items-center justify-center rounded-[1px]"
                    :class="v === 0 ? 'bg-slate-900 text-slate-600' : v > 0 ? 'bg-amber-900/80 text-amber-100' : 'bg-sky-900/80 text-sky-100'"
                    :title="`residual (${i % tuPipeline.w}, ${Math.floor(i / tuPipeline.w)}): ${v > 0 ? '+' : ''}${v}`"
                  >{{ v > 0 ? `+${v}` : v }}</div>
                </div>
                <p class="text-center text-[10px] text-slate-500">+ residual (pre-filter − prediction)</p>
              </div>
              <div class="flex flex-col gap-1">
                <div class="grid gap-px font-mono text-[9px]" :style="gridStyle(tuPipeline.w)" data-testid="vp9-dct-reconstruction">
                  <div
                    v-for="(v, i) in tuPipeline.reconstruction"
                    :key="i"
                    class="flex h-6 items-center justify-center rounded-[1px] bg-slate-800/70 text-slate-100"
                    :title="`reconstruction (${i % tuPipeline.w}, ${Math.floor(i / tuPipeline.w)}): ${v}`"
                  >{{ v }}</div>
                </div>
                <p class="text-center text-[10px] text-slate-500">= reconstruction (pre-filter)</p>
              </div>
              <div class="flex flex-col gap-1">
                <div class="grid gap-px font-mono text-[9px]" :style="gridStyle(tuPipeline.w)" data-testid="vp9-dct-filtered">
                  <div
                    v-for="(v, i) in tuPipeline.filtered"
                    :key="i"
                    class="flex h-6 items-center justify-center rounded-[1px]"
                    :class="tuPipeline.changed[i] ? 'bg-emerald-700 text-white' : 'bg-slate-800/70 text-slate-100'"
                    :title="`after the loop filter (${i % tuPipeline.w}, ${Math.floor(i / tuPipeline.w)}): ${v}${tuPipeline.changed[i] ? ' — changed by the filter' : ''}`"
                  >{{ v }}</div>
                </div>
                <p class="text-center text-[10px] text-slate-500">after the loop filter (green = changed)</p>
              </div>
            </div>
            <p v-else class="flex h-full items-center text-[11px] text-slate-500">
              <template v-if="!selectedEntry">no transform unit selected</template>
              <template v-else-if="!tuComplete">the transform unit's tokens have not all been read yet — step to its token steps to see the calculation</template>
              <template v-else>computing the prediction…</template>
            </p>
          </div>
        </section>
      </template>
      <template v-else>
        <p class="rounded-lg border border-slate-800 bg-slate-950 p-3 text-xs text-slate-500">
          {{ block.skip ? 'The skip bit spared this block — no coefficients; the prediction is the output.' : 'No transform units for this block.' }}
        </p>
      </template>
    </template>
    <p v-else class="rounded-lg border border-slate-800 bg-slate-950 p-4 text-xs text-slate-500">
      Open a VP9 sample and scrub to a block or token step.
    </p>
  </div>
</template>
