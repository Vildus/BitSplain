<script setup lang="ts">
/**
 * The VP8 Macroblocks tab (the predictor-map treatment): a
 * macroblock map of the frame, one cell per 16×16 macroblock,
 * colored by the active view (luma mode — B_PRED cells subdivide
 * into their sixteen 4×4 directional modes —, chroma mode, segment,
 * or the coefficient-skip bit). Cells fill in as the timeline walks
 * the vp8:mb steps; the cell under the cursor is outlined. Click a
 * cell to jump to its macroblock's mode read; hover for its details.
 *
 * The map renders at sub-block resolution (4 image pixels per
 * macroblock side) so zooming in reveals the 4×4 mode detail; the
 * full map is painted once per view change, and the decoded
 * prefix (the modes are read in raster order) is clipped out of it
 * per timeline position — cheap even on huge frames.
 */
import { computed, ref, watch } from 'vue'

import ZoomableCanvas from '@/components/ZoomableCanvas.vue'
import { BMODE_NAMES, UV_MODE_NAMES, YMODE_NAMES } from '@/lib/webp/vp8/tables'
import {
  BMODE_COLORS,
  INTER_MB_COLOR,
  INTER_MODE_COLORS,
  SEGMENT_COLORS,
  UVMODE_COLORS,
  YMODE_COLORS,
  mbColor,
  motionMbColor,
  tokenBlockRect,
} from '@/lib/webp/vp8/colors'
import { vp8MbAtCursor, type WebpVp8MbModel } from '@/lib/webp/webp-model'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const vp8 = computed(() => {
  // The VP8 video scope's frame (an MKV track) takes precedence; the
  // WebP container's own lossy image is the fallback.
  const scope = fileStore.activeVp8SampleModel
  if (scope) return scope
  const m = fileStore.model
  return m?.kind === 'webp' ? (m.vp8 ?? null) : null
})

type View = 'ymode' | 'uvmode' | 'segment' | 'skip' | 'motion'
const view = ref<View>('ymode')

const INTER_MODE_NAMES: Record<number, string> = {
  5: 'NEARESTMV',
  6: 'NEARMV',
  7: 'ZEROMV',
  8: 'NEWMV',
  9: 'SPLITMV',
}

const hasInter = computed(() => vp8.value?.mbs.some((mb) => (mb.refFrame ?? 0) !== 0) ?? false)
const views = computed<{ id: View; label: string }[]>(() => {
  const base: { id: View; label: string }[] = [
    { id: 'ymode', label: 'luma modes' },
    { id: 'uvmode', label: 'chroma modes' },
    { id: 'segment', label: 'segments' },
    { id: 'skip', label: 'skip bit' },
  ]
  if (hasInter.value) base.push({ id: 'motion', label: 'motion modes' })
  return base
})
// A frame that HAS motion opens on the motion map; a keyframe opens
// on its intra modes. The user can still pick any view afterwards.
watch(
  () => vp8.value?.header.frameType,
  (type, prev) => {
    if (type === prev) return
    view.value = hasInter.value ? 'motion' : 'ymode'
  },
  { immediate: true },
)

const LEGENDS: Record<View, { color: readonly [number, number, number]; label: string }[]> = {
  ymode: [
    { color: YMODE_COLORS[0]!, label: 'DC_PRED' },
    { color: YMODE_COLORS[1]!, label: 'V_PRED' },
    { color: YMODE_COLORS[2]!, label: 'H_PRED' },
    { color: YMODE_COLORS[3]!, label: 'TM_PRED' },
    { color: YMODE_COLORS[4]!, label: 'B_PRED (4×4)' },
  ],
  uvmode: [
    { color: UVMODE_COLORS[0]!, label: 'DC_PRED' },
    { color: UVMODE_COLORS[1]!, label: 'V_PRED' },
    { color: UVMODE_COLORS[2]!, label: 'H_PRED' },
    { color: UVMODE_COLORS[3]!, label: 'TM_PRED' },
  ],
  segment: SEGMENT_COLORS.map((color, i) => ({ color, label: `segment ${i}` })),
  skip: [
    { color: [45, 55, 72] as const, label: 'skipped (no coefficients)' },
    { color: [5, 150, 105] as const, label: 'has coefficients' },
  ],
  motion: [
    { color: INTER_MODE_COLORS[5]!, label: 'NEARESTMV' },
    { color: INTER_MODE_COLORS[6]!, label: 'NEARMV' },
    { color: INTER_MODE_COLORS[7]!, label: 'ZEROMV' },
    { color: INTER_MODE_COLORS[8]!, label: 'NEWMV' },
    { color: INTER_MODE_COLORS[9]!, label: 'SPLITMV' },
    { color: INTER_MB_COLOR, label: 'intra-coded MB' },
  ],
}
const legendEntries = computed(() => {
  const base = LEGENDS[view.value]
  if ((view.value === 'ymode' || view.value === 'uvmode') && hasInter.value) {
    return [...base, { color: INTER_MB_COLOR, label: 'inter (motion-compensated)' }]
  }
  return base
})

/** Sub-block detail legend (luma view only, shown under the main one). */
const SUB_LEGEND = BMODE_COLORS.map((color, i) => ({ color, label: BMODE_NAMES[i]! }))

/** The full map at sub-block resolution (4 px per macroblock side). */
const mapW = computed(() => (vp8.value ? vp8.value.mbW * 4 : 0))
const mapH = computed(() => (vp8.value ? vp8.value.mbH * 4 : 0))

/** The offscreen map, rebuilt when the VIEW changes (not per step —
 *  the decoded-prefix clipping happens at paint time). */
const mapCanvas = computed<HTMLCanvasElement | null>(() => {
  const v = vp8.value
  if (!v || mapW.value === 0) return null
  const canvas = document.createElement('canvas')
  canvas.width = mapW.value
  canvas.height = mapH.value
  const ctx = canvas.getContext('2d')
  if (!ctx) return null // no canvas in this environment
  const img = ctx.createImageData(mapW.value, mapH.value)
  for (const mb of v.mbs) {
    const x0 = mb.mbCol * 4
    const y0 = mb.mbRow * 4
    if (view.value === 'ymode' && mb.ymode === 4) {
      // B_PRED: the sixteen 4×4 sub-block modes, one image pixel each.
      for (let k = 0; k < 16; k++) {
        const c = BMODE_COLORS[mb.bmodes[k] ?? 0] ?? [71, 85, 105]
        const px = (y0 + Math.floor(k / 4)) * mapW.value + x0 + (k % 4)
        const o = px * 4
        img.data[o] = c[0]
        img.data[o + 1] = c[1]
        img.data[o + 2] = c[2]
        img.data[o + 3] = 255
      }
    } else {
      const c = view.value === 'motion' ? motionMbColor(mb) : mbColor(mb, view.value)
      for (let dy = 0; dy < 4; dy++) {
        for (let dx = 0; dx < 4; dx++) {
          const px = (y0 + dy) * mapW.value + x0 + dx
          const o = px * 4
          img.data[o] = c[0]
          img.data[o + 1] = c[1]
          img.data[o + 2] = c[2]
          img.data[o + 3] = 255
        }
      }
    }
  }
  ctx.putImageData(img, 0, 0)
  return canvas
})

/** The macroblock the cursor is on (see vp8MbAtCursor). */
const currentMbIndex = computed(() =>
  vp8.value ? vp8MbAtCursor(vp8.value.mbs, timeline.current) : -1,
)
const currentMb = computed<WebpVp8MbModel | null>(() =>
  currentMbIndex.value >= 0 ? vp8.value?.mbs[currentMbIndex.value]! ?? null : null,
)

/** The fill extent: the MODE-decode raster prefix (the last vp8:mb
 *  step at or before the cursor) — decoupled from the cursor outline,
 *  so the full map stays on screen through the token and row phases
 *  (the modes are all decoded once; tokens don't re-decode them). */
const fillMb = computed<WebpVp8MbModel | null>(() => {
  const v = vp8.value
  if (!v) return null
  const cur = timeline.current
  let lo = 0
  let hi = v.mbs.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (v.mbs[mid]!.modeStepIndex <= cur) {
      found = mid
      lo = mid + 1
    } else hi = mid - 1
  }
  return found >= 0 ? v.mbs[found]! : null
})

/** The decoded extent (raster prefix) for the paint-time clipping. */
function decodedExtent(): { rows: number; cols: number } {
  const v = vp8.value
  const mb = fillMb.value
  if (!v || !mb) return { rows: 0, cols: 0 }
  return { rows: mb.mbRow, cols: mb.mbCol + 1 }
}

const zoomable = ref<InstanceType<typeof ZoomableCanvas> | null>(null)
const hoverPos = ref<{ x: number; y: number } | null>(null)
watch([() => timeline.current, view, mapCanvas], () => zoomable.value?.repaint())

function paintContent(ctx: CanvasRenderingContext2D): void {
  const v = vp8.value
  const map = mapCanvas.value
  if (!v || !map) return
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
  // The token's block cursor (the blue sub-block / 2×2 chroma
  // quadrant — mirrors the DCT mini-map's highlight).
  const rect = tokenBlockRect(timeline.currentStep)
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

function onImageClick({ x, y }: { x: number; y: number }): void {
  const v = vp8.value
  if (!v) return
  const col = Math.floor(x / 4)
  const row = Math.floor(y / 4)
  if (row < 0 || row >= v.mbH || col < 0 || col >= v.mbW) return
  const mb = v.mbs[row * v.mbW + col]!
  timeline.pause()
  timeline.goTo(mb.modeStepIndex)
}

/** The hovered macroblock (or null when off-canvas). */
const hovered = computed<WebpVp8MbModel | null>(() => {
  const v = vp8.value
  const h = hoverPos.value
  if (!v || !h) return null
  const col = Math.floor(h.x / 4)
  const row = Math.floor(h.y / 4)
  if (row < 0 || row >= v.mbH || col < 0 || col >= v.mbW) return null
  return v.mbs[row * v.mbW + col] ?? null
})
</script>

<template>
  <div data-testid="vp8-modes-panel" class="flex h-full flex-col gap-3 p-4">
    <template v-if="vp8">
      <div class="flex flex-wrap items-baseline justify-between gap-2">
        <h3 class="text-sm font-bold text-slate-200">
          {{ vp8.mbW }}×{{ vp8.mbH }} macroblocks
          <span class="ml-2 text-[11px] font-normal text-slate-500">
            one cell per 16×16 — zoom in for the 4×4 sub-block modes
          </span>
        </h3>
        <div class="flex gap-1">
          <button
            v-for="v of views"
            :key="v.id"
            type="button"
            class="rounded-lg px-2.5 py-1 text-xs font-medium transition-colors"
            :class="view === v.id ? 'bg-sky-600 text-white' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'"
            :data-testid="`vp8-view-${v.id}`"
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

      <p class="font-mono text-[11px] text-slate-500" data-testid="vp8-modes-readout">
        <template v-if="hovered">
          <template v-if="(hovered.refFrame ?? 0) !== 0">
            MB ({{ hovered.mbRow }},{{ hovered.mbCol }}):
            {{ INTER_MODE_NAMES[hovered.interMode ?? -1] ?? 'inter' }} from
            {{ hovered.refFrame === 1 ? 'last' : hovered.refFrame === 2 ? 'golden' : 'alt-ref' }},
            MV ({{ hovered.mv?.row ?? 0 }},{{ hovered.mv?.col ?? 0 }}) 1/8 px
          </template>
          <template v-else>
            MB ({{ hovered.mbRow }},{{ hovered.mbCol }}):
            {{ hovered.ymode === 4 ? '4×4 B_PRED' : YMODE_NAMES[hovered.ymode] }} luma,
            {{ UV_MODE_NAMES[hovered.uvmode] }} chroma
          </template>
          {{ hovered.segmentId ? `, segment ${hovered.segmentId}` : '' }}{{ hovered.skip ? ', no coefficients' : '' }} — dequant y AC {{ hovered.yac }}
        </template>
        <template v-else-if="currentMb">
          <template v-if="(currentMb.refFrame ?? 0) !== 0">
            decoding MB ({{ currentMb.mbRow }},{{ currentMb.mbCol }}) —
            {{ INTER_MODE_NAMES[currentMb.interMode ?? -1] ?? 'inter' }},
            MV ({{ currentMb.mv?.row ?? 0 }},{{ currentMb.mv?.col ?? 0 }}) 1/8 px
          </template>
          <template v-else>
            decoding MB ({{ currentMb.mbRow }},{{ currentMb.mbCol }}) —
            {{ currentMb.ymode === 4 ? '4×4 B_PRED' : YMODE_NAMES[currentMb.ymode] }} luma
          </template>
        </template>
        <template v-else>no macroblocks decoded yet</template>
      </p>

      <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span
          v-for="entry of legendEntries"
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
      <div v-if="view === 'ymode'" class="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span class="text-[10px] uppercase tracking-wider text-slate-600">4×4 sub-block modes</span>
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
    </template>
    <p v-else class="rounded-lg border border-slate-800 bg-slate-950 p-4 text-xs text-slate-500">
      Not a lossy WebP.
    </p>
  </div>
</template>
