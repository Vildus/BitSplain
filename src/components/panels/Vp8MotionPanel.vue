<script setup lang="ts">
/**
 * The VP8 Motion tab (stage B): one frame's inter prediction made
 * visible — the reference each macroblock copies from (last amber,
 * golden sky, alt-ref violet), the motion vectors at pixel-true scale
 * (1/8-pel units → pixels), SPLITMV's sixteen sub-vectors, and the
 * three reference pictures the frame predicted from.
 *
 * The map is a ZoomableCanvas: fills are baked once per frame, the
 * partition boundaries and arrows are VECTOR overlays (constant
 * screen width — never baked hairlines), and the decoded raster
 * prefix is clipped per timeline position. Clicking a macroblock
 * pins its anatomy; auto is the only way back to following the
 * timeline (the §4.1 follow/pin rule).
 */
import { computed, ref, watch } from 'vue'

import AutoFollowChip from '@/components/AutoFollowChip.vue'
import ZoomableCanvas from '@/components/ZoomableCanvas.vue'
import { INTER_MB_COLOR, REF_COLORS, rgbCss } from '@/lib/webp/vp8/colors'
import { planesToRgba } from '@/lib/webp/vp8/reconstruct'
import { vp8MbAtCursor, type WebpVp8MbModel } from '@/lib/webp/webp-model'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const viewStore = useViewStore()

const model = computed(() => fileStore.activeVp8SampleModel)
const INTER_MODE_NAMES: Record<number, string> = {
  5: 'NEARESTMV',
  6: 'NEARMV',
  7: 'ZEROMV',
  8: 'NEWMV',
  9: 'SPLITMV',
}
const REF_NAMES: Record<number, string> = { 1: 'last', 2: 'golden', 3: 'alt-ref' }

const mapW = computed(() => model.value?.width ?? 0)
const mapH = computed(() => model.value?.height ?? 0)

/** The MBs with motion (an inter frame's payload). */
const interMbs = computed(() => model.value?.mbs.filter((mb) => (mb.refFrame ?? 0) !== 0) ?? [])
const hasMotion = computed(() => interMbs.value.length > 0)

/** The per-MB fills (baked once per frame): reference colors, skip
 *  dimmed, intra-coded MBs neutral. No borders or arrows here — those
 *  are vector overlays. */
const mapCanvas = computed<HTMLCanvasElement | null>(() => {
  const m = model.value
  if (!m || mapW.value === 0) return null
  const canvas = document.createElement('canvas')
  canvas.width = mapW.value
  canvas.height = mapH.value
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  for (const mb of m.mbs) {
    const ref = mb.refFrame ?? 0
    const base = ref === 0 ? INTER_MB_COLOR : (REF_COLORS[ref] ?? INTER_MB_COLOR)
    ctx.fillStyle = mb.skip
      ? `rgb(${base.map((v) => Math.round(v * 0.45 + 15 * 0.55)).join(',')})`
      : rgbCss(base)
    ctx.fillRect(mb.mbCol * 16, mb.mbRow * 16, 16, 16)
  }
  return canvas
})

/** The vector overlay data, flattened once per frame: per-reference
 *  arrow segments (x0,y0,x1,y1,modeStepIndex,mbIndex) and split/MB
 *  boundaries (x,y,w,h,modeStepIndex,mbIndex). Typed arrays keep the
 *  per-cursor paint loop off the reactive model (§7). */
const vectors = computed(() => {
  const m = model.value
  const arrows = new Map<number, number[]>()
  const bounds: number[] = []
  if (!m) return { arrows, bounds: new Float32Array(0) }
  for (const mb of m.mbs) {
    const ref = mb.refFrame ?? 0
    const split = mb.interMode === 9 && mb.mv4?.length === 16
    if (ref !== 0) {
      const count = split ? 16 : 1
      for (let b = 0; b < count; b++) {
        const mv = split ? mb.mv4![b]! : (mb.mv ?? { row: 0, col: 0 })
        const x0 = mb.mbCol * 16 + (split ? (b % 4) * 4 : 0)
        const y0 = mb.mbRow * 16 + (split ? Math.floor(b / 4) * 4 : 0)
        const size = split ? 4 : 16
        const key = mb.skip ? -ref : ref
        const arr = arrows.get(key) ?? []
        arr.push(
          x0 + size / 2,
          y0 + size / 2,
          x0 + size / 2 + mv.col / 8,
          y0 + size / 2 + mv.row / 8,
          mb.modeStepIndex,
          mb.mbRow * m.mbW + mb.mbCol,
        )
        arrows.set(key, arr)
      }
    }
    // Boundaries: the MB box, plus the 4×4 grid for SPLITMV.
    const pushRect = (x: number, y: number, w: number, h: number): void => {
      bounds.push(x, y, w, h, mb.modeStepIndex, mb.mbRow * m.mbW + mb.mbCol)
    }
    pushRect(mb.mbCol * 16, mb.mbRow * 16, 16, 16)
    if (split) {
      for (let b = 1; b < 4; b++) {
        bounds.push(
          mb.mbCol * 16 + b * 4,
          mb.mbRow * 16,
          0,
          16,
          mb.modeStepIndex,
          mb.mbRow * m.mbW + mb.mbCol,
        )
        bounds.push(
          mb.mbCol * 16,
          mb.mbRow * 16 + b * 4,
          16,
          0,
          mb.modeStepIndex,
          mb.mbRow * m.mbW + mb.mbCol,
        )
      }
    }
  }
  return { arrows, bounds: new Float32Array(bounds) }
})

/** The decoded MODE prefix (raster order): the last MB whose mode step
 *  is at or before the cursor. */
const decodedCount = computed(() => {
  const m = model.value
  if (!m) return 0
  const cur = timeline.current
  let lo = 0
  let hi = m.mbs.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (m.mbs[mid]!.modeStepIndex <= cur) {
      found = mid
      lo = mid + 1
    } else hi = mid - 1
  }
  return found + 1
})

const zoomable = ref<InstanceType<typeof ZoomableCanvas> | null>(null)
watch([() => timeline.current, mapCanvas], () => zoomable.value?.repaint())

function paintContent(ctx: CanvasRenderingContext2D, vp: { zoom: number }): void {
  const m = model.value
  const map = mapCanvas.value
  if (!m || !map) return
  const w = mapW.value
  const h = mapH.value
  const zoom = vp.zoom || 1
  const count = decodedCount.value
  const rows = Math.floor(count / m.mbW)
  const cols = count % m.mbW
  ctx.fillStyle = '#0f172a'
  ctx.fillRect(0, 0, w, h)
  if (rows > 0) ctx.drawImage(map, 0, 0, w, rows * 16, 0, 0, w, rows * 16)
  if (cols > 0) {
    ctx.drawImage(map, 0, rows * 16, cols * 16, 16, 0, rows * 16, cols * 16, 16)
  }

  // The MB/sub-block boundaries — one batched stroke, constant screen
  // width (lineWidth in image units = px / zoom).
  const v = vectors.value
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.45)'
  ctx.lineWidth = 1 / zoom
  ctx.beginPath()
  for (let i = 0; i < v.bounds.length; i += 6) {
    if (v.bounds[i + 4]! > timeline.current) continue
    const x = v.bounds[i]!
    const y = v.bounds[i + 1]!
    const bw = v.bounds[i + 2]!
    const bh = v.bounds[i + 3]!
    if (bw === 0 || bh === 0) {
      ctx.moveTo(x, y)
      ctx.lineTo(x + bw, y + bh)
    } else {
      ctx.rect(x, y, bw, bh)
    }
  }
  ctx.stroke()

  // The motion arrows — batched per reference and skip state, with
  // screen-sized arrowheads (constant screen width at any zoom).
  const head = 5 / zoom
  for (const [key, arr] of v.arrows) {
    const dim = key < 0
    const color = REF_COLORS[Math.abs(key)] ?? [148, 163, 184]
    ctx.strokeStyle = `rgba(${color[0]}, ${color[1]}, ${color[2]}, ${dim ? 0.3 : 0.95})`
    ctx.lineWidth = 1.5 / zoom
    ctx.beginPath()
    let any = false
    for (let i = 0; i < arr.length; i += 6) {
      if (arr[i + 4]! > timeline.current) continue
      any = true
      const x0 = arr[i]!
      const y0 = arr[i + 1]!
      const x1 = arr[i + 2]!
      const y1 = arr[i + 3]!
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
    }
    if (any) ctx.stroke()
  }

  // The selected MB's outline (pinned or auto-followed).
  const sel = selectedMb.value
  if (sel) {
    ctx.strokeStyle = '#f8fafc'
    ctx.lineWidth = 1.5 / zoom
    ctx.strokeRect(sel.mbCol * 16 + 0.5 / zoom, sel.mbRow * 16 + 0.5 / zoom, 16 - 1 / zoom, 16 - 1 / zoom)
  }
}

function paintMinimapContent(ctx: CanvasRenderingContext2D): void {
  const map = mapCanvas.value
  if (map) ctx.drawImage(map, 0, 0)
}

// ---- Selection: auto follows the timeline (and previews the hover);
//      clicking a macroblock pins it; only auto unpins. ----
const pinnedMb = ref<number | null>(null)
const hoverPos = ref<{ x: number; y: number } | null>(null)
watch(model, () => {
  pinnedMb.value = null
  hoverPos.value = null
})
const currentMbIndex = computed(() => {
  const m = model.value
  return m ? vp8MbAtCursor(m.mbs, timeline.current) : -1
})
const hoveredMbIndex = computed(() => {
  const m = model.value
  const h = hoverPos.value
  if (!m || !h) return -1
  const col = Math.floor(h.x / 16)
  const row = Math.floor(h.y / 16)
  if (row < 0 || row >= m.mbH || col < 0 || col >= m.mbW) return -1
  return row * m.mbW + col
})
const selectedMb = computed<WebpVp8MbModel | null>(() => {
  const m = model.value
  if (!m) return null
  const idx =
    pinnedMb.value ??
    (hoveredMbIndex.value >= 0
      ? hoveredMbIndex.value
      : currentMbIndex.value >= 0
        ? currentMbIndex.value
        : m.mbs.findIndex((mb) => (mb.refFrame ?? 0) !== 0))
  return idx >= 0 ? (m.mbs[idx] ?? null) : null
})

function onImageClick({ x, y }: { x: number; y: number }): void {
  const m = model.value
  if (!m) return
  const col = Math.floor(x / 16)
  const row = Math.floor(y / 16)
  if (row < 0 || row >= m.mbH || col < 0 || col >= m.mbW) return
  const idx = row * m.mbW + col
  const mb = m.mbs[idx]!
  pinnedMb.value = idx
  timeline.pause()
  timeline.goTo(mb.modeStepIndex)
}

const anatomy = computed(() => {
  const mb = selectedMb.value
  if (!mb) return null
  const ref = mb.refFrame ?? 0
  const split = mb.interMode === 9 && mb.mv4?.length === 16
  return {
    mb,
    ref,
    refName: ref === 0 ? 'intra-coded' : (REF_NAMES[ref] ?? `reference ${ref}`),
    modeName: ref === 0 ? 'intra (no motion)' : (INTER_MODE_NAMES[mb.interMode ?? -1] ?? 'inter'),
    mv: mb.mv ?? { row: 0, col: 0 },
    split,
    splitName: split ? (['16×8', '8×16', '8×8', '4×4'][mb.splitConfig ?? 3] ?? 'split') : null,
    subMvs: split ? mb.mv4! : [],
    pinned: pinnedMb.value !== null,
  }
})

// ---- The reference pictures (downscaled data URLs; the UI shows what
//      the frame predicted from, not just names). ----
const refThumbs = computed(() => {
  const m = model.value
  if (!m?.referencePlanes) return []
  const out: { id: 'last' | 'golden' | 'altref'; name: string; sample: number | null; url: string }[] = []
  for (const [refId, id, name] of [
    [1, 'last', 'last'],
    [2, 'golden', 'golden'],
    [3, 'altref', 'alt-ref'],
  ] as const) {
    const planes =
      refId === 1 ? m.referencePlanes.last : refId === 2 ? m.referencePlanes.golden : m.referencePlanes.altref
    const sample =
      refId === 1
        ? (m.referenceSamples?.last ?? null)
        : refId === 2
          ? (m.referenceSamples?.golden ?? null)
          : (m.referenceSamples?.altref ?? null)
    out.push({ id, name, sample, url: thumbUrl(planes, m.width, m.height) })
  }
  return out
})

function thumbUrl(planes: import('@/lib/webp/vp8/reconstruct').Vp8Planes, w: number, h: number): string {
  const rgba = planesToRgba(planes, w, h)
  const src = document.createElement('canvas')
  src.width = w
  src.height = h
  const sctx = src.getContext('2d')
  if (!sctx) return ''
  sctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), w, h), 0, 0)
  const scale = Math.min(1, 192 / w)
  const tw = Math.max(1, Math.round(w * scale))
  const th = Math.max(1, Math.round(h * scale))
  const dst = document.createElement('canvas')
  dst.width = tw
  dst.height = th
  const dctx = dst.getContext('2d')
  if (!dctx) return ''
  dctx.imageSmoothingEnabled = true
  dctx.drawImage(src, 0, 0, tw, th)
  return dst.toDataURL()
}
/** A reference thumbnail's click: pin that picture in the Image tab
 *  (the AVC Motion DPB behavior). */
function openReference(id: 'last' | 'golden' | 'altref', sample: number | null): void {
  if (sample === null) return
  fileStore.pinVp8Ref(id)
  viewStore.setTab('image')
}
</script>

<template>
  <div data-testid="vp8-motion-panel" class="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-4">
    <template v-if="model && hasMotion">
      <div class="flex flex-wrap items-baseline justify-between gap-2">
        <h3 class="text-sm font-bold text-slate-200">
          {{ model.mbW }}×{{ model.mbH }} macroblocks
          <span class="ml-2 text-[11px] font-normal text-slate-500">
            {{ interMbs.length }} motion-compensated ·
            {{ model.mbs.length - interMbs.length }} intra ·
            {{ interMbs.filter((mb) => mb.interMode === 9).length }} SPLITMV
          </span>
        </h3>
        <div class="flex items-center gap-1">
          <AutoFollowChip
            :active="pinnedMb === null"
            active-class="rounded border border-transparent bg-sky-600 px-1.5 py-0.5 text-[10px] text-white"
            idle-class="rounded border border-transparent bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400 hover:bg-slate-700"
            title="Follow the hovered macroblock, else the one at the timeline cursor"
            @select="pinnedMb = null"
          />
          <span class="text-[10px] text-slate-500">
            {{ anatomy?.pinned ? `pinned MB (${anatomy.mb.mbRow},${anatomy.mb.mbCol})` : 'following the cursor' }}
          </span>
        </div>
      </div>

      <div class="flex h-[45vh] min-h-[240px]" data-testid="vp8-motion-map">
        <ZoomableCanvas
          ref="zoomable"
          :image-width="mapW"
          :image-height="mapH"
          :paint="paintContent"
          :paint-minimap="paintMinimapContent"
          @image-click="onImageClick"
          @image-hover="hoverPos = $event"
        />
      </div>

      <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] text-slate-400">
        <span class="flex items-center gap-1">
          <span class="size-3 rounded-[1px] border border-black/30" :style="{ backgroundColor: rgbCss(REF_COLORS[1]!) }"></span>
          last
        </span>
        <span class="flex items-center gap-1">
          <span class="size-3 rounded-[1px] border border-black/30" :style="{ backgroundColor: rgbCss(REF_COLORS[2]!) }"></span>
          golden
        </span>
        <span class="flex items-center gap-1">
          <span class="size-3 rounded-[1px] border border-black/30" :style="{ backgroundColor: rgbCss(REF_COLORS[3]!) }"></span>
          alt-ref
        </span>
        <span class="flex items-center gap-1">
          <span class="size-3 rounded-[1px] border border-black/30" :style="{ backgroundColor: rgbCss(INTER_MB_COLOR) }"></span>
          intra-coded MB
        </span>
        <span class="text-slate-600">· arrows are 1/8-pel vectors scaled to pixels · skip MBs dim</span>
      </div>

      <div v-if="anatomy" class="rounded-xl border border-slate-800 bg-slate-900/60 p-3 text-[11px] leading-relaxed text-slate-400" data-testid="vp8-motion-anatomy">
        <p>
          MB ({{ anatomy.mb.mbRow }},{{ anatomy.mb.mbCol }})
          <span class="font-bold text-sky-300">{{ anatomy.modeName }}</span>
          <template v-if="anatomy.splitName"> ({{ anatomy.splitName }})</template>
          · reference <span class="text-slate-200">{{ anatomy.refName }}</span>
          · segment {{ anatomy.mb.segmentId }}
          · {{ anatomy.mb.skip ? 'no coefficients' : 'has coefficients' }}
        </p>
        <p class="mt-1 font-mono">
          MV ({{ anatomy.mv.row }},{{ anatomy.mv.col }}) 1/8 px
          = ({{ (anatomy.mv.col / 8).toFixed(3) }} px, {{ (anatomy.mv.row / 8).toFixed(3) }} px)
        </p>
        <div v-if="anatomy.split" class="mt-2">
          <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">the sixteen 4×4 sub-block vectors</p>
          <div class="grid grid-cols-4 gap-1 font-mono text-[10px]">
            <div
              v-for="(mv, i) in anatomy.subMvs"
              :key="i"
              class="rounded border border-slate-800 bg-slate-950/60 px-1 py-0.5"
              :title="`sub-block ${i}: (${mv.row},${mv.col}) 1/8 px`"
            >
              <span class="text-slate-600">{{ i }}</span> ({{ mv.row }},{{ mv.col }})
            </div>
          </div>
        </div>
      </div>

      <div v-if="refThumbs.length > 0" class="flex flex-wrap items-start gap-3">
        <button
          v-for="thumb in refThumbs"
          :key="thumb.id"
          type="button"
          class="rounded-lg border p-1 text-left transition-colors disabled:opacity-50"
          :class="anatomy?.refName === thumb.name ? 'border-sky-500 bg-sky-950/30' : 'border-slate-800 bg-slate-900/40 hover:border-slate-600'"
          :disabled="thumb.sample === null"
          :data-testid="`vp8-motion-ref-${thumb.id}`"
          :title="thumb.sample !== null ? `Pin the ${thumb.name} reference in the Image tab` : 'no sample index was threaded for this reference'"
          @click="openReference(thumb.id, thumb.sample)"
        >
          <span class="mb-1 block text-[10px] uppercase tracking-wider" :class="anatomy?.refName === thumb.name ? 'text-sky-300' : 'text-slate-500'">
            {{ thumb.name }} reference{{ thumb.sample !== null ? ` · sample ${thumb.sample + 1}` : '' }}
          </span>
          <img v-if="thumb.url" :src="thumb.url" :alt="`${thumb.name} reference picture`" class="block max-w-48 rounded" />
          <span v-else class="flex h-16 w-32 items-center justify-center text-[10px] text-slate-600">no canvas in this environment</span>
        </button>
      </div>
    </template>
    <p v-else class="rounded-lg border border-slate-800 bg-slate-950 p-4 text-xs text-slate-500">
      {{ model ? 'This frame has no motion-compensated macroblocks — a keyframe references nothing.' : 'Open a VP8 inter frame to inspect its motion.' }}
    </p>
  </div>
</template>