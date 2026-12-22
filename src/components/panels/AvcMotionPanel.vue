<script setup lang="ts">
/**
 * The AVC Motion tab (S3): the inter prediction of a P or B frame,
 * made visible. The vector map renders at FRAME resolution (one
 * image pixel per pixel) — partitions tint by their list (L0 amber =
 * copied from the past, like DEFLATE's match-writes; L1 sky), motion
 * arrows draw at pixel-true scale (mv/4 pixels, quarter-pel phase
 * preserved at high zoom), skip partitions dim, bipred partitions
 * draw BOTH arrows. Cells fill in as the timeline walks the avc:mb
 * steps; the macroblock under the cursor is outlined; clicking a
 * cell jumps to its decode.
 *
 * Below the map: the selected macroblock's anatomy — each partition's
 * reference (index and POC), mv in ¼px and px, mvd, and the MVP
 * derivation's A/B/C candidates with the rule that produced the
 * prediction (median / first match / direct). The DPB strip lists
 * the reference pictures this frame predicts from (thumbnails in
 * list order, POC labels, the current picture marked); clicking a
 * partition pins its reference on the landing canvas — the selected
 * MB's partitions overlaid on the reference picture at their exact
 * sub-pel landing positions.
 */
import { computed, ref, watch } from 'vue'

import ZoomableCanvas from '@/components/ZoomableCanvas.vue'
import type { AvcMbModes } from '@/lib/avc/reconstruct'
import type { AvcMbPartition } from '@/lib/avc/motion'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => fileStore.activeAvcFrame)

/** The map renders at frame resolution — motion arrows at
 *  pixel-true scale. */
const mapW = computed(() => (model.value ? model.value.frame.mbW * 16 : 0))
const mapH = computed(() => (model.value ? model.value.frame.mbH * 16 : 0))

/** The inter macroblocks (raster order) with their step indices. */
const interMbs = computed(() => {
  const m = model.value
  if (!m) return []
  const stepOf = new Map<number, number>()
  for (const s of m.mbSteps) stepOf.set(s.mbIndex, s.stepIndex)
  const out: { mb: AvcMbModes; stepIndex: number }[] = []
  for (const mb of m.modes) {
    if (!mb.inter) continue
    const step = stepOf.get(mb.mbIndex)
    if (step === undefined) continue
    out.push({ mb, stepIndex: step })
  }
  return out
})

const modesByMb = computed(() => {
  const map = new Map<number, AvcMbModes>()
  for (const mb of model.value?.modes ?? []) map.set(mb.mbIndex, mb)
  return map
})

/** The macroblock the cursor is on (its avc:mb / residual reads). */
const currentMb = computed<AvcMbModes | null>(() => {
  const step = timeline.currentStep
  if (!step || (step.type !== 'avc:mb' && step.type !== 'avc:cavlc' && step.type !== 'avc:cabac')) return null
  return modesByMb.value.get(step.mbIndex) ?? null
})

/** The fill extent: the last avc:mb step at or before the cursor. */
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

/** The decoded extent (raster prefix) for paint-time clipping. */
function decodedExtent(): { rows: number; cols: number } {
  const mb = fillMb.value
  if (!mb) return { rows: 0, cols: 0 }
  return { rows: mb.mbRow, cols: mb.mbCol + 1 }
}

const zoomable = ref<InstanceType<typeof ZoomableCanvas> | null>(null)
const hoverPos = ref<{ x: number; y: number } | null>( null)
/** The CLICKED macroblock (pinned for the anatomy + landing views);
 *  null = follow the timeline's decoding MB. */
const pinnedMb = ref<number | null>(null)

/** The static vector map — every partition rect and arrow of the
 *  WHOLE frame, pre-rendered ONCE into an offscreen canvas (the
 *  §7 rule: the vectors never change per cursor, so per-cursor work
 *  is a placeholder fill + a row-prefix blit + two outlines — the
 *  AvcModesPanel mapCanvas pattern; drawing ~2700 partitions and
 *  ~4000 arrows per cursor move froze the scrub on a 720p video). */
const mapCanvas = computed<HTMLCanvasElement | null>(() => {
  const m = model.value
  if (!m || mapW.value === 0) return null
  const canvas = document.createElement('canvas')
  canvas.width = mapW.value
  canvas.height = mapH.value
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  drawVectors(ctx, { rows: m.frame.mbH, cols: m.frame.mbW })
  return canvas
})

/** Draw every inter macroblock's partition rects and motion arrows
 *  (the shared body of the full map and the cursor-following paint). */
function drawVectors(ctx: CanvasRenderingContext2D, extent: { rows: number; cols: number }): void {
  ctx.lineWidth = 0.5
  for (const { mb } of interMbs.value) {
    if (mb.mbRow >= extent.rows || (mb.mbRow === extent.rows && mb.mbCol >= extent.cols)) continue
    const dim = mb.inter?.skip ?? false
    for (const rect of partitionRects(mb)) {
      const p = rect.part
      const l1 = p.l1
      // L0 amber, L1 sky; bipred partitions draw one rect per list
      // (offset by a pixel so both stay visible).
      const fills: { color: string; dx: number }[] = []
      if (p.list === 0 || l1) fills.push({ color: 'rgba(245, 158, 11, 0.30)', dx: 0 })
      if (p.list === 1) fills.push({ color: 'rgba(56, 189, 248, 0.30)', dx: l1 ? 1 : 0 })
      else if (l1) fills.push({ color: 'rgba(56, 189, 248, 0.18)', dx: 1 })
      for (const f of fills) {
        ctx.fillStyle = dim ? f.color.replace(/0\.\d+\)/, '0.12)') : f.color
        ctx.fillRect(rect.x + f.dx, rect.y, rect.w, rect.h)
      }
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.25)'
      ctx.lineWidth = 0.25
      ctx.strokeRect(rect.x, rect.y, rect.w, rect.h)
    }
    // The motion arrows: one per (partition, list).
    for (const rect of partitionRects(mb)) {
      const p = rect.part
      const cx = rect.x + rect.w / 2
      const cy = rect.y + rect.h / 2
      const arrows: Arrow[] = []
      if (p.list === 0 || p.l1) arrows.push({ x0: cx, y0: cy, x1: cx + p.mvX / 4, y1: cy + p.mvY / 4, color: '#f59e0b', dim })
      if (p.list === 1 || p.l1) {
        const lx = p.list === 1 ? p.mvX : p.l1!.mvX
        const ly = p.list === 1 ? p.mvY : p.l1!.mvY
        arrows.push({ x0: cx + 1, y0: cy, x1: cx + 1 + lx / 4, y1: cy + ly / 4, color: '#38bdf8', dim })
      }
      for (const a of arrows) {
        ctx.strokeStyle = a.dim ? 'rgba(100, 116, 139, 0.5)' : a.color
        ctx.lineWidth = 0.5
        ctx.beginPath()
        ctx.moveTo(a.x0, a.y0)
        ctx.lineTo(a.x1, a.y1)
        ctx.stroke()
        // Arrowhead: two short lines back from the tip.
        const dx = a.x1 - a.x0
        const dy = a.y1 - a.y0
        const len = Math.hypot(dx, dy)
        if (len > 3) {
          const ux = dx / len
          const uy = dy / len
          ctx.beginPath()
          ctx.moveTo(a.x1, a.y1)
          ctx.lineTo(a.x1 - ux * 4 + uy * 2, a.y1 - uy * 4 - ux * 2)
          ctx.moveTo(a.x1, a.y1)
          ctx.lineTo(a.x1 - ux * 4 - uy * 2, a.y1 - uy * 4 + ux * 2)
          ctx.stroke()
        }
      }
    }
  }
}

watch([() => timeline.current, mapCanvas], () => zoomable.value?.repaint())

/** The MB the anatomy shows: the pinned one, else the cursor's. */
const anatomyMb = computed<AvcMbModes | null>(() => {
  if (pinnedMb.value !== null) return modesByMb.value.get(pinnedMb.value) ?? null
  return currentMb.value
})

/** One partition's arrow: from its center to mv/4 pixels away. */
interface Arrow {
  x0: number
  y0: number
  x1: number
  y1: number
  color: string
  dim: boolean
}

function partitionRects(mb: AvcMbModes): { x: number; y: number; w: number; h: number; part: AvcMbPartition }[] {
  const out: { x: number; y: number; w: number; h: number; part: AvcMbPartition }[] = []
  if (!mb.inter) return out
  for (const p of mb.inter.partitions) {
    const px = (p.raster % 4) * 4
    const py = Math.floor(p.raster / 4) * 4
    out.push({ x: mb.mbCol * 16 + px, y: mb.mbRow * 16 + py, w: p.w4 * 4, h: p.h4 * 4, part: p })
  }
  return out
}

function paintContent(ctx: CanvasRenderingContext2D): void {
  const m = model.value
  const map = mapCanvas.value
  if (!m || !map) return
  const w = mapW.value
  const h = mapH.value
  // Undecoded macroblocks: the dark placeholder.
  ctx.fillStyle = '#0f172a'
  ctx.fillRect(0, 0, w, h)
  // The decoded raster prefix: whole rows plus the partial row,
  // blitted from the pre-rendered vector map (one drawImage per row —
  // never a re-draw of the vectors).
  const { rows, cols } = decodedExtent()
  if (rows > 0) ctx.drawImage(map, 0, 0, w, rows * 16, 0, 0, w, rows * 16)
  if (cols > 0) ctx.drawImage(map, 0, rows * 16, cols * 16, 16, 0, rows * 16, cols * 16, 16)
  // The cursor's macroblock (the white outline).
  const cur = currentMb.value
  if (cur) {
    ctx.strokeStyle = '#f8fafc'
    ctx.lineWidth = 0.8
    ctx.strokeRect(cur.mbCol * 16, cur.mbRow * 16, 16, 16)
  }
  // The pinned macroblock (the amber outline).
  const pin = pinnedMb.value !== null ? modesByMb.value.get(pinnedMb.value) : null
  if (pin && pin !== cur) {
    ctx.strokeStyle = '#f59e0b'
    ctx.lineWidth = 0.8
    ctx.strokeRect(pin.mbCol * 16, pin.mbRow * 16, 16, 16)
  }
}

function paintMinimapContent(ctx: CanvasRenderingContext2D): void {
  const map = mapCanvas.value
  if (!map) return
  ctx.drawImage(map, 0, 0)
}

function onImageClick({ x, y }: { x: number; y: number }): void {
  const m = model.value
  if (!m) return
  const col = Math.floor(x / 16)
  const row = Math.floor(y / 16)
  if (row < 0 || row >= m.frame.mbH || col < 0 || col >= m.frame.mbW) return
  const idx = row * m.frame.mbW + col
  const mb = modesByMb.value.get(idx)
  if (!mb) return
  // Clicking an inter MB pins it (the anatomy + landing views
  // follow the pin); clicking again unpins.
  if (pinnedMb.value === idx) {
    pinnedMb.value = null
  } else {
    pinnedMb.value = idx
    timeline.pause()
    const step = m.mbSteps.find((s) => s.mbIndex === idx)
    if (step) timeline.goTo(step.stepIndex)
  }
}

/** The hovered macroblock (the hover readout). */
const hovered = computed<AvcMbModes | null>(() => {
  const m = model.value
  const hv = hoverPos.value
  if (!m || !hv) return null
  const col = Math.floor(hv.x / 16)
  const row = Math.floor(hv.y / 16)
  if (row < 0 || row >= m.frame.mbH || col < 0 || col >= m.frame.mbW) return null
  return modesByMb.value.get(row * m.frame.mbW + col) ?? null
})

/** The DPB strip entries (this frame's reference lists). */
const refs = computed(() => model.value?.refs ?? null)

/** The reference of one list slot (for the anatomy rows). */
function refPoc(list: 0 | 1, refIdx: number): number | null {
  const r = refs.value
  if (!r) return null
  const arr = list === 0 ? r.list0 : r.list1
  return arr[refIdx]?.poc ?? null
}

/** The pinned partition (the landing canvas follows the hover over
 *  the anatomy's partition rows, else the first). */
const hoveredPartition = ref<number | null>(null)
const selectedPartitionIndex = computed(() => hoveredPartition.value ?? 0)

/** The landing view's reference: the anatomy MB's selected partition. */
const landingRef = computed<{ list: 0 | 1; frame: typeof model.value extends never ? never : NonNullable<typeof refs.value>['list0'][number] } | null>(() => {
  const r = refs.value
  const mb = anatomyMb.value
  if (!r || !mb?.inter) return null
  const parts = mb.inter.partitions
  const i = Math.min(selectedPartitionIndex.value, parts.length - 1)
  const p = parts[i]
  if (!p) return null
  const list: 0 | 1 = p.list === 0 ? 0 : 1
  const arr = list === 0 ? r.list0 : r.list1
  const refIdx = p.list === 1 ? p.refIdx : list === 0 ? p.refIdx : p.l1?.refIdx ?? 0
  return { list, frame: arr[refIdx] ?? null }
})

const landingZoomable = ref<InstanceType<typeof ZoomableCanvas> | null>(null)

function paintLanding(ctx: CanvasRenderingContext2D): void {
  const mb = anatomyMb.value
  const lr = landingRef.value
  if (!mb?.inter || !lr) return
  const f = lr.frame?.frame
  if (!f) return
  const w = f.mbW * 16
  const h = f.mbH * 16
  // The reference picture, dimmed.
  const img = ctx.createImageData(w, h)
  for (let i = 0; i < w * h; i++) {
    const v = f.y[i]!
    const o = i * 4
    img.data[o] = (v * 0.6) | 0
    img.data[o + 1] = (v * 0.6 + 20) | 0
    img.data[o + 2] = (v * 0.6 + 45) | 0
    img.data[o + 3] = 255
  }
  ctx.putImageData(img, 0, 0)
  // The anatomy MB's partitions at their landing positions: source
  // position + mv/4, quarter-pel exact (fractional coordinates —
  // zoom in to see the sub-pel offset).
  const parts = mb.inter.partitions
  const sel = Math.min(selectedPartitionIndex.value, parts.length - 1)
  for (const [i, rect] of partitionRects(mb).entries()) {
    const p = rect.part
    const l1 = p.l1
    const draw = (mvX: number, mvY: number, color: string, dx: number): void => {
      const x = rect.x + mvX / 4 + dx
      const y = rect.y + mvY / 4
      ctx.strokeStyle = color
      ctx.lineWidth = i === sel ? 1 : 0.4
      ctx.setLineDash(i === sel ? [] : [1, 1])
      ctx.strokeRect(x, y, rect.w, rect.h)
      ctx.setLineDash([])
      // The sub-pel phase note at high zoom is in the readout; here
      // a dot marks the exact (fractional) top-left.
      ctx.fillStyle = color
      ctx.fillRect(x - 0.5, y - 0.5, 1, 1)
    }
    if (p.list === 0 || l1) draw(p.mvX, p.mvY, '#f59e0b', 0)
    if (p.list === 1 || l1) {
      const lx = p.list === 1 ? p.mvX : l1!.mvX
      const ly = p.list === 1 ? p.mvY : l1!.mvY
      draw(lx, ly, '#38bdf8', 1)
    }
  }
}

/** The landing canvas's size (the reference picture's). */
const landingW = computed(() => landingRef.value?.frame?.frame.mbW !== undefined ? landingRef.value.frame.frame.mbW * 16 : 0)
const landingH = computed(() => landingRef.value?.frame?.frame.mbH !== undefined ? landingRef.value.frame.frame.mbH * 16 : 0)

watch([anatomyMb, selectedPartitionIndex], () => landingZoomable.value?.repaint())

/** A partition's quarter-pel phase (its mv mod 4 — the interpolation
 *  taps' position between samples). */
function phaseOf(p: AvcMbPartition): { fx: number; fy: number } {
  const mx = p.list === 1 && !p.l1 ? p.mvX : p.mvX
  const my = p.list === 1 && !p.l1 ? p.mvY : p.mvY
  const fx = ((mx % 4) + 4) % 4
  const fy = ((my % 4) + 4) % 4
  return { fx, fy }
}

function fmtQ(v: number): string {
  return `${v >= 0 ? '' : '−'}${Math.abs(v)} (${(v / 4).toFixed(2)} px)`
}

const RULE_NAMES: Record<string, string> = {
  median: 'median of the three neighbors (more than one uses this reference)',
  'match-a': 'the only neighbor using this reference is A (left)',
  'match-b': 'the only neighbor using this reference is B (above)',
  'match-c': 'the only neighbor using this reference is C (above-right)',
  'only-a': 'neither B nor C available — A alone',
  'median-forced': 'no neighbor matches — the median of the zeros',
  zero: 'the zero-motion shortcut (both neighbors still)',
  direct: 'the direct derivation (B_Direct/B_Skip — no mvd read)',
}

const canvasView = ref<'vector' | 'landing'>('vector')
</script>

<template>
  <div v-if="model && model.refs" data-testid="avc-motion-panel" class="flex h-full flex-col gap-3 p-4">
    <div class="flex flex-wrap items-baseline justify-between gap-2">
      <h3 class="text-sm font-bold text-slate-200">
        {{ model.refs.isBSlice ? 'B-frame motion' : 'P-frame motion' }}
        <span class="ml-2 text-[11px] font-normal text-slate-500">
          {{ model.frame.mbW }}×{{ model.frame.mbH }} macroblocks — arrows at pixel-true scale — video sample {{ model.sampleIndex + 1 }}
        </span>
      </h3>
      <div class="flex gap-1">
        <button
          v-for="v of (['vector', 'landing'] as const)"
          :key="v"
          type="button"
          class="rounded-lg px-2.5 py-1 text-xs font-medium transition-colors"
          :class="canvasView === v ? 'bg-sky-600 text-white' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'"
          :data-testid="`avc-motion-view-${v}`"
          @click="canvasView = v"
        >
          {{ v === 'vector' ? 'vector map' : 'reference landing' }}
        </button>
      </div>
    </div>

    <ZoomableCanvas
      v-if="canvasView === 'vector'"
      ref="zoomable"
      :image-width="mapW"
      :image-height="mapH"
      :paint="paintContent"
      :paint-minimap="paintMinimapContent"
      @image-click="onImageClick"
      @image-hover="hoverPos = $event"
    />
    <!-- v-if, NOT v-show: mounting a ZoomableCanvas while display:none
         measures a zero-size container (the fit lands on a broken
         viewport; the ResizeObserver repaints but never refits) — the
         landing canvas must mount at the moment it becomes visible. -->
    <ZoomableCanvas
      v-if="canvasView === 'landing' && landingW > 0"
      ref="landingZoomable"
      :image-width="landingW"
      :image-height="landingH"
      :paint="paintLanding"
    />

    <p class="font-mono text-[11px] text-slate-500" data-testid="avc-motion-readout">
      <template v-if="hovered && hovered.inter">
        MB ({{ hovered.mbRow }},{{ hovered.mbCol }}):
        {{ hovered.inter.skip ? 'P_Skip' : hovered.inter.partition }}{{
          hovered.inter.partitions.length > 1 ? ` — ${hovered.inter.partitions.length} partitions` : ''
        }}<template v-if="hovered.inter.partitions[0]">
          , first mv ({{ fmtQ(hovered.inter.partitions[0]!.mvX) }}, {{ fmtQ(hovered.inter.partitions[0]!.mvY) }})
        </template>
        — click to pin
      </template>
      <template v-else-if="currentMb && currentMb.inter">
        decoding MB ({{ currentMb.mbRow }},{{ currentMb.mbCol }}) — {{ currentMb.inter.skip ? 'P_Skip' : currentMb.inter.partition }}
      </template>
      <template v-else-if="currentMb">decoding MB ({{ currentMb.mbRow }},{{ currentMb.mbCol }}) — intra-coded</template>
      <template v-else>no macroblocks decoded yet</template>
    </p>

    <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span class="flex items-center gap-1 text-[11px] text-slate-400">
        <span class="size-3 rounded-[1px] border border-black/30 bg-amber-500" /> list 0 (the past)
      </span>
      <span class="flex items-center gap-1 text-[11px] text-slate-400">
        <span class="size-3 rounded-[1px] border border-black/30 bg-sky-400" /> list 1 (the future — B frames)
      </span>
      <span class="flex items-center gap-1 text-[11px] text-slate-400">
        <span class="size-3 rounded-[1px] border border-black/30 bg-slate-500/40" /> skip (no residual, dimmed arrows)
      </span>
    </div>

    <!-- The DPB strip: this frame's reference pictures. -->
    <div class="flex flex-wrap items-center gap-2" data-testid="avc-motion-dpb">
      <span class="text-[10px] uppercase tracking-wider text-slate-600">list 0</span>
      <span
        v-for="(r, i) of model.refs.list0"
        :key="`l0-${i}`"
        class="flex items-center gap-1 rounded border border-slate-700 bg-slate-800/60 px-1.5 py-0.5 font-mono text-[10px] text-slate-300"
      >ref {{ i }} · POC {{ r.poc }}</span>
      <template v-if="model.refs.isBSlice">
        <span class="ml-2 text-[10px] uppercase tracking-wider text-slate-600">list 1</span>
        <span
          v-for="(r, i) of model.refs.list1"
          :key="`l1-${i}`"
          class="flex items-center gap-1 rounded border border-slate-700 bg-slate-800/60 px-1.5 py-0.5 font-mono text-[10px] text-slate-300"
        >ref {{ i }} · POC {{ r.poc }}</span>
      </template>
      <span class="ml-auto font-mono text-[10px] text-slate-500">this picture: POC {{ model.refs.currentPoc }}</span>
    </div>

    <!-- The anatomy: the pinned (or decoding) macroblock. -->
    <div v-if="anatomyMb?.inter" class="rounded-xl border border-slate-700/70 bg-slate-900/50 p-3" data-testid="avc-motion-anatomy">
      <div class="mb-2 flex items-baseline justify-between">
        <h4 class="text-[12px] font-semibold text-slate-300">
          MB ({{ anatomyMb.mbRow }},{{ anatomyMb.mbCol }})
          — {{ anatomyMb.inter.skip ? 'P_Skip' : anatomyMb.inter.partition }}
          <span v-if="pinnedMb !== null" class="ml-1 text-[10px] font-normal text-amber-500">(pinned — click the map again to unpin)</span>
        </h4>
        <span class="font-mono text-[10px] text-slate-500">qp {{ anatomyMb.qpY }}</span>
      </div>
      <div class="overflow-x-auto">
        <table class="w-full border-collapse font-mono text-[10px]">
          <thead>
            <tr class="text-left text-slate-500">
              <th class="border-b border-slate-700 px-2 py-1">part</th>
              <th class="border-b border-slate-700 px-2 py-1">list</th>
              <th class="border-b border-slate-700 px-2 py-1">ref</th>
              <th class="border-b border-slate-700 px-2 py-1">mv (¼px)</th>
              <th class="border-b border-slate-700 px-2 py-1">mvd</th>
              <th class="border-b border-slate-700 px-2 py-1">mvp rule</th>
              <th class="border-b border-slate-700 px-2 py-1">A</th>
              <th class="border-b border-slate-700 px-2 py-1">B</th>
              <th class="border-b border-slate-700 px-2 py-1">C</th>
              <th class="border-b border-slate-700 px-2 py-1">phase</th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="(p, i) of anatomyMb.inter.partitions"
              :key="i"
              class="cursor-pointer"
              :class="selectedPartitionIndex === i ? 'text-slate-200 bg-slate-800/60' : 'text-slate-400 hover:bg-slate-800/40'"
              @mouseenter="hoveredPartition = i"
              @mouseleave="hoveredPartition = null"
            >
              <td class="px-2 py-1" :class="p.list === 0 || p.l1 ? 'text-amber-400' : 'text-sky-400'">{{ p.w4 * 4 }}×{{ p.h4 * 4 }}@{{ p.raster }}</td>
              <td class="px-2 py-1">{{ p.list === 0 && p.l1 ? '0+1 (bipred)' : p.list === 1 ? '1' : '0' }}</td>
              <td class="px-2 py-1">{{ p.list === 1 ? p.refIdx : p.refIdx }}<span v-if="p.l1"> + {{ p.l1.refIdx }}@L1</span><span class="text-slate-600"> (POC {{ refPoc(p.list === 1 ? 1 : 0, p.refIdx) }})</span></td>
              <td class="px-2 py-1">{{ p.mvX }},{{ p.mvY }}<span v-if="p.l1" class="text-sky-500"> / {{ p.l1.mvX }},{{ p.l1.mvY }}</span></td>
              <td class="px-2 py-1">{{ p.direct ? '—' : `${p.mvdX},${p.mvdY}` }}<span v-if="p.l1" class="text-sky-500"> / {{ p.l1.mvdX }},{{ p.l1.mvdY }}</span></td>
              <td class="px-2 py-1" :title="RULE_NAMES[p.mvp.rule] ?? p.mvp.rule">{{ p.mvp.rule }}</td>
              <td class="px-2 py-1" :class="p.mvp.a.available ? '' : 'text-slate-700'">{{ p.mvp.a.available ? `${p.mvp.a.mvX},${p.mvp.a.mvY} (r${p.mvp.a.ref})` : 'unavail' }}</td>
              <td class="px-2 py-1" :class="p.mvp.b.available ? '' : 'text-slate-700'">{{ p.mvp.b.available ? `${p.mvp.b.mvX},${p.mvp.b.mvY} (r${p.mvp.b.ref})` : 'unavail' }}</td>
              <td class="px-2 py-1" :class="p.mvp.c.available ? '' : 'text-slate-700'">{{ p.mvp.c.available ? `${p.mvp.c.mvX},${p.mvp.c.mvY} (r${p.mvp.c.ref})` : 'unavail' }}</td>
              <td class="px-2 py-1 text-slate-500">{{ phaseOf(p).fx }}/{{ phaseOf(p).fy }} ¼px</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p class="mt-2 text-[10px] leading-relaxed text-slate-500">
        mv = mvp + mvd (both in quarter-pels): the prediction comes from the neighbors —
        <span class="text-slate-400">{{ RULE_NAMES[anatomyMb.inter.partitions[0]?.mvp.rule ?? ''] ?? '' }}</span>.
        The phase column is the sub-pel position between reference samples: 0/0 copies whole samples,
        2/2 needs the six-tap half-pel filter, odd phases average the two nearest half-pel positions.
      </p>
    </div>
    <div v-else-if="anatomyMb" class="rounded-xl border border-slate-700/70 bg-slate-900/50 p-3 text-[11px] text-slate-500" data-testid="avc-motion-anatomy-intra">
      MB ({{ anatomyMb.mbRow }},{{ anatomyMb.mbCol }}) is intra-coded — it predicts from its own frame's neighbors, no motion.
    </div>
  </div>
  <div v-else class="flex h-full items-center justify-center text-sm text-slate-500">
    <template v-if="model">this frame is intra-coded — nothing predicts from the reference pictures</template>
    <template v-else>open a P or B video sample to see its motion</template>
  </div>
</template>
