<script setup lang="ts">
/**
 * The WebP lossless Image tab: the final image painted row by row as
 * the entropy decode completes scanlines (the inverse transforms are
 * row-local, so a finished residual row means a finished final row),
 * with the pre-transform residual view, the live decode highlight, a
 * predictor strip and the per-pixel prediction-math inspector.
 */
import { computed, ref } from 'vue'

import PixelCanvas from '@/components/PixelCanvas.vue'
import type { PngImageInfo } from '@/lib/png/pixels'
import { PREDICTOR_NAMES, TRANSFORM_NAMES } from '@/lib/webp/constants'
import { predictWithMode } from '@/lib/webp/transforms'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => {
  const m = fileStore.model
  return m?.kind === 'webp' ? m : null
})

/** Show the pre-transform residual image instead of the final one. */
const showResidual = ref(false)

const info = computed<PngImageInfo>(() => ({
  width: showResidual.value ? (model.value?.residualWidth ?? 0) : (model.value?.width ?? 0),
  height: model.value?.height ?? 0,
  bitDepth: 8,
  colorType: 6,
  interlaced: false,
}))

/**
 * Scanline-likes for PixelCanvas: the row's residual byte range, with a
 * VIRTUAL filter byte in front (filteredStart − 1) so the shared canvas
 * math — which reserves byte 0 of each row — maps pixel i to exactly the
 * 4 bytes [i·4, i·4+4).
 */
const scanlines = computed(() =>
  (model.value?.rows ?? []).map((r) => ({
    pass: 0,
    rowIndex: r.rowIndex,
    filteredStart: r.residualStart - 1,
    filteredEnd: r.residualEnd,
    stepIndex: r.stepIndex,
    filterType: 0,
  })),
)

const completedCount = computed(() => {
  const rows = model.value?.rows ?? []
  const current = timeline.current
  let count = 0
  for (const row of rows) {
    if (row.stepIndex <= current) count++
    else break
  }
  return count
})

const pixels = computed(() =>
  showResidual.value ? (model.value?.residual ?? new Uint8Array(0)) : (model.value?.pixels ?? new Uint8Array(0)),
)

const byteRange = computed<readonly [number, number] | null>(() => {
  const current = timeline.currentStep
  if (!current) return null
  if (current.type === 'webp:pixel:literal' || current.type === 'webp:pixel:cache') {
    return current.outputStart !== undefined ? [current.outputStart, current.outputStart + 4] : null
  }
  if (current.type === 'webp:pixel:copy' && current.outputStart !== undefined) {
    return [current.outputStart, current.outputStart + 4 * current.length]
  }
  return null
})

/** The live decode readout: which pixels the current step is writing. */
const cursorInfo = computed(() => {
  const m = model.value
  const current = timeline.currentStep
  if (!m || !current) return null
  if (current.type === 'webp:pixel:literal') {
    return { text: `writing pixel (${current.x}, ${current.y}) — a literal: green, red, blue, alpha codes` }
  }
  if (current.type === 'webp:pixel:cache') {
    return { text: `writing pixel (${current.x}, ${current.y}) — a color-cache hit (slot ${current.cacheIndex})` }
  }
  if (current.type === 'webp:pixel:copy') {
    const from =
      current.distCode <= 120
        ? `(${current.x - current.distX}, ${current.y - current.distY}) via 2D distance code ${current.distCode}`
        : `${current.distance} pixels back`
    return {
      text: `copying ${current.length} pixels → (${current.x}, ${current.y})…(${current.x + current.length - 1}, ${current.y}) from ${from}`,
    }
  }
  return null
})

// --- predictor strip: one cell per row, colored by its block's mode ---
const predictorTransform = computed(() =>
  model.value?.transforms.find((t) => t.type === 'predictor') ?? null,
)

/** The predictor mode of the first block a row passes through. */
function rowPredictor(rowIndex: number): number {
  const t = predictorTransform.value
  if (!t?.map) return -1
  const mapW = t.mapWidth ?? 1
  const blockY = rowIndex >> (t.sizeBits ?? 2)
  const mode = (t.map[blockY * mapW]! >> 8) & 0xff
  return mode
}

const PREDICTOR_STRIP_COLORS = [
  'bg-slate-600',
  'bg-rose-700',
  'bg-orange-600',
  'bg-amber-600',
  'bg-yellow-600',
  'bg-lime-600',
  'bg-green-600',
  'bg-emerald-600',
  'bg-teal-600',
  'bg-sky-600',
  'bg-blue-600',
  'bg-indigo-600',
  'bg-violet-600',
  'bg-fuchsia-600',
]

const maxStripCells = 2048

// --- hover prediction-math inspector ---
const hovered = ref<{ x: number; y: number } | null>(null)

function onHover(pixel: { x: number; y: number } | null): void {
  hovered.value = pixel
}

function onPixelClick(pixel: { x: number; y: number }): void {
  const m = model.value
  if (!m) return
  const row = m.rows[pixel.y]
  if (row) {
    timeline.pause()
    timeline.goTo(row.stepIndex)
  }
}

function rgbaAt(x: number, y: number): [number, number, number, number] | null {
  const m = model.value
  if (!m || m.pixels.length === 0) return null
  if (x < 0 || y < 0 || x >= m.width || y >= m.height) return null
  const o = (y * m.width + x) * 4
  return [m.pixels[o]!, m.pixels[o + 1]!, m.pixels[o + 2]!, m.pixels[o + 3]!]
}

const hoverInfo = computed(() => {
  const m = model.value
  const h = hovered.value
  if (!m || !h || m.pixels.length === 0) return null
  if (h.x >= m.width || h.y >= m.height) return null
  const row = m.rows[h.y]
  if (!row || row.stepIndex > timeline.current) return null
  const rgba = rgbaAt(h.x, h.y)!
  const left = h.x > 0 ? rgbaAt(h.x - 1, h.y) : null
  const up = h.y > 0 ? rgbaAt(h.x, h.y - 1) : null
  const upRight =
    h.y > 0 && h.x < m.width - 1 ? rgbaAt(h.x + 1, h.y - 1) : h.y > 0 && h.x === m.width - 1 ? rgbaAt(0, h.y) : null
  const upLeft = h.x > 0 && h.y > 0 ? rgbaAt(h.x - 1, h.y - 1) : null

  // The predictor math (when the transform is present and the pixel is
  // not on a border where the special rules apply).
  const pt = predictorTransform.value
  let prediction: { mode: number; pred: [number, number, number, number] } | null = null
  if (pt?.map && h.x > 0 && h.y > 0) {
    const mapW = pt.mapWidth ?? 1
    const block = ((h.y >> (pt.sizeBits ?? 2)) * mapW + (h.x >> (pt.sizeBits ?? 2))) | 0
    const mode = (pt.map[block]! >> 8) & 0xff
    if (left && up && upRight && upLeft) {
      const pack = (p: [number, number, number, number]) =>
        ((p[3] << 24) | (p[0] << 16) | (p[1] << 8) | p[2]) >>> 0
      const predPacked = predictWithMode(mode, pack(left), pack(up), pack(upRight), pack(upLeft))
      prediction = {
        mode,
        pred: [(predPacked >>> 16) & 0xff, (predPacked >>> 8) & 0xff, predPacked & 0xff, (predPacked >>> 24) & 0xff],
      }
    }
  }
  const residualDelta = prediction
    ? rgba.map((c, i) => (c - prediction.pred[i]! + 256) % 256)
    : null
  return { rgba, left, up, upRight, upLeft, prediction, residualDelta, rowIndex: h.y }
})

const transformSummary = computed(() => {
  const m = model.value
  if (!m) return ''
  if (m.transforms.length === 0) return 'no transforms'
  return m.transforms
    .map((t) => {
      if (t.type === 'color-indexing') return `color-indexing (${t.colorTableSize} colors)`
      if (t.type === 'predictor') return `predictor (${1 << (t.sizeBits ?? 2)}×${1 << (t.sizeBits ?? 2)} blocks)`
      return TRANSFORM_NAMES[t.type === 'subtract-green' ? 2 : 1]!
    })
    .join(' · ')
})
</script>

<template>
  <div data-testid="webp-image-panel" class="flex h-full flex-col gap-3 p-4">
    <div class="flex min-h-0 flex-1 gap-3">
      <div class="flex min-w-0 flex-1 flex-col gap-2">
        <div class="flex items-center gap-2 text-[11px] text-slate-500">
          <span v-if="model">
            {{ showResidual ? model.residualWidth : model.width }}×{{ model.height }}
            {{ showResidual ? 'residual (pre-transform)' : 'final image' }} ·
            {{ transformSummary }}
          </span>
          <button
            type="button"
            data-testid="residual-toggle"
            class="ml-auto rounded border border-slate-700 px-2 py-0.5 text-[10px] transition-colors"
            :class="showResidual ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
            title="Toggle between the final image and the residual stream the entropy coder actually produced"
            @click="showResidual = !showResidual"
          >
            {{ showResidual ? 'residual' : 'final' }} view
          </button>
        </div>
        <PixelCanvas
          v-if="model"
          :pixels="pixels"
          :info="info"
          :scanlines="scanlines"
          :completed-count="completedCount"
          :byte-range="byteRange"
          @hover="onHover"
          @pixel-click="onPixelClick"
        />
        <p v-else class="p-4 text-xs text-slate-500">No image data decoded (decode error).</p>
      </div>

      <!-- Predictor strip: one cell per row, color = the row's first block's mode -->
      <div v-if="predictorTransform" class="flex w-24 shrink-0 flex-col gap-2" data-testid="predictor-strip">
        <p class="text-[10px] uppercase tracking-wider text-slate-500">predictors</p>
        <div class="flex min-h-0 flex-1 flex-wrap content-start gap-px overflow-y-auto">
          <button
            v-for="(row, i) in model?.rows.slice(0, maxStripCells) ?? []"
            :key="i"
            type="button"
            class="h-2 w-2 rounded-[1px]"
            :class="[PREDICTOR_STRIP_COLORS[rowPredictor(row.rowIndex)] ?? 'bg-slate-600', row.stepIndex <= timeline.current ? 'opacity-100' : 'opacity-20']"
            :title="`row ${row.rowIndex}: predictor ${PREDICTOR_NAMES[rowPredictor(row.rowIndex)] ?? '?'} — click to jump`"
            @click="timeline.pause(); timeline.goTo(row.stepIndex)"
          />
        </div>
        <div class="space-y-0.5 text-[9px] text-slate-500">
          <p class="flex items-center gap-1">
            <span class="inline-block h-2 w-3 rounded-sm bg-orange-600" />
            one cell per row
          </p>
          <p>color = block's mode</p>
        </div>
      </div>
    </div>

    <!-- Decode highlight readout -->
    <div
      v-if="cursorInfo"
      class="shrink-0 rounded-lg border border-sky-900/50 bg-sky-950/20 px-3 py-1.5 font-mono text-[11px] text-sky-300"
      data-testid="byte-cursor-info"
    >
      {{ cursorInfo.text }}
    </div>

    <!-- Hover prediction-math inspector -->
    <div
      v-if="hoverInfo"
      class="shrink-0 rounded-xl border border-slate-800 bg-slate-900/60 p-3 font-mono text-xs"
      data-testid="predictor-math"
    >
      <p class="mb-1 text-slate-300">
        pixel ({{ hovered!.x }}, {{ hovered!.y }}) — row {{ hoverInfo.rowIndex }}
        <template v-if="hoverInfo.prediction">
          — predictor <span class="font-bold text-sky-300">{{ PREDICTOR_NAMES[hoverInfo.prediction.mode] }}</span>
        </template>
      </p>
      <div class="flex flex-wrap items-center gap-x-6 gap-y-1">
        <span class="flex items-center gap-1 text-slate-400">
          RGBA:
          <span
            class="inline-block size-3 rounded-sm border border-black/30"
            :style="{ backgroundColor: `rgb(${hoverInfo.rgba[0]}, ${hoverInfo.rgba[1]}, ${hoverInfo.rgba[2]})` }"
          />
          {{ hoverInfo.rgba.join(', ') }}
        </span>
        <span class="flex items-center gap-1 text-slate-500">
          L:
          <span
            v-if="hoverInfo.left"
            class="inline-block size-3 rounded-sm border border-black/30"
            :style="{ backgroundColor: `rgb(${hoverInfo.left[0]}, ${hoverInfo.left[1]}, ${hoverInfo.left[2]})` }"
          />
          {{ hoverInfo.left?.slice(0, 3).join(', ') ?? '—' }}
        </span>
        <span class="flex items-center gap-1 text-slate-500">
          T:
          <span
            v-if="hoverInfo.up"
            class="inline-block size-3 rounded-sm border border-black/30"
            :style="{ backgroundColor: `rgb(${hoverInfo.up[0]}, ${hoverInfo.up[1]}, ${hoverInfo.up[2]})` }"
          />
          {{ hoverInfo.up?.slice(0, 3).join(', ') ?? '—' }}
        </span>
        <span class="flex items-center gap-1 text-slate-500">
          TR:
          <span
            v-if="hoverInfo.upRight"
            class="inline-block size-3 rounded-sm border border-black/30"
            :style="{ backgroundColor: `rgb(${hoverInfo.upRight[0]}, ${hoverInfo.upRight[1]}, ${hoverInfo.upRight[2]})` }"
          />
          {{ hoverInfo.upRight?.slice(0, 3).join(', ') ?? '—' }}
        </span>
        <span class="flex items-center gap-1 text-slate-500">
          TL:
          <span
            v-if="hoverInfo.upLeft"
            class="inline-block size-3 rounded-sm border border-black/30"
            :style="{ backgroundColor: `rgb(${hoverInfo.upLeft[0]}, ${hoverInfo.upLeft[1]}, ${hoverInfo.upLeft[2]})` }"
          />
          {{ hoverInfo.upLeft?.slice(0, 3).join(', ') ?? '—' }}
        </span>
      </div>
      <p v-if="hoverInfo.prediction" class="mt-1 text-[11px] leading-relaxed text-slate-500">
        final = predicted + residual, per channel mod 256 — predicted
        {{ hoverInfo.prediction.pred.join(', ') }} + residual
        {{ hoverInfo.residualDelta!.join(', ') }}.
        The swatches are the reconstructed neighbors the predictor read (TR wraps
        to the row start at the right edge).
      </p>
    </div>
  </div>
</template>
