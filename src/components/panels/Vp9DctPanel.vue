<script setup lang="ts">
/** VP9 DCT/quant tab: the block at the timeline cursor (or the
 *  token step's own block) with its segment dequant factors, every
 *  transform unit's scan-ordered coefficients as they arrive, the
 *  scan pattern, and the reconstructed pixels cropped from the
 *  final frame. Values are revealed by the token steps — nothing is
 *  shown before the decoder reads it. */
import { computed, ref, watch } from 'vue'

import RgbaThumb from '@/components/RgbaThumb.vue'
import { BLOCK_NAMES, INTRA_MODE_NAMES, REF_FRAME_NAMES, TX_SIZE_NAMES, TX_TYPE_NAMES } from '@/lib/vp9/constants'
import type { Vp9DecodedBlock } from '@/lib/vp9/block-walk'
import { vp9ModelForStep } from '@/lib/vp9/model'
import { VP9_SCAN_ORDERS } from '@/lib/vp9/tables'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const model = computed(() => {
  const sample = fileStore.activeVp9SampleModel
  return sample ? vp9ModelForStep(sample, timeline.current) : null
})

const block = computed<Vp9DecodedBlock | null>(() => {
  const m = model.value
  if (!m) return null
  const step = timeline.steps[timeline.current]
  if (step?.type === 'vp9:token') {
    const byIndex = m.blocks[step.blockIndex]
    if (byIndex) return byIndex
  }
  let found: Vp9DecodedBlock | null = null
  for (const b of m.blocks) {
    if (b.modeStepIndex <= timeline.current) found = b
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
  const out = []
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
  /** raster position → decoded dequant value; null = explicitly zero. */
  values: Map<number, number | null>
  /** scan positions that have been read (the rest are pending). */
  known: Set<number>
}

const tuValues = computed<Map<string, TuValues>>(() => {
  const map = new Map<string, TuValues>()
  const b = block.value
  if (!b) return map
  for (const residual of b.residuals) {
    const key = `${residual.plane}:${residual.tuIndex}`
    map.set(key, {
      plane: residual.plane,
      tuIndex: residual.tuIndex,
      txSize: residual.txSize,
      txType: residual.txType,
      eob: residual.eob,
      values: new Map(),
      known: new Set(),
    })
  }
  const cur = timeline.current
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
    if (step.kind === 'coeff') {
      tu.values.set(step.position, step.value * (step.dequant ?? 1))
      tu.known.add(step.position)
    } else if (step.kind === 'zero') {
      for (let k = 0; k < step.value; k++) {
        tu.values.set(step.position + k, null)
        tu.known.add(step.position + k)
      }
    } else {
      for (let k = step.position; k < scan.length; k++) {
        tu.values.set(k, null)
        tu.known.add(k)
      }
    }
  }
  return map
})

const tuList = computed(() => {
  const b = block.value
  if (!b) return []
  return b.residuals.map((r) => ({ key: `${r.plane}:${r.tuIndex}`, residual: r }))
})
const selectedTu = ref(0)
watch(block, () => {
  selectedTu.value = 0
})
const tu = computed(() => {
  const list = tuList.value
  const entry = list[Math.min(selectedTu.value, list.length - 1)]
  if (!entry) return null
  return { residual: entry.residual, values: tuValues.value.get(entry.key) }
})

const scanInfo = computed(() => {
  const t = tu.value
  if (!t) return null
  const txSize = t.residual.txSize
  const txType = t.residual.txType
  const scan = VP9_SCAN_ORDERS[txSize]?.[txType]?.scan ?? []
  const side = 4 << txSize
  return { scan, side, txSize, txType }
})

function cellValue(scanPos: number): { known: boolean; value: number | null } {
  const t = tu.value?.values
  if (!t || !t.known.has(scanPos)) return { known: false, value: null }
  return { known: true, value: t.values.get(scanPos) ?? null }
}
function coeffClass(v: number | null): string {
  if (v === null) return 'bg-slate-900 text-slate-600'
  if (v === 0) return 'bg-slate-800 text-slate-500'
  const a = Math.min(1, Math.log2(1 + Math.abs(v)) / 10)
  if (a < 0.33) return 'bg-amber-950/70 text-amber-300'
  if (a < 0.66) return 'bg-amber-900/80 text-amber-100'
  return 'bg-amber-700/80 text-white'
}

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

const quantRows = computed(() => {
  const b = block.value
  if (!b) return []
  return [
    { plane: 'Y', dc: b.dequant[0][0], ac: b.dequant[0][1] },
    { plane: 'U', dc: b.dequant[1][0], ac: b.dequant[1][1] },
    { plane: 'V', dc: b.dequant[2][0], ac: b.dequant[2][1] },
  ]
})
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

      <div class="grid gap-3 lg:grid-cols-[16rem_1fr]">
        <section class="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
          <h4 class="mb-2 text-[10px] uppercase tracking-wider text-slate-500">dequant factors</h4>
          <table class="w-full font-mono text-[11px]" data-testid="vp9-dct-quant">
            <thead><tr class="text-slate-500"><th class="text-left">plane</th><th class="text-right">DC</th><th class="text-right">AC</th></tr></thead>
            <tbody>
              <tr v-for="row in quantRows" :key="row.plane" class="text-slate-300">
                <td>{{ row.plane }}</td><td class="text-right">{{ row.dc }}</td><td class="text-right">{{ row.ac }}</td>
              </tr>
            </tbody>
          </table>
          <p class="mt-2 text-[10px] text-slate-600">
            base qindex {{ model.header.quant.baseQindex }}
            <template v-if="model.header.quant.yDcDeltaQ || model.header.quant.uvDcDeltaQ || model.header.quant.uvAcDeltaQ">
              · deltas Y-DC {{ model.header.quant.yDcDeltaQ }}, UV-DC {{ model.header.quant.uvDcDeltaQ }}, UV-AC {{ model.header.quant.uvAcDeltaQ }}
            </template>
          </p>
          <h4 class="mb-1 mt-3 text-[10px] uppercase tracking-wider text-slate-500">reconstructed block</h4>
          <RgbaThumb v-if="reconstructed" :pixels="reconstructed.pixels" :width="reconstructed.w" :height="reconstructed.h" :height-css="96" />
        </section>

        <section class="min-w-0 rounded-lg border border-slate-800 bg-slate-950/60 p-3">
          <div class="mb-2 flex flex-wrap items-center gap-2">
            <h4 class="text-[10px] uppercase tracking-wider text-slate-500">transform units</h4>
            <button
              v-for="(entry, i) in tuList"
              :key="entry.key"
              type="button"
              class="rounded border px-2 py-0.5 font-mono text-[10px]"
              :class="selectedTu === i ? 'border-sky-500 bg-sky-600 text-white' : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
              :data-testid="`vp9-dct-tu-${i}`"
              @click="selectedTu = i"
            >
              {{ entry.residual.plane === 0 ? 'Y' : entry.residual.plane === 1 ? 'U' : 'V' }}#{{ entry.residual.tuIndex }}
              ({{ TX_SIZE_NAMES[entry.residual.txSize] }}, {{ TX_TYPE_NAMES[entry.residual.txType] }})
            </button>
            <span v-if="tuList.length === 0" class="text-[11px] text-slate-500">no transform units</span>
          </div>

          <template v-if="tu && scanInfo">
            <p class="mb-2 text-[11px] text-slate-500" data-testid="vp9-dct-tu-info">
              plane {{ tu.residual.plane === 0 ? 'Y' : tu.residual.plane === 1 ? 'U' : 'V' }} ·
              TU {{ tu.residual.tuIndex }} · EOB {{ tu.residual.eob }} ·
              scan order {{ TX_SIZE_NAMES[scanInfo.txSize] }}/{{ TX_TYPE_NAMES[scanInfo.txType] }} —
              each cell shows its scan position and decoded dequantized value.
            </p>
            <div class="overflow-x-auto">
              <div
                class="grid gap-px font-mono text-[9px]"
                :style="{ gridTemplateColumns: `repeat(${scanInfo.side}, minmax(2.25rem, 1fr))`, minWidth: `${scanInfo.side * 2.5}rem` }"
                data-testid="vp9-dct-coeffs"
              >
                <div
                  v-for="scanPos in scanInfo.scan.length"
                  :key="scanPos - 1"
                  class="flex flex-col items-center rounded-sm px-0.5 py-1"
                  :class="coeffClass(cellValue(scanPos - 1).known ? cellValue(scanPos - 1).value : null)"
                  :title="`scan ${scanPos - 1} → raster ${scanInfo.scan[scanPos - 1]}`"
                >
                  <span class="text-[8px] opacity-60">{{ scanPos - 1 }}</span>
                  <span>{{ cellValue(scanPos - 1).known ? (cellValue(scanPos - 1).value ?? 0) : '·' }}</span>
                </div>
              </div>
            </div>
            <p class="mt-2 text-[10px] text-slate-600">
              Cells are in SCAN order (the decoder's read order); the tooltip names the raster position.
              A middle dot is a coefficient the timeline has not reached yet.
            </p>
          </template>
        </section>
      </div>
    </template>
    <p v-else class="rounded-lg border border-slate-800 bg-slate-950 p-4 text-xs text-slate-500">
      Open a VP9 sample and scrub to a block or token step.
    </p>
  </div>
</template>
