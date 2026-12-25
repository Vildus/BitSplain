<script setup lang="ts">
/**
 * The VP8 VIDEO Image panel (the container revolution, stage A): the
 * frame strip (the track's samples, I/P letters from the frame tag),
 * the pipeline views (final / pre-filter / prediction / residual /
 * Y / Cb / Cr — the same `computeVp8PipelineViews` the WebP lossy
 * panel uses), the hover
 * readout (raw Y samples + the prediction math), and the pixel
 * click-jump to the macroblock's own mode step.
 *
 * Keyframes decode standalone; inter frames decode against the
 * silently-walked stream state (the store's keyframe/state cache),
 * and the same panel shows their reference-role views, inter
 * pipeline views and motion-vector overlay.
 */
import { computed, ref, shallowRef, watch } from 'vue'
import { nextTick } from 'vue'

import PixelCanvas from '@/components/PixelCanvas.vue'
import { BMODE_EXPLANATIONS, BMODE_NAMES, SQUARE_EXPLANATIONS, UV_MODE_NAMES, YMODE_NAMES } from '@/lib/webp/vp8/tables'
import {
  blendVp8MbOverlay,
  INTER_MB_COLOR,
  REF_COLORS,
  rgbCss,
  type Vp8OverlayView,
} from '@/lib/webp/vp8/colors'
import { predictLuma4, predictSquare } from '@/lib/webp/vp8/predict-view'
import { planesToRgba } from '@/lib/webp/vp8/reconstruct'
import {
  computeVp8PipelineViews,
  computeVp8PlaneViews,
  VP8_PIPELINE_VIEWS,
  VP8_PIPELINE_VIEW_LABELS,
  VP8_PIPELINE_VIEW_TITLES,
  type Vp8PipelineView,
  type Vp8PipelineViews,
} from '@/lib/webp/vp8/pipeline-views'
import { gainToSlider, lumaDelta, residualAutoGain, sliderToGain, tintFor } from '@/lib/residual-view'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

/** The open frame's model (the store's VP8 scope). */
const frame = computed(() => fileStore.activeVp8SampleModel)
/** The track's samples (the frame strip). */
const samples = computed(() => fileStore.activeVp8VideoTrack?.track.samples ?? [])
const activeSampleIndex = computed(() => fileStore.activeVp8SampleIndex)
/** A chunked async open in flight (the strip's pending chip). */
const pendingSampleIndex = computed(() => fileStore.vp8DecodeProgress?.sampleIndex ?? -1)

/** The track has inter frames — the reference-role row exists from
 *  this TRACK-level truth, never from the open frame (a keyframe
 *  must not collapse the row and shift the toolbar). */
const trackHasInter = computed(() => samples.value.some((s) => !s.idr))
const refView = computed(() => fileStore.vp8RefView)

async function openSample(index: number): Promise<void> {
  timeline.pause()
  // A near/cached frame opens synchronously; a far one walks its
  // state chain with the progress banner, then lands on step 0.
  const ok = await fileStore.openVp8SampleAtAsync(index)
  if (ok) timeline.goTo(0)
}

function openRefSample(index: number | null): void {
  if (index === null) return
  openSample(index)
}

/** The reference chips for the open frame (sample provenance from
 *  the state cache). */
const refChips = computed(() => {
  const f = frame.value
  if (!f?.referencePlanes) return []
  const samples = f.referenceSamples
  return [
    { id: 'last' as const, name: 'last', sample: samples?.last ?? null },
    { id: 'golden' as const, name: 'golden', sample: samples?.golden ?? null },
    { id: 'altref' as const, name: 'alt-ref', sample: samples?.altref ?? null },
  ]
})

// The reference chips' colors: the same last=amber / golden=sky /
// alt-ref=violet language as the Motion tab and the vector overlay.
const REF_CHIP_ACTIVE: Record<'last' | 'golden' | 'altref', string> = {
  last: 'border-amber-500 bg-amber-600 text-white',
  golden: 'border-sky-500 bg-sky-600 text-white',
  altref: 'border-violet-500 bg-violet-600 text-white',
}
const REF_CHIP_IDLE: Record<'last' | 'golden' | 'altref', string> = {
  last: 'border-amber-800 text-amber-300 hover:border-amber-600 hover:bg-amber-950/40',
  golden: 'border-sky-800 text-sky-300 hover:border-sky-600 hover:bg-sky-950/40',
  altref: 'border-violet-800 text-violet-300 hover:border-violet-600 hover:bg-violet-950/40',
}

// Reference pictures are frozen once decoded — compose each once.
const refPixelsCache = new WeakMap<object, Uint8Array>()
const referencePixels = computed<Uint8Array | null>(() => {
  const f = frame.value
  const rv = refView.value
  if (!f?.referencePlanes || !rv) return null
  const planes =
    rv === 'last'
      ? f.referencePlanes.last
      : rv === 'golden'
        ? f.referencePlanes.golden
        : f.referencePlanes.altref
  const cached = refPixelsCache.get(planes)
  if (cached) return cached
  const rgba = planesToRgba(planes, f.width, f.height)
  refPixelsCache.set(planes, rgba)
  return rgba
})
const referenceLabel = computed(() => {
  const rv = refView.value
  if (!rv) return ''
  const chip = refChips.value.find((c) => c.id === rv)
  return chip ? `${chip.name} reference${chip.sample !== null ? ` · sample ${chip.sample + 1}` : ''}` : rv
})

// The strip keeps the open chip in view (the AVC strip's scroll).
const stripRef = ref<HTMLElement | null>(null)
watch(
  () => fileStore.activeVp8SampleIndex,
  async (idx) => {
    if (idx < 0 || !stripRef.value) return
    await nextTick()
    stripRef.value.querySelector<HTMLElement>(`[data-chip="${idx}"]`)?.scrollIntoView?.({
      inline: 'nearest',
      block: 'nearest',
    })
  },
  { immediate: true, flush: 'post' },
)

// ---- The pipeline views (lazy, like the WebP panel) ----
type LossyView = Vp8PipelineView
const view = ref<LossyView>('final')
// Per-frame pipeline cache: switching prediction → pre-filter →
// prediction must not recompute (or flash the final image) after the
// first pass. WeakMap keyed on the decoded frame object, so a frame's
// views live exactly as long as the frame does.
const pipelineCache = new WeakMap<object, Vp8PipelineViews>()
const pipelineVersion = ref(0)
const pipelineLoadingFrame = shallowRef<object | null>(null)
const lossyViewsLoading = computed(() => pipelineLoadingFrame.value === frame.value)
const currentPipelineViews = computed<Vp8PipelineViews | null>(() => {
  void pipelineVersion.value
  const f = frame.value
  return f ? (pipelineCache.get(f) ?? null) : null
})

/** The last buffer actually shown for the current frame. A view
 *  switch keeps it on screen until the requested view is ready —
 *  never the final image, never an empty/black buffer. */
let lastPixels: Uint8Array | null = null
let lastPixelsFrame: object | null = null
function holdPixels(f: object, pixels: Uint8Array): Uint8Array {
  lastPixelsFrame = f
  lastPixels = pixels
  return pixels
}

watch(
  [frame, view],
  ([f, v]) => {
    if (!f) return
    // Inter frames need the prediction planes for the hover readout
    // on the final view too. The plane views (Y/Cb/Cr) are direct
    // samples and need no pipeline pass.
    const isInter = f.referencePlanes !== undefined
    const needsPipeline = v === 'prefilter' || v === 'prediction' || v === 'residual'
    const needsHoverPrediction = isInter && v === 'final'
    if (!needsPipeline && !needsHoverPrediction) return
    if (pipelineCache.has(f) || pipelineLoadingFrame.value === f) return
    pipelineLoadingFrame.value = f
    const refs = f.referencePlanes
      ? {
          refs: {
            1: { planes: f.referencePlanes.last, width: f.width, height: f.height },
            2: { planes: f.referencePlanes.golden, width: f.width, height: f.height },
            3: { planes: f.referencePlanes.altref, width: f.width, height: f.height },
          },
          version: f.header.version,
          fullPixel: f.header.version === 3,
        }
      : undefined
    setTimeout(() => {
      try {
        const views = computeVp8PipelineViews(
          f.preFilter,
          f.mbs,
          f.mbW,
          f.width,
          f.height,
          refs,
        )
        pipelineCache.set(f, views)
        pipelineVersion.value++
      } finally {
        const loading = pipelineLoadingFrame.value as object | null
        if (loading === f) pipelineLoadingFrame.value = null
      }
    }, 0)
  },
  { immediate: true },
)

const VIEW_LABELS = VP8_PIPELINE_VIEW_LABELS
const VIEW_TOOLTIPS = VP8_PIPELINE_VIEW_TITLES

// ---- The residual gain: the CANONICAL control, copied from the
//      PNG/WebP panels — the shared auto-gain math, the thumb parked
//      at the auto gain's position while auto is active (the thumb
//      shows the truth; a default center position is a lie), the
//      active auto button carrying the fill. ----
const gainIsAuto = ref(true)
const gainSlider = ref(50)
const residualGainAuto = computed(() => {
  const res = currentPipelineViews.value?.residualRgba
  if (!res) return 1
  return residualAutoGain(res.length / 4, (i) =>
    lumaDelta(res[i * 4]!, res[i * 4 + 1]!, res[i * 4 + 2]!),
  )
})
const residualGain = computed(() =>
  gainIsAuto.value ? residualGainAuto.value : sliderToGain(gainSlider.value),
)
// The thumb always shows the truth: while auto is active (including
// on first opening a residual view), park it at the auto gain.
watch(
  residualGainAuto,
  (auto) => {
    if (gainIsAuto.value) gainSlider.value = gainToSlider(auto)
  },
  { immediate: true },
)
function useAutoGain(): void {
  gainIsAuto.value = true
  gainSlider.value = gainToSlider(residualGainAuto.value)
}

// ---- The canvas pixels per view ----
const info = computed(() => ({
  width: frame.value?.width ?? 0,
  height: frame.value?.height ?? 0,
  bitDepth: 8,
  colorType: 2 as const,
  interlaced: false,
}))

// The raw plane views (Y/Cb/Cr) — computed lazily on first use and
// cached on the planes object (a frame's planes never change).
const planeViews = computed(() => {
  const f = frame.value
  if (!f) return null
  return computeVp8PlaneViews(f.preFilter, f.width, f.height)
})

const canvasPixels = computed<Uint8Array>(() => {
  const f = frame.value
  if (!f) return new Uint8Array(0)
  if (referencePixels.value) return holdPixels(f, referencePixels.value)
  if (view.value === 'final') {
    return holdPixels(
      f,
      blendVp8MbOverlay(f.pixels, f.mbs, overlay.value, overlayOpacity.value, f.width, f.height),
    )
  }
  if (view.value === 'y' || view.value === 'cb' || view.value === 'cr') {
    // The plane views are direct samples — no pipeline pass, and no
    // empty buffer while anything computes.
    const planes = planeViews.value
    return holdPixels(f, planes ? planes[view.value] : f.pixels)
  }
  const views = currentPipelineViews.value
  if (!views) {
    // Keep the CURRENT sub-image on screen until the requested one is
    // ready. Only a frame with no prior view falls back to its final
    // pixels (the first view opened in this frame).
    return lastPixelsFrame === f && lastPixels ? lastPixels : f.pixels
  }
  if (view.value === 'prediction') {
    return holdPixels(
      f,
      blendVp8MbOverlay(views.predictionRgba, f.mbs, overlay.value, overlayOpacity.value, f.width, f.height),
    )
  }
  if (view.value === 'prefilter') {
    return holdPixels(
      f,
      blendVp8MbOverlay(views.idctRgba, f.mbs, overlay.value, overlayOpacity.value, f.width, f.height),
    )
  }
  // The residual: the raw delta bytes, or the error tint (no overlay
  // — the delta bytes' geometry is not the macroblock map's).
  const base = views.residualRgba
  if (residualMode.value === 'raw') {
    const out = new Uint8Array(base.length)
    out.set(base)
    for (let i = 3; i < out.length; i += 4) out[i] = 255
    return holdPixels(f, out)
  }
  const out = new Uint8Array(base.length)
  const gain = residualGain.value
  for (let i = 0; i < out.length; i += 4) {
    const [r, g, b] = tintFor(lumaDelta(base[i]!, base[i + 1]!, base[i + 2]!), gain)
    out[i] = r
    out[i + 1] = g
    out[i + 2] = b
    out[i + 3] = 255
  }
  return holdPixels(f, out)
})

const residualMode = ref<'error' | 'raw'>('error')

// ---- The macroblock-map overlay (the WebP lossy column, on the
//      video scope): the modes superimposed on the frame; OFF by
//      default; the residual view deactivates it (the delta bytes
//      have a different geometry — dimmed, never gone, §4.2). ----
const overlay = ref<Vp8OverlayView>('off')
const overlayOpacityPct = ref(50)
const overlayOpacity = computed(() => (Math.round(overlayOpacityPct.value / 5) * 5) / 100)
const OVERLAY_LABELS: Record<Vp8OverlayView, string> = {
  off: 'off',
  ymode: 'luma modes',
  uvmode: 'chroma modes',
  segment: 'segments',
  skip: 'skip bit',
  vectors: 'motion vectors',
}
// ---- Motion-vector overlay: vector strokes (never baked into the
//      bitmap — a hairline becomes a dark seam when rescaled).
//      One arrow per MB, or per 4×4 sub-block for SPLITMV; decoded
//      MBs only, so the arrows appear with the timeline. ----
const vectorSegments = computed(() => {
  const f = frame.value
  const byRef = new Map<number, number[]>()
  if (!f) return byRef
  for (const mb of f.mbs) {
    const ref = mb.refFrame ?? 0
    if (ref === 0) continue
    const split = mb.interMode === 9 && mb.mv4?.length === 16
    const count = split ? 16 : 1
    for (let b = 0; b < count; b++) {
      const mv = split ? mb.mv4![b]! : (mb.mv ?? { row: 0, col: 0 })
      const bx = mb.mbCol * 16 + (split ? (b % 4) * 4 : 0)
      const by = mb.mbRow * 16 + (split ? Math.floor(b / 4) * 4 : 0)
      const size = split ? 4 : 16
      // Skip is already its own macroblock-map view (the skip bit); the
      // vectors themselves stay full-strength — dimming them made
      // real motion hard to read.
      const key = ref
      const arr = byRef.get(key) ?? []
      arr.push(bx + size / 2, by + size / 2, bx + size / 2 + mv.col / 8, by + size / 2 + mv.row / 8)
      byRef.set(key, arr)
    }
  }
  return byRef
})

/** One MB (or SPLITMV 4×4 sub-block) rectangle for the vectors
 *  overlay's block tint. The color is the REFERENCE language: last
 *  amber, golden sky, alt-ref violet, intra slate. */
const vectorRects = computed(() => {
  const f = frame.value
  if (!f) return []
  const rects: { x: number; y: number; size: number; ref: number; step: number }[] = []
  for (const mb of f.mbs) {
    const split = mb.interMode === 9 && mb.mv4?.length === 16
    const count = split ? 16 : 1
    for (let b = 0; b < count; b++) {
      rects.push({
        x: mb.mbCol * 16 + (split ? (b % 4) * 4 : 0),
        y: mb.mbRow * 16 + (split ? Math.floor(b / 4) * 4 : 0),
        size: split ? 4 : 16,
        ref: mb.refFrame ?? 0,
        step: mb.modeStepIndex,
      })
    }
  }
  return rects
})

/** The vector legend — the same reference language as the chips and
 *  the Motion tab. */
const VECTOR_LEGEND = [
  { color: REF_COLORS[1]!, label: 'last' },
  { color: REF_COLORS[2]!, label: 'golden' },
  { color: REF_COLORS[3]!, label: 'alt-ref' },
  { color: INTER_MB_COLOR, label: 'intra' },
] as const

function paintVectors(ctx: CanvasRenderingContext2D, vp: { zoom: number }): void {
  const f = frame.value
  if (!f) return
  const zoom = vp.zoom || 1
  const cur = timeline.current
  const t = overlayOpacity.value
  ctx.save()
  // The block tint first (the AVC treatment): one translucent fill
  // per MB/sub-block, reference-colored, at a fraction of the
  // overlay strength. Intra blocks are a fainter slate. The arrows
  // stay vector strokes on top — never baked into the bitmap.
  for (const r of vectorRects.value) {
    if (r.step > cur) continue
    const color = r.ref === 0 ? INTER_MB_COLOR : (REF_COLORS[r.ref] ?? INTER_MB_COLOR)
    ctx.globalAlpha = t * (r.ref === 0 ? 0.5 : 0.35)
    ctx.fillStyle = rgbCss(color)
    ctx.fillRect(r.x, r.y, r.size, r.size)
  }
  ctx.lineWidth = 1.25 / zoom
  const head = 4 / zoom
  for (const [key, segs] of vectorSegments.value) {
    const color = REF_COLORS[key] ?? [148, 163, 184]
    // Every vector at the slider's strength — skip is already its
    // own macroblock-map view; it must not hide the motion here.
    ctx.globalAlpha = t
    ctx.strokeStyle = `rgb(${color[0]}, ${color[1]}, ${color[2]})`
    ctx.beginPath()
    for (let i = 0; i < segs.length; i += 4) {
      const x0 = segs[i]!
      const y0 = segs[i + 1]!
      const x1 = segs[i + 2]!
      const y1 = segs[i + 3]!
      const mb = f.mbs[Math.floor(y0 / 16) * f.mbW + Math.floor(x0 / 16)]
      if (!mb || mb.modeStepIndex > cur) continue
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
    ctx.stroke()
  }
  ctx.restore()
}

// A fresh paint closure per timeline position so PixelCanvas's
// overlay watcher repaints the arrows as their MBs decode.
const vectorPainter = computed(() => {
  void timeline.current
  // The opacity slider must repaint too (the paint reads the strength
  // at draw time): a fresh closure per strength is PixelCanvas's
  // repaint trigger.
  void overlayOpacity.value
  return (ctx: CanvasRenderingContext2D, vp: { zoom: number }): void => paintVectors(ctx, vp)
})

const hasInter = computed(() => frame.value?.mbs.some((mb) => (mb.refFrame ?? 0) !== 0) ?? false)
watch(
  () => [frame.value, hasInter.value] as const,
  () => {
    if (!hasInter.value && overlay.value === 'vectors') overlay.value = 'off'
  },
)

const overlayInactive = computed(() => view.value === 'residual' || refView.value !== null)

// ---- The reveal: each 16-row band completes at its MB row's
//      vp8:row step (the WebP row reveal, on the video scope). ----
const scanlines = computed(() => {
  const f = frame.value
  if (!f) return []
  return Array.from({ length: f.height }, (_, rowIndex) => {
    const mbRow = Math.min(Math.floor(rowIndex / 16), f.mbH - 1)
    return {
      pass: 0,
      rowIndex,
      filteredStart: rowIndex * f.width * 4 - 1,
      filteredEnd: (rowIndex + 1) * f.width * 4,
      stepIndex: f.mbs[mbRow * f.mbW]?.rowStepIndex ?? 0,
      filterType: 0,
    }
  })
})
const completedCount = computed(() => {
  const f = frame.value
  if (!f) return 0
  let n = 0
  for (const row of scanlines.value) {
    if (row.stepIndex <= timeline.current) n++
    else break
  }
  return n
})
// A pinned reference is a silently decoded picture — every row is
// present from step 0, like the playback tab (the reveal walk belongs
// to the open frame's own decode).
const displayScanlines = computed(() => {
  const f = frame.value
  if (!f || !refView.value) return scanlines.value
  return Array.from({ length: f.height }, (_, rowIndex) => ({
    pass: 0,
    rowIndex,
    filteredStart: rowIndex * f.width * 4 - 1,
    filteredEnd: (rowIndex + 1) * f.width * 4,
    stepIndex: 0,
    filterType: 0,
  }))
})
const displayCompleted = computed(() => (refView.value ? displayScanlines.value.length : completedCount.value))

// ---- The hover: the raw samples + the prediction math (the WebP
//      lossy readout, on the video scope's frame). ----
const INTER_MODE_NAMES: Record<number, string> = {
  5: 'NEARESTMV',
  6: 'NEARMV',
  7: 'ZEROMV',
  8: 'NEWMV',
  9: 'SPLITMV',
}
const REF_NAMES: Record<number, string> = { 1: 'last', 2: 'golden', 3: 'alt-ref' }

const hovered = ref<{ x: number; y: number } | null>(null)
const hover = computed(() => {
  const f = frame.value
  const h = hovered.value
  if (!f || !h) return null
  if (h.x >= f.width || h.y >= f.height) return null
  const mbRow = Math.floor(h.y / 16)
  const mbCol = Math.floor(h.x / 16)
  const mb = f.mbs[mbRow * f.mbW + mbCol]
  if (!mb) return null
  if (refView.value && f.referencePlanes) {
    const planes =
      refView.value === 'last'
        ? f.referencePlanes.last
        : refView.value === 'golden'
          ? f.referencePlanes.golden
          : f.referencePlanes.altref
    const y = planes.y[h.y * planes.yStride + h.x]!
    const u = planes.u[(h.y >> 1) * planes.uvStride + (h.x >> 1)]!
    const v = planes.v[(h.y >> 1) * planes.uvStride + (h.x >> 1)]!
    const i = (h.y * f.width + h.x) * 4
    const refRgba = referencePixels.value
    return {
      isRef: true as const,
      isPlane: false as const,
      refName: referenceLabel.value,
      y,
      u,
      v,
      rgba: refRgba
        ? ([refRgba[i]!, refRgba[i + 1]!, refRgba[i + 2]!, 255] as [number, number, number, number])
        : ([0, 0, 0, 255] as [number, number, number, number]),
    }
  }
  if (view.value === 'y' || view.value === 'cb' || view.value === 'cr') {
    const planes = f.preFilter
    const value =
      view.value === 'y'
        ? planes.y[h.y * planes.yStride + h.x]!
        : view.value === 'cb'
          ? planes.u[(h.y >> 1) * planes.uvStride + (h.x >> 1)]!
          : planes.v[(h.y >> 1) * planes.uvStride + (h.x >> 1)]!
    return {
      isRef: false as const,
      isPlane: true as const,
      planeName: view.value === 'y' ? 'Y' : view.value === 'cb' ? 'Cb' : 'Cr',
      value,
      rgba: [value, value, value, 255] as [number, number, number, number],
    }
  }
  const row = scanlines.value[h.y]
  if (!row || row.stepIndex > timeline.current) return null
  const sub = Math.floor((h.y % 16) / 4) * 4 + Math.floor((h.x % 16) / 4)
  const refFrame = mb.refFrame ?? 0
  const isInter = refFrame !== 0
  const pre = f.preFilter
  const actualLuma = pre.y[h.y * pre.yStride + h.x]!
  let predLuma: number | null = null
  let modeName: string
  let explanation: string
  let chromaModeName: string
  let mv: { row: number; col: number } | null = null
  if (isInter) {
    // The inter prediction the reconstructor used: the reference's
    // motion-compensated sample. The pipeline computes the same
    // prediction planes lazily for the hover.
    const pred = currentPipelineViews.value?.predictionPlanes
    predLuma = pred ? pred.y[h.y * pred.yStride + h.x]! : null
    modeName = INTER_MODE_NAMES[mb.interMode ?? -1] ?? 'inter'
    const refName = REF_NAMES[refFrame] ?? `reference ${refFrame}`
    explanation = `motion-compensated from the ${refName} reference`
    chromaModeName = 'motion-compensated (shared chroma MV)'
    mv = mb.interMode === 9 ? (mb.mv4?.[sub] ?? mb.mv ?? null) : (mb.mv ?? null)
  } else {
    const is4x4 = mb.ymode === 4
    const lumaMode = is4x4 ? (mb.bmodes[sub] ?? 0) : mb.ymode
    if (is4x4) {
      const values = predictLuma4(f.preFilter, mbCol, mbRow, sub, lumaMode, mbCol === f.mbW - 1)
      predLuma = values[(h.y % 4) * 4 + (h.x % 4)]!
    } else {
      const values = predictSquare(f.preFilter, 0, mbCol * 16, mbRow * 16, 16, lumaMode)
      predLuma = values[(h.y % 16) * 16 + (h.x % 16)]!
    }
    modeName = is4x4 ? (BMODE_NAMES[lumaMode] ?? '?') : (YMODE_NAMES[lumaMode] ?? '?')
    explanation = is4x4 ? (BMODE_EXPLANATIONS[lumaMode] ?? '') : (SQUARE_EXPLANATIONS[lumaMode] ?? '')
    chromaModeName = UV_MODE_NAMES[mb.uvmode] ?? '?'
  }
  const i = (h.y * f.width + h.x) * 4
  const rgba: [number, number, number, number] = [f.pixels[i]!, f.pixels[i + 1]!, f.pixels[i + 2]!, 255]
  return {
    isRef: false as const,
    isPlane: false as const,
    mbRow,
    mbCol,
    sub,
    isInter,
    refName: isInter ? REF_NAMES[refFrame] : null,
    mv,
    modeName,
    explanation,
    chromaModeName,
    predLuma,
    actualLuma,
    delta: predLuma === null ? null : actualLuma - predLuma,
    rgba,
  }
})

/** Click a pixel: jump to that macroblock's mode read. */
function onPixelClick(p: { x: number; y: number }): void {
  const f = frame.value
  if (!f || refView.value) return
  const mbRow = Math.floor(p.y / 16)
  const mbCol = Math.floor(p.x / 16)
  const mb = f.mbs[mbRow * f.mbW + mbCol]
  if (mb && mb.modeStepIndex >= 0) {
    timeline.pause()
    timeline.goTo(mb.modeStepIndex)
  }
}

const kindSummary = computed(() => {
  const i = samples.value.filter((s) => s.idr).length
  const inter = samples.value.length - i
  const hidden = samples.value.filter((s) => s.vp8ShowFrame === false).length
  return `${samples.value.length} samples · ${i} keyframe${i === 1 ? '' : 's'} · ${inter} inter frame${inter === 1 ? '' : 's'}${hidden > 0 ? ` · ${hidden} reference-only` : ''} — click any frame to decode it`
})
</script>

<template>
  <div data-testid="vp8-video-panel" class="flex h-full min-h-0 flex-col gap-2 p-4">
    <!-- The frame strip: the AVC Image tab's shape — a horizontal
         scroll (never a wrap, §4.2/§4.1), the "frames" label, the
         full sky fill on the open chip, sky border for keyframes.
         AMBER vs SKY is the SIDEBAR lists' language; the strip's
         open chip is the full sky fill (concrete chips pin). -->
    <div v-if="samples.length > 1" class="flex items-center gap-2" data-testid="vp8-frame-strip">
      <span class="shrink-0 text-[10px] uppercase tracking-wider text-slate-600">frames</span>
      <div ref="stripRef" class="flex min-w-0 flex-1 gap-1 overflow-x-auto pb-0.5">
        <button
          v-for="s in samples"
          :key="s.index"
          type="button"
          class="shrink-0 whitespace-nowrap rounded-full border px-2 py-0.5 font-mono text-[11px] transition-colors"
          :class="[
            s.index === activeSampleIndex
              ? 'border-sky-400 bg-sky-600 text-white'
              : s.index === pendingSampleIndex
                ? 'border-sky-400 bg-sky-950/40 text-sky-200'
                : s.idr
                  ? 'border-sky-800 text-sky-300 hover:border-sky-600 hover:bg-sky-950/40'
                  : 'border-slate-700 text-slate-400 hover:border-slate-600 hover:bg-slate-800',
          ]"
          :data-chip="s.index"
          :data-testid="`vp8-frame-${s.index}`"
          :title="`video frame ${s.index + 1} — ${s.idr ? 'a keyframe (intra): starts a fresh decode' : 'an inter frame: decodes from the last/golden/alt-ref references'}${s.vp8ShowFrame === false ? ' · reference-only (show_frame=0, never displayed)' : ''}; click to open`"
          @click="openSample(s.index)"
        >{{ s.index + 1 }}<span class="ml-1" :class="s.idr ? 'text-sky-400' : 'text-slate-500'">{{ s.sliceKind }}</span></button>
      </div>
    </div>

    <!-- The reference-role row (the track HAS inter frames — a
         keyframe keeps the row and names why it is empty; no auto
         chip: only an explicit click moves the reference view). -->
    <div v-if="trackHasInter" class="flex flex-wrap items-center gap-1" data-testid="vp8-ref-views">
      <span class="mr-1 shrink-0 text-[10px] uppercase tracking-wider text-slate-600">reference</span>
      <button
        type="button"
        class="rounded-full border px-2 py-0.5 font-mono text-[11px] transition-colors"
        :class="refView === null ? 'border-sky-400 bg-sky-600 text-white' : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
        data-testid="vp8-ref-frame"
        title="Show the open frame itself"
        @click="fileStore.clearVp8RefView()"
      >
        frame
      </button>
      <template v-if="refChips.length > 0">
        <button
          v-for="chip in refChips"
          :key="chip.id"
          type="button"
          class="rounded-full border px-2 py-0.5 font-mono text-[11px] transition-colors"
          :class="refView === chip.id ? REF_CHIP_ACTIVE[chip.id] : REF_CHIP_IDLE[chip.id]"
          :data-testid="`vp8-ref-${chip.id}`"
          :title="`Show the ${chip.name} reference picture (the open frame's pre-frame buffer). The ▸ opens that reference sample's own decode.`"
          @click="fileStore.pinVp8Ref(chip.id)"
        >
          {{ chip.name }}{{ chip.sample !== null ? ` · sample ${chip.sample + 1}` : '' }}<span
            class="ml-1.5"
            :class="chip.sample === null ? 'opacity-30' : 'cursor-pointer text-white/70 hover:text-white'"
            :data-testid="`vp8-ref-open-${chip.id}`"
            :title="chip.sample !== null ? `Open sample ${chip.sample + 1}'s own decode` : 'the reference sample is unknown (no index was threaded)'"
            @click.stop="chip.sample !== null && openRefSample(chip.sample)"
          >▸</span>
        </button>
      </template>
      <span v-else class="text-[10px] text-slate-600" data-testid="vp8-ref-none">
        {{ frame ? 'this keyframe is intra-coded — it references nothing' : 'open a frame to pin one of its reference pictures' }}
      </span>
    </div>

    <!-- The toolbar: ONE right-aligned group (§4.2) — the
         conditional residual controls grow to the LEFT of the stable
         view chips, which never move: (slider · auto) — (error/raw
         switcher) — the view chips. The controls are the canonical
         PNG/WebP set, copy-for-copy. -->
    <div class="flex items-center gap-2">
      <div
        class="ml-auto flex items-center gap-1 transition-opacity"
        :class="refView ? 'pointer-events-none opacity-30' : ''"
        :title="refView ? 'the reference view is a finished picture — the open frame\'s pipeline stages do not apply' : undefined"
      >
        <template v-if="view === 'residual' && currentPipelineViews && !refView">
          <template v-if="residualMode === 'error'">
            <input
              v-model.number="gainSlider"
              type="range"
              min="0"
              max="100"
              class="w-20"
              data-testid="residual-gain"
              :title="`amplify the error tint (currently ×${residualGain.toFixed(1)})`"
              @input="gainIsAuto = false"
            />
            <button
              type="button"
              data-testid="residual-gain-auto"
              class="rounded border border-slate-700 px-1.5 py-0.5 text-[10px] transition-colors"
              :class="gainIsAuto ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
              title="Auto-gain: the image's 99th-percentile error maps to full intensity"
              @click="useAutoGain"
            >
              auto ×{{ residualGainAuto.toFixed(1) }}
            </button>
          </template>
          <div
            class="flex items-center overflow-hidden rounded border border-slate-700"
            data-testid="residual-mode"
          >
            <button
              type="button"
              data-testid="residual-mode-error"
              class="px-1.5 py-0.5 text-[10px] transition-colors"
              :class="residualMode === 'error' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
              title="How wrong the predictions were — the luma delta, amber +/sky −, amplified"
              @click="residualMode = 'error'"
            >
              error
            </button>
            <button
              type="button"
              data-testid="residual-mode-raw"
              class="px-1.5 py-0.5 text-[10px] transition-colors"
              :class="residualMode === 'raw' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
              title="The delta bytes as stored — the academic view (small +δ ≈ black, small −δ ≈ saturated)"
              @click="residualMode = 'raw'"
            >
              raw
            </button>
          </div>
        </template>
        <span v-if="lossyViewsLoading" class="text-[10px] text-slate-500" data-testid="vp8-views-computing">
          computing the pipeline views…
        </span>
        <button
          v-for="id in VP8_PIPELINE_VIEWS"
          :key="id"
          type="button"
          class="rounded border px-2 py-0.5 text-[11px] transition-colors"
          :class="view === id ? 'border-sky-500 bg-sky-950/40 text-sky-200' : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
          :data-testid="`vp8-view-${id}`"
          :title="VIEW_TOOLTIPS[id]"
          @click="view = id"
        >{{ VIEW_LABELS[id] }}</button>
      </div>
    </div>

    <!-- The canvas row: the canvas column + the macroblock-map
         column beside it (the WebP lossy layout). -->
    <div class="flex min-h-0 flex-1 gap-3" data-testid="vp8-canvas">
      <div class="flex min-w-0 flex-1 flex-col">
        <PixelCanvas
          :pixels="canvasPixels"
          :info="info"
          :scanlines="displayScanlines"
          :completed-count="displayCompleted"
          :byte-range="null"
          :overlay-paint="!refView && overlay === 'vectors' ? vectorPainter : null"
          hint="scroll = zoom · drag = pan · click a pixel to jump to its macroblock"
          @hover="(p) => (hovered = p)"
          @pixel-click="onPixelClick"
        />
      </div>

      <!-- The macroblock-map column: always rendered while a frame
           shows (no layout shift); deactivated (dimmed) on the
           residual view — the delta bytes have a different geometry. -->
      <div
        class="flex w-36 shrink-0 flex-col gap-2 transition-opacity"
        :class="overlayInactive ? 'pointer-events-none opacity-30' : ''"
        :title="overlayInactive ? 'the residual stream has a different geometry — no macroblock map over it' : undefined"
        data-testid="vp8-overlay-panel"
      >
        <p class="text-[10px] uppercase tracking-wider text-slate-500">macroblock map</p>
        <div class="flex flex-col gap-1">
          <button
            v-for="(label, role) in OVERLAY_LABELS"
            :key="role"
            type="button"
            class="w-full rounded border px-2 py-1 text-left text-[10px] transition-colors"
            :class="[
              overlay === role ? 'border-sky-500 bg-sky-950/40 text-sky-200' : 'border-slate-800 text-slate-400 hover:bg-slate-800',
              role === 'vectors' && !hasInter ? 'opacity-30' : '',
            ]"
            :data-testid="`vp8-overlay-${role}`"
            :disabled="role === 'vectors' && !hasInter"
            :title="
              role === 'vectors' && !hasInter
                ? 'This frame has no motion-compensated macroblocks — no vectors to draw'
                : role === 'off'
                  ? 'No overlay'
                  : `Superimpose the macroblocks' ${label} onto the image`
            "
            @click="overlay = role"
          >
            {{ label }}
          </button>
        </div>
        <!-- The vector legend slot: fixed height so the opacity
             slider never moves between overlay modes (§4.2). -->
        <div class="min-h-[4.5rem] text-[9px] text-slate-500" data-testid="vp8-vector-legend">
          <template v-if="overlay === 'vectors'">
            <p class="mb-1 uppercase tracking-wider">reference tint</p>
            <div class="flex flex-wrap gap-x-2 gap-y-1">
              <span
                v-for="entry in VECTOR_LEGEND"
                :key="entry.label"
                class="flex items-center gap-1"
              >
                <span
                  class="size-2.5 rounded-[1px] border border-black/30"
                  :style="{ backgroundColor: rgbCss(entry.color) }"
                />
                {{ entry.label }}
              </span>
            </div>
          </template>
        </div>
        <label class="flex flex-col gap-1 text-[9px] text-slate-500" title="Overlay blend strength">
          opacity {{ overlayOpacityPct }}%
          <input
            v-model.number="overlayOpacityPct"
            type="range"
            min="0"
            max="100"
            step="5"
            class="accent-sky-500"
            data-testid="vp8-overlay-opacity"
            :disabled="overlay === 'off'"
          />
        </label>
      </div>
    </div>

    <!-- The caption: always rendered (an empty span keeps the
         layout, §4.2) -->
    <p class="min-h-[16px] text-[11px] text-slate-500">
      <template v-if="frame && view === 'y'">
        frame {{ activeSampleIndex + 1 }} — the luma plane (grayscale, the real Y samples, pre-filter), {{ frame.width }}×{{ frame.height }}
      </template>
      <template v-else-if="frame && (view === 'cb' || view === 'cr')">
        frame {{ activeSampleIndex + 1 }} — the {{ view === 'cb' ? 'Cb' : 'Cr' }} plane (grayscale, the real half-resolution chroma samples, upsampled for display), pre-filter
      </template>
      <template v-else-if="refView && frame">
        {{ referenceLabel }} — a reference picture of frame {{ activeSampleIndex + 1 }},
        {{ frame.width }}×{{ frame.height }} · the open frame's pre-frame buffer
      </template>
      <template v-else-if="frame">
        frame {{ activeSampleIndex + 1 }} — a VP8 {{ frame.header.frameType === 'key' ? 'keyframe' : 'inter frame' }}, {{ frame.width }}×{{ frame.height }},
        {{ frame.mbW * frame.mbH }} macroblocks · {{ lossyViewsLoading ? 'computing the prediction view…' : VIEW_LABELS[view] }}
      </template>
      <span v-else>{{ kindSummary }} — click a frame to open its decode</span>
    </p>

    <!-- The hover toolbox -->
    <div
      v-if="hover"
      class="rounded-xl border border-slate-800 bg-slate-900/60 p-3 text-[11px] leading-relaxed text-slate-400"
      data-testid="vp8-hover"
    >
      <template v-if="hover.isRef">
        <p>
          <span class="font-bold text-sky-300">{{ hover.refName }}</span> — raw reference samples, no prediction math here.
        </p>
        <p class="mt-1 font-mono">
          Y {{ hover.y }} · U {{ hover.u }} · V {{ hover.v }}
        </p>
      </template>
      <template v-else-if="hover.isPlane">
        <p>
          <span class="font-bold text-sky-300">{{ hover.planeName }}</span>
          raw sample {{ hover.value }} (pre-filter)
          <span v-if="hover.planeName !== 'Y'" class="text-slate-500">— the real half-resolution chroma sample, upsampled for display</span>
        </p>
      </template>
      <template v-else>
      <p>
        MB ({{ hover.mbRow }},{{ hover.mbCol }})
        <span class="font-bold text-sky-300">{{ hover.modeName }}</span>
        {{ hover.explanation }}.
        <template v-if="hover.isInter && hover.mv">
          MV ({{ hover.mv.row }},{{ hover.mv.col }}) 1/8 px
          <span class="text-slate-500">= ({{ (hover.mv.col / 8).toFixed(2) }} px, {{ (hover.mv.row / 8).toFixed(2) }} px)</span>.
        </template>
        <template v-else>Chroma: {{ hover.chromaModeName }}.</template>
      </p>
      <p class="mt-1 flex items-center gap-2">
        <span class="inline-block h-3 w-3 rounded-sm border border-slate-600" :style="{ backgroundColor: `rgb(${hover.rgba[0]}, ${hover.rgba[1]}, ${hover.rgba[2]})` }"></span>
        final RGBA {{ hover.rgba.slice(0, 3).join(', ') }}
        · prediction {{ hover.predLuma ?? 'computing…' }} · actual {{ hover.actualLuma }} ·
        <span v-if="hover.delta !== null" :class="hover.delta === 0 ? 'text-slate-500' : 'text-amber-300'">delta {{ hover.delta > 0 ? '+' : '' }}{{ hover.delta }}</span>
        <span v-else class="text-slate-600">delta pending the prediction pass</span>
      </p>
      </template>
    </div>
  </div>
</template>
