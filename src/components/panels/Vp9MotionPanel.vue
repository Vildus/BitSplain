<script setup lang="ts">
/** VP9 Motion tab: one coded frame's inter prediction — reference
 *  colors (last amber, golden sky, alt-ref violet), compound pairs,
 *  1/8-pel MVs (1/16 with high precision), the interpolation filter,
 *  the selected block's interpolation derivation, and the reference
 *  landing view (kept always visible, the VP9 improvement). */
import { computed, nextTick, ref, watch } from 'vue'

import AutoFollowChip from '@/components/AutoFollowChip.vue'
import Vp9MemberChips from '@/components/panels/Vp9MemberChips.vue'
import ZoomableCanvas from '@/components/ZoomableCanvas.vue'
import { BLOCK_NAMES, INTERP_FILTER_NAMES, INTER_MODE_NAMES, REF_FRAME_NAMES } from '@/lib/vp9/constants'
import type { Vp9DecodedBlock } from '@/lib/vp9/block-walk'
import { VP9_INTRA_COLOR, VP9_REF_COLORS, vp9Css } from '@/lib/vp9/colors'
import {
  traceVp9InterLumaSample,
  type Vp9InterpolationTrace,
} from '@/lib/vp9/inter-predict'
import { vp9PlanesToRgba, vp9ReferenceDisplayPlanes, resolveVp9PanelFrame } from '@/lib/vp9/model'
import type { Vp9ReferenceSlot } from '@/lib/vp9/state'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const viewStore = useViewStore()
const sample = computed(() => fileStore.activeVp9SampleModel)
const resolved = computed(() => {
  const s = sample.value
  return s ? resolveVp9PanelFrame(s, timeline.current, fileStore.vp9MemberPin) : null
})
const model = computed(() => resolved.value?.model ?? null)
const cursor = computed(() => resolved.value?.cursor ?? timeline.current)

const currentBlock = computed<Vp9DecodedBlock | null>(() => {
  const m = model.value
  if (!m) return null
  let found: Vp9DecodedBlock | null = null
  for (const b of m.blocks) {
    if (b.modeStepIndex <= cursor.value) found = b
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
watch([cursor, model, selected], () => zoomable.value?.repaint())

function paintContent(ctx: CanvasRenderingContext2D, vp: { zoom: number }): void {
  const m = model.value
  if (!m) return
  const cur = cursor.value
  const zoom = vp.zoom || 1
  ctx.fillStyle = '#0f172a'
  ctx.fillRect(0, 0, mapW.value, mapH.value)
  for (const block of m.blocks) {
    if (block.modeStepIndex > cur) continue
    const color = block.isInter ? (VP9_REF_COLORS[block.refFrame] ?? VP9_INTRA_COLOR) : VP9_INTRA_COLOR
    ctx.fillStyle = `rgba(${color[0]},${color[1]},${color[2]},${block.skip ? 0.28 : 0.6})`
    ctx.fillRect(block.miCol * 8, block.miRow * 8, block.bw * 8, block.bh * 8)
  }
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
    const color = VP9_REF_COLORS[block.refFrame] ?? [200, 200, 200]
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
    const color = block.isInter ? (VP9_REF_COLORS[block.refFrame] ?? VP9_INTRA_COLOR) : VP9_INTRA_COLOR
    ctx.fillStyle = vp9Css(color)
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
    split: block.bsize < 3,
  }
})

// ---- Sub-block selection (sub-8×8 blocks): auto follows the hovered
//      4×4 cell, a click pins it; the landing and interpolation
//      follow the pin. Larger blocks have one MV and deactivate the
//      grid (the frame stays, per §4.2). ----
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
const selectedSub = computed(() => {
  if (!anatomy.value?.split) return 0
  return pinnedSub.value ?? hoveredSub.value ?? 0
})
const subGrid = computed<({ row: number; col: number } | null)[]>(() => {
  const block = selected.value
  if (!block || block.bsize >= 3) return [null, null, null, null]
  return [0, 1, 2, 3].map((i) => block.bmiMvs[i] ?? { row: 0, col: 0 })
})
function pinSub(i: number): void {
  pinnedSub.value = pinnedSub.value === i ? null : i
}

// ---- The interpolation trace: the selected luma sample derived
//      exactly as the reconstructor derives it. ----
const interpolation = computed<Vp9InterpolationTrace | null>(() => {
  const m = model.value
  const block = selected.value
  if (!m || !block || !block.isInter) return null
  return traceVp9InterLumaSample(block, m.header, m.decodeState, selectedSub.value)
})

// ---- Reference landing. Kept ALWAYS visible at the bottom (the VP9
//      improvement): the selected block's source rectangle(s) in the
//      actual reference picture, dimmed with the last landing when
//      the selection is intra. ----
interface LandingRect {
  x: number
  y: number
  w: number
  h: number
  sub: number
}
interface Landing {
  refFrame: number
  refName: string
  slotIndex: number
  sample: number | null
  rects: LandingRect[]
  selectedSub: number
  split: boolean
}
function landingFor(block: Vp9DecodedBlock, sub: number, which: 0 | 1): Landing | null {
  const m = model.value
  if (!m || !block.isInter) return null
  const refFrame = which === 0 ? block.refFrame : (block.refFrame2 ?? -1)
  if (refFrame <= 0) return null
  const refs = m.references
  const slot = refFrame === 1 ? refs?.last : refFrame === 2 ? refs?.golden : refs?.altref
  if (!refs || !slot) return null
  const sx = slot.width / m.width
  const sy = slot.height / m.height
  const split = block.bsize < 3
  const rects: LandingRect[] = []
  if (split) {
    for (let i = 0; i < 4; i++) {
      const mv = (which === 0 ? block.bmiMvs[i] : block.bmiMvs2[i]) ?? { row: 0, col: 0 }
      rects.push({
        x: (block.miCol * 8 + (i % 2) * 4 + mv.col / 8) * sx,
        y: (block.miRow * 8 + Math.floor(i / 2) * 4 + mv.row / 8) * sy,
        w: 4 * sx,
        h: 4 * sy,
        sub: i,
      })
    }
  } else {
    const mv = which === 0 ? block.mv : (block.mv2 ?? { row: 0, col: 0 })
    rects.push({
      x: (block.miCol * 8 + mv.col / 8) * sx,
      y: (block.miRow * 8 + mv.row / 8) * sy,
      w: block.bw * 8 * sx,
      h: block.bh * 8 * sy,
      sub: 0,
    })
  }
  return {
    refFrame,
    refName: REF_FRAME_NAMES[refFrame] ?? `reference ${refFrame}`,
    slotIndex: refs.indices[refFrame - 1] ?? -1,
    sample: slot.sampleIndex,
    rects,
    selectedSub: split ? sub : 0,
    split,
  }
}
const liveLandings = computed<Landing[]>(() => {
  const block = selected.value
  if (!block || !block.isInter) return []
  const out: Landing[] = []
  const first = landingFor(block, selectedSub.value, 0)
  if (first) out.push(first)
  if (block.refFrame2 && block.refFrame2 > 0) {
    const second = landingFor(block, selectedSub.value, 1)
    if (second) out.push(second)
  }
  return out
})
const lastLandings = ref<Landing[]>([])
watch(model, () => {
  lastLandings.value = []
})
watch(liveLandings, (landings) => {
  if (landings.length > 0) lastLandings.value = landings
})
const firstLandings = computed<Landing[]>(() => {
  const m = model.value
  const first = m?.blocks.find((b) => b.isInter)
  if (!first) return []
  const out: Landing[] = []
  const a = landingFor(first, 0, 0)
  if (a) out.push(a)
  if (first.refFrame2 && first.refFrame2 > 0) {
    const b = landingFor(first, 0, 1)
    if (b) out.push(b)
  }
  return out
})
const shownLandings = computed<Landing[]>(() => {
  if (liveLandings.value.length > 0) return liveLandings.value
  if (lastLandings.value.length > 0) return lastLandings.value
  return firstLandings.value
})
const landingActive = computed(() => liveLandings.value.length > 0)

const landingCanvasCache = new WeakMap<object, HTMLCanvasElement>()
function landingCanvasFor(landing: Landing): HTMLCanvasElement | null {
  const m = model.value
  const refs = m?.references
  if (!m || !refs) return null
  const slot: Vp9ReferenceSlot | null =
    landing.refFrame === 1 ? refs.last : landing.refFrame === 2 ? refs.golden : refs.altref
  if (!slot) return null
  const cached = landingCanvasCache.get(slot.planes)
  if (cached) return cached
  const cropped = vp9ReferenceDisplayPlanes(slot)
  const rgba = vp9PlanesToRgba(cropped, slot.width, slot.height)
  const canvas = document.createElement('canvas')
  canvas.width = slot.width
  canvas.height = slot.height
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), slot.width, slot.height), 0, 0)
  landingCanvasCache.set(slot.planes, canvas)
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
    const isSelected = rect.sub === landing.selectedSub
    ctx.strokeStyle = isSelected ? '#fbbf24' : 'rgba(148,163,184,0.65)'
    ctx.lineWidth = (isSelected ? 2 : 1) / zoom
    ctx.setLineDash(isSelected ? [] : [4 / zoom, 3 / zoom])
    ctx.strokeRect(rect.x, rect.y, rect.w, rect.h)
  }
  ctx.restore()
  ctx.setLineDash([])
}
function paintLandingMinimap(ctx: CanvasRenderingContext2D, landing: Landing): void {
  const picture = landingCanvasFor(landing)
  if (picture) ctx.drawImage(picture, 0, 0)
}
function landingNote(landing: Landing): string {
  if (!landingActive.value) {
    return 'this block is intra-coded — it references nothing; the last landing stays, dimmed'
  }
  return `approximate source: ${landing.refName} · slot ${landing.slotIndex}${landing.sample !== null ? ` · sample ${landing.sample + 1}` : ''} · ${landing.split ? '4×4 sub-block rectangles' : 'one block rectangle'}`
}

// ---- Reference thumbnails (VP8's strip): click pins the picture in
//      the Image tab. ----
const refThumbs = computed(() => {
  const refs = model.value?.references
  if (!refs) return []
  const out: { id: 'last' | 'golden' | 'altref'; name: string; sample: number | null; url: string }[] = []
  for (const [id, name, slot] of [
    ['last', 'last', refs.last],
    ['golden', 'golden', refs.golden],
    ['altref', 'alt-ref', refs.altref],
  ] as const) {
    if (!slot) continue
    const cropped = vp9ReferenceDisplayPlanes(slot)
    const rgba = vp9PlanesToRgba(cropped, slot.width, slot.height)
    const canvas = document.createElement('canvas')
    canvas.width = slot.width
    canvas.height = slot.height
    const ctx = canvas.getContext('2d')
    if (!ctx) continue
    ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), slot.width, slot.height), 0, 0)
    const scale = Math.min(1, 192 / slot.width)
    const tw = Math.max(1, Math.round(slot.width * scale))
    const th = Math.max(1, Math.round(slot.height * scale))
    const thumb = document.createElement('canvas')
    thumb.width = tw
    thumb.height = th
    const tctx = thumb.getContext('2d')
    if (!tctx) continue
    tctx.imageSmoothingEnabled = true
    tctx.drawImage(canvas, 0, 0, tw, th)
    out.push({ id, name, sample: slot.sampleIndex, url: thumb.toDataURL() })
  }
  return out
})
function openReference(id: 'last' | 'golden' | 'altref'): void {
  fileStore.pinVp9Ref(id)
  viewStore.setTab('image')
}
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
        <div class="ml-auto flex items-center">
          <Vp9MemberChips :sample="sample" :pin="fileStore.vp9MemberPin" @update:pin="fileStore.vp9MemberPin = $event" />
        </div>
      </div>

      <div class="flex h-[42vh] min-h-[240px] shrink-0" data-testid="vp9-motion-map">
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

      <p class="min-h-[16px] text-[10px] text-slate-500" data-testid="vp9-motion-pin-state">
        <template v-if="pinned && anatomy">
          <span class="text-amber-300">block ({{ anatomy.block.miRow }},{{ anatomy.block.miCol }}) pinned</span>
          — click it again on the map, or
          <button type="button" class="underline decoration-slate-600 underline-offset-2 hover:text-slate-300" @click="pinned = null">return to auto</button>.
        </template>
        <template v-else>
          auto — following {{ anatomy ? `block (${anatomy.block.miRow},${anatomy.block.miCol})` : 'the cursor' }}; click a block to pin it
        </template>
      </p>

      <div class="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-slate-400">
        <span class="flex items-center gap-1"><span class="size-3 rounded-[1px] bg-[rgb(245,158,11)]" />last</span>
        <span class="flex items-center gap-1"><span class="size-3 rounded-[1px] bg-[rgb(56,189,248)]" />golden</span>
        <span class="flex items-center gap-1"><span class="size-3 rounded-[1px] bg-[rgb(167,139,250)]" />alt-ref</span>
        <span class="flex items-center gap-1"><span class="size-3 rounded-[1px] bg-[rgb(100,116,139)]" />intra</span>
        <span class="text-slate-600">dimmed fill = skip (no residual)</span>
      </div>

      <div class="grid grid-cols-1 items-start gap-3 md:grid-cols-2" data-testid="vp9-motion-grid">
        <div class="flex min-w-0 flex-col gap-3">
          <div v-if="anatomy" class="rounded-xl border border-slate-800 bg-slate-900/60 p-3 text-[11px] leading-relaxed text-slate-400" data-testid="vp9-motion-anatomy">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <h4 class="text-[12px] font-semibold text-slate-300">
                block ({{ anatomy.block.miRow }},{{ anatomy.block.miCol }}) · {{ BLOCK_NAMES[anatomy.block.bsize] }}
                <span class="text-sky-300">{{ anatomy.mode }}</span>
                <span class="font-normal text-slate-500">
                  · reference {{ anatomy.refName }}<template v-if="anatomy.refName2"> + {{ anatomy.refName2 }}</template>
                  · segment {{ anatomy.block.segmentId }}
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
              MV ({{ anatomy.block.mv.row }},{{ anatomy.block.mv.col }}) {{ anatomy.hp }}
              <template v-if="anatomy.block.refFrame2 && anatomy.block.refFrame2 > 0">
                · second MV ({{ anatomy.block.mv2?.row ?? 0 }},{{ anatomy.block.mv2?.col ?? 0 }})
              </template>
              · interpolation {{ anatomy.filter }} · tx {{ anatomy.block.txSize }}/{{ anatomy.block.txType }}
            </p>

            <div class="mt-2 min-h-[76px]">
              <div class="mb-1 flex items-center justify-between gap-2">
                <p class="text-[10px] uppercase tracking-wider text-slate-500">
                  {{ anatomy.split ? 'the four 4×4 sub-block vectors' : 'sub-block vectors' }}
                </p>
                <AutoFollowChip
                  :active="pinnedSub === null"
                  active-class="rounded border border-transparent bg-sky-600 px-1.5 py-0.5 text-[10px] text-white"
                  idle-class="rounded border border-transparent bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400 hover:bg-slate-700"
                  :class="anatomy.split ? '' : 'pointer-events-none opacity-30'"
                  :disabled="!anatomy.split"
                  :title="anatomy.split ? 'Follow the hovered sub-block, else sub-block 0' : 'one motion vector for the whole block — no sub-block split'"
                  @select="pinnedSub = null"
                />
              </div>
              <div class="grid grid-cols-2 gap-1 font-mono text-[10px]" data-testid="vp9-motion-subblocks">
                <button
                  v-for="(mv, i) in subGrid"
                  :key="i"
                  type="button"
                  class="rounded border px-1 py-0.5 text-left transition-colors"
                  :class="
                    !anatomy.split
                      ? 'cursor-default border-slate-800 bg-slate-950/40 text-slate-700'
                      : pinnedSub === i
                        ? 'border-sky-500 bg-sky-600 text-white'
                        : selectedSub === i
                          ? 'border-sky-400 text-sky-200'
                          : 'border-slate-800 bg-slate-950/60 text-slate-400 hover:bg-slate-800'
                  "
                  :disabled="!anatomy.split"
                  :data-testid="`vp9-motion-subblock-chip-${i}`"
                  :title="anatomy.split ? `sub-block ${i}: (${mv?.row ?? 0},${mv?.col ?? 0}) — click to pin it` : 'one motion vector for the whole block'"
                  @click="anatomy.split && pinSub(i)"
                  @mouseenter="anatomy.split && (hoveredSub = i)"
                  @mouseleave="hoveredSub = null"
                >
                  <span class="text-slate-600">{{ i }}</span>
                  <template v-if="mv"> ({{ mv.row }},{{ mv.col }})</template>
                  <template v-else> —</template>
                </button>
              </div>
            </div>
          </div>

          <!-- The interpolation derivation (VP8's treatment, VP9's 8-tap
               filters). One fixed-height frame so switching blocks does
               not move what sits below. -->
          <div v-if="anatomy" class="rounded-xl border border-slate-800 bg-slate-900/60 p-3" data-testid="vp9-motion-interpolation">
            <h4 class="mb-2 text-xs font-bold text-slate-300">
              interpolation
              <span v-if="interpolation" class="font-normal text-slate-500">
                — block ({{ anatomy.block.miRow }},{{ anatomy.block.miCol }})
                <template v-if="anatomy.split"> · sub-block {{ selectedSub }}</template>
                · {{ INTERP_FILTER_NAMES[interpolation.references[0]?.filter ?? 0] }}
                · phase {{ interpolation.references[0]?.phaseX ?? 0 }}/16, {{ interpolation.references[0]?.phaseY ?? 0 }}/16
              </span>
              <span v-else class="font-normal text-slate-600">— no motion-compensated sample for this block</span>
            </h4>
            <div class="min-h-[20rem]">
              <template v-if="interpolation">
                <div v-for="(ref, ri) in interpolation.references" :key="ri" class="mb-3">
                  <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
                    {{ REF_FRAME_NAMES[ref.refFrame] }} reference · {{ ref.kind }}
                  </p>
                  <p v-if="ref.kind === 'copy'" class="text-[11px] text-slate-400">
                    integer phase — the prediction sample IS the reference sample
                    ({{ ref.refX }}, {{ ref.refY }}) =
                    <span class="font-mono text-sky-300">{{ ref.result }}</span>. No filter runs.
                  </p>
                  <div v-else class="flex flex-wrap items-start gap-4">
                    <div>
                      <div
                        class="grid gap-px"
                        :style="{
                          gridTemplateColumns:
                            ref.kind === '2d'
                              ? 'repeat(8, 2.1rem)'
                              : ref.kind === 'horizontal'
                                ? 'repeat(8, 2.1rem)'
                                : 'repeat(1, 2.1rem)',
                        }"
                        data-testid="vp9-motion-interp-grid"
                      >
                        <template v-if="ref.kind === '2d'">
                          <template v-for="(row, ri2) in ref.rows" :key="ri2">
                            <div
                              v-for="(tap, ti) in row.taps"
                              :key="`${ri2}-${ti}`"
                              class="flex h-[2.1rem] items-center justify-center border font-mono text-[10px]"
                              :class="
                                tap.x === ref.refX && tap.y === ref.refY
                                  ? 'border-amber-400 bg-amber-950/60 text-amber-200 ring-1 ring-amber-300/70'
                                  : 'border-amber-900 bg-amber-950/30 text-amber-300'
                              "
                              :title="`reference sample (${tap.x}, ${tap.y}) = ${tap.value} · weight ${tap.weight}`"
                            >{{ tap.value }}</div>
                          </template>
                        </template>
                        <template v-else>
                          <div
                            v-for="(tap, ti) in ref.taps"
                            :key="ti"
                            class="flex h-[2.1rem] items-center justify-center border font-mono text-[10px]"
                            :class="
                              tap.x === ref.refX && tap.y === ref.refY
                                ? 'border-amber-400 bg-amber-950/60 text-amber-200 ring-1 ring-amber-300/70'
                                : 'border-amber-900 bg-amber-950/30 text-amber-300'
                            "
                            :title="`reference sample (${tap.x}, ${tap.y}) = ${tap.value} · weight ${tap.weight}`"
                          >{{ tap.value }}</div>
                        </template>
                      </div>
                      <p class="mt-2 max-w-[18rem] text-[10px] leading-relaxed text-slate-500">
                        the ringed cell is the integer anchor ({{ ref.refX }}, {{ ref.refY }});
                        {{ ref.kind === '2d' ? 'the 8×8 amber grid is the two-pass support' : ref.kind === 'horizontal' ? 'the 8 cells are the horizontal support' : 'the 8 cells are the vertical support' }}.
                        Weights are shown on hover.
                      </p>
                    </div>
                    <div class="min-w-0 flex-1 font-mono text-[10px] leading-relaxed text-slate-400">
                      <template v-if="ref.kind === '2d'">
                        <p v-for="(row, ri2) in ref.rows" :key="ri2" class="mb-0.5">
                          row {{ ri2 }}: Σ(w·sample) + 64 = {{ row.weighted }} →
                          <span class="text-slate-200">{{ row.value }}</span>
                          <span class="text-slate-600"> (clipped)</span>
                        </p>
                        <p class="mt-2">
                          vertical: Σ(w·row) + 64 = {{ ref.vertical?.weighted }} →
                          <span class="text-sky-300">{{ ref.result }}</span>
                        </p>
                      </template>
                      <template v-else>
                        <p>
                          Σ(w·sample) + 64 = {{ ref.taps.reduce((sum, tap) => sum + tap.value * tap.weight, 0) }} →
                          <span class="text-sky-300">{{ ref.result }}</span>
                        </p>
                      </template>
                      <p class="mt-2 text-slate-500">
                        prediction = <span class="text-sky-300">{{ ref.result }}</span>.
                        The residual (the DCT tab) adds to this prediction block.
                      </p>
                    </div>
                  </div>
                </div>
                <p v-if="interpolation.references.length > 1" class="text-[11px] text-slate-400">
                  compound average: ({{ interpolation.references[0]!.result }} +
                  {{ interpolation.references[1]!.result }} + 1) >> 1 =
                  <span class="font-mono text-sky-300" data-testid="vp9-motion-interp-result">{{ interpolation.result }}</span>
                </p>
                <p v-else class="text-[11px] text-slate-400">
                  prediction = <span class="font-mono text-sky-300" data-testid="vp9-motion-interp-result">{{ interpolation.result }}</span>
                </p>
              </template>
              <p v-else class="text-[11px] text-slate-500">
                this block is intra-coded — it has no motion-compensated prediction, so there is no interpolation to derive.
                Pick an inter block on the map (or step the timeline onto one).
              </p>
            </div>
          </div>

        </div>
        <div class="flex min-w-0 flex-col gap-3">
          <!-- Reference landing: kept always visible, now beside the block
               anatomy (the VP9 grid layout). One canvas per reference for
               compound blocks; dimmed with the last landing when the
               selection is intra. -->
          <section class="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
            <h4 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">reference landing</h4>
            <div v-if="shownLandings.length > 0" class="flex flex-wrap gap-3" data-testid="vp9-motion-landing">
              <div v-for="(landing, i) in shownLandings" :key="`${landing.refFrame}-${i}`" class="min-w-0 flex-1">
                <div class="flex h-[220px]" :data-testid="`vp9-motion-landing-${i}`">
                  <ZoomableCanvas
                    ref="landingCanvases"
                    :image-width="landingCanvasFor(landing)?.width ?? 0"
                    :image-height="landingCanvasFor(landing)?.height ?? 0"
                    :paint="(ctx, vp) => paintLanding(ctx, vp, landing)"
                    :paint-minimap="(ctx) => paintLandingMinimap(ctx, landing)"
                  />
                </div>
                <p class="mt-1 min-h-[1rem] font-mono text-[10px] text-slate-500" :data-testid="i === 0 ? 'vp9-motion-landing-caption' : `vp9-motion-landing-caption-${i}`">
                  {{ landingNote(landing) }}
                </p>
              </div>
            </div>
            <p v-else class="flex h-[220px] items-center justify-center text-[11px] text-slate-500">
              {{ selected?.isInter ? 'this reference slot is empty' : 'intra blocks predict from neighbors, not a reference' }}
            </p>
          </section>
          <div v-if="refThumbs.length > 0" class="flex flex-wrap items-start gap-3">
            <button
              v-for="thumb in refThumbs"
              :key="thumb.id"
              type="button"
              class="rounded-lg border p-1 text-left transition-colors"
              :class="anatomy?.refName === thumb.name ? 'border-sky-500 bg-sky-950/30' : 'border-slate-800 bg-slate-900/40 hover:border-slate-600'"
              :data-testid="`vp9-motion-ref-${thumb.id}`"
              :title="`Pin the ${thumb.name} reference in the Image tab`"
              @click="openReference(thumb.id)"
            >
              <span class="mb-1 block text-[10px] uppercase tracking-wider" :class="anatomy?.refName === thumb.name ? 'text-sky-300' : 'text-slate-500'">
                {{ thumb.name }} reference{{ thumb.sample !== null ? ` · sample ${thumb.sample + 1}` : '' }}
              </span>
              <img :src="thumb.url" :alt="`${thumb.name} reference picture`" class="block h-20 w-32 rounded object-cover" />
            </button>
          </div>

        </div>
      </div>
    </template>
    <p v-else class="rounded-lg border border-slate-800 bg-slate-950 p-4 text-xs text-slate-500">
      Open an inter VP9 sample to inspect its motion.
    </p>
  </div>
</template>
