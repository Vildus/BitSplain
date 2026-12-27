<script setup lang="ts">
/** VP9 Motion tab: one frame's inter prediction — reference colors
 *  (last amber, golden sky, alt-ref violet), compound pairs, motion
 *  vectors (1/8-pel units by default, 1/16 with high precision), the
 *  block's interpolation filter, and a reference-landing view that
 *  draws the source rectangle in the actual reference picture. */
import { computed, ref, watch } from 'vue'

import AutoFollowChip from '@/components/AutoFollowChip.vue'
import PixelCanvas from '@/components/PixelCanvas.vue'
import ZoomableCanvas from '@/components/ZoomableCanvas.vue'
import { INTERP_FILTER_NAMES, INTER_MODE_NAMES, REF_FRAME_NAMES } from '@/lib/vp9/constants'
import type { Vp9DecodedBlock } from '@/lib/vp9/block-walk'
import { vp9PlanesToRgba, vp9ReferenceDisplayPlanes, vp9ModelForStep } from '@/lib/vp9/model'
import type { Vp9ReferenceSlot } from '@/lib/vp9/state'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const model = computed(() => {
  const sample = fileStore.activeVp9SampleModel
  return sample ? vp9ModelForStep(sample, timeline.current) : null
})

const REF_COLORS: Record<number, readonly [number, number, number]> = {
  1: [245, 158, 11],
  2: [56, 189, 248],
  3: [167, 139, 250],
}
const INTRA_COLOR = [100, 116, 139] as const

const currentBlock = computed<Vp9DecodedBlock | null>(() => {
  const m = model.value
  if (!m) return null
  let found: Vp9DecodedBlock | null = null
  for (const b of m.blocks) {
    if (b.modeStepIndex <= timeline.current) found = b
    else break
  }
  return found
})
const pinned = ref<Vp9DecodedBlock | null>(null)
const hoverPos = ref<{ x: number; y: number } | null>(null)
watch(model, () => {
  pinned.value = null
  hoverPos.value = null
})
const hoveredBlock = computed<Vp9DecodedBlock | null>(() => {
  const m = model.value
  const h = hoverPos.value
  if (!m || !h) return null
  const col = Math.floor(h.x / 8)
  const row = Math.floor(h.y / 8)
  if (row < 0 || row >= m.miRows || col < 0 || col >= m.miCols) return null
  return m.miGrid[row * m.miCols + col] ?? null
})
const selected = computed<Vp9DecodedBlock | null>(
  () => pinned.value ?? hoveredBlock.value ?? currentBlock.value,
)

const mapW = computed(() => model.value?.width ?? 0)
const mapH = computed(() => model.value?.height ?? 0)
const zoomable = ref<InstanceType<typeof ZoomableCanvas> | null>(null)
watch([() => timeline.current, model, selected], () => zoomable.value?.repaint())

function paintContent(ctx: CanvasRenderingContext2D, vp: { zoom: number }): void {
  const m = model.value
  if (!m) return
  const cur = timeline.current
  const zoom = vp.zoom || 1
  ctx.fillStyle = '#0f172a'
  ctx.fillRect(0, 0, mapW.value, mapH.value)
  for (const block of m.blocks) {
    if (block.modeStepIndex > cur) continue
    const color = block.isInter ? (REF_COLORS[block.refFrame] ?? INTRA_COLOR) : INTRA_COLOR
    ctx.fillStyle = `rgba(${color[0]},${color[1]},${color[2]},${block.skip ? 0.28 : 0.6})`
    ctx.fillRect(block.miCol * 8, block.miRow * 8, block.bw * 8, block.bh * 8)
  }
  // Partition/block boundaries and MV arrows are vector strokes.
  ctx.lineWidth = 0.5 / zoom
  ctx.strokeStyle = 'rgba(148,163,184,0.35)'
  ctx.beginPath()
  for (const block of m.blocks) {
    if (block.modeStepIndex <= cur) ctx.rect(block.miCol * 8, block.miRow * 8, block.bw * 8, block.bh * 8)
  }
  ctx.stroke()
  const head = 5 / zoom
  for (const block of m.blocks) {
    if (!block.isInter || block.modeStepIndex > cur) continue
    const color = REF_COLORS[block.refFrame] ?? [200, 200, 200]
    ctx.strokeStyle = `rgba(${color[0]},${color[1]},${color[2]},0.95)`
    ctx.lineWidth = 1.25 / zoom
    const count = block.bsize < 3 ? 4 : 1
    for (let i = 0; i < count; i++) {
      const mv = block.bsize < 3 ? (block.bmiMvs[i] ?? block.mv) : block.mv
      const bx = block.miCol * 8 + (count === 4 ? (i % 2) * 4 : 0)
      const by = block.miRow * 8 + (count === 4 ? Math.floor(i / 2) * 4 : 0)
      const w = count === 4 ? 4 : block.bw * 8
      const h = count === 4 ? 4 : block.bh * 8
      const x0 = bx + w / 2
      const y0 = by + h / 2
      const x1 = x0 + mv.col / 8
      const y1 = y0 + mv.row / 8
      ctx.beginPath()
      ctx.moveTo(x0, y0)
      ctx.lineTo(x1, y1)
      const dx = x1 - x0
      const dy = y1 - y0
      const len = Math.hypot(dx, dy)
      if (len * zoom > head * 2.5) {
        const ux = (dx / len) * head
        const uy = (dy / len) * head
        const px = -uy * 0.45
        const py = ux * 0.45
        ctx.moveTo(x1, y1)
        ctx.lineTo(x1 - ux + px, y1 - uy + py)
        ctx.moveTo(x1, y1)
        ctx.lineTo(x1 - ux - px, y1 - uy - py)
      }
      ctx.stroke()
    }
  }
  const sel = selected.value
  if (sel) {
    ctx.strokeStyle = pinned.value ? '#fbbf24' : '#f8fafc'
    ctx.lineWidth = (pinned.value ? 2 : 1.5) / zoom
    ctx.strokeRect(
      sel.miCol * 8 + 0.5 / zoom,
      sel.miRow * 8 + 0.5 / zoom,
      sel.bw * 8 - 1 / zoom,
      sel.bh * 8 - 1 / zoom,
    )
  }
}
function paintMinimap(ctx: CanvasRenderingContext2D): void {
  const m = model.value
  if (!m) return
  for (const block of m.blocks) {
    const color = block.isInter ? (REF_COLORS[block.refFrame] ?? INTRA_COLOR) : INTRA_COLOR
    ctx.fillStyle = `rgb(${color[0]},${color[1]},${color[2]})`
    ctx.fillRect(block.miCol * 8, block.miRow * 8, block.bw * 8, block.bh * 8)
  }
}

function onImageClick({ x, y }: { x: number; y: number }): void {
  const m = model.value
  if (!m) return
  const col = Math.floor(x / 8)
  const row = Math.floor(y / 8)
  if (row < 0 || row >= m.miRows || col < 0 || col >= m.miCols) return
  const block = m.miGrid[row * m.miCols + col]
  if (!block) return
  if (pinned.value === block) {
    pinned.value = null
    return
  }
  pinned.value = block
  timeline.pause()
  timeline.goTo(block.modeStepIndex)
}

const anatomy = computed(() => {
  const block = selected.value
  const m = model.value
  if (!block || !m) return null
  const refName = block.refFrame === 0 ? 'intra' : (REF_FRAME_NAMES[block.refFrame] ?? `${block.refFrame}`)
  const refName2 = block.refFrame2 && block.refFrame2 > 0 ? REF_FRAME_NAMES[block.refFrame2] : null
  const filter = INTERP_FILTER_NAMES[block.interpolationFilter] ?? `${block.interpolationFilter}`
  return {
    block,
    refName,
    refName2,
    filter,
    mode: block.isInter ? (INTER_MODE_NAMES[block.mode - 10] ?? `inter ${block.mode}`) : `intra ${block.mode}`,
    hp: m.header.allowHighPrecisionMv ? '1/8 or 1/16 px (per-vector high-precision flag)' : '1/8 px',
  }
})

const landingRef = computed<'last' | 'golden' | 'altref'>(() => {
  const block = selected.value
  if (!block || !block.isInter) return 'last'
  return block.refFrame === 2 ? 'golden' : block.refFrame === 3 ? 'altref' : 'last'
})
const landingSlot = computed<Vp9ReferenceSlot | null>(() => {
  const refs = model.value?.references
  if (!refs) return null
  return landingRef.value === 'last' ? refs.last : landingRef.value === 'golden' ? refs.golden : refs.altref
})
const landingPixels = computed(() => {
  const slot = landingSlot.value
  if (!slot) return null
  const planes = vp9ReferenceDisplayPlanes(slot)
  return { pixels: vp9PlanesToRgba(planes, slot.width, slot.height), width: slot.width, height: slot.height }
})
const landingInfo = computed(() => ({
  width: landingPixels.value?.width ?? 0,
  height: landingPixels.value?.height ?? 0,
  bitDepth: 8,
  colorType: 2 as const,
  interlaced: false,
}))
/** Source rectangle in the reference plane (the scaled-MV mapping
 *  approximation the UI labels; the decoder's exact prediction is in
 *  the Image tab's prediction view). */
const landingRect = computed(() => {
  const block = selected.value
  const m = model.value
  const slot = landingSlot.value
  if (!block || !m || !slot || !block.isInter) return null
  const sx = slot.width / m.width
  const sy = slot.height / m.height
  const x = (block.miCol * 8 + block.mv.col / 8) * sx
  const y = (block.miRow * 8 + block.mv.row / 8) * sy
  return {
    x,
    y,
    w: block.bw * 8 * sx,
    h: block.bh * 8 * sy,
    label: `${REF_FRAME_NAMES[block.refFrame] ?? block.refFrame} · slot ${m.references?.indices[block.refFrame - 1] ?? '?'} · (${x.toFixed(1)},${y.toFixed(1)}) ${Math.round(block.bw * 8 * sx)}×${Math.round(block.bh * 8 * sy)}`,
  }
})
const landingPainter = computed(() => {
  void landingRect.value
  return (ctx: CanvasRenderingContext2D, vp: { zoom: number }): void => {
    const rect = landingRect.value
    if (!rect) return
    const zoom = vp.zoom || 1
    ctx.save()
    ctx.strokeStyle = '#fbbf24'
    ctx.lineWidth = 2 / zoom
    ctx.strokeRect(rect.x, rect.y, rect.w, rect.h)
    ctx.restore()
  }
})
</script>

<template>
  <div data-testid="vp9-motion-panel" class="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-4">
    <template v-if="model">
      <div class="flex flex-wrap items-center gap-2">
        <h3 class="text-sm font-bold text-slate-200">
          VP9 motion
          <span class="ml-2 text-[11px] font-normal text-slate-500">
            {{ model.blocks.filter((b) => b.isInter).length }} inter blocks ·
            {{ model.header.allowHighPrecisionMv ? 'high-precision MVs allowed' : '1/8-pel MVs' }}
            · {{ INTERP_FILTER_NAMES[model.header.interpolationFilter] }} interpolation
          </span>
        </h3>
        <AutoFollowChip
          :active="pinned === null"
          active-class="ml-auto rounded border border-transparent bg-sky-600 px-1.5 py-0.5 text-[10px] text-white"
          idle-class="ml-auto rounded border border-transparent bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400 hover:bg-slate-700"
          title="Follow the hovered block, else the one at the timeline cursor"
          @select="pinned = null"
        />
      </div>

      <div class="flex h-[42vh] min-h-[240px] shrink-0">
        <ZoomableCanvas
          ref="zoomable"
          :image-width="mapW"
          :image-height="mapH"
          :paint="paintContent"
          :paint-minimap="paintMinimap"
          @image-click="onImageClick"
          @image-hover="hoverPos = $event"
        />
      </div>

      <div class="grid gap-3 lg:grid-cols-2">
        <section class="rounded-lg border border-slate-800 bg-slate-950/60 p-3" data-testid="vp9-motion-anatomy">
          <h4 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">block anatomy</h4>
          <template v-if="anatomy">
            <p class="text-[11px] text-slate-300">
              block ({{ anatomy.block.miRow }},{{ anatomy.block.miCol }}) · {{ anatomy.block.bw * 8 }}×{{ anatomy.block.bh * 8 }} ·
              {{ anatomy.mode }} from {{ anatomy.refName }}<template v-if="anatomy.refName2"> + {{ anatomy.refName2 }}</template> ·
              MV ({{ anatomy.block.mv.row }},{{ anatomy.block.mv.col }}) {{ anatomy.hp }}
              <template v-if="anatomy.block.refFrame2 && anatomy.block.refFrame2 > 0">
                · second MV ({{ anatomy.block.mv2?.row ?? 0 }},{{ anatomy.block.mv2?.col ?? 0 }})
              </template>
            </p>
            <p class="mt-1 text-[11px] text-slate-400">
              interpolation: {{ anatomy.filter }} · segment {{ anatomy.block.segmentId }} ·
              {{ anatomy.block.skip ? 'skip (no residual)' : 'coded residual' }} ·
              tx {{ anatomy.block.txSize }}/{{ anatomy.block.txType }}
            </p>
            <p v-if="anatomy.block.bsize < 3" class="mt-1 font-mono text-[10px] text-slate-500">
              sub-8×8 MVs:
              <span v-for="(mv, i) in anatomy.block.bmiMvs" :key="i" class="ml-1">[{{ mv.row }},{{ mv.col }}]</span>
            </p>
          </template>
          <p v-else class="text-[11px] text-slate-500">no block selected yet</p>
        </section>

        <section class="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
          <h4 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">reference landing</h4>
          <div v-if="landingPixels" class="flex h-[180px]" data-testid="vp9-motion-landing">
            <PixelCanvas
              :pixels="landingPixels.pixels"
              :info="landingInfo"
              :scanlines="[]"
              :completed-count="0"
              :byte-range="null"
              :overlay-paint="landingPainter"
              hint="the selected block's source rectangle in its reference"
            />
          </div>
          <p v-else class="flex h-[180px] items-center justify-center text-[11px] text-slate-500">
            {{ selected?.isInter ? 'this reference slot is empty' : 'intra blocks predict from neighbors, not a reference' }}
          </p>
          <p class="mt-1 min-h-[1rem] font-mono text-[10px] text-slate-500" data-testid="vp9-motion-landing-caption">
            {{ landingRect ? `approx. source: ${landingRect.label}` : 'select an inter block' }}
          </p>
        </section>
      </div>

      <div class="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-slate-400">
        <span class="flex items-center gap-1"><span class="size-3 rounded-[1px] bg-[rgb(245,158,11)]" />last</span>
        <span class="flex items-center gap-1"><span class="size-3 rounded-[1px] bg-[rgb(56,189,248)]" />golden</span>
        <span class="flex items-center gap-1"><span class="size-3 rounded-[1px] bg-[rgb(167,139,250)]" />alt-ref</span>
        <span class="flex items-center gap-1"><span class="size-3 rounded-[1px] bg-[rgb(100,116,139)]" />intra</span>
        <span class="text-slate-600">dimmed fill = skip (no residual)</span>
      </div>
    </template>
    <p v-else class="rounded-lg border border-slate-800 bg-slate-950 p-4 text-xs text-slate-500">
      Open an inter VP9 sample to inspect its motion.
    </p>
  </div>
</template>
