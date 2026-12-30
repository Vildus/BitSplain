<script setup lang="ts">
/** AV1 Motion tab: one coded frame's inter prediction — the seven
 *  reference types, compound pairs, 1/8-pel MVs (1/16 with high
 *  precision), switchable interpolation, OBMC/warp/inter-intra, the
 *  selected sample's derivation and the reference landing view. */
import { computed, nextTick, ref, watch } from 'vue'

import AutoFollowChip from '@/components/AutoFollowChip.vue'
import Av1MemberChips from '@/components/panels/Av1MemberChips.vue'
import ZoomableCanvas from '@/components/ZoomableCanvas.vue'
import { av1PlanesToRgba } from '@/lib/av1/display'
import type { Av1BlockInfo, Av1ReferenceView } from '@/lib/av1/frame-decoder'
import { traceAv1InterSample, type Av1InterpTrace } from '@/lib/av1/inter-predict'
import { resolveAv1PanelFrame, type Av1VideoSampleModel } from '@/lib/av1/model'
import {
  AV1_BLOCK_SIZE_NAMES,
  AV1_COMPOUND_TYPE_NAMES,
  AV1_INTER_MODE_NAMES,
  AV1_INTERP_FILTER_NAMES,
  AV1_INTRA_COLOR,
  AV1_INTRABC_COLOR,
  AV1_MOTION_MODE_NAMES,
  AV1_REF_ACTIVE,
  AV1_REF_COLORS,
  AV1_REF_FRAME_NAMES,
  AV1_REF_IDLE,
  AV1_TX_SIZE_NAMES,
  AV1_TX_TYPE_NAMES,
  av1Css,
} from '@/lib/av1/ui-constants'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const viewStore = useViewStore()
const sample = computed(() => fileStore.av1PanelModel)
const resolved = computed(() => {
  const s = sample.value
  return s ? resolveAv1PanelFrame(s, timeline.current, fileStore.av1MemberPin) : null
})
const model = computed(() => resolved.value?.model ?? null)
const cursor = computed(() => resolved.value?.cursor ?? timeline.current)

const currentBlock = computed<Av1BlockInfo | null>(() => {
  const m = model.value
  if (!m) return null
  let lo = 0
  let hi = m.blocks.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (m.blocks[mid]!.stepIndex <= cursor.value) lo = mid + 1
    else hi = mid
  }
  return lo > 0 ? m.blocks[lo - 1]! : null
})
const pinned = ref<Av1BlockInfo | null>(null)
const hoverPos = ref<{ x: number; y: number } | null>(null)
watch(model, () => {
  pinned.value = null
  hoverPos.value = null
})
const blockGrid = computed(() => {
  const m = model.value
  if (!m) return null
  const cols = Math.max(1, Math.ceil(m.width / 4))
  const rows = Math.max(1, Math.ceil(m.height / 4))
  const cells = new Int32Array(cols * rows).fill(-1)
  for (let i = 0; i < m.blocks.length; i++) {
    const b = m.blocks[i]!
    for (let my = b.miRow; my < Math.min(rows, b.miRow + b.heightMi); my++) {
      for (let mx = b.miCol; mx < Math.min(cols, b.miCol + b.widthMi); mx++) {
        cells[my * cols + mx] = i
      }
    }
  }
  return { cells, cols, rows }
})
const hoveredBlock = computed<Av1BlockInfo | null>(() => {
  const m = model.value
  const h = hoverPos.value
  const grid = blockGrid.value
  if (!m || !h || !grid) return null
  const col = Math.floor(h.x / 4)
  const row = Math.floor(h.y / 4)
  if (row < 0 || row >= grid.rows || col < 0 || col >= grid.cols) return null
  const index = grid.cells[row * grid.cols + col]!
  const block = index >= 0 ? m.blocks[index]! : null
  return block && block.stepIndex <= cursor.value ? block : null
})
const selected = computed<Av1BlockInfo | null>(
  () => pinned.value ?? hoveredBlock.value ?? currentBlock.value,
)

const mapW = computed(() => model.value?.width ?? 0)
const mapH = computed(() => model.value?.height ?? 0)
/** Skip is a bitstream fact, but dimming skipped blocks by default
 *  makes the reference colors harder to read. Off unless asked for. */
const skipTintOn = ref(false)
const zoomable = ref<InstanceType<typeof ZoomableCanvas> | null>(null)
watch([cursor, model, selected, skipTintOn], () => zoomable.value?.repaint())

function blockColor(block: Av1BlockInfo): [number, number, number] {
  if (block.useIntrabc) return AV1_INTRABC_COLOR
  if (!block.isInter) return AV1_INTRA_COLOR
  return AV1_REF_COLORS[block.refFrame] ?? [148, 163, 184]
}
function paintContent(ctx: CanvasRenderingContext2D, vp: { zoom: number }): void {
  const m = model.value
  if (!m) return
  const cur = cursor.value
  const zoom = vp.zoom || 1
  ctx.fillStyle = '#0f172a'
  ctx.fillRect(0, 0, mapW.value, mapH.value)
  for (const block of m.blocks) {
    if (block.stepIndex > cur) continue
    const color = blockColor(block)
    ctx.globalAlpha = skipTintOn.value && block.skip ? 0.28 : 0.6
    ctx.fillStyle = av1Css(color)
    ctx.fillRect(block.x, block.y, block.width, block.height)
  }
  ctx.globalAlpha = 1
  ctx.lineWidth = 0.5 / zoom
  ctx.strokeStyle = 'rgba(148,163,184,0.35)'
  ctx.beginPath()
  for (const block of m.blocks) {
    if (block.stepIndex <= cur) ctx.rect(block.x, block.y, block.width, block.height)
  }
  ctx.stroke()
  const head = 5 / zoom
  for (const block of m.blocks) {
    if (!block.isInter || block.stepIndex > cur) continue
    const color = blockColor(block)
    ctx.strokeStyle = av1Css(color)
    ctx.fillStyle = ctx.strokeStyle
    ctx.lineWidth = 1.25 / zoom
    const draw = (mv: { row: number; col: number }): void => {
      const x0 = block.x + block.width / 2
      const y0 = block.y + block.height / 2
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
    draw(block.mv)
    if (block.refFrame1 > 0) draw(block.mv1)
  }
  const sel = selected.value
  if (sel) {
    ctx.strokeStyle = pinned.value ? '#fbbf24' : '#f8fafc'
    ctx.lineWidth = (pinned.value ? 2 : 1.5) / zoom
    ctx.strokeRect(
      sel.x + 0.5 / zoom,
      sel.y + 0.5 / zoom,
      sel.width - 1 / zoom,
      sel.height - 1 / zoom,
    )
  }
}
function paintMinimap(ctx: CanvasRenderingContext2D): void {
  const m = model.value
  if (!m) return
  for (const block of m.blocks) {
    ctx.fillStyle = av1Css(blockColor(block))
    ctx.fillRect(block.x, block.y, block.width, block.height)
  }
}
function onImageClick({ x, y }: { x: number; y: number }): void {
  const m = model.value
  const grid = blockGrid.value
  if (!m || !grid) return
  const col = Math.floor(x / 4)
  const row = Math.floor(y / 4)
  if (row < 0 || row >= grid.rows || col < 0 || col >= grid.cols) return
  const index = grid.cells[row * grid.cols + col]!
  const block = index >= 0 ? m.blocks[index]! : null
  if (!block || block.stepIndex > cursor.value) return
  pinned.value = block
  timeline.pause()
  timeline.goTo(block.stepIndex)
}

const anatomy = computed(() => {
  const block = selected.value
  if (!block) return null
  const refName = block.useIntrabc
    ? 'current frame'
    : AV1_REF_FRAME_NAMES[block.refFrame] ?? `${block.refFrame}`
  const refName2 = block.refFrame1 > 0 ? AV1_REF_FRAME_NAMES[block.refFrame1] : null
  return {
    block,
    refName,
    refName2,
    mode: block.useIntrabc
      ? 'intra block copy'
      : block.isInter
        ? (AV1_INTER_MODE_NAMES[block.mode] ?? `inter ${block.mode}`)
        : `intra ${block.mode}`,
    filter: `${AV1_INTERP_FILTER_NAMES[block.interpFilterX] ?? block.interpFilterX} / ${AV1_INTERP_FILTER_NAMES[block.interpFilterY] ?? block.interpFilterY}`,
    motion: AV1_MOTION_MODE_NAMES[block.motionMode] ?? `${block.motionMode}`,
    compound: block.refFrame1 > 0
      ? (AV1_COMPOUND_TYPE_NAMES[block.compoundType] ?? `compound ${block.compoundType}`)
      : null,
    interIntra: block.interIntra,
    hp: block.useIntrabc
      ? 'full-pel displacement in 1/8-pel units'
      : block.motionMode === 2
        ? 'local warp model'
        : '1/8-pel MV (1/16 with high precision)',
  }
})
const selectedRefTypes = computed<number[]>(() => {
  const block = selected.value
  if (!block || !block.isInter || block.useIntrabc) return []
  return block.refFrame1 > 0 ? [block.refFrame, block.refFrame1] : [block.refFrame]
})


// ---- Sub-block/cell selection. Small partitions get one cell per MI;
//      large blocks stay a single whole-block cell (the map is the
//      detailed selector). ----
const pinnedSub = ref<number | null>(null)
const hoveredSub = ref<number | null>(null)
watch(model, () => {
  pinnedSub.value = null
  hoveredSub.value = null
})
watch(selected, (block, prev) => {
  if (block !== prev) {
    pinnedSub.value = null
    hoveredSub.value = null
  }
})
const subCells = computed(() => {
  const block = selected.value
  if (!block) return []
  if (block.widthMi * block.heightMi > 16) {
    return [{ x: block.x, y: block.y, w: block.width, h: block.height, label: 'whole block' }]
  }
  const cells: { x: number; y: number; w: number; h: number; label: string }[] = []
  for (let r = 0; r < block.heightMi; r++) {
    for (let c = 0; c < block.widthMi; c++) {
      cells.push({
        x: block.x + c * 4,
        y: block.y + r * 4,
        w: 4,
        h: 4,
        label: `MI (${block.miRow + r},${block.miCol + c})`,
      })
    }
  }
  return cells
})
const selectedSub = computed(() => {
  const cells = subCells.value
  if (cells.length === 0) return 0
  return Math.min(pinnedSub.value ?? hoveredSub.value ?? 0, cells.length - 1)
})
const selectedCell = computed(() => subCells.value[selectedSub.value] ?? null)

function refForType(refFrame: number): Av1ReferenceView | null {
  const m = model.value
  if (!m || refFrame <= 0) return null
  const slot = m.header.refFrameIdx[refFrame - 1]
  if (slot === undefined) return null
  return m.references?.find((r) => r.slot === slot) ?? null
}

const interpolation = computed<Av1InterpTrace[] | null>(() => {
  const m = model.value
  const block = selected.value
  const cell = selectedCell.value
  if (!m || !block || !cell || !block.isInter || block.motionMode === 2) return null
  const ref0 = refForType(block.refFrame)
  if (!ref0) return null
  const trace0 = traceAv1InterSample({
    ref: ref0.y,
    refWidth: ref0.width,
    refHeight: ref0.height,
    refFrame: block.refFrame,
    dstX: block.x,
    dstY: block.y,
    blockWidth: block.width,
    blockHeight: block.height,
    sampleX: cell.x - block.x,
    sampleY: cell.y - block.y,
    mv: block.mv,
    ssX: 0,
    ssY: 0,
    interpFilter: block.interpFilterX,
    interpFilterY: block.interpFilterY,
  })
  const out = [trace0]
  if (block.refFrame1 > 0) {
    const ref1 = refForType(block.refFrame1)
    if (ref1) {
      out.push(traceAv1InterSample({
        ref: ref1.y,
        refWidth: ref1.width,
        refHeight: ref1.height,
        refFrame: block.refFrame1,
        dstX: block.x,
        dstY: block.y,
        blockWidth: block.width,
        blockHeight: block.height,
        sampleX: cell.x - block.x,
        sampleY: cell.y - block.y,
        mv: block.mv1,
        ssX: 0,
        ssY: 0,
        interpFilter: block.interpFilterX,
        interpFilterY: block.interpFilterY,
      }))
    }
  }
  return out
})
const capturedPrediction = computed(() => {
  const m = model.value
  const cell = selectedCell.value
  if (!m || !cell || !m.ui) return null
  return m.ui.prediction.y[cell.y * m.width + cell.x] ?? null
})

// ---- Reference landing: actual reference pictures with the selected
//      block/cell's source rectangles. Kept visible, dimmed with the
//      last landing for intra selections. ----
interface LandingRect { x: number; y: number; w: number; h: number }
interface Landing {
  refFrame: number
  refName: string
  slot: number
  sample: number | null
  rects: LandingRect[]
  /** Intra block copy: the picture is this frame's own reconstruction. */
  current?: boolean
  color: [number, number, number]
}
function landingFor(refFrame: number): Landing | null {
  const m = model.value
  const block = selected.value
  const cell = selectedCell.value
  if (!m || !block || !cell || !block.isInter || refFrame <= 0) return null
  const ref = refForType(refFrame)
  if (!ref) return null
  const mv = refFrame === block.refFrame ? block.mv : block.mv1
  return {
    refFrame,
    refName: AV1_REF_FRAME_NAMES[refFrame] ?? `reference ${refFrame}`,
    slot: ref.slot,
    sample: ref.sourceSample ?? null,
    color: AV1_REF_COLORS[refFrame] ?? [148, 163, 184],
    rects: [{
      x: cell.x + mv.col / 8,
      y: cell.y + mv.row / 8,
      w: cell.w,
      h: cell.h,
    }],
  }
}
function currentFrameLanding(): Landing | null {
  const m = model.value
  const block = selected.value
  const cell = selectedCell.value
  if (!m || !block || !cell || !block.useIntrabc || !m.ui) return null
  // IBC copies from the current frame's already-reconstructed samples,
  // i.e. the pre-filter picture, not a reference slot. Scale the coded
  // rectangle into the displayed (possibly super-resolved) picture.
  const sx = m.width / m.header.frameWidth
  const sy = m.height / m.header.frameHeight
  return {
    refFrame: 0,
    refName: 'current frame',
    slot: -1,
    sample: null,
    current: true,
    color: AV1_INTRABC_COLOR,
    rects: [{
      x: (cell.x + block.mv.col / 8) * sx,
      y: (cell.y + block.mv.row / 8) * sy,
      w: cell.w * sx,
      h: cell.h * sy,
    }],
  }
}
const liveLandings = computed<Landing[]>(() => {
  const block = selected.value
  if (!block) return []
  if (block.useIntrabc) {
    const current = currentFrameLanding()
    return current ? [current] : []
  }
  if (!block.isInter) return []
  const out: Landing[] = []
  const first = landingFor(block.refFrame)
  if (first) out.push(first)
  if (block.refFrame1 > 0) {
    const second = landingFor(block.refFrame1)
    if (second) out.push(second)
  }
  return out
})
const lastLandings = ref<Landing[]>([])
watch(model, () => { lastLandings.value = [] })
watch(liveLandings, (landings) => {
  if (landings.length > 0) lastLandings.value = landings
})
const shownLandings = computed(() => liveLandings.value.length > 0 ? liveLandings.value : lastLandings.value)
const landingActive = computed(() => liveLandings.value.length > 0)

const landingCanvasCache = new WeakMap<Av1ReferenceView, HTMLCanvasElement>()
const currentLandingCanvasCache = new WeakMap<Av1VideoSampleModel, HTMLCanvasElement>()
function landingCanvasFor(landing: Landing): HTMLCanvasElement | null {
  const m = model.value
  if (!m) return null
  if (landing.current) {
    const cached = currentLandingCanvasCache.get(m)
    if (cached) return cached
    if (!m.ui) return null
    const rgba = av1PlanesToRgba(
      m.ui.preFilter.y, m.ui.preFilter.u, m.ui.preFilter.v,
      m.width, m.height, m.color,
    )
    const canvas = document.createElement('canvas')
    canvas.width = m.width
    canvas.height = m.height
    const ctx = canvas.getContext('2d')
    if (!ctx) return null
    ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), m.width, m.height), 0, 0)
    currentLandingCanvasCache.set(m, canvas)
    return canvas
  }
  const ref = refForType(landing.refFrame)
  if (!ref) return null
  const cached = landingCanvasCache.get(ref)
  if (cached) return cached
  const rgba = av1PlanesToRgba(ref.y, ref.u, ref.v, ref.width, ref.height, m.color)
  const canvas = document.createElement('canvas')
  canvas.width = ref.width
  canvas.height = ref.height
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), ref.width, ref.height), 0, 0)
  landingCanvasCache.set(ref, canvas)
  return canvas
}
const landingCanvases = ref<InstanceType<typeof ZoomableCanvas>[]>([])
watch([shownLandings, landingActive], async () => {
  await nextTick()
  for (const canvas of landingCanvases.value) canvas?.repaint()
})
function paintLanding(ctx: CanvasRenderingContext2D, vp: { zoom: number }, landing: Landing): void {
  const picture = landingCanvasFor(landing)
  if (!picture) return
  const zoom = vp.zoom || 1
  ctx.save()
  if (!landingActive.value) ctx.globalAlpha = 0.35
  ctx.drawImage(picture, 0, 0)
  ctx.restore()
  ctx.save()
  if (!landingActive.value) ctx.globalAlpha = 0.35
  for (const rect of landing.rects) {
    ctx.strokeStyle = '#fbbf24'
    ctx.lineWidth = 2 / zoom
    ctx.strokeRect(rect.x, rect.y, rect.w, rect.h)
  }
  ctx.restore()
}
function paintLandingMinimap(ctx: CanvasRenderingContext2D, landing: Landing): void {
  const picture = landingCanvasFor(landing)
  if (picture) ctx.drawImage(picture, 0, 0)
}
function landingNote(landing: Landing): string {
  if (!landingActive.value) {
    return 'this block is intra-coded — it references nothing; the last landing stays, dimmed'
  }
  if (landing.current) {
    const mv = selected.value?.mv ?? { row: 0, col: 0 }
    return `current frame · DV (${mv.row},${mv.col}) · the rectangle is the block origin + DV/8 in the pre-filter reconstruction`
  }
  return `approximate source: ${landing.refName} · slot ${landing.slot}${landing.sample !== null ? ` · sample ${landing.sample + 1}` : ''} · the rectangle is origin + MV/8`
}

const refThumbs = computed(() => {
  const m = model.value
  if (!m) return []
  const out: { type: number; name: string; sample: number | null; url: string }[] = []
  for (let type = 1; type <= 7; type++) {
    const slot = m.header.refFrameIdx[type - 1]
    if (slot === undefined) continue
    const ref = m.references?.find((r) => r.slot === slot)
    if (!ref) continue
    const rgba = av1PlanesToRgba(ref.y, ref.u, ref.v, ref.width, ref.height, m.color)
    const canvas = document.createElement('canvas')
    canvas.width = ref.width
    canvas.height = ref.height
    const ctx = canvas.getContext('2d')
    if (!ctx) continue
    ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), ref.width, ref.height), 0, 0)
    const scale = Math.min(1, 192 / ref.width)
    const tw = Math.max(1, Math.round(ref.width * scale))
    const th = Math.max(1, Math.round(ref.height * scale))
    const thumb = document.createElement('canvas')
    thumb.width = tw
    thumb.height = th
    const tctx = thumb.getContext('2d')
    if (!tctx) continue
    tctx.imageSmoothingEnabled = true
    tctx.drawImage(canvas, 0, 0, tw, th)
    out.push({ type, name: AV1_REF_FRAME_NAMES[type]!, sample: ref.sourceSample ?? null, url: thumb.toDataURL() })
  }
  return out
})
function openReference(type: number): void {
  fileStore.pinAv1Ref(type)
  viewStore.setTab('image')
}
</script>

<template>
  <div data-testid="av1-motion-panel" class="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-4">
    <template v-if="model">
      <div class="flex flex-wrap items-center gap-2">
        <h3 class="text-sm font-bold text-slate-200">
          AV1 motion
          <span class="ml-2 text-[11px] font-normal text-slate-500">
            {{ model.blocks.filter((b) => b.isInter).length }} inter blocks ·
            {{ model.header.allowHighPrecisionMv ? 'high-precision MVs allowed' : '1/8-pel MVs' }}
          </span>
        </h3>
        <div class="ml-auto flex items-center gap-2">
          <button
            type="button"
            class="rounded border px-2 py-0.5 text-[10px] transition-colors"
            :class="skipTintOn ? 'border-sky-500 bg-sky-950/40 text-sky-200' : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
            data-testid="av1-motion-skip-tint"
            title="Dim skipped blocks (no residual) — off by default so reference colors stay readable"
            @click="skipTintOn = !skipTintOn"
          >skip tint</button>
          <Av1MemberChips
            :sample="sample"
            :pin="fileStore.av1MemberPin"
            :noun="fileStore.model?.kind === 'avif' ? 'tile' : 'coded frame'"
            @update:pin="fileStore.av1MemberPin = $event"
          />
        </div>
      </div>

      <div class="flex h-[42vh] min-h-[240px] shrink-0" data-testid="av1-motion-map">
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

      <p class="min-h-[16px] text-[10px] text-slate-500" data-testid="av1-motion-pin-state">
        <template v-if="pinned && anatomy">
          <span class="text-amber-300">block ({{ anatomy.block.miRow }},{{ anatomy.block.miCol }}) pinned</span>
          — click auto to follow the timeline again.
        </template>
        <template v-else>
          auto — following {{ anatomy ? `block (${anatomy.block.miRow},${anatomy.block.miCol})` : 'the cursor' }}; click a block to pin it
        </template>
      </p>

      <div class="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-slate-400">
        <span v-for="(color, id) in AV1_REF_COLORS" :key="id" class="flex items-center gap-1">
          <span class="size-3 rounded-[1px]" :style="{ backgroundColor: av1Css(color) }" />
          {{ AV1_REF_FRAME_NAMES[Number(id)] }}
        </span>
        <span class="flex items-center gap-1"><span class="size-3 rounded-[1px] bg-[rgb(100,116,139)]" />intra</span>
        <span v-if="skipTintOn" class="text-slate-600">dimmed fill = skip (no residual)</span>
      </div>

      <div class="grid grid-cols-1 items-start gap-3 md:grid-cols-2" data-testid="av1-motion-grid">
        <div class="flex min-w-0 flex-col gap-3">
          <div v-if="anatomy" class="rounded-xl border border-slate-800 bg-slate-900/60 p-3 text-[11px] leading-relaxed text-slate-400" data-testid="av1-motion-anatomy">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h4 class="text-[12px] font-semibold text-slate-300">
                block ({{ anatomy.block.miRow }},{{ anatomy.block.miCol }}) · {{ AV1_BLOCK_SIZE_NAMES[anatomy.block.bsize] ?? anatomy.block.bsize }}
                <span class="text-sky-300">{{ anatomy.mode }}</span>
                <span class="font-normal text-slate-500">
                  · {{ anatomy.block.useIntrabc ? 'source' : 'reference' }} {{ anatomy.refName }}<template v-if="anatomy.refName2"> + {{ anatomy.refName2 }}</template>
                  · {{ anatomy.block.skip ? 'no coefficients' : 'has coefficients' }}
                </span>
                <span v-if="pinned" class="ml-1 text-[10px] font-normal text-amber-400">(pinned)</span>
              </h4>
              <AutoFollowChip
                :active="pinned === null"
                active-class="rounded border border-transparent bg-sky-600 px-1.5 py-0.5 text-[10px] text-white"
                idle-class="rounded border border-transparent bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400 hover:bg-slate-700"
                title="Follow the hovered block, else the one at the timeline cursor"
                @select="pinned = null"
              />
            </div>
            <p class="mt-2 text-[11px] text-slate-300">
              {{ anatomy.mode }} from {{ anatomy.refName }}<template v-if="anatomy.refName2"> + {{ anatomy.refName2 }}</template>.
              {{ anatomy.block.useIntrabc ? 'DV' : 'MV' }} ({{ anatomy.block.mv.row }},{{ anatomy.block.mv.col }}) {{ anatomy.hp }}
              <template v-if="anatomy.block.refFrame1 > 0">
                · second MV ({{ anatomy.block.mv1.row }},{{ anatomy.block.mv1.col }})
              </template>
              · interpolation {{ anatomy.filter }}
              · motion {{ anatomy.motion }}
              <template v-if="anatomy.compound"> · {{ anatomy.compound }}</template>
              <template v-if="anatomy.interIntra"> · inter-intra</template>
              · tx {{ AV1_TX_SIZE_NAMES[anatomy.block.txSize] ?? anatomy.block.txSize }}/{{ AV1_TX_TYPE_NAMES[anatomy.block.txType ?? 0] ?? anatomy.block.txType }}
            </p>

            <div class="mt-2 min-h-[76px]">
              <div class="mb-1 flex items-center justify-between gap-2">
                <p class="text-[10px] uppercase tracking-wider text-slate-500">sample cells</p>
                <AutoFollowChip
                  :active="pinnedSub === null"
                  active-class="rounded border border-transparent bg-sky-600 px-1.5 py-0.5 text-[10px] text-white"
                  idle-class="rounded border border-transparent bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400 hover:bg-slate-700"
                  title="Follow the hovered sample cell"
                  @select="pinnedSub = null"
                />
              </div>
              <div class="grid gap-1 font-mono text-[10px]" :style="{ gridTemplateColumns: `repeat(${Math.min(4, Math.max(1, subCells.length))}, minmax(0, 1fr))` }" data-testid="av1-motion-subblocks">
                <button
                  v-for="(cell, i) in subCells"
                  :key="i"
                  type="button"
                  class="rounded border px-1 py-0.5 text-left transition-colors"
                  :class="
                    pinnedSub === i
                      ? 'border-sky-500 bg-sky-600 text-white'
                      : selectedSub === i
                        ? 'border-sky-400 text-sky-200'
                        : 'border-slate-800 bg-slate-950/60 text-slate-400 hover:bg-slate-800'
                  "
                  :data-testid="`av1-motion-subblock-${i}`"
                  :title="`${cell.label} — click to pin this sample cell`"
                  @click="pinnedSub = i"
                  @mouseenter="hoveredSub = i"
                  @mouseleave="hoveredSub = null"
                >
                  <span class="text-slate-600">{{ i }}</span> {{ cell.label }}
                </button>
              </div>
            </div>
          </div>

          <div v-if="anatomy" class="rounded-xl border border-slate-800 bg-slate-900/60 p-3" data-testid="av1-motion-interpolation">
            <h4 class="mb-2 text-xs font-bold text-slate-300">
              interpolation
              <span v-if="interpolation" class="font-normal text-slate-500">
                — {{ selectedCell?.label }} · {{ AV1_INTERP_FILTER_NAMES[interpolation[0]!.filterX] ?? interpolation[0]!.filterX }} /
                {{ AV1_INTERP_FILTER_NAMES[interpolation[0]!.filterY] ?? interpolation[0]!.filterY }}
                · phase {{ interpolation[0]!.phaseX }}/16, {{ interpolation[0]!.phaseY }}/16
              </span>
              <span v-else class="font-normal text-slate-600">— no translational sample derivation for this block</span>
            </h4>
            <div class="min-h-[20rem]">
              <template v-if="interpolation">
                <div v-for="(ref, ri) in interpolation" :key="ri" class="mb-3">
                  <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
                    {{ AV1_REF_FRAME_NAMES[ref.refFrame] }} reference · {{ ref.kind }}
                  </p>
                  <p v-if="ref.kind === 'copy'" class="text-[11px] text-slate-400">
                    integer phase — the prediction sample IS the reference sample
                    ({{ ref.anchorX }}, {{ ref.anchorY }}) =
                    <span class="font-mono text-sky-300">{{ ref.result }}</span>. No filter runs.
                  </p>
                  <div v-else class="flex flex-wrap items-start gap-4">
                    <div>
                      <div
                        class="grid gap-px"
                        :style="{
                          gridTemplateColumns:
                            ref.kind === '2d' ? 'repeat(8, 2.1rem)'
                            : ref.kind === 'horizontal' ? 'repeat(8, 2.1rem)'
                            : 'repeat(1, 2.1rem)',
                        }"
                        :data-testid="`av1-motion-interp-grid-${ri}`"
                      >
                        <template v-if="ref.kind === '2d'">
                          <template v-for="(row, ri2) in ref.rows" :key="ri2">
                            <div
                              v-for="(tap, ti) in row.taps"
                              :key="`${ri2}-${ti}`"
                              class="flex h-[2.1rem] items-center justify-center border font-mono text-[10px]"
                              :class="tap.x === ref.rows[0]?.taps[3]?.x && tap.y === ref.rows[3]?.taps[0]?.y ? 'border-amber-400 bg-amber-950/60 text-amber-200 ring-1 ring-amber-300/70' : 'border-amber-900 bg-amber-950/30 text-amber-300'"
                              :title="`reference sample (${tap.x}, ${tap.y}) = ${tap.value} · weight ${tap.weight}`"
                            >{{ tap.value }}</div>
                          </template>
                        </template>
                        <template v-else>
                          <div
                            v-for="(tap, ti) in ref.taps"
                            :key="ti"
                            class="flex h-[2.1rem] items-center justify-center border font-mono text-[10px]"
                            :class="ti === 3 ? 'border-amber-400 bg-amber-950/60 text-amber-200 ring-1 ring-amber-300/70' : 'border-amber-900 bg-amber-950/30 text-amber-300'"
                            :title="`reference sample (${tap.x}, ${tap.y}) = ${tap.value} · weight ${tap.weight}`"
                          >{{ tap.value }}</div>
                        </template>
                      </div>
                      <p class="mt-2 max-w-[18rem] text-[10px] leading-relaxed text-slate-500">
                        the ringed cell is the integer anchor; weights are shown on hover.
                      </p>
                    </div>
                    <div class="min-w-0 flex-1 font-mono text-[10px] leading-relaxed text-slate-400">
                      <template v-if="ref.kind === '2d'">
                        <p v-for="(row, ri2) in ref.rows" :key="ri2" class="mb-0.5">
                          row {{ ri2 }}: Σ(w·sample) + 16384 = {{ row.weighted }} →
                          <span class="text-slate-200">{{ row.value }}</span>
                        </p>
                        <p class="mt-2">
                          vertical: Σ(w·row) + 524288 = {{ ref.verticalTaps.reduce((sum, tap) => sum + tap.value * tap.weight, 0) + 524288 }} →
                          <span class="text-sky-300">{{ ref.result }}</span>
                        </p>
                      </template>
                      <template v-else>
                        <p>
                          Σ(w·sample) = {{ ref.taps.reduce((sum, tap) => sum + tap.value * tap.weight, 0) }} →
                          <span class="text-sky-300">{{ ref.result }}</span>
                        </p>
                      </template>
                    </div>
                  </div>
                </div>
                <p v-if="interpolation.length > 1" class="text-[11px] text-slate-400">
                  compound blend — per-reference predictions above; the final sample is
                  <span class="font-mono text-sky-300" data-testid="av1-motion-interp-result">{{ capturedPrediction }}</span>
                  <template v-if="anatomy?.compound"> ({{ anatomy.compound }})</template>.
                </p>
                <p v-else class="text-[11px] text-slate-400">
                  prediction = <span class="font-mono text-sky-300" data-testid="av1-motion-interp-result">{{ interpolation[0]?.result }}</span>
                  <template v-if="capturedPrediction !== interpolation[0]?.result"> · captured prediction {{ capturedPrediction }}</template>
                </p>
              </template>
              <p v-else class="text-[11px] text-slate-500">
                <template v-if="anatomy?.block.motionMode === 2">
                  this block uses a local warp model — the source is a projective warp, not a translation;
                  the reference landing below shows the approximate source region.
                </template>
                <template v-else-if="anatomy?.block.motionMode === 1">
                  this block uses OBMC — overlapping neighbour predictions blend into the block;
                  the captured prediction is shown in the DCT tab.
                </template>
                <template v-else-if="anatomy?.interIntra">
                  this block blends an inter prediction with an intra predictor; the captured
                  prediction is shown in the DCT tab.
                </template>
                <template v-else>
                  this block is intra-coded — it has no motion-compensated prediction.
                  Pick an inter block on the map (or step the timeline onto one).
                </template>
              </p>
            </div>
          </div>
        </div>

        <div class="flex min-w-0 flex-col gap-3">
          <section class="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
            <h4 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">reference landing</h4>
            <div v-if="shownLandings.length > 0" class="flex flex-wrap gap-3" data-testid="av1-motion-landing">
              <div v-for="(landing, i) in shownLandings" :key="`${landing.refFrame}-${i}`" class="min-w-0 flex-1">
                <div class="flex h-[220px]" :data-testid="`av1-motion-landing-${i}`">
                  <ZoomableCanvas
                    ref="landingCanvases"
                    :image-width="landingCanvasFor(landing)?.width ?? 0"
                    :image-height="landingCanvasFor(landing)?.height ?? 0"
                    :paint="(ctx, vp) => paintLanding(ctx, vp, landing)"
                    :paint-minimap="(ctx) => paintLandingMinimap(ctx, landing)"
                  />
                </div>
                <p
                  class="mt-1 min-h-[1rem] font-mono text-[10px]"
                  :style="{ color: av1Css(landing.color) }"
                  :data-testid="i === 0 ? 'av1-motion-landing-caption' : `av1-motion-landing-caption-${i}`"
                >
                  {{ landingNote(landing) }}
                </p>
              </div>
            </div>
            <p v-else class="flex h-[220px] items-center justify-center text-[11px] text-slate-500">
              {{ selected?.useIntrabc ? 'current-frame reconstruction unavailable' : selected?.isInter ? 'this reference slot is empty' : 'intra blocks predict from neighbors, not a reference' }}
            </p>
          </section>
          <div v-if="refThumbs.length > 0" class="flex flex-wrap items-start gap-3">
            <button
              v-for="thumb in refThumbs"
              :key="thumb.type"
              type="button"
              class="rounded-lg border p-1 text-left transition-colors"
              :class="selectedRefTypes.includes(thumb.type)
                ? AV1_REF_ACTIVE[thumb.type]
                : AV1_REF_IDLE[thumb.type]"
              :data-testid="`av1-motion-ref-${thumb.type}`"
              :title="`Pin the ${thumb.name} reference in the Image tab`"
              @click="openReference(thumb.type)"
            >
              <span class="mb-1 block text-[10px] uppercase tracking-wider" :class="selectedRefTypes.includes(thumb.type) ? 'text-white' : ''">
                {{ thumb.name }} reference{{ thumb.sample !== null ? ` · sample ${thumb.sample + 1}` : '' }}
              </span>
              <img :src="thumb.url" :alt="`${thumb.name} reference picture`" class="block h-20 w-32 rounded object-cover" />
            </button>
          </div>
        </div>
      </div>
    </template>
    <p v-else class="rounded-lg border border-slate-800 bg-slate-950 p-4 text-xs text-slate-500">
      Open an inter AV1 sample to inspect its motion.
    </p>
  </div>
</template>