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
import {
  interChromaMv,
  traceInterLumaSample,
  type Vp8InterMbInfo,
  type Vp8PredictionTrace,
} from '@/lib/webp/vp8/inter-predict'
import { vp8ReferenceFrames } from '@/lib/webp/vp8/video-frame'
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

  // The selected MB's outline: AMBER when pinned (and it stays put),
  // white when auto-following the cursor/hover.
  const sel = selectedMb.value
  if (sel) {
    const isPinned = pinnedMb.value !== null
    ctx.strokeStyle = isPinned ? '#fbbf24' : '#f8fafc'
    ctx.lineWidth = (isPinned ? 2 : 1.5) / zoom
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

// Hover moves the auto-followed MB (selectedMb) without touching the
// timeline or the map, so it needs its OWN repaint trigger — the
// white outline otherwise stayed on the previous MB until a zoom or
// pan happened to repaint the canvas (the reported hover glitch).
watch(
  [selectedMb, pinnedMb],
  () => zoomable.value?.repaint(),
)

function onImageClick({ x, y }: { x: number; y: number }): void {
  const m = model.value
  if (!m) return
  const col = Math.floor(x / 16)
  const row = Math.floor(y / 16)
  if (row < 0 || row >= m.mbH || col < 0 || col >= m.mbW) return
  const idx = row * m.mbW + col
  const mb = m.mbs[idx]!
  // Click the pinned MB again to unpin (the feedback the user asked
  // for: the amber outline and the status line both clear).
  if (pinnedMb.value === idx) {
    pinnedMb.value = null
    return
  }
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

// ---- Sub-block selection (SPLITMV): auto follows the hovered
//      4×4 cell, a click pins it; the landing/interpolation views
//      follow the pin. The pin is tied to the MB it was made on. ----
const pinnedSub = ref<number | null>(null)
const hoveredSub = ref<number | null>(null)
watch(model, () => {
  pinnedSub.value = null
  hoveredSub.value = null
})
watch(selectedMb, (mb, prev) => {
  if (mb !== prev) {
    pinnedSub.value = null
    hoveredSub.value = null
  }
})
const selectedSubIndex = computed<number | null>(() => {
  const a = anatomy.value
  if (!a?.split) return null
  return pinnedSub.value ?? hoveredSub.value ?? 0
})
const subGrid = computed<({ row: number; col: number } | null)[]>(() => {
  const a = anatomy.value
  if (!a) return new Array(16).fill(null)
  return a.split ? a.subMvs : new Array(16).fill(null)
})

function pinSub(i: number): void {
  pinnedSub.value = pinnedSub.value === i ? null : i
}

/** The MB's inter-prediction inputs (the trace and landing views). */
function interInfoOf(mb: WebpVp8MbModel): Vp8InterMbInfo {
  const refFrame = mb.refFrame ?? 0
  const mv = mb.mv ?? { row: 0, col: 0 }
  const mvs =
    mb.interMode === 9 && mb.mv4?.length === 16
      ? mb.mv4
      : new Array(16).fill(null).map(() => ({ row: mv.row, col: mv.col }))
  const uvMvs = mb.uvMvs?.length ? mb.uvMvs : [interChromaMv(mv)]
  return { isInter: true, refFrame, mvs, uvMvs, needClamp: mb.needClamp ?? false }
}

// ---- The interpolation trace: the selected luma block's top-left
//      sample, derived exactly as the reconstructor derived it. ----
const interpolation = computed<Vp8PredictionTrace | null>(() => {
  const m = model.value
  const mb = selectedMb.value
  if (!m || !mb || (mb.refFrame ?? 0) === 0) return null
  const refs = vp8ReferenceFrames(m)
  if (!refs) return null
  const split = mb.interMode === 9 && mb.mv4?.length === 16
  const block = split ? (selectedSubIndex.value ?? 0) : 0
  return traceInterLumaSample(interInfoOf(mb), refs, mb.mbCol, mb.mbRow, block, m.header.version)
})

// ---- Reference landing: the selected MB's source rectangle(s) in
//      the reference picture it actually reads. Sticky: when the
//      selection is intra/absent, the last landing stays, dimmed. ----
interface Vp8LandingRect {
  x: number
  y: number
  w: number
  h: number
  sub: number
}
interface Vp8Landing {
  refFrame: number
  refName: string
  sample: number | null
  mbIndex: number
  rects: Vp8LandingRect[]
  selectedSub: number
  split: boolean
}
const canvasView = ref<'vector' | 'landing'>('vector')
function landingFor(mb: WebpVp8MbModel, sub: number): Vp8Landing | null {
  const refFrame = mb.refFrame ?? 0
  if (refFrame === 0) return null
  const split = mb.interMode === 9 && mb.mv4?.length === 16
  const rects: Vp8LandingRect[] = []
  if (split) {
    for (let i = 0; i < 16; i++) {
      const mv = mb.mv4![i]!
      rects.push({
        x: mb.mbCol * 16 + (i % 4) * 4 + mv.col / 8,
        y: mb.mbRow * 16 + Math.floor(i / 4) * 4 + mv.row / 8,
        w: 4,
        h: 4,
        sub: i,
      })
    }
  } else {
    const mv = mb.mv ?? { row: 0, col: 0 }
    rects.push({
      x: mb.mbCol * 16 + mv.col / 8,
      y: mb.mbRow * 16 + mv.row / 8,
      w: 16,
      h: 16,
      sub: 0,
    })
  }
  const samples = model.value?.referenceSamples
  const sample =
    refFrame === 1 ? (samples?.last ?? null) : refFrame === 2 ? (samples?.golden ?? null) : (samples?.altref ?? null)
  return {
    refFrame,
    refName: REF_NAMES[refFrame] ?? `reference ${refFrame}`,
    sample,
    mbIndex: mb.mbRow * (model.value?.mbW ?? 0) + mb.mbCol,
    rects,
    selectedSub: split ? sub : 0,
    split,
  }
}
const liveLanding = computed<Vp8Landing | null>(() => {
  const mb = selectedMb.value
  if (!mb) return null
  return landingFor(mb, selectedSubIndex.value ?? 0)
})
const lastLanding = ref<Vp8Landing | null>(null)
watch(model, () => {
  lastLanding.value = null
})
watch(liveLanding, (l) => {
  if (l) lastLanding.value = l
})
const firstLanding = computed<Vp8Landing | null>(() => {
  const mb = interMbs.value[0]
  return mb ? landingFor(mb, 0) : null
})
const shownLanding = computed<Vp8Landing | null>(
  () => liveLanding.value ?? lastLanding.value ?? firstLanding.value,
)
const landingActive = computed(() => liveLanding.value !== null)
const landingNote = computed(() => {
  if (canvasView.value !== 'landing') return ''
  const l = shownLanding.value
  if (!l) return 'no reference picture for this frame'
  if (!landingActive.value) {
    const mb = selectedMb.value
    return mb
      ? 'this macroblock is intra-coded — it references nothing; the last landing stays, dimmed'
      : 'the cursor is between macroblocks — the last landing stays, dimmed'
  }
  return `the selected macroblock's source rectangle${l.split ? 's' : ''} in the ${l.refName} reference${l.sample !== null ? ` (sample ${l.sample + 1})` : ''} — origin + mv/8, 1/8-pel exact${l.split ? '; the highlighted cell is the selected sub-block' : ''}`
})

const landingZoomable = ref<InstanceType<typeof ZoomableCanvas> | null>(null)
const landingCanvasCache = new WeakMap<object, HTMLCanvasElement>()
const landingCanvas = computed<HTMLCanvasElement | null>(() => {
  const m = model.value
  const l = shownLanding.value
  if (!m?.referencePlanes || !l) return null
  const planes =
    l.refFrame === 1
      ? m.referencePlanes.last
      : l.refFrame === 2
        ? m.referencePlanes.golden
        : m.referencePlanes.altref
  const cached = landingCanvasCache.get(planes)
  if (cached) return cached
  const rgba = planesToRgba(planes, m.width, m.height)
  const canvas = document.createElement('canvas')
  canvas.width = m.width
  canvas.height = m.height
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), m.width, m.height), 0, 0)
  landingCanvasCache.set(planes, canvas)
  return canvas
})
watch([shownLanding, landingCanvas, canvasView], () => landingZoomable.value?.repaint())

function paintLanding(ctx: CanvasRenderingContext2D, vp: { zoom: number }): void {
  const m = model.value
  const l = shownLanding.value
  const picture = landingCanvas.value
  if (!m || !l || !picture) return
  const zoom = vp.zoom || 1
  ctx.save()
  if (!landingActive.value) ctx.globalAlpha = 0.35
  ctx.drawImage(picture, 0, 0)
  ctx.restore()
  // Source rectangles: constant SCREEN width, dashed for the
  // unselected SPLITMV sub-blocks, solid for the selected one.
  ctx.save()
  if (!landingActive.value) ctx.globalAlpha = 0.35
  for (const rect of l.rects) {
    const selected = rect.sub === l.selectedSub
    ctx.strokeStyle = selected ? '#fbbf24' : 'rgba(148,163,184,0.65)'
    ctx.lineWidth = (selected ? 2 : 1) / zoom
    ctx.setLineDash(selected ? [] : [4 / zoom, 3 / zoom])
    ctx.strokeRect(rect.x, rect.y, rect.w, rect.h)
  }
  ctx.restore()
  ctx.setLineDash([])
}

function paintLandingMinimap(ctx: CanvasRenderingContext2D): void {
  const picture = landingCanvas.value
  if (picture) ctx.drawImage(picture, 0, 0)
}

// ---- The explanation: VP8 semantics, not AVC's list/POC/bipred. ----
const MODE_HELP: Record<number, string> = {
  5: 'NEARESTMV — the nearest spatial neighbor’s motion vector (the census’s closest candidate, clamped to the legal range)',
  6: 'NEARMV — the second census candidate (the near neighbor’s vector, clamped)',
  7: 'ZEROMV — zero motion: the reference block at the same position',
  8: 'NEWMV — the best census candidate plus a freshly coded delta',
  9: 'SPLITMV — sixteen independent 4×4 sub-block vectors, grouped by the split shape',
}
const REF_HELP: Record<number, string> = {
  1: 'last — the previous reconstructed frame',
  2: 'golden — an older reference kept for long-term prediction',
  3: 'alt-ref — the alternate reference (often a hidden filtered frame)',
}
const explanation = computed(() => {
  const a = anatomy.value
  if (!a) return null
  if (a.ref === 0) {
    return {
      mode: 'intra-coded — predicted from already-decoded neighbors; it references no other picture',
      ref: null,
      chroma: null,
      split: null,
    }
  }
  return {
    mode: MODE_HELP[a.mb.interMode ?? -1] ?? 'inter prediction',
    ref: REF_HELP[a.ref] ?? `reference ${a.ref}`,
    chroma: a.split
      ? 'chroma MV: the mean of each 2×2 luma sub-block group (libvpx’s biased /8 rounding)'
      : 'chroma MV: the luma MV ÷ 2 with libvpx’s biased rounding',
    split: a.split
      ? `split shape ${a.splitName}: ${a.subMvs.length} independent 4×4 vectors`
      : 'one motion vector for the whole 16×16 macroblock',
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
        <!-- The view switch: the vector map or the reference landing.
             Right-aligned, like the Image tab's switcher. -->
        <div class="flex items-center gap-1">
          <button
            v-for="v in (['vector', 'landing'] as const)"
            :key="v"
            type="button"
            class="rounded border px-2 py-0.5 text-[11px] transition-colors"
            :class="canvasView === v ? 'border-sky-500 bg-sky-950/40 text-sky-200' : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
            :data-testid="`vp8-motion-view-${v}`"
            :title="v === 'vector' ? 'The frame with its motion vectors' : 'The selected macroblock’s source rectangle in the reference picture it reads'"
            @click="canvasView = v"
          >
            {{ v === 'vector' ? 'vector map' : 'reference landing' }}
          </button>
        </div>
      </div>

      <!-- ONE fixed-height canvas wrapper: the vector canvas stays
           mounted under v-show (its fit survives), the landing canvas
           mounts only when visible (a canvas that mounts hidden
           measures a zero-size container and fits wrong). -->
      <div class="flex h-[45vh] min-h-[240px]" data-testid="vp8-motion-map">
        <div v-show="canvasView === 'vector'" class="flex min-h-0 min-w-0 flex-1">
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
        <div v-if="canvasView === 'landing'" class="flex min-h-0 min-w-0 flex-1">
          <ZoomableCanvas
            v-if="shownLanding"
            ref="landingZoomable"
            :image-width="mapW"
            :image-height="mapH"
            :paint="paintLanding"
            :paint-minimap="paintLandingMinimap"
          />
          <div v-else class="flex flex-1 items-center justify-center rounded-xl border border-slate-800 bg-slate-950 text-xs text-slate-500">
            no reference picture for this frame
          </div>
        </div>
      </div>

      <!-- The pin status line: ALWAYS rendered (an empty/auto line
           keeps the layout), directly under the map — the feedback
           the pin needs, not a chip far away at the top. -->
      <p class="min-h-[16px] text-[10px] text-slate-500" data-testid="vp8-motion-pin-state">
        <template v-if="pinnedMb !== null && anatomy">
          <span class="text-amber-300">MB ({{ anatomy.mb.mbRow }},{{ anatomy.mb.mbCol }}) pinned</span>
          — click it again on the map, or
          <button type="button" class="underline decoration-slate-600 underline-offset-2 hover:text-slate-300" @click="pinnedMb = null">return to auto</button>.
        </template>
        <template v-else>
          auto — following {{ anatomy ? `MB (${anatomy.mb.mbRow},${anatomy.mb.mbCol})` : 'the cursor' }}; click a macroblock to pin it
        </template>
      </p>
      <p class="min-h-[16px] text-[10px] text-slate-500" data-testid="vp8-motion-landing-note">
        {{ canvasView === 'landing' ? landingNote : '' }}
      </p>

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
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h4 class="text-[12px] font-semibold text-slate-300">
            MB ({{ anatomy.mb.mbRow }},{{ anatomy.mb.mbCol }})
            <span class="text-sky-300">{{ anatomy.modeName }}</span>
            <template v-if="anatomy.splitName"> ({{ anatomy.splitName }})</template>
            <span class="font-normal text-slate-500">
              · reference {{ anatomy.refName }} · segment {{ anatomy.mb.segmentId }}
              · {{ anatomy.mb.skip ? 'no coefficients' : 'has coefficients' }}
            </span>
            <span v-if="anatomy.pinned" class="ml-1 text-[10px] font-normal text-amber-400">(pinned)</span>
          </h4>
          <AutoFollowChip
            :active="pinnedMb === null"
            active-class="rounded border border-transparent bg-sky-600 px-1.5 py-0.5 text-[10px] text-white"
            idle-class="rounded border border-transparent bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400 hover:bg-slate-700"
            title="Follow the hovered macroblock, else the one at the timeline cursor"
            @select="pinnedMb = null"
          />
        </div>

        <!-- The VP8 explanation: one reference, no L0/L1, no POC,
             no bipred — the mode/reference/chroma facts AVC's
             anatomy table cannot show. -->
        <p class="mt-2 text-[11px] text-slate-300" data-testid="vp8-motion-explanation">
          {{ explanation?.mode }}.
          <template v-if="explanation?.ref">{{ explanation.ref }}.</template>
          <template v-if="explanation?.split">{{ explanation.split }}.</template>
          <template v-if="explanation?.chroma">{{ explanation.chroma }}.</template>
        </p>
        <p class="mt-1 font-mono text-[11px]">
          MV ({{ anatomy.mv.row }},{{ anatomy.mv.col }}) 1/8 px
          = ({{ (anatomy.mv.col / 8).toFixed(3) }} px, {{ (anatomy.mv.row / 8).toFixed(3) }} px)
        </p>

        <!-- The sub-block vectors: concrete cells pin (auto is the
             only way back), auto-followed cells carry the outline.
             The slot keeps the split grid's height when a non-split
             MB is selected (a deactivated note, not a collapsed
             card). -->
        <div class="mt-2 min-h-[92px]">
          <div class="mb-1 flex items-center justify-between gap-2">
            <p class="text-[10px] uppercase tracking-wider text-slate-500">
              {{ anatomy.split ? 'the sixteen 4×4 sub-block vectors' : 'sub-block vectors' }}
            </p>
            <AutoFollowChip
              :active="pinnedSub === null"
              active-class="rounded border border-transparent bg-sky-600 px-1.5 py-0.5 text-[10px] text-white"
              idle-class="rounded border border-transparent bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400 hover:bg-slate-700"
              :class="anatomy.split ? '' : 'pointer-events-none opacity-30'"
              :disabled="!anatomy.split"
              :title="anatomy.split ? 'Follow the hovered sub-block, else sub-block 0' : 'one motion vector for the whole macroblock — no sub-block split'"
              @select="pinnedSub = null"
            />
          </div>
          <!-- The grid is ALWAYS sixteen cells: a non-split MB shows
               the same frame with deactivated cells (never a shorter
               placeholder that changes the card height). -->
          <div class="grid grid-cols-4 gap-1 font-mono text-[10px]" data-testid="vp8-motion-subblocks">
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
                    : selectedSubIndex === i
                      ? 'border-sky-500 bg-transparent text-sky-300'
                      : 'border-slate-800 bg-slate-950/60 text-slate-400 hover:bg-slate-800'
              "
              :disabled="!anatomy.split"
              :data-testid="`vp8-motion-subblock-chip-${i}`"
              :title="anatomy.split ? `sub-block ${i}: (${mv!.row},${mv!.col}) 1/8 px — click to pin it for the landing and interpolation views` : 'one motion vector for the whole macroblock — no sub-block split'"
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

      <!-- The interpolation view: the selected luma block's top-left
           prediction sample, derived exactly as the reconstructor
           derived it. ONE fixed-height frame: a phase-0 copy is a
           short form, a 2D six-tap the full 6×6 grid and its
           derivation; the slot keeps the tall form's min-height so
           switching sub-blocks never moves what sits below. -->
      <div v-if="anatomy" class="rounded-xl border border-slate-800 bg-slate-900/60 p-3" data-testid="vp8-motion-interpolation">
        <h4 class="mb-2 text-xs font-bold text-slate-300">
          interpolation
          <span v-if="interpolation" class="font-normal text-slate-500">
            — MB ({{ anatomy.mb.mbRow }},{{ anatomy.mb.mbCol }})
            <template v-if="anatomy.split"> · sub-block {{ selectedSubIndex }}</template>
            · {{ interpolation.kind === 'sixtap' ? '6-tap bicubic' : interpolation.kind === 'bilinear' ? 'bilinear' : 'whole-sample copy' }}
            · phase {{ interpolation.fx }}/8, {{ interpolation.fy }}/8
          </span>
          <span v-else class="font-normal text-slate-600">— no motion-compensated sample for this macroblock</span>
        </h4>
        <div class="min-h-[27rem]">
          <template v-if="interpolation">
            <p v-if="interpolation.kind === 'copy'" class="text-[11px] text-slate-400" data-testid="vp8-motion-interp-result">
              phase 0/0 — the prediction sample IS the reference sample
              ({{ interpolation.refX }}, {{ interpolation.refY }}) =
              <span class="font-mono text-sky-300">{{ interpolation.result }}</span>. No filter runs.
            </p>
            <div v-else class="flex flex-wrap items-start gap-4">
              <div>
                <div
                  class="grid gap-px"
                  :style="{
                    gridTemplateColumns:
                      interpolation.kind === 'sixtap'
                        ? 'repeat(6, 2.1rem)'
                        : 'repeat(2, 2.1rem)',
                  }"
                  data-testid="vp8-motion-interp-grid"
                >
                  <template v-for="(row, ri) in interpolation.rows" :key="ri">
                    <div
                      v-for="(tap, ti) in row.taps"
                      :key="`${ri}-${ti}`"
                      class="flex h-[2.1rem] items-center justify-center border font-mono text-[10px]"
                      :class="
                        tap.x === interpolation.refX && tap.y === interpolation.refY
                          ? 'border-amber-400 bg-amber-950/60 text-amber-200 ring-1 ring-amber-300/70'
                          : 'border-amber-900 bg-amber-950/30 text-amber-300'
                      "
                      :title="`reference sample (${tap.x}, ${tap.y}) = ${tap.value} · weight ${tap.weight}`"
                    >
                      {{ tap.value }}
                    </div>
                  </template>
                </div>
                <p class="mt-2 max-w-[15rem] text-[10px] leading-relaxed text-slate-500">
                  the ringed cell is the integer landing sample ({{ interpolation.refX }}, {{ interpolation.refY }});
                  {{ interpolation.kind === 'sixtap' ? 'the 6×6 amber cross is the bicubic support' : 'the 2×2 cells are the bilinear support' }}.
                  Weights are shown on hover.
                </p>
              </div>
              <div class="min-w-0 flex-1 font-mono text-[10px] leading-relaxed text-slate-400">
                <p
                  v-for="(row, ri) in interpolation.rows"
                  :key="ri"
                  class="mb-0.5"
                >
                  row {{ ri }}: Σ(w·sample) + 64 = {{ row.weighted }} →
                  <span class="text-slate-200">{{ row.value }}</span>
                  <span v-if="interpolation.kind === 'sixtap'" class="text-slate-600"> (clipped)</span>
                </p>
                <p class="mt-2">
                  vertical: Σ(w·row) + 64 = {{ interpolation.verticalWeighted }} →
                  <span class="text-sky-300" data-testid="vp8-motion-interp-result">{{ interpolation.result }}</span>
                </p>
                <p class="mt-2 text-slate-500">
                  prediction = <span class="text-sky-300">{{ interpolation.result }}</span>.
                  The residual (the DCT tab) adds to this prediction block.
                </p>
              </div>
            </div>
          </template>
          <p v-else class="text-[11px] text-slate-500">
            this macroblock is intra-coded — it has no motion-compensated prediction, so there is no
            interpolation to derive. Pick an inter macroblock on the map (or step the timeline onto one).
          </p>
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
          <img v-if="thumb.url" :src="thumb.url" :alt="`${thumb.name} reference picture`" class="block h-20 w-32 rounded object-cover" />
          <span v-else class="flex h-20 w-32 items-center justify-center text-[10px] text-slate-600">no canvas</span>
        </button>
      </div>
    </template>
    <p v-else class="rounded-lg border border-slate-800 bg-slate-950 p-4 text-xs text-slate-500">
      {{ model ? 'This frame has no motion-compensated macroblocks — a keyframe references nothing.' : 'Open a VP8 inter frame to inspect its motion.' }}
    </p>
  </div>
</template>