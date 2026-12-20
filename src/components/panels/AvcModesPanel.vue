<script setup lang="ts">
/**
 * The AVC Macroblocks tab (the predictor-map treatment): a macroblock
 * map of the frame, one cell per 16×16 macroblock, colored by the
 * active view — the derived luma prediction modes (I_16x16 cells
 * solid, I_NxN cells subdividing into their 4×4 or 8×8 sub-block
 * modes), the chroma mode, or the running quantizer. Cells fill in as
 * the timeline walks the avc:mb steps; the macroblock under the
 * cursor is outlined, and the current VLC read's block is tinted
 * blue. Click a cell to jump to its macroblock's decode; hover for its
 * details.
 *
 * The map renders at sub-block resolution (4 image pixels per
 * macroblock side) so zooming in reveals the 4×4 mode detail; the
 * full map is painted once per view change, and the decoded prefix
 * clipped out of it per timeline position.
 */
import { computed, ref, watch } from 'vue'

import ZoomableCanvas from '@/components/ZoomableCanvas.vue'
import { INTRA_16x16_MODES, INTRA_4x4_MODES, INTRA_CHROMA_MODES } from '@/lib/avc/mb-layer'
import {
  INTRA_16X16_COLORS,
  INTRA_4X4_COLORS,
  INTRA_CHROMA_COLORS,
  PCM_COLOR,
  avcBlockRect,
  qpColor,
} from '@/lib/avc/colors'
import type { AvcMbModes } from '@/lib/avc/reconstruct'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => fileStore.activeAvcFrame)

type View = 'luma' | 'chroma' | 'qp'
const view = ref<View>('luma')

const VIEWS: { id: View; label: string }[] = [
  { id: 'luma', label: 'luma modes' },
  { id: 'chroma', label: 'chroma modes' },
  { id: 'qp', label: 'quantizer' },
]

const LEGENDS: Record<View, { color: readonly [number, number, number]; label: string }[]> = {
  luma: [
    ...INTRA_16x16_MODES.map((name, i) => ({ color: INTRA_16X16_COLORS[i]!, label: `I_16x16 ${name}` })),
    { color: INTRA_4X4_COLORS[2]!, label: 'I_NxN (sub-block modes below)' },
    { color: PCM_COLOR, label: 'I_PCM (raw samples)' },
  ],
  chroma: [
    ...INTRA_CHROMA_MODES.map((name, i) => ({ color: INTRA_CHROMA_COLORS[i]!, label: `chroma ${name}` })),
    { color: PCM_COLOR, label: 'I_PCM (raw samples)' },
  ],
  qp: [],
}

/** Sub-block legend (luma view only, shown under the main one). */
const SUB_LEGEND = INTRA_4x4_MODES.map((name, i) => ({ color: INTRA_4X4_COLORS[i]!, label: name }))

/** The full map at sub-block resolution (4 px per macroblock side). */
const mapW = computed(() => (model.value ? model.value.frame.mbW * 4 : 0))
const mapH = computed(() => (model.value ? model.value.frame.mbH * 4 : 0))

/** The offscreen map, rebuilt when the VIEW changes (not per step —
 *  the decoded-prefix clipping happens at paint time). */
const mapCanvas = computed<HTMLCanvasElement | null>(() => {
  const m = model.value
  if (!m || mapW.value === 0) return null
  const canvas = document.createElement('canvas')
  canvas.width = mapW.value
  canvas.height = mapH.value
  const ctx = canvas.getContext('2d')
  if (!ctx) return null // no canvas in this environment
  const img = ctx.createImageData(mapW.value, mapH.value)
  const put = (x: number, y: number, w: number, h: number, c: readonly [number, number, number]): void => {
    for (let dy = 0; dy < h; dy++) {
      for (let dx = 0; dx < w; dx++) {
        const o = ((y + dy) * mapW.value + x + dx) * 4
        img.data[o] = c[0]
        img.data[o + 1] = c[1]
        img.data[o + 2] = c[2]
        img.data[o + 3] = 255
      }
    }
  }
  for (const mb of m.modes) {
    const x0 = mb.mbCol * 4
    const y0 = mb.mbRow * 4
    if (view.value === 'qp') {
      put(x0, y0, 4, 4, qpColor(mb.qpY))
      continue
    }
    if (mb.kind === 'pcm') {
      put(x0, y0, 4, 4, PCM_COLOR)
      continue
    }
    if (view.value === 'chroma') {
      put(x0, y0, 4, 4, INTRA_CHROMA_COLORS[mb.chroma] ?? [71, 85, 105])
      continue
    }
    // The luma view: I_16x16 solid, I_8x8 in four 2×2 quadrants,
    // I_4x4 in sixteen 1×1 sub-blocks — the derived modes.
    if (mb.kind === '16x16') {
      put(x0, y0, 4, 4, INTRA_16X16_COLORS[mb.luma[0] ?? 0] ?? [71, 85, 105])
    } else if (mb.kind === '8x8') {
      for (let b8 = 0; b8 < 4; b8++) {
        put(x0 + (b8 % 2) * 2, y0 + Math.floor(b8 / 2) * 2, 2, 2, INTRA_4X4_COLORS[mb.luma[b8] ?? 0] ?? [71, 85, 105])
      }
    } else {
      for (let raster = 0; raster < 16; raster++) {
        put(x0 + (raster % 4), y0 + Math.floor(raster / 4), 1, 1, INTRA_4X4_COLORS[mb.luma[raster] ?? 0] ?? [71, 85, 105])
      }
    }
  }
  ctx.putImageData(img, 0, 0)
  return canvas
})

/** The modes by macroblock index (the cursor's kind lookup). */
const modesByMb = computed(() => {
  const map = new Map<number, AvcMbModes>()
  for (const mb of model.value?.modes ?? []) map.set(mb.mbIndex, mb)
  return map
})

/** The macroblock the cursor is on: the avc:mb step's own, or the
 *  owner of the residual read under the cursor (CAVLC's VLC reads
 *  and CABAC's bin reads alike). */
const currentMb = computed<AvcMbModes | null>(() => {
  const step = timeline.currentStep
  if (!step || (step.type !== 'avc:mb' && step.type !== 'avc:cavlc' && step.type !== 'avc:cabac')) return null
  return modesByMb.value.get(step.mbIndex) ?? null
})

/** The fill extent: the last avc:mb step at or before the cursor —
 *  the raster prefix of decoded macroblocks. */
const fillMb = computed<AvcMbModes | null>(() => {
  const m = model.value
  if (!m) return null
  const cur = timeline.current
  let lo = 0
  let hi = m.mbSteps.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (m.mbSteps[mid]!.stepIndex <= cur) {
      found = mid
      lo = mid + 1
    } else hi = mid - 1
  }
  return found >= 0 ? modesByMb.value.get(m.mbSteps[found]!.mbIndex) ?? null : null
})

/** The decoded extent (raster prefix) for the paint-time clipping. */
function decodedExtent(): { rows: number; cols: number } {
  const mb = fillMb.value
  if (!mb) return { rows: 0, cols: 0 }
  return { rows: mb.mbRow, cols: mb.mbCol + 1 }
}

const zoomable = ref<InstanceType<typeof ZoomableCanvas> | null>(null)
const hoverPos = ref<{ x: number; y: number } | null>(null)
watch([() => timeline.current, view, mapCanvas], () => zoomable.value?.repaint())

function paintContent(ctx: CanvasRenderingContext2D): void {
  const map = mapCanvas.value
  if (!map) return
  const w = mapW.value
  const h = mapH.value
  // Undecoded macroblocks: the dark placeholder.
  ctx.fillStyle = '#0f172a'
  ctx.fillRect(0, 0, w, h)
  // The decoded raster prefix: whole rows plus the partial row.
  const { rows, cols } = decodedExtent()
  if (rows > 0) ctx.drawImage(map, 0, 0, w, rows * 4, 0, 0, w, rows * 4)
  if (cols > 0) ctx.drawImage(map, 0, rows * 4, cols * 4, 4, 0, rows * 4, cols * 4, 4)
  // The macroblock under the cursor (the white context outline).
  const mb = currentMb.value
  if (mb) {
    ctx.strokeStyle = '#f8fafc'
    ctx.lineWidth = 0.6
    ctx.strokeRect(mb.mbCol * 4, mb.mbRow * 4, 4, 4)
  }
  // The residual read's block cursor (the blue sub-block / 2×2
  // chroma quadrant — mirrors the DCT mini-map's highlight).
  const rect = avcBlockRect(timeline.currentStep, mb?.kind)
  if (rect) {
    ctx.fillStyle = 'rgba(56, 189, 248, 0.45)'
    ctx.fillRect(rect.x, rect.y, rect.w, rect.h)
    ctx.strokeStyle = '#38bdf8'
    ctx.lineWidth = 0.25
    ctx.strokeRect(rect.x, rect.y, rect.w, rect.h)
  }
}

function paintMinimapContent(ctx: CanvasRenderingContext2D): void {
  const map = mapCanvas.value
  if (!map) return
  ctx.drawImage(map, 0, 0)
}

/** The step index of a macroblock's avc:mb (click-to-jump). */
const stepOfMb = computed(() => {
  const map = new Map<number, number>()
  for (const s of model.value?.mbSteps ?? []) map.set(s.mbIndex, s.stepIndex)
  return map
})

function onImageClick({ x, y }: { x: number; y: number }): void {
  const m = model.value
  if (!m) return
  const col = Math.floor(x / 4)
  const row = Math.floor(y / 4)
  if (row < 0 || row >= m.frame.mbH || col < 0 || col >= m.frame.mbW) return
  const step = stepOfMb.value.get(row * m.frame.mbW + col)
  if (step === undefined) return
  timeline.pause()
  timeline.goTo(step)
}

/** The hovered macroblock AND sub-block (or null when off-canvas). */
const hovered = computed((): { mb: AvcMbModes; sub: number | null; quad: number | null } | null => {
  const m = model.value
  const h = hoverPos.value
  if (!m || !h) return null
  const col = Math.floor(h.x / 4)
  const row = Math.floor(h.y / 4)
  if (row < 0 || row >= m.frame.mbH || col < 0 || col >= m.frame.mbW) return null
  const mb = modesByMb.value.get(row * m.frame.mbW + col)
  if (!mb) return null
  // The sub-block under the pointer: the raster 4×4 index, and the
  // 8×8 quadrant index.
  const sx = Math.floor(h.x) % 4
  const sy = Math.floor(h.y) % 4
  return { mb, sub: sy * 4 + sx, quad: (sy >= 2 ? 2 : 0) + (sx >= 2 ? 1 : 0) }
})

/** The hovered cell's mode description. */
const hoverMode = computed((): string | null => {
  const hv = hovered.value
  if (!hv) return null
  const { mb, sub, quad } = hv
  if (mb.kind === 'pcm') return 'I_PCM — raw samples, no prediction'
  if (view.value === 'chroma') return `chroma ${INTRA_CHROMA_MODES[mb.chroma] ?? '?'}`
  if (view.value === 'qp') return `qp ${mb.qpY}`
  if (mb.kind === '16x16') return `I_16x16 ${INTRA_16x16_MODES[mb.luma[0] ?? 0] ?? '?'}`
  if (mb.kind === '8x8') return `8×8 block ${quad}: ${INTRA_4x4_MODES[mb.luma[quad ?? 0] ?? 0] ?? '?'}`
  return `4×4 block ${sub} (raster): ${INTRA_4x4_MODES[mb.luma[sub ?? 0] ?? 0] ?? '?'}`
})

/** The frame's qp range (the qp view's legend). */
const qpRange = computed(() => {
  const modes = model.value?.modes ?? []
  if (modes.length === 0) return null
  let lo = 52
  let hi = -1
  for (const mb of modes) {
    lo = Math.min(lo, mb.qpY)
    hi = Math.max(hi, mb.qpY)
  }
  return lo <= hi ? { lo, hi } : null
})
</script>

<template>
  <div v-if="model" data-testid="avc-modes-panel" class="flex h-full flex-col gap-3 p-4">
    <div class="flex flex-wrap items-baseline justify-between gap-2">
      <h3 class="text-sm font-bold text-slate-200">
        {{ model.frame.mbW }}×{{ model.frame.mbH }} macroblocks
        <span class="ml-2 text-[11px] font-normal text-slate-500">
          one cell per 16×16 — zoom in for the 4×4 sub-block modes — video sample {{ model.sampleIndex + 1 }}
        </span>
      </h3>
      <div class="flex gap-1">
        <button
          v-for="v of VIEWS"
          :key="v.id"
          type="button"
          class="rounded-lg px-2.5 py-1 text-xs font-medium transition-colors"
          :class="view === v.id ? 'bg-sky-600 text-white' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'"
          :data-testid="`avc-modes-view-${v.id}`"
          @click="view = v.id"
        >
          {{ v.label }}
        </button>
      </div>
    </div>

    <ZoomableCanvas
      ref="zoomable"
      :image-width="mapW"
      :image-height="mapH"
      :paint="paintContent"
      :paint-minimap="paintMinimapContent"
      @image-click="onImageClick"
      @image-hover="hoverPos = $event"
    />

    <p class="font-mono text-[11px] text-slate-500" data-testid="avc-modes-readout">
      <template v-if="hovered">
        MB ({{ hovered.mb.mbRow }},{{ hovered.mb.mbCol }}):
        {{ hoverMode }}
        <template v-if="hovered.mb.kind !== 'pcm'">
          , chroma {{ INTRA_CHROMA_MODES[hovered.mb.chroma] }}, qp {{ hovered.mb.qpY }}
        </template>
        <template v-else> (the running qp continues at {{ hovered.mb.qpY }})</template>
        <template v-if="hovered.mb.kind !== 'pcm'">
          , coded pattern {{ hovered.mb.cbpLuma }}/{{ hovered.mb.cbpChroma }}
        </template>
      </template>
      <template v-else-if="currentMb">
        decoding MB ({{ currentMb.mbRow }},{{ currentMb.mbCol }}) —
        {{
          currentMb.kind === 'pcm'
            ? 'I_PCM, raw samples'
            : currentMb.kind === '16x16'
              ? `I_16x16 ${INTRA_16x16_MODES[currentMb.luma[0] ?? 0]}`
              : `I_NxN (${currentMb.kind === '8x8' ? '8×8' : '4×4'} blocks)`
        }}
      </template>
      <template v-else>no macroblocks decoded yet</template>
    </p>

    <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
      <template v-if="view === 'qp' && qpRange">
        <span class="flex items-center gap-1 text-[11px] text-slate-400">
          <span
            class="h-3 w-16 rounded-[1px] border border-black/30"
            :style="{ backgroundImage: `linear-gradient(to right, rgb(${qpColor(qpRange.lo).join(',')}), rgb(${qpColor(qpRange.hi).join(',')}))` }"
          />
          qp {{ qpRange.lo }} → {{ qpRange.hi }} (each cell shaded by its running quantizer)
        </span>
      </template>
      <template v-else>
        <span
          v-for="entry of LEGENDS[view]"
          :key="entry.label"
          class="flex items-center gap-1 text-[11px] text-slate-400"
        >
          <span
            class="size-3 rounded-[1px] border border-black/30"
            :style="{ backgroundColor: `rgb(${entry.color[0]}, ${entry.color[1]}, ${entry.color[2]})` }"
          />
          {{ entry.label }}
        </span>
      </template>
    </div>
    <div v-if="view === 'luma'" class="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span class="text-[10px] uppercase tracking-wider text-slate-600">4×4 / 8×8 sub-block modes</span>
      <span
        v-for="entry of SUB_LEGEND"
        :key="entry.label"
        class="flex items-center gap-1 text-[11px] text-slate-400"
      >
        <span
          class="size-3 rounded-[1px] border border-black/30"
          :style="{ backgroundColor: `rgb(${entry.color[0]}, ${entry.color[1]}, ${entry.color[2]})` }"
        />
        {{ entry.label }}
      </span>
    </div>
  </div>
</template>
