<script setup lang="ts">
/** AV1 DCT/quant tab, the VP9 treatment: per-block quant cards, every
 *  transform unit's dequantized coefficients in natural order, and the
 *  followed TU's prediction → residual → reconstruction → post-filter
 *  pipeline. AV1 token steps carry the raw level and dequant factor. */
import { computed, ref, watch } from 'vue'

import AutoFollowChip from '@/components/AutoFollowChip.vue'
import RgbaThumb from '@/components/RgbaThumb.vue'
import Av1MemberChips from '@/components/panels/Av1MemberChips.vue'
import { av1DisplayPixels } from '@/lib/av1/display'
import type { Av1BlockInfo } from '@/lib/av1/frame-decoder'
import { resolveAv1PanelFrame } from '@/lib/av1/model'
import {
  AV1_BLOCK_SIZE_NAMES,
  AV1_INTER_MODE_NAMES,
  AV1_INTRA_MODE_NAMES,
  AV1_REF_FRAME_NAMES,
  AV1_TX_SIZE_NAMES,
  AV1_TX_TYPE_NAMES,
} from '@/lib/av1/ui-constants'
import { av1AcQlookupQTX, av1DcQlookupQTX, av1ScanOrders, av1TxSizeHigh, av1TxSizeWide } from '@/lib/av1/tables'
import type { Av1TokenStep } from '@/lib/steps'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const sample = computed(() => fileStore.av1PanelModel)
const resolved = computed(() => {
  const s = sample.value
  return s ? resolveAv1PanelFrame(s, timeline.current, fileStore.av1MemberPin) : null
})
const model = computed(() => resolved.value?.model ?? null)
const cursor = computed(() => resolved.value?.cursor ?? timeline.current)

/** One scan of the member's steps, grouped by block index. */
const tokensByBlock = computed(() => {
  const m = model.value
  const map = new Map<number, { step: Av1TokenStep; index: number }[]>()
  if (!m) return map
  for (let i = m.stepStart; i < m.stepEnd && i < m.steps.length; i++) {
    const step = m.steps[i]!
    if (step.type !== 'av1:token') continue
    let list = map.get(step.blockIndex)
    if (!list) {
      list = []
      map.set(step.blockIndex, list)
    }
    list.push({ step, index: i })
  }
  return map
})

const blockIndex = computed(() => {
  const m = model.value
  if (!m) return -1
  const step = m.steps[cursor.value]
  if (step?.type === 'av1:token') return step.blockIndex
  let lo = 0
  let hi = m.blocks.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (m.blocks[mid]!.stepIndex <= cursor.value) lo = mid + 1
    else hi = mid
  }
  return lo > 0 ? lo - 1 : -1
})
const block = computed<Av1BlockInfo | null>(() => {
  const m = model.value
  const index = blockIndex.value
  return m && index >= 0 ? m.blocks[index]! : null
})
const tokenSteps = computed(() => {
  const index = blockIndex.value
  return index >= 0 ? (tokensByBlock.value.get(index) ?? []) : []
})

interface TuEntry {
  key: string
  plane: number
  tuIndex: number
  txSize: number
  scanSize: number
  txType: number
  tuX: number
  tuY: number
  tokens: { step: Av1TokenStep; index: number }[]
}
const tuList = computed<TuEntry[]>(() => {
  const map = new Map<string, TuEntry>()
  for (const entry of tokenSteps.value) {
    const s = entry.step
    const key = `${s.plane}:${s.tuIndex}`
    let tu = map.get(key)
    if (!tu) {
      tu = {
        key,
        plane: s.plane,
        tuIndex: s.tuIndex,
        txSize: s.txSize,
        scanSize: s.scanSize ?? s.txSize,
        txType: s.txType,
        tuX: s.tuX ?? 0,
        tuY: s.tuY ?? 0,
        tokens: [],
      }
      map.set(key, tu)
    }
    tu.tokens.push(entry)
  }
  return [...map.values()].sort((a, b) => a.plane - b.plane || a.tuIndex - b.tuIndex)
})
const tuPlanes = computed(() =>
  [0, 1, 2].map((plane) => ({
    plane,
    label: plane === 0 ? 'Y' : plane === 1 ? 'U' : 'V',
    entries: tuList.value.filter((entry) => entry.plane === plane),
  })),
)

const autoTu = computed(() => {
  const list = tuList.value
  if (list.length === 0) return 0
  const step = model.value?.steps[cursor.value]
  if (step?.type === 'av1:token') {
    const idx = list.findIndex(
      (entry) => entry.plane === step.plane && entry.tuIndex === step.tuIndex,
    )
    if (idx >= 0) return idx
  }
  const coded = list.findIndex((entry) => entry.tokens.some((t) => t.step.kind === 'coeff'))
  return coded >= 0 ? coded : 0
})
const pinnedTu = ref<number | null>(null)
watch(block, () => { pinnedTu.value = null })
const selectedTu = computed(() => {
  const last = Math.max(0, tuList.value.length - 1)
  return Math.min(pinnedTu.value ?? autoTu.value, last)
})
const selectedEntry = computed(() => tuList.value[selectedTu.value] ?? null)
const showAllPlanes = ref(false)
const visiblePlaneGroups = computed(() => {
  if (showAllPlanes.value) return tuPlanes.value.filter((group) => group.entries.length > 0)
  const entry = selectedEntry.value
  if (!entry) return []
  const label = entry.plane === 0 ? 'Y' : entry.plane === 1 ? 'U' : 'V'
  return [{ plane: entry.plane, label, entries: [entry] }]
})

interface TuValues {
  values: Map<number, number | null>
  known: Set<number>
}
const tuValues = computed<Map<string, TuValues>>(() => {
  const map = new Map<string, TuValues>()
  const cur = cursor.value
  for (const entry of tuList.value) {
    const values: TuValues = { values: new Map(), known: new Set() }
    map.set(entry.key, values)
    const scan = av1ScanOrders[entry.scanSize]?.[entry.txType] ?? []
    for (const { step, index } of entry.tokens) {
      if (index > cur) break
      if (step.kind === 'eob') {
        for (let k = step.position; k < scan.length; k++) {
          const raster = scan[k]
          if (raster === undefined) continue
          values.values.set(raster, null)
          values.known.add(raster)
        }
        continue
      }
      const raster = scan[step.position]
      if (raster === undefined) continue
      if (step.kind === 'zero') {
        values.values.set(raster, null)
      } else {
        const shift = step.dequantShift ?? 0
        const magnitude = (Math.abs(step.value) * (step.dequant ?? 1)) >> shift
        const value = step.value < 0 ? -magnitude : magnitude
        values.values.set(raster, Math.max(-(1 << 15), Math.min((1 << 15) - 1, value)))
      }
      values.known.add(raster)
    }
  }
  return map
})

function cellValue(entry: TuEntry, raster: number): { known: boolean; value: number | null } {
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
function gridStyle(side: number): Record<string, string> {
  return {
    gridTemplateColumns: `repeat(${side}, minmax(1.75rem, 1fr))`,
    minWidth: `${side * 2}rem`,
  }
}

const selectedTuLastStep = computed(() => {
  const entry = selectedEntry.value
  if (!entry) return -1
  let last = -1
  for (const { index } of entry.tokens) last = index
  return last
})
const tuComplete = computed(() => {
  const entry = selectedEntry.value
  return !!entry && selectedTuLastStep.value >= 0 && selectedTuLastStep.value <= cursor.value
})

// ---- Quant cards. Segmentation is a named rejection, so every block
//      uses segment 0; the card still shows the real per-plane
//      quantizers in force for this block. ----
function quantFor(plane: number): { dc: number; ac: number } {
  const m = model.value
  const b = block.value
  if (!m || !b) return { dc: 0, ac: 0 }
  const q = m.header.quant
  const at = (index: number): number => Math.max(0, Math.min(255, index))
  if (plane === 0) return { dc: av1DcQlookupQTX[at(b.currentQIndex + q.deltaQYDc)]!, ac: av1AcQlookupQTX[at(b.currentQIndex)]! }
  const dcDelta = plane === 1 ? q.deltaQUDc : q.deltaQVDc
  const acDelta = plane === 1 ? q.deltaQUAc : q.deltaQVAc
  return { dc: av1DcQlookupQTX[at(b.currentQIndex + dcDelta)]!, ac: av1AcQlookupQTX[at(b.currentQIndex + acDelta)]! }
}
const quantCards = computed(() => {
  const m = model.value
  const b = block.value
  if (!m || !b) return []
  const planes = m.color.monoChrome ? [0] : [0, 1, 2]
  return planes.map((plane) => ({
    plane,
    label: plane === 0 ? 'Y' : plane === 1 ? 'U' : 'V',
    ...quantFor(plane),
  }))
})

const reconstructed = computed(() => {
  const m = model.value
  const b = block.value
  if (!m || !b) return null
  const pixels = av1DisplayPixels(m)
  const w = Math.min(b.width, m.width - b.x)
  const h = Math.min(b.height, m.height - b.y)
  if (w <= 0 || h <= 0) return null
  const out = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const src = ((b.y + y) * m.width + b.x + x) * 4
      const dst = (y * w + x) * 4
      out[dst] = pixels[src]!
      out[dst + 1] = pixels[src + 1]!
      out[dst + 2] = pixels[src + 2]!
      out[dst + 3] = 255
    }
  }
  return { pixels: out, w, h }
})

interface TuPipeline {
  w: number
  h: number
  prediction: number[]
  residual: number[]
  reconstruction: number[]
  deblocked: number[]
  cdef: number[]
  final: number[]
  changed: boolean[]
}
const tuPipeline = computed<TuPipeline | null>(() => {
  const m = model.value
  const entry = selectedEntry.value
  if (!m || !entry || !tuComplete.value || !m.ui) return null
  const ssX = entry.plane === 0 ? 0 : m.color.subsamplingX
  const ssY = entry.plane === 0 ? 0 : m.color.subsamplingY
  const planeW = entry.plane === 0 ? m.width : (m.width + (1 << ssX) - 1) >> ssX
  const planeH = entry.plane === 0 ? m.height : (m.height + (1 << ssY) - 1) >> ssY
  const w = Math.min(av1TxSizeWide[entry.txSize]!, planeW - entry.tuX)
  const h = Math.min(av1TxSizeHigh[entry.txSize]!, planeH - entry.tuY)
  if (w <= 0 || h <= 0) return null
  const pick = (planes: { y: Uint8Array; u: Uint8Array; v: Uint8Array }) =>
    entry.plane === 0 ? planes.y : entry.plane === 1 ? planes.u : planes.v
  const pred = pick(m.ui.prediction)
  const pre = pick(m.ui.preFilter)
  const deb = pick(m.ui.deblocked)
  const cdef = pick(m.ui.cdef)
  const fin = entry.plane === 0 ? m.y : entry.plane === 1 ? m.u : m.v
  const prediction: number[] = []
  const residual: number[] = []
  const reconstruction: number[] = []
  const deblocked: number[] = []
  const cdefOut: number[] = []
  const final: number[] = []
  const changed: boolean[] = []
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const at = (entry.tuY + y) * planeW + entry.tuX + x
      const p = pred[at]!
      const actual = pre[at]!
      prediction.push(p)
      residual.push(actual - p)
      reconstruction.push(actual)
      deblocked.push(deb[at]!)
      cdefOut.push(cdef[at]!)
      final.push(fin[at]!)
      changed.push(fin[at] !== actual)
    }
  }
  return { w, h, prediction, residual, reconstruction, deblocked, cdef: cdefOut, final, changed }
})

const pipelineStages = computed(() => {
  const p = tuPipeline.value
  if (!p) return []
  return [
    { id: 'prediction', label: 'prediction', values: p.prediction, kind: 'plain' as const },
    { id: 'residual', label: '+ residual (reconstruction − prediction)', values: p.residual, kind: 'residual' as const },
    { id: 'reconstruction', label: '= reconstruction (pre-filter)', values: p.reconstruction, kind: 'plain' as const },
    { id: 'deblocked', label: 'deblocked', values: p.deblocked, kind: 'plain' as const },
    { id: 'cdef', label: 'CDEF', values: p.cdef, kind: 'plain' as const },
    { id: 'final', label: 'final (restored)', values: p.final, kind: 'changed' as const },
  ]
})
</script>

<template>
  <div data-testid="av1-dct-panel" class="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-4">
    <template v-if="model && block">
      <div class="flex flex-wrap items-baseline gap-2">
        <h3 class="text-sm font-bold text-slate-200">
          block ({{ block.miRow }},{{ block.miCol }}) · {{ AV1_BLOCK_SIZE_NAMES[block.bsize] ?? block.bsize }}
          <span class="ml-2 text-[11px] font-normal text-slate-500">
            <template v-if="block.useIntrabc">
              intra block copy from the current frame · DV ({{ block.mv.row }},{{ block.mv.col }})
            </template>
            <template v-else-if="block.paletteY || block.paletteUv">
              palette{{ block.paletteY ? ` Y ${block.paletteY}` : '' }}{{ block.paletteUv ? ` UV ${block.paletteUv}` : '' }} colors
            </template>
            <template v-else-if="block.isInter">
              {{ AV1_INTER_MODE_NAMES[block.mode] ?? block.mode }} from
              {{ AV1_REF_FRAME_NAMES[block.refFrame] ?? block.refFrame }} · MV ({{ block.mv.row }},{{ block.mv.col }})
            </template>
            <template v-else>{{ AV1_INTRA_MODE_NAMES[block.mode] ?? block.mode }} luma · UV {{ block.uvMode }}</template>
          </span>
        </h3>
        <span class="ml-auto text-[11px] text-slate-500">
          {{ AV1_TX_SIZE_NAMES[block.txSize] ?? block.txSize }} ·
          {{ AV1_TX_TYPE_NAMES[block.txType ?? 0] ?? block.txType }} ·
          {{ block.skip ? 'skip (no coefficients)' : `${tuList.length} transform unit${tuList.length === 1 ? '' : 's'}` }}
        </span>
      </div>

      <Av1MemberChips
        :sample="sample"
        :pin="fileStore.av1MemberPin"
        :noun="fileStore.model?.kind === 'avif' ? 'tile' : 'coded frame'"
        @update:pin="fileStore.av1MemberPin = $event"
      />

      <section class="rounded-lg border border-slate-800 bg-slate-900/40 p-3">
        <h3 class="mb-1 text-sm font-bold text-slate-200">What you are looking at</h3>
        <p class="text-xs leading-relaxed text-slate-400">
          AV1 codes each leaf block as a <span class="text-slate-200">prediction</span> (intra neighbors or
          motion-compensated references) plus a <span class="text-slate-200">residual</span>: the transform of the
          difference, quantized and token-coded. Transform sizes and types vary per block; reconstruction is
          prediction + the inverse transform of the dequantized coefficients. The post filters then run in
          pipeline order: deblocking, CDEF and loop restoration. Follow the timeline: the coefficient grids
          fill token by token, and the followed TU's pipeline shows the exact samples at each stage.
        </p>
      </section>

      <div class="grid grid-cols-[minmax(0,1fr)_auto] items-stretch gap-3" data-testid="av1-dct-top">
        <section class="min-h-[8.5rem] rounded-lg border border-slate-800 bg-slate-900/40 p-3">
          <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
            quantization (the block's quantizer index)
          </p>
          <div class="flex flex-wrap gap-2">
            <div
              v-for="card in quantCards"
              :key="card.plane"
              class="rounded-lg border border-slate-800 bg-slate-900/40 p-2 font-mono text-[11px]"
              :data-testid="`av1-quant-${card.plane}`"
            >
              <p class="text-slate-300">{{ card.label }} plane</p>
              <table class="mt-1 w-full" data-testid="av1-dct-quant">
                <tbody>
                  <tr class="text-slate-400"><td class="pr-2">DC</td><td class="text-right">{{ card.dc }}</td></tr>
                  <tr class="text-slate-400"><td class="pr-2">AC</td><td class="text-right">{{ card.ac }}</td></tr>
                </tbody>
              </table>
            </div>
          </div>
          <p class="mt-1 text-[10px] text-slate-600">
            base qindex {{ model.header.quant.baseQIdx }} · block qindex {{ block.currentQIndex }}
            <template v-if="model.header.quant.deltaQYDc || model.header.quant.deltaQUDc || model.header.quant.deltaQUAc">
              · deltas Y-DC {{ model.header.quant.deltaQYDc }}, U-DC {{ model.header.quant.deltaQUDc }}, U-AC {{ model.header.quant.deltaQUAc }}
            </template>
            <template v-if="model.header.quant.usingQmatrix">
              · qmatrix Y {{ model.header.quant.qmY }}, U {{ model.header.quant.qmU }}, V {{ model.header.quant.qmV }}
            </template>
            <template v-if="model.header.codedLossless">
              · lossless (WHT)
            </template>
          </p>
        </section>
        <section
          class="flex w-44 shrink-0 flex-col rounded-lg border border-slate-800 bg-slate-900/40 p-3"
          data-testid="av1-dct-reconstructed"
        >
          <h4 class="mb-2 text-[10px] uppercase tracking-wider text-slate-500">reconstructed block</h4>
          <div class="flex h-24 items-center justify-center">
            <RgbaThumb v-if="reconstructed" :pixels="reconstructed.pixels" :width="reconstructed.w" :height="reconstructed.h" :height-css="96" />
            <span v-else class="text-[10px] text-slate-600">outside the visible frame</span>
          </div>
        </section>
      </div>

      <template v-if="tuList.length > 0">
        <div class="flex h-8 shrink-0 items-center gap-2">
          <AutoFollowChip
            :active="pinnedTu === null"
            active-class="rounded border border-transparent bg-sky-600 px-1.5 py-0.5 text-[10px] text-white"
            idle-class="rounded border border-transparent bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400 hover:bg-slate-700"
            title="Follow the transform unit under the timeline cursor"
            @select="pinnedTu = null"
          />
          <div class="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto overflow-y-hidden py-1" data-testid="av1-dct-selector">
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
              :data-testid="`av1-dct-tu-${i}`"
              @click="pinnedTu = i"
            >
              {{ entry.plane === 0 ? 'Y' : entry.plane === 1 ? 'U' : 'V' }}#{{ entry.tuIndex }}
              ({{ AV1_TX_SIZE_NAMES[entry.txSize] ?? entry.txSize }}, {{ AV1_TX_TYPE_NAMES[entry.txType] ?? entry.txType }})
            </button>
          </div>
          <button
            type="button"
            class="shrink-0 rounded border px-2 py-0.5 text-[10px] transition-colors"
            :class="showAllPlanes ? 'border-sky-500 bg-sky-600 text-white' : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
            :aria-pressed="showAllPlanes"
            data-testid="av1-dct-all-planes"
            title="Show every plane's transform-unit grids at once instead of only the followed TU"
            @click="showAllPlanes = !showAllPlanes"
          >all planes</button>
        </div>

        <section
          class="flex h-[22rem] shrink-0 flex-col rounded-lg border border-slate-800 bg-slate-900/40"
          data-testid="av1-dct-coeffs"
        >
          <div class="flex shrink-0 items-center justify-between gap-2 border-b border-slate-800 px-3 py-2">
            <p class="text-[10px] uppercase tracking-wider text-slate-500">dequantized coefficients (natural order)</p>
            <span class="text-[10px] text-slate-600">
              {{ showAllPlanes ? 'all planes' : selectedEntry ? `followed TU · ${selectedEntry.plane === 0 ? 'Y' : selectedEntry.plane === 1 ? 'U' : 'V'}#${selectedEntry.tuIndex}` : '' }}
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
                      :style="gridStyle((av1TxSizeWide[entry.scanSize] ?? 4))"
                      :data-testid="`av1-dct-grid-${entry.key}`"
                    >
                      <div
                        v-for="raster in (av1TxSizeWide[entry.scanSize] ?? 4) * (av1TxSizeHigh[entry.scanSize] ?? 4)"
                        :key="raster - 1"
                        class="flex h-5 items-center justify-center rounded-[1px]"
                        :class="cellValue(entry, raster - 1).known ? coeffClass(cellValue(entry, raster - 1).value) : 'border border-dashed border-slate-800 bg-slate-950 text-transparent'"
                        :title="`${group.label} TU ${entry.tuIndex} natural (${(raster - 1) % (av1TxSizeWide[entry.scanSize] ?? 4)}, ${Math.floor((raster - 1) / (av1TxSizeWide[entry.scanSize] ?? 4))}): ${cellValue(entry, raster - 1).known ? (cellValue(entry, raster - 1).value ?? 0) : 'pending'}`"
                      >
                        {{ cellValue(entry, raster - 1).known ? (cellValue(entry, raster - 1).value ?? '·') : '' }}
                      </div>
                    </div>
                    <p class="text-center text-[9px] text-slate-500">
                      {{ group.label }}{{ entry.tuIndex }} · {{ AV1_TX_SIZE_NAMES[entry.txSize] ?? entry.txSize }} ·
                      {{ AV1_TX_TYPE_NAMES[entry.txType] ?? entry.txType }}
                    </p>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        <section
          class="flex h-[22rem] shrink-0 flex-col rounded-lg border border-slate-800 bg-slate-900/40 p-3"
          data-testid="av1-dct-pipeline"
        >
          <p class="shrink-0 text-[10px] uppercase tracking-wider text-slate-500">
            the followed transform unit —
            <template v-if="selectedEntry">
              {{ selectedEntry.plane === 0 ? 'Y' : selectedEntry.plane === 1 ? 'U' : 'V' }}#{{ selectedEntry.tuIndex }}
              · {{ AV1_TX_SIZE_NAMES[selectedEntry.txSize] ?? selectedEntry.txSize }}/{{ AV1_TX_TYPE_NAMES[selectedEntry.txType] ?? selectedEntry.txType }}
            </template>
          </p>
          <p v-if="selectedEntry" class="mb-2 min-h-[1rem] shrink-0 text-[11px] text-slate-500" data-testid="av1-dct-tu-info">
            plane {{ selectedEntry.plane === 0 ? 'Y' : selectedEntry.plane === 1 ? 'U' : 'V' }} ·
            TU {{ selectedEntry.tuIndex }} ·
            {{ AV1_TX_SIZE_NAMES[selectedEntry.txSize] ?? selectedEntry.txSize }}/{{ AV1_TX_TYPE_NAMES[selectedEntry.txType] ?? selectedEntry.txType }} —
            coefficients are shown in natural order; the token steps reveal them in scan order.
          </p>
          <div class="min-h-0 flex-1 overflow-auto">
            <div v-if="tuPipeline" class="flex items-start gap-4">
              <div v-for="stage in pipelineStages" :key="stage.id" class="flex shrink-0 flex-col gap-1">
                <div class="grid gap-px font-mono text-[9px]" :style="gridStyle(tuPipeline.w)" :data-testid="`av1-dct-${stage.id}`">
                  <div
                    v-for="(v, i) in stage.values"
                    :key="i"
                    class="flex h-6 items-center justify-center rounded-[1px]"
                    :class="
                      stage.kind === 'residual'
                        ? v === 0 ? 'bg-slate-900 text-slate-600' : v > 0 ? 'bg-amber-900/80 text-amber-100' : 'bg-sky-900/80 text-sky-100'
                        : stage.kind === 'changed' && tuPipeline.changed[i]
                          ? 'bg-emerald-700 text-white'
                          : 'bg-slate-800/70 text-slate-100'
                    "
                    :title="`${stage.label} (${i % tuPipeline.w}, ${Math.floor(i / tuPipeline.w)}): ${v}${stage.kind === 'changed' && tuPipeline.changed[i] ? ' — changed by the post filters' : ''}`"
                  >{{ stage.kind === 'residual' && v > 0 ? `+${v}` : v }}</div>
                </div>
                <p class="text-center text-[10px] text-slate-500">{{ stage.label }}</p>
              </div>
            </div>
            <p v-else class="flex h-full items-center text-[11px] text-slate-500">
              <template v-if="!selectedEntry">no transform unit selected</template>
              <template v-else-if="!tuComplete">the transform unit's tokens have not all been read yet — step to its token steps to see the calculation</template>
              <template v-else>the decoder did not capture pipeline planes for this frame</template>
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
      Open an AV1 sample and scrub to a block or token step.
    </p>
  </div>
</template>