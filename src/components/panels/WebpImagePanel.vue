<script setup lang="ts">
/**
 * The WebP lossless Image tab: the final image painted row by row as
 * the entropy decode completes scanlines (the inverse transforms are
 * row-local, so a finished residual row means a finished final row),
 * with the pre-transform residual view, the live decode highlight, and
 * the per-pixel prediction-math inspector.
 *
 * The view chips switch between the main image and the sub-images the
 * decoder walked on its way there (the predictor/color maps, the
 * entropy image, the palette) — "auto" follows whichever image the
 * timeline is decoding. The right-hand column overlays those maps onto
 * the final image at a chosen opacity (with per-mode legends), and the
 * bottom toolbox explains hovered pixels — the prediction math on the
 * main image, the cell's meaning (predictor mode, color multipliers,
 * code group, palette entry) on the maps. Transparency is composited
 * over the checkerboard, with a grayscale alpha-channel view for close
 * inspection.
 */

import PixelCanvas from '@/components/PixelCanvas.vue'
import AutoFollowChip from '@/components/AutoFollowChip.vue'
import { gainToSlider, lumaDelta, residualAutoGain, signedDelta, sliderToGain, tintFor } from '@/lib/residual-view'
import { argbToRgba, predictedImage } from '@/lib/webp/transforms'
import {
  computeVp8PipelineViews,
  computeVp8PlaneViews,
  VP8_PIPELINE_VIEWS,
  VP8_PIPELINE_VIEW_LABELS,
  VP8_PIPELINE_VIEW_TITLES,
  type Vp8PipelineView,
  type Vp8PipelineViews,
} from '@/lib/webp/vp8/pipeline-views'
import { BMODE_COLORS, mbColor } from '@/lib/webp/vp8/colors'
import { predictLuma4, predictSquare } from '@/lib/webp/vp8/predict-view'
import {
  BMODE_EXPLANATIONS,
  BMODE_NAMES,
  SQUARE_EXPLANATIONS,
  UV_MODE_NAMES,
  YMODE_NAMES,
} from '@/lib/webp/vp8/tables'
import { computed, ref, shallowRef, watch } from 'vue'
import type { PngImageInfo } from '@/lib/png/pixels'
import {
  PREDICTOR_COLORS,
  PREDICTOR_NAMES,
  TRANSFORM_NAMES,
  groupIndexColor,
  planeOffsetOf,
} from '@/lib/webp/constants'
import { predictWithMode } from '@/lib/webp/transforms'
import { alphaFilterPrediction } from '@/lib/webp/vp8/alpha'
import type { WebpSubImageView } from '@/lib/webp/webp-model'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => {
  const m = fileStore.model
  return m?.kind === 'webp' ? m : null
})

/** A lossy (VP8) file: no residual stream or transform sub-images —
 *  their controls stay in place but deactivate. */
const isLossy = computed(() => model.value?.lossy === true)

type ViewRole = 'main' | 'alpha' | 'canvas' | WebpSubImageView['role']
type OverlayRole = 'off' | 'predictor' | 'color' | 'entropy'
/** Which view to show; 'auto' follows the step being decoded. */
const viewMode = ref<'auto' | ViewRole>('auto')
/** Which map (if any) is superimposed on the final main image. */
const overlayRole = ref<OverlayRole>('off')
/** The overlay blend strength (quantized to 5% steps — dragging the
 *  slider must not re-blend a multi-megapixel buffer per pixel of
 *  slider movement). */
const overlayOpacityPct = ref(50)

const subImages = computed(() => model.value?.subImages ?? [])

/** The image role the current step belongs to (sub-image steps carry
 *  their role; everything else is the main image). */
function roleOfStep(): ViewRole {
  const step = timeline.currentStep
  if (!step) return 'main'
  if (
    step.type === 'webp:pixel:literal' ||
    step.type === 'webp:pixel:cache' ||
    step.type === 'webp:pixel:copy' ||
    step.type === 'webp:simple-code' ||
    step.type === 'webp:cl-length' ||
    step.type === 'webp:code-length' ||
    step.type === 'webp:code-length-repeat' ||
    step.type === 'webp:code-table' ||
    step.type === 'webp:color-cache'
  ) {
    const role = step.image
    if (role === 'alpha') {
      // The ALPH sub-image (lossy + alpha files): its steps are the
      // first act of the file — the view follows them.
      if (model.value?.alphaPlane) return 'alpha'
    } else if (role !== 'main' && subImages.value.some((v) => v.role === role)) return role
  }
  return 'main'
}

const activeRole = computed<ViewRole>(() =>
  viewMode.value === 'auto' ? roleOfStep() : viewMode.value,
)

const activeSubImage = computed(
  () => subImages.value.find((v) => v.role === activeRole.value) ?? null,
)

/** Show the pre-transform residual image instead of the final one (main). */
const showResidual = ref(false)
/** Show the PREDICTION image (what the transforms predicted, zero
 *  residuals — VP8L's analog of the lossy prediction view). */
const showPrediction = ref(false)
/** The canvas view: which compositor state the Image tab shows for
 *  an open animation frame (the shown canvas, or the post-disposal
 *  state). */
const canvasView = ref<'shown' | 'after'>('shown')
/** The frame-image view's raw/composited toggle (animated frames):
 *  raw = the decoded pixels as stored; composited = blended over the
 *  canvas backdrop exactly as the compositor does — fully transparent
 *  pixels show the previous frame's content (the closest thing to
 *  inter prediction an animated WebP has). */
const frameComposited = ref(true)
/** The frame's rect of the composited canvas — CONSTANT per frame
 *  (the reveal is the scanline machinery's job: undecoded rows show
 *  the checkerboard, exactly like the raw view), so it is cached and
 *  costs nothing per step. */
const frameCompositedCache = new WeakMap<object, Uint8Array>()
const frameCompositedPixels = computed<Uint8Array>(() => {
  const m = model.value
  const ctx = frameCtx.value
  if (!m || !ctx || !m.animated) return new Uint8Array(0)
  const cached = frameCompositedCache.get(ctx)
  if (cached) return cached
  const frame = m.animFrames![ctx.frameIndex]
  const out = new Uint8Array(frame.width * frame.height * 4)
  for (let y = 0; y < frame.height; y++) {
    const src = ((frame.y + y) * ctx.canvasWidth + frame.x) * 4
    out.set(ctx.canvasShown.subarray(src, src + frame.width * 4), y * frame.width * 4)
  }
  frameCompositedCache.set(ctx, out)
  return out
})
/** The animated file's open frame context (null for stills). */
const frameCtx = computed(() => model.value?.frameContext ?? null)
/** The open frame's container record (placement, flags, duration). */
const frameFrame = computed(() => {
  const m = model.value
  return m?.animated && m.frameContext ? (m.animFrames![m.frameContext.frameIndex] ?? null) : null
})

/** The canvas view's pixels: the compositor's state with the frame's
 *  undecoded rows still showing the PREVIOUS canvas (dimmed) — the
 *  decode paints the frame onto the canvas row by row, exactly what
 *  the step log walks. */
const canvasPixels = computed<Uint8Array>(() => {
  const m = model.value
  const ctx = frameCtx.value
  if (!m || !ctx || !m.animated) return new Uint8Array(0)
  const frame = m.animFrames![ctx.frameIndex]
  const base = canvasView.value === 'after' ? ctx.canvasAfter : ctx.canvasShown
  // The dimmed backdrop (canvasBefore × 0.3) is constant per frame —
  // cached (the GifImagePanel layer lesson: per-tick work must be
  // O(changes), not O(pixels) of re-multiplied math).
  let dimmed = canvasDimmedCache.get(ctx)
  if (!dimmed) {
    dimmed = new Uint8Array(ctx.canvasBefore.length)
    for (let i = 0; i < dimmed.length; i += 4) {
      dimmed[i] = Math.round(ctx.canvasBefore[i]! * 0.3)
      dimmed[i + 1] = Math.round(ctx.canvasBefore[i + 1]! * 0.3)
      dimmed[i + 2] = Math.round(ctx.canvasBefore[i + 2]! * 0.3)
      dimmed[i + 3] = 255
    }
    canvasDimmedCache.set(ctx, dimmed)
  }
  const out = base.slice()
  // Rows of the frame that haven't decoded yet: the dimmed backdrop
  // (pure row copies — no per-pixel math).
  const decoded = new Set<number>()
  for (const row of m.rows) {
    if (row.stepIndex > timeline.current) break
    decoded.add(row.rowIndex)
  }
  const rowBytes = frame.width * 4
  for (let fy = 0; fy < frame.height; fy++) {
    if (decoded.has(fy)) continue
    const src = (frame.y + fy) * ctx.canvasWidth * 4 + frame.x * 4
    out.set(dimmed.subarray(src, src + rowBytes), src)
  }
  return out
})
const canvasDimmedCache = new WeakMap<object, Uint8Array>()

/** The animation player state. */
const playing = ref(false)
let playTimer: ReturnType<typeof setTimeout> | null = null

function stopPlayback(): void {
  if (playTimer !== null) clearTimeout(playTimer)
  playTimer = null
  playing.value = false
}

function togglePlayback(): void {
  if (playing.value) {
    stopPlayback()
    return
  }
  const m = model.value
  if (!m?.animated || (m.animFrames?.length ?? 0) < 2) return
  playing.value = true
  const step = (): void => {
    if (!playing.value) return
    const mm = model.value
    if (!mm?.animated) return
    const current = fileStore.activeWebpFrameIndex
    const next = (current + 1) % mm.animFrames!.length
    fileStore.openWebpFrameAt(next)
    const f = mm.animFrames![next]!
    const delay = Math.max(20, f.durationMs)
    playTimer = setTimeout(step, delay)
  }
  step()
}

function selectFrame(index: number): void {
  stopPlayback()
  timeline.pause()
  fileStore.openWebpFrameAt(index)
  // Jump to the frame's own steps (after the container's).
  const m = model.value
  if (m?.frameContext) timeline.goTo(m.frameContext.stepStart)
}

/** The alpha view's own toolbar state (scoped to the alpha image —
 *  toggling it must not leak into the VP8 view). */
const alphaShowResidual = ref(false)
const alphaShowPrediction = ref(false)
/** The alpha's PREDICTION image — what the alpha stream's modes
 *  predict from its reconstructed ARGB's real neighbors (grayscale
 *  green, lazy like the lossless prediction view). */
const alphaPrediction = ref<Uint8Array | null>(null)
watch(alphaShowPrediction, (on) => {
  if (!on || alphaPrediction.value !== null) return
  const m = model.value
  if (!m || !m.lossy) return
  if (!m.alphaResidualArgb.length || !m.alphaTransforms.some((t) => t.type === 'predictor')) {
    alphaShowPrediction.value = false
    return
  }
  const pt = m.alphaTransforms.find((t) => t.type === 'predictor')
  if (!pt?.map) {
    alphaShowPrediction.value = false
    return
  }
  // The alpha stream's reconstructed ARGB — the prediction reads its
  // real neighbors (the hover's stage-1 math, full-frame).
  const predicted = predictedImage(
    m.alphaArgb,
    m.width,
    m.height,
    pt.map,
    pt.mapWidth ?? 1,
    pt.sizeBits ?? 2,
  )
  const rgba = argbToRgba(predicted, m.width, m.height)
  // Grayscale: the predicted GREEN channel (everything in the alpha
  // view is grayscale — only green carries meaning).
  const out = new Uint8Array(m.width * m.height * 4)
  for (let i = 0; i < m.width * m.height; i++) {
    out[i * 4] = out[i * 4 + 1] = out[i * 4 + 2] = rgba[i * 4 + 1]!
    out[i * 4 + 3] = 255
  }
  alphaPrediction.value = out
})
/** The alpha view's active sub-mode: image / residual / prediction. */
const alphaViewActive = computed(
  () => !!(model.value?.lossy && model.value.alphaPlane && activeRole.value === 'alpha'),
)
/** The alpha's residual stream is real (the compressed method). */
const alphaResidualAvailable = computed(
  () => (model.value?.alphaResidualArgb.length ?? 0) > 0,
)
/** The alpha's stream has a predictor transform (gates its
 *  prediction view chip). */
const alphaHasPredictorTransform = computed(() => {
  const m = model.value
  return !!(m?.lossy && m.alphaTransforms.some((t) => t.type === 'predictor'))
})

/** Whether the file has a predictor transform (gates the
 *  prediction view's chip). */
/** A palette-encoded (color-indexing) file's entropy stream carries
 *  palette INDICES, not residuals — the residual view would lie. */
const paletteEncoded = computed(() => {
  const m = model.value
  return !!m && !m.lossy && m.transforms.some((t) => t.type === 'color-indexing')
})

const hasPredictorTransform = computed(() => {
  const m = model.value
  return !!(m && !m.lossy && m.transforms.some((t) => t.type === 'predictor'))
})

/** The VP8L prediction buffer — what the modes predict from the
 *  RECONSTRUCTED image's real neighbors (the hover's per-pixel math,
 *  full-frame; prediction + residual === the image, per pixel). */
const vp8lPrediction = ref<Uint8Array | null>(null)
watch(
  showPrediction,
  (on) => {
    if (!on || vp8lPrediction.value !== null) return
    const m = model.value
    if (!m || m.lossy) return
    const pt = m.transforms.find((t) => t.type === 'predictor')
    if (!pt?.map) {
      showPrediction.value = false
      return
    }
  // The FINAL image, packed — the prediction reads the reconstructed
  // neighbors (the hover's own per-pixel math, full-frame).
  const packed = new Uint32Array(m.width * m.height)
  for (let i = 0; i < packed.length; i++) {
    packed[i] =
      (m.pixels[i * 4 + 3]! << 24) |
      (m.pixels[i * 4]! << 16) |
      (m.pixels[i * 4 + 1]! << 8) |
      m.pixels[i * 4 + 2]!
  }
  const predicted = predictedImage(
    packed,
    m.width,
    m.height,
    pt.map,
    pt.mapWidth ?? 1,
    pt.sizeBits ?? 2,
  )
    vp8lPrediction.value = argbToRgba(predicted, m.width, m.height)
    if (!vp8lPrediction.value) showPrediction.value = false
  },
)
// ---- the lossy pipeline views (the Image tab's column for VP8) ----

/** The active pipeline stage for a lossy file: the final image,
 *  the pre-filter reconstruction, the prediction, the luma residual,
 *  or a raw Y/Cb/Cr plane. */
type LossyView = Vp8PipelineView
const lossyView = ref<LossyView>('final')

/** The lazily-computed full-frame pipeline buffers — one set per
 *  decoded frame (a WeakMap keyed on the frame's VP8 model, so an
 *  animation's frames and the still image each keep their own). */
const lossyPipelineCache = new WeakMap<object, Vp8PipelineViews>()
const lossyPipelineVersion = ref(0)
const lossyPipelineLoading = shallowRef<object | null>(null)
const lossyViewsLoading = computed(() => lossyPipelineLoading.value === model.value?.vp8)
const currentLossyViews = computed<Vp8PipelineViews | null>(() => {
  void lossyPipelineVersion.value
  const v = model.value?.vp8
  return v ? (lossyPipelineCache.get(v) ?? null) : null
})

watch(
  [model, lossyView],
  ([m, view]) => {
    // Only the reconstruction-stage views need the pipeline pass;
    // Y/Cb/Cr are direct samples.
    const needsPipeline = view === 'prefilter' || view === 'prediction' || view === 'residual'
    const v = m?.vp8
    if (!needsPipeline || !m || !v) return
    if (lossyPipelineCache.has(v) || lossyPipelineLoading.value === v) return
    lossyPipelineLoading.value = v
    // Compute in a microtask so the "computing…" hint can paint.
    setTimeout(() => {
      try {
        const views = computeVp8PipelineViews(v.preFilter, v.mbs, v.mbW, m.width, m.height)
        lossyPipelineCache.set(v, views)
        lossyPipelineVersion.value++
      } finally {
        const loading = lossyPipelineLoading.value as object | null
        if (loading === v) lossyPipelineLoading.value = null
      }
    }, 0)
  },
  { immediate: true },
)

/** The lossy overlay coloring (the macroblock map over the image). */
type LossyOverlay = 'off' | 'ymode' | 'uvmode' | 'segment' | 'skip'
const lossyOverlay = ref<LossyOverlay>('off')

const LOSSY_OVERLAY_LABELS: Record<LossyOverlay, string> = {
  off: 'off',
  ymode: 'luma modes',
  uvmode: 'chroma modes',
  segment: 'segments',
  skip: 'skip bit',
}

const LOSSY_VIEW_LABELS = VP8_PIPELINE_VIEW_LABELS
const LOSSY_VIEW_TITLES = VP8_PIPELINE_VIEW_TITLES

/** The raw Y/Cb/Cr plane views (pre-filter), cached on the planes. */
const lossyPlaneViews = computed(() => {
  const m = model.value
  if (!m?.vp8) return null
  return computeVp8PlaneViews(m.vp8.preFilter, m.width, m.height)
})
/** A role chip's classes: the full fill when manually selected, the
 *  role-colored OUTLINE when auto follows it (what auto picked, no
 *  fill), idle otherwise. */
function roleChipClass(role: ViewRole): string {
  if (activeRole.value === role) {
    return viewMode.value !== 'auto' ? roleCss(role) : roleOutlineCss(role)
  }
  return 'border-slate-700 text-slate-400 hover:bg-slate-800'
}

/** The ALPH header's spatial filters (the unfilter each stored byte is
 *  a residual of). */
const ALPHA_FILTER_NAMES: readonly string[] = ['none', 'horizontal', 'vertical', 'gradient']
/** Render the alpha channel as grayscale instead of RGB (main). */
const showAlpha = ref(false)
/** The lossy overlay column deactivates (never disappears — no layout
 *  shift) where the overlay doesn't apply. In the alpha VIEW the
 *  whole column is absent (a different image is showing). */
const lossyOverlayInactive = computed(
  () => activeRole.value !== 'main' || lossyView.value === 'residual',
)
/** The overlay column's deactivation flag (same rule for the
 *  lossless main view and the alpha view). */
const overlayInactive = computed(() =>
  alphaViewActive.value
    ? alphaShowResidual.value || alphaShowPrediction.value
    : showResidual.value || showAlpha.value,
)
/** The residual display: the raw encoded bytes (academic — what is
 *  actually in the stream) or the error tint (how wrong the
 *  prediction was, amber/sky at a gain). */
const residualMode = ref<'error' | 'raw'>('error')
/** The error view's gain: auto (p99 normalization) or manual slider. */
const gainIsAuto = ref(true)
const gainSlider = ref(50)

/** The auto-gain for whatever delta the residual view currently
 *  shows (the luma, or the alpha channel in the alpha view). */
const residualGainAuto = computed(() => {
  const m = model.value
  if (!m) return 1
  // The alpha view's residual: the GREEN deltas — the corrections
  // the entropy coder added to the predicted alpha.
  if (m.lossy && alphaViewActive.value && alphaShowResidual.value && alphaResidualAvailable.value) {
    const argb = m.alphaResidualArgb
    return residualAutoGain(argb.length, (i) => signedDelta((argb[i]! >>> 8) & 0xff))
  }
  // A lossy file's residual is the pipeline view's luma delta.
  const res = m.lossy ? (currentLossyViews.value?.residualRgba ?? m.residual) : m.residual
  return residualAutoGain(res.length / 4, (i) =>
    showAlpha.value
      ? signedDelta(res[i * 4 + 3]!)
      : lumaDelta(res[i * 4]!, res[i * 4 + 1]!, res[i * 4 + 2]!),
  )
})

// The thumb always shows the truth: while auto is active (including
// on first opening a residual view — it used to sit at its default
// middle position, lying), park it at the auto gain's position.
watch(
  residualGainAuto,
  (auto) => {
    if (gainIsAuto.value) gainSlider.value = gainToSlider(auto)
  },
  { immediate: true },
)

/** The effective gain; clicking auto also parks the slider thumb at
 *  the auto position, so the control always shows the truth. */
const residualGain = computed(() =>
  gainIsAuto.value ? residualGainAuto.value : sliderToGain(gainSlider.value),
)

function useAutoGain(): void {
  gainIsAuto.value = true
  gainSlider.value = gainToSlider(residualGainAuto.value)
}

/** The overlay is a final-main-view feature (the residual stream has a
 *  different, palette-packed geometry; the alpha view replaces RGB). */
const overlayable = computed(() => {
  // The lossless main image (not its residual/alpha views)...
  if (!model.value?.lossy) {
    return activeRole.value === 'main' && !showResidual.value && !showAlpha.value
  }
  // ...or the alpha IMAGE view (not its residual/prediction views —
  // the alpha's maps overlay its own grayscale).
  return alphaViewActive.value && !alphaShowResidual.value && !alphaShowPrediction.value
})

const overlayView = computed<WebpSubImageView | null>(() =>
  overlayRole.value !== 'off' && overlayable.value
    ? (subImages.value.find((v) => v.role === overlayRole.value) ?? null)
    : null,
)

const overlayOpacity = computed(() => Math.round(overlayOpacityPct.value / 5) * 5 / 100)

// --- per-view pixels / geometry ---

const info = computed<PngImageInfo>(() => ({
  width:
    activeSubImage.value?.width ??
    (alphaViewActive.value
      ? (alphaShowResidual.value ? (model.value?.alphaResidualWidth ?? 0) : (model.value?.width ?? 0))
      : showResidual.value && !showPrediction.value
        ? (model.value?.residualWidth ?? 0)
        : (model.value?.width ?? 0)),
  height: activeSubImage.value?.height ?? (model.value?.height ?? 0),
  bitDepth: 8,
  colorType: 6,
  interlaced: false,
}))

/** The color a map cell renders as (shared by the sub-image views and
 *  the main-image overlay): predictor → mode palette, entropy → group
 *  index, everything else → the cell's own ARGB. */
function roleColor(role: WebpSubImageView['role'], px: number): readonly [number, number, number] {
  if (role === 'predictor') {
    return PREDICTOR_COLORS[(px >>> 8) & 0xff] ?? [100, 116, 139]
  }
  if (role === 'entropy') {
    return groupIndexColor((px >>> 8) & 0xffff)
  }
  return [(px >>> 16) & 0xff, (px >>> 8) & 0xff, px & 0xff]
}

/** The main image's display bytes: final or residual, alpha or RGB,
 *  with the map overlay blended in when one is active. For a lossy
 *  file the PIPELINE view picks the base (final / prediction / the
 *  residual's tint / the pre-filter reconstruction) and the macroblock map can
 *  overlay the non-residual views. */
/** Blend a map view's cell colors over a base image (shared by the
 *  lossless main view and the alpha view — the block sizes account
 *  for palette-packing: packed maps cover 2^widthBits final columns
 *  per cell). */
function blendMapOverlay(
  base: Uint8Array,
  view: WebpSubImageView,
  width: number,
  height: number,
): Uint8Array {
  const t = overlayOpacity.value
  const out = new Uint8Array(base.length)
  for (let y = 0; y < height; y++) {
    const mapRow = Math.min((y / view.blockH) | 0, view.height - 1)
    const rowBase = mapRow * view.width
    for (let x = 0; x < width; x++) {
      const mapX = Math.min((x / view.blockW) | 0, view.width - 1)
      const rgb = roleColor(view.role, view.argb[rowBase + mapX]!)
      const o = (y * width + x) * 4
      out[o] = base[o]! * (1 - t) + rgb[0] * t
      out[o + 1] = base[o + 1]! * (1 - t) + rgb[1] * t
      out[o + 2] = base[o + 2]! * (1 - t) + rgb[2] * t
      out[o + 3] = base[o + 3]!
    }
  }
  return out
}

/** The last buffer actually shown for the current lossy frame —
 *  switching sub-images keeps it on screen until the requested one
 *  is ready (no final-image flash). Keyed by the frame's VP8 model. */
let lastLossyPixels: Uint8Array | null = null
let lastLossyKey: object | null = null
function holdLossy(key: object, pixels: Uint8Array): Uint8Array {
  lastLossyKey = key
  lastLossyPixels = pixels
  return pixels
}

const mainPixels = computed<Uint8Array>(() => {
  const m = model.value
  if (!m) return new Uint8Array(0)
  // The animation canvas: the compositor's state (the shown canvas,
  // or the post-disposal state).
  if (m.animated && activeRole.value === 'canvas') return canvasPixels.value
  // The frame image, composited over the canvas backdrop (raw pixels
  // are the default — the decode views below all read them).
  if (
    m.animated &&
    frameComposited.value &&
    activeRole.value === 'main' &&
    !showResidual.value &&
    !showPrediction.value
  ) {
    return frameCompositedPixels.value
  }
  // The lossy pipeline views.
  if (m.lossy) {
    const v = m.vp8!
    const views = currentLossyViews.value
    if (alphaViewActive.value) {
      // The residual view: the alpha stream's PRE-transform
      // residuals — what the entropy coder produced.
      if (alphaShowResidual.value && alphaResidualAvailable.value) {
        const argb = m.alphaResidualArgb
        const resW = m.alphaResidualWidth
        // The raw mode: the actual coded ARGB bytes (academic —
        // what sits in the stream; alpha forced opaque so the
        // canvas doesn't blank).
        if (residualMode.value === 'raw') {
          const out = argbToRgba(argb, resW, m.height)
          for (let i = 3; i < out.length; i += 4) out[i] = 255
          return out
        }
        // The error view: the GREEN residual as the diverging tint —
        // the exact correction added to the predicted alpha.
        const out = new Uint8Array(argb.length * 4)
        const gain = residualGain.value
        for (let i = 0; i < argb.length; i++) {
          const [r, g, b] = tintFor(signedDelta((argb[i]! >>> 8) & 0xff), gain)
          out[i * 4] = r
          out[i * 4 + 1] = g
          out[i * 4 + 2] = b
          out[i * 4 + 3] = 255
        }
        return out
      }
      // The prediction view: the alpha's VP8L prediction (from the
      // reconstructed ARGB's real neighbors) — grayscale green.
      if (alphaShowPrediction.value && alphaPrediction.value) return alphaPrediction.value
      // The alpha image itself: the ALPH plane as grayscale. The
      // reveal is per-row (the alpha sub-decode's own rows, gated in
      // `scanlines` below) — the plane decodes before the VP8 image
      // in file order.
      const out = new Uint8Array(m.width * m.height * 4)
      const plane = m.alphaPlane!
      for (let i = 0; i < plane.length; i++) {
        out[i * 4] = out[i * 4 + 1] = out[i * 4 + 2] = plane[i]!
        out[i * 4 + 3] = 255
      }
      // The VP8L overlays: the alpha's own maps over the image,
      // exactly like the lossless main view.
      const view = overlayView.value
      if (!view) return out
      return blendMapOverlay(out, view, m.width, m.height)
    }
    if (lossyView.value === 'y' || lossyView.value === 'cb' || lossyView.value === 'cr') {
      // Direct samples — no async pipeline pass, never a short buffer.
      return holdLossy(v, lossyPlaneViews.value?.[lossyView.value] ?? m.pixels)
    }
    if (lossyView.value === 'residual') {
      const base = views?.residualRgba
      if (!base) {
        // The requested view is still computing: keep the CURRENT
        // sub-image on screen (never flash the final one).
        return lastLossyKey === v && lastLossyPixels ? lastLossyPixels : m.pixels
      }
      // The raw mode: the delta bytes as-is (academic view — what is
      // actually stored; alpha forced opaque like VP8L's raw mode).
      if (residualMode.value === 'raw') {
        const out = new Uint8Array(base.length)
        out.set(base)
        for (let i = 3; i < out.length; i += 4) out[i] = 255
        return holdLossy(v, out)
      }
      // The error tint over the luma delta bytes.
      const out = new Uint8Array(base.length)
      const gain = residualGain.value
      for (let i = 0; i < out.length; i += 4) {
        const [r, g, b] = tintFor(lumaDelta(base[i]!, base[i + 1]!, base[i + 2]!), gain)
        out[i] = r
        out[i + 1] = g
        out[i + 2] = b
        out[i + 3] = 255
      }
      return holdLossy(v, out)
    }
    const wantsPipeline = lossyView.value === 'prediction' || lossyView.value === 'prefilter'
    if (wantsPipeline && !views) {
      return lastLossyKey === v && lastLossyPixels ? lastLossyPixels : m.pixels
    }
    const base =
      lossyView.value === 'prediction'
        ? views!.predictionRgba
        : lossyView.value === 'prefilter'
          ? views!.idctRgba
          : m.pixels
    if (lossyOverlay.value === 'off') return holdLossy(v, base)
    // Blend the macroblock map over the image — at the same
    // resolution the Macroblocks tab shows: B_PRED macroblocks
    // color each 4×4 sub-block by its own mode (the map IS sub-block
    // resolved there), everything else per macroblock.
    const t = overlayOpacity.value
    const out = new Uint8Array(base.length)
    out.set(base)
    const blend = (color: readonly [number, number, number], x0: number, y0: number, w: number, h: number): void => {
      for (let y = y0; y < Math.min(y0 + h, m.height); y++) {
        for (let x = x0; x < Math.min(x0 + w, m.width); x++) {
          const o = (y * m.width + x) * 4
          out[o] = base[o]! * (1 - t) + color[0] * t
          out[o + 1] = base[o + 1]! * (1 - t) + color[1] * t
          out[o + 2] = base[o + 2]! * (1 - t) + color[2] * t
        }
      }
    }
    for (const mb of v.mbs) {
      const x0 = mb.mbCol * 16
      const y0 = mb.mbRow * 16
      if (lossyOverlay.value === 'ymode' && mb.ymode === 4) {
        for (let n = 0; n < 16; n++) {
          blend(
            BMODE_COLORS[mb.bmodes[n] ?? 0] ?? [71, 85, 105],
            x0 + (n % 4) * 4,
            y0 + Math.floor(n / 4) * 4,
            4,
            4,
          )
        }
      } else {
        blend(mbColor(mb, lossyOverlay.value), x0, y0, 16, 16)
      }
    }
    return holdLossy(v, out)
  }
  const base = showPrediction.value && vp8lPrediction.value
    ? vp8lPrediction.value
    : showResidual.value
      ? m.residual
      : m.pixels
  if (!showAlpha.value) {
    if (showResidual.value) {
      // The raw mode shows the ACTUAL encoded bytes — academic view
      // of the stream; alpha is forced opaque on purpose (the
      // predictor nails alpha on opaque images, so the alpha
      // residual is 0 and as display alpha would blank the canvas).
      if (residualMode.value === 'raw') {
        const out = new Uint8Array(base.length)
        out.set(base)
        for (let i = 3; i < out.length; i += 4) out[i] = 255
        return out
      }
      // The error view: the luma delta as a diverging amber/sky
      // tint at the gain — signed deltas rendered as raw RGB are
      // invisible salt-and-pepper (small +δ ≈ black, small −δ ≈
      // saturated).
      const out = new Uint8Array(base.length)
      const gain = residualGain.value
      for (let i = 0; i < out.length; i += 4) {
        const [r, g, b] = tintFor(lumaDelta(base[i]!, base[i + 1]!, base[i + 2]!), gain)
        out[i] = r
        out[i + 1] = g
        out[i + 2] = b
        out[i + 3] = 255
      }
      return out
    }
    const view = overlayView.value
    if (!view) return base
    return blendMapOverlay(base, view, m.width, m.height)
  }
  const out = new Uint8Array(base.length)
  if (showResidual.value && residualMode.value === 'error') {
    // The residual's alpha DELTA as the diverging tint (the raw gray
    // alpha bytes are the raw mode's business).
    const gain = residualGain.value
    for (let i = 0; i < base.length; i += 4) {
      const [r, g, b] = tintFor(signedDelta(base[i + 3]!), gain)
      out[i] = r
      out[i + 1] = g
      out[i + 2] = b
      out[i + 3] = 255
    }
    return out
  }
  for (let i = 0; i < base.length; i += 4) {
    out[i] = out[i + 1] = out[i + 2] = base[i + 3]!
    out[i + 3] = 255
  }
  return out
})

/** A sub-image's display bytes, colored by its role's semantics. */
const subPixels = computed<Uint8Array>(() => {
  const view = activeSubImage.value
  if (!view) return new Uint8Array(0)
  const out = new Uint8Array(view.argb.length * 4)
  for (let i = 0; i < view.argb.length; i++) {
    const rgb = roleColor(view.role, view.argb[i]!)
    out[i * 4] = rgb[0]
    out[i * 4 + 1] = rgb[1]
    out[i * 4 + 2] = rgb[2]
    out[i * 4 + 3] = 255
  }
  return out
})

const pixels = computed<Uint8Array>(() =>
  activeSubImage.value ? subPixels.value : mainPixels.value,
)

/**
 * Scanline-likes for PixelCanvas: the row's residual byte range, with a
 * VIRTUAL filter byte in front (filteredStart − 1) so the shared canvas
 * math — which reserves byte 0 of each row — maps pixel i to exactly the
 * 4 bytes [i·4, i·4+4). Sub-image rows have no output bytes; their
 * ranges are synthesized (only the completion step matters).
 */
const scanlines = computed(() => {
  const view = activeSubImage.value
  if (view) {
    return view.rows.map((r) => ({
      pass: 0,
      rowIndex: r.rowIndex,
      filteredStart: r.rowIndex * view.width * 4 - 1,
      filteredEnd: (r.rowIndex + 1) * view.width * 4,
      stepIndex: r.stepIndex,
      filterType: 0,
    }))
  }
  // The canvas view: nothing to gate (the decode-progress dimming is
  // baked into canvasPixels) — a full-canvas reveal.
  const cm = model.value
  if (cm?.animated && activeRole.value === 'canvas') {
    return Array.from({ length: cm.height }, (_, r) => ({
      pass: 0,
      rowIndex: r,
      filteredStart: r * cm.width * 4 - 1,
      filteredEnd: (r + 1) * cm.width * 4,
      stepIndex: 0,
      filterType: 0,
    }))
  }
  // The lossy alpha view: the ALPH sub-decode's rows (residual-space
  // rows map 1:1 to display rows — color-indexing packs columns,
  // never rows). The RESIDUAL view displays at the stream's packed
  // width; the image/prediction views at the full width.
  const m = model.value
  if (m?.lossy && m.alphaPlane && alphaViewActive.value) {
    const w = alphaShowResidual.value ? m.alphaResidualWidth : m.width
    return m.alphaRows.map((r) => ({
      pass: 0,
      rowIndex: r.rowIndex,
      filteredStart: r.rowIndex * w * 4 - 1,
      filteredEnd: (r.rowIndex + 1) * w * 4,
      stepIndex: r.stepIndex,
      filterType: 0,
    }))
  }
  return (model.value?.rows ?? []).map((r) => ({
    pass: 0,
    rowIndex: r.rowIndex,
    filteredStart: r.residualStart - 1,
    filteredEnd: r.residualEnd,
    stepIndex: r.stepIndex,
    filterType: 0,
  }))
})

const completedCount = computed(() => {
  const current = timeline.current
  if (model.value?.animated && activeRole.value === 'canvas') {
    return model.value.height // full reveal — the dimming is internal
  }
  const alphaView = alphaViewActive.value
  const rows = alphaView
    ? (model.value?.alphaRows ?? [])
    : (activeSubImage.value?.rows ?? model.value?.rows ?? [])
  let count = 0
  for (const row of rows) {
    if (row.stepIndex <= current) count++
    else break
  }
  return count
})

const byteRange = computed<readonly [number, number] | null>(() => {
  const current = timeline.currentStep
  if (!current) return null
  if (
    current.type !== 'webp:pixel:literal' &&
    current.type !== 'webp:pixel:cache' &&
    current.type !== 'webp:pixel:copy'
  ) {
    return null
  }
  const view = activeSubImage.value
  if (view) {
    // Sub-image steps write no output bytes; synthesize their stream
    // position from the pixel coordinates — the scanline math maps the
    // byte range [pos·4, (pos+len)·4) to exactly those pixels.
    if (current.image !== view.role) return null
    const pos = current.y * view.width + current.x
    const len = current.type === 'webp:pixel:copy' ? current.length : 1
    return [pos * 4, (pos + len) * 4]
  }
  if (current.image === 'alpha') {
    // The alpha sub-image's steps: synthesize the range in the alpha
    // view's display space (like the sub-image branch) — the residual
    // view displays at the stream's packed width, the image views at
    // the full width (exact when the stream isn't column-packed).
    const m = model.value
    if (!m?.alphaPlane || !alphaViewActive.value) return null
    const w = alphaShowResidual.value ? m.alphaResidualWidth : m.width
    if (!alphaShowResidual.value && m.alphaResidualWidth !== m.width) return null
    const pos = current.y * w + current.x
    const len = current.type === 'webp:pixel:copy' ? current.length : 1
    return [pos * 4, (pos + len) * 4]
  }
  if (current.image !== 'main') return null
  if (current.outputStart === undefined) return null
  return current.type === 'webp:pixel:copy'
    ? [current.outputStart, current.outputStart + 4 * current.length]
    : [current.outputStart, current.outputStart + 4]
})

/** The live decode readout: which pixels the current step is writing. */
const cursorInfo = computed(() => {
  const m = model.value
  const current = timeline.currentStep
  if (!m || !current) return null
  if (current.type === 'webp:pixel:literal') {
    return {
      text: `writing pixel (${current.x}, ${current.y})${current.image === 'main' ? '' : ` of the ${current.image} image`} — a literal: green, red, blue, alpha codes`,
    }
  }
  if (current.type === 'webp:pixel:cache') {
    return { text: `writing pixel (${current.x}, ${current.y}) — a color-cache hit (slot ${current.cacheIndex})` }
  }
  if (current.type === 'webp:pixel:copy') {
    const offset = planeOffsetOf(current.distCode)
    const from = offset
      ? `(${current.x - offset[0]}, ${current.y - offset[1]}) via 2D distance code ${current.distCode}`
      : `${current.distance} pixels back`
    return {
      text: `copying ${current.length} pixels → (${current.x}, ${current.y})…(${current.x + current.length - 1}, ${current.y}) from ${from}`,
    }
  }
  return null
})

// --- overlay legends ---
const OVERLAY_LABELS: Record<OverlayRole, string> = {
  off: 'off',
  predictor: 'predictor map',
  color: 'color map',
  entropy: 'entropy image',
}

const overlayLegend = computed(() => {
  if (!overlayView.value) return null
  const view = overlayView.value
  if (view.role === 'predictor') {
    // The modes actually present in the map.
    const present = new Set<number>()
    for (const px of view.argb) present.add((px >>> 8) & 0xff)
    return {
      kind: 'predictor' as const,
      entries: [...present].sort((a, b) => a - b).map((mode) => ({
        mode,
        name: PREDICTOR_NAMES[mode] ?? `mode ${mode}`,
        color: PREDICTOR_COLORS[mode] ?? [100, 116, 139],
      })),
    }
  }
  if (view.role === 'entropy') {
    const present = new Set<number>()
    for (const px of view.argb) present.add((px >>> 8) & 0xffff)
    return {
      kind: 'entropy' as const,
      entries: [...present].sort((a, b) => a - b).map((group) => ({
        group,
        color: groupIndexColor(group),
      })),
    }
  }
  return null
})

// --- hover inspector ---
const hovered = ref<{ x: number; y: number } | null>(null)

function onHover(pixel: { x: number; y: number } | null): void {
  hovered.value = pixel
}

function onPixelClick(pixel: { x: number; y: number }): void {
  const m = model.value
  if (!m) return
  const view = activeSubImage.value
  if (view) {
    const row = view.rows[pixel.y]
    if (row) {
      timeline.pause()
      timeline.goTo(row.stepIndex)
    }
    return
  }
  // The alpha view: jump to the ALPHA's own row (the VP8 image's
  // rows reconstruct display row y too — clicking would otherwise
  // teleport into the VP8 section).
  if (alphaViewActive.value) {
    const row = m.alphaRows[pixel.y]
    if (row) {
      timeline.pause()
      timeline.goTo(row.stepIndex)
    }
    return
  }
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

/** The main-image region a map cell covers (for hover explanations). */
function cellRegion(view: WebpSubImageView, cx: number, cy: number): string {
  const m = model.value!
  const x0 = cx * view.blockW
  const x1 = Math.min((cx + 1) * view.blockW, m.width) - 1
  const y0 = cy * view.blockH
  const y1 = Math.min((cy + 1) * view.blockH, m.height) - 1
  return `main-image pixels x ${x0}–${x1}, rows ${y0}–${y1}`
}

function toSigned(v: number): number {
  return v >= 128 ? v - 256 : v
}

const hoverSub = computed(() => {
  const m = model.value
  const h = hovered.value
  if (!m || !h) return null
  // Sub-image views: explain the hovered CELL's meaning.
  const view = activeSubImage.value
  if (!view) return null
  if (h.x >= view.width || h.y >= view.height) return null
  const row = view.rows[h.y]
  if (!row || row.stepIndex > timeline.current) return null
  const px = view.argb[h.y * view.width + h.x]!
  if (view.role === 'predictor') {
    const mode = (px >>> 8) & 0xff
    return {
      swatch: roleColor('predictor', px) as [number, number, number],
      title: `predictor map cell (${h.x}, ${h.y})`,
      lines: [
        `prediction mode ${mode}: ${PREDICTOR_NAMES[mode] ?? '?'}`,
        cellRegion(view, h.x, h.y),
      ],
    }
  }
  if (view.role === 'color') {
    const g2r = toSigned(px & 0xff)
    const g2b = toSigned((px >>> 8) & 0xff)
    const r2b = toSigned((px >>> 16) & 0xff)
    return {
      swatch: roleColor('color', px) as [number, number, number],
      title: `color map cell (${h.x}, ${h.y})`,
      lines: [
        `green_to_red ${g2r} · green_to_blue ${g2b} · red_to_blue ${r2b} (3.5 fixed-point)`,
        `red += (g2r × green) >> 5 · blue += (g2b × green + r2b × red) >> 5 — over ${cellRegion(view, h.x, h.y)}`,
      ],
    }
  }
  if (view.role === 'entropy') {
    const group = (px >>> 8) & 0xffff
    return {
      swatch: roleColor('entropy', px) as [number, number, number],
      title: `entropy image cell (${h.x}, ${h.y})`,
      lines: [
        `meta prefix code group #${group} — those pixels decode through this group's five codes`,
        cellRegion(view, h.x, h.y),
      ],
    }
  }
  // palette
  return {
    swatch: [(px >>> 16) & 0xff, (px >>> 8) & 0xff, px & 0xff] as [number, number, number],
    title: `palette index ${h.x}`,
    lines: [`#${px.toString(16).padStart(8, '0')} — alpha ${(px >>> 24) & 0xff}`],
  }
})

/** The lossy hover: which macroblock/sub-block the pixel belongs to,
 *  its prediction mode WITH an explanation, and the prediction math
 *  (the predicted luma computed on demand from the pre-filter
 *  planes — a single block, so no dependency on the lazy full-frame
 *  views), the actual, and the residual delta. */
const lossyHover = computed<
  | {
      plane: false
      mbRow: number
      mbCol: number
      sub: number
      segmentId: number
      modeName: string
      explanation: string
      chromaModeName: string
      predLuma: number
      actualLuma: number
      delta: number
      rgba: [number, number, number, number] | null
      left: number | null
      top: number | null
      topLeft: number | null
    }
  | {
      plane: true
      planeName: 'Y' | 'Cb' | 'Cr'
      value: number
      rgba: [number, number, number, number]
    }
  | null
>(() => {
  const m = model.value
  const h = hovered.value
  if (!m || !m.lossy || !h) return null
  if (activeSubImage.value || activeRole.value === 'alpha' || activeRole.value === 'canvas') return null
  if (h.x >= m.width || h.y >= m.height) return null
  const v = m.vp8!
  if (lossyView.value === 'y' || lossyView.value === 'cb' || lossyView.value === 'cr') {
    const pre = v.preFilter
    const value =
      lossyView.value === 'y'
        ? pre.y[h.y * pre.yStride + h.x]!
        : lossyView.value === 'cb'
          ? pre.u[(h.y >> 1) * pre.uvStride + (h.x >> 1)]!
          : pre.v[(h.y >> 1) * pre.uvStride + (h.x >> 1)]!
    return {
      plane: true as const,
      planeName: lossyView.value === 'y' ? 'Y' : lossyView.value === 'cb' ? 'Cb' : 'Cr',
      value,
      rgba: [value, value, value, 255] as [number, number, number, number],
    }
  }
  const mbRow = Math.floor(h.y / 16)
  const mbCol = Math.floor(h.x / 16)
  const mb = v.mbs[mbRow * v.mbW + mbCol]
  if (!mb) return null
  // Only pixels whose row has reconstructed — the prediction reads
  // the row above's ACTUAL pixels, which don't exist yet earlier.
  const row = m.rows[h.y]
  if (!row || row.stepIndex > timeline.current) return null
  const sub = Math.floor((h.y % 16) / 4) * 4 + Math.floor((h.x % 16) / 4)
  const is4x4 = mb.ymode === 4
  const lumaMode = is4x4 ? (mb.bmodes[sub] ?? 0) : mb.ymode
  // The prediction at this pixel, on demand (the oracle-backed
  // functions reading the pre-filter planes).
  let predLuma: number
  if (is4x4) {
    const values = predictLuma4(v.preFilter, mbCol, mbRow, sub, lumaMode, mbCol === v.mbW - 1)
    predLuma = values[(h.y % 4) * 4 + (h.x % 4)]!
  } else {
    const values = predictSquare(v.preFilter, 0, mbCol * 16, mbRow * 16, 16, lumaMode)
    predLuma = values[(h.y % 16) * 16 + (h.x % 16)]!
  }
  const pre = v.preFilter
  const actualLuma = pre.y[h.y * pre.yStride + h.x]!
  const at = (x: number, y: number): number | null =>
    x >= 0 && y >= 0 && x < pre.yStride ? (pre.y[y * pre.yStride + x] ?? null) : null
  return {
    plane: false as const,
    mbRow,
    mbCol,
    sub,
    segmentId: mb.segmentId,
    modeName: is4x4 ? (BMODE_NAMES[lumaMode] ?? '?') : (YMODE_NAMES[lumaMode] ?? '?'),
    explanation: is4x4
      ? (BMODE_EXPLANATIONS[lumaMode] ?? '')
      : (SQUARE_EXPLANATIONS[lumaMode] ?? ''),
    chromaModeName: UV_MODE_NAMES[mb.uvmode] ?? '?',
    predLuma,
    actualLuma,
    delta: actualLuma - predLuma,
    rgba: rgbaAt(h.x, h.y),
    left: h.x > 0 ? at(h.x - 1, h.y) : null,
    top: h.y > 0 ? at(h.x, h.y - 1) : null,
    topLeft: h.x > 0 && h.y > 0 ? at(h.x - 1, h.y - 1) : null,
  }
})

/** The alpha-image hover (the ALPH view): the alpha byte's
 *  two-stage story. Stage 1 — the VP8L predictor transform: the mode,
 *  the predicted GREEN from the reconstructed neighbors, and the coded
 *  green residual (what the entropy coder actually produced). Stage 2
 *  — the ALPH spatial filter: the predicted byte from the unfiltered
 *  neighbors, and the stored byte. predicted + residual chains through
 *  both stages to the final alpha byte. */
const hoverAlpha = computed<
  | {
      rowIndex: number
      /** The final, unfiltered alpha byte. */
      alpha: number
      /** The byte the spatial filter unfilters (green of the
       *  reconstructed ARGB, or the raw file byte). */
      stored: number
      /** Stage 1: the VP8L predictor math (null without a predictor
       *  transform, or at the image's top-left corner). */
      vp8l: {
        mode: number
        predGreen: number
        residual: number
      } | null
      /** Stage 2: the spatial filter's prediction. Null for 'none'. */
      filter: number
      filterPred: number | null
    }
  | null
>(() => {
  const m = model.value
  const h = hovered.value
  if (!m || !m.lossy || !h || activeRole.value !== 'alpha') return null
  if (!m.alphaPlane || h.x >= m.width || h.y >= m.height) return null
  const i = h.y * m.width + h.x
  // The pixel's row must have decoded — the filter stage reads the
  // row above's unfiltered bytes, the predictor stage its argb.
  const row = m.alphaRows.find((r) => r.rowIndex === h.y)
  if (!row || row.stepIndex > timeline.current) return null
  const alpha = m.alphaPlane[i]!
  const stored = m.alphaStored[i] ?? alpha

  // Stage 1 — the VP8L predictor transform (the alpha sub-image's own).
  let vp8l: { mode: number; predGreen: number; residual: number } | null = null
  const pt = m.alphaTransforms.find((t) => t.type === 'predictor')
  if (pt?.map && m.alphaArgb.length === m.width * m.height && (h.x > 0 || h.y > 0)) {
    const mapW = pt.mapWidth ?? 1
    const block = ((h.y >> (pt.sizeBits ?? 2)) * mapW + (h.x >> (pt.sizeBits ?? 2))) | 0
    const mode = (pt.map[block]! >> 8) & 0xff
    const argbAt = (x: number, y: number): number => m.alphaArgb[y * m.width + x]!
    // The same edge rules as the main image's hover (TR wraps to the
    // row start at the right edge).
    const left = h.x > 0 ? argbAt(h.x - 1, h.y) : null
    const up = h.y > 0 ? argbAt(h.x, h.y - 1) : null
    const upRight =
      h.y > 0 && h.x < m.width - 1
        ? argbAt(h.x + 1, h.y - 1)
        : h.y > 0 && h.x === m.width - 1
          ? argbAt(0, h.y)
          : null
    const upLeft = h.x > 0 && h.y > 0 ? argbAt(h.x - 1, h.y - 1) : null
    if (left !== null && up !== null && upRight !== null && upLeft !== null) {
      const pred = predictWithMode(mode, left, up, upRight, upLeft)
      const predGreen = (pred >>> 8) & 0xff
      const storedGreen = (m.alphaArgb[i]! >>> 8) & 0xff
      vp8l = {
        mode,
        predGreen,
        residual: (storedGreen - predGreen + 256) % 256,
      }
    }
  }

  // Stage 2 — the ALPH spatial filter: the prediction the unfilter
  // adds the stored byte to (the shared, unit-tested helper).
  const filter = m.alphaFilter
  const filterPred = filter === 0 ? null : alphaFilterPrediction(filter, m.alphaPlane, m.width, h.x, h.y)

  return { rowIndex: h.y, alpha, stored, vp8l, filter, filterPred }
})

const hoverMain = computed(() => {
  const m = model.value
  const h = hovered.value
  if (!m || !h || activeSubImage.value || activeRole.value === 'canvas') return null
  // The main image: RGBA + the prediction math.
  if (m.pixels.length === 0) return null
  if (h.x >= m.width || h.y >= m.height) return null
  const row = m.rows[h.y]
  if (!row || row.stepIndex > timeline.current) return null
  const rgba = rgbaAt(h.x, h.y)!
  const left = h.x > 0 ? rgbaAt(h.x - 1, h.y) : null
  const up = h.y > 0 ? rgbaAt(h.x, h.y - 1) : null
  const upRight =
    h.y > 0 && h.x < m.width - 1 ? rgbaAt(h.x + 1, h.y - 1) : h.y > 0 && h.x === m.width - 1 ? rgbaAt(0, h.y) : null
  const upLeft = h.x > 0 && h.y > 0 ? rgbaAt(h.x - 1, h.y - 1) : null

  const pt = m.transforms.find((t) => t.type === 'predictor')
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

function roleCss(role: ViewRole): string {
  switch (role) {
    case 'main':
      return 'bg-sky-600 text-white'
    case 'predictor':
      return 'bg-violet-600 text-white'
    case 'color':
      return 'bg-fuchsia-600 text-white'
    case 'entropy':
      return 'bg-indigo-600 text-white'
    case 'palette':
      return 'bg-emerald-600 text-white'
    case 'alpha':
      return 'bg-teal-600 text-white'
    case 'canvas':
      return 'bg-amber-600 text-white'
  }
}

/** The AUTO-FOLLOWED chip's outline (no fill — the role's border and
 *  text only; the full fill is a manual selection). */
function roleOutlineCss(role: ViewRole): string {
  switch (role) {
    case 'main':
      return 'border-sky-400 text-sky-200'
    case 'predictor':
      return 'border-violet-400 text-violet-200'
    case 'color':
      return 'border-fuchsia-400 text-fuchsia-200'
    case 'entropy':
      return 'border-indigo-400 text-indigo-200'
    case 'palette':
      return 'border-emerald-400 text-emerald-200'
    case 'alpha':
      return 'border-teal-400 text-teal-200'
    case 'canvas':
      return 'border-amber-400 text-amber-200'
  }
}
</script>

<template>
  <div data-testid="webp-image-panel" class="flex h-full flex-col gap-3 p-4">
    <!-- The animation player (animated files): the open frame, its
         placement and flags, playback, and the frame scrubber. -->
    <div
      v-if="frameCtx && model?.animFrames"
      class="flex flex-col gap-2 rounded-xl border border-slate-800 bg-slate-900/40 p-2"
      data-testid="anim-player"
    >
      <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
        <span class="font-bold text-slate-200">
          Frame {{ frameCtx.frameIndex + 1 }} of {{ model.animFrames.length }}
        </span>
        <span class="text-slate-500">
          {{ frameFrame!.width }}×{{ frameFrame!.height }} at ({{ frameFrame!.x }},{{ frameFrame!.y }}) ·
          {{ frameFrame!.durationMs }} ms ·
          {{ frameFrame!.noBlend ? 'no blending' : 'alpha blending' }} ·
          {{ frameFrame!.disposeBackground ? 'disposed to background' : 'kept' }}
          <template v-if="frameCtx.isKey"> · <span class="text-amber-300">key frame</span></template>
        </span>
        <span class="text-slate-500">
          loop {{ model.anim!.loopCount === 0 ? 'forever' : `${model.anim!.loopCount}×` }}
        </span>
        <span class="ml-auto flex items-center gap-1">
          <button
            type="button"
            class="rounded border border-slate-700 px-2 py-0.5 text-slate-400 transition-colors hover:bg-slate-800"
            title="Previous frame"
            @click="selectFrame((frameCtx.frameIndex - 1 + model.animFrames.length) % model.animFrames.length)"
          >
            ◀
          </button>
          <button
            type="button"
            data-testid="anim-play"
            class="rounded border border-slate-700 px-3 py-0.5 transition-colors"
            :class="playing ? 'bg-sky-600 text-white' : 'text-slate-300 hover:bg-slate-800'"
            :title="playing ? 'Pause' : 'Play the animation at each frame\'s duration'"
            @click="togglePlayback"
          >
            {{ playing ? '❚❚' : '▶' }}
          </button>
          <button
            type="button"
            class="rounded border border-slate-700 px-2 py-0.5 text-slate-400 transition-colors hover:bg-slate-800"
            title="Next frame"
            @click="selectFrame((frameCtx.frameIndex + 1) % model.animFrames.length)"
          >
            ▶|
          </button>
        </span>
      </div>
      <!-- The frame scrubber: one cell per frame, decoded marker, current ring. -->
      <div class="flex flex-wrap gap-[2px]" data-testid="anim-scrubber">
        <button
          v-for="(f, i) in model.animFrames"
          :key="i"
          type="button"
          class="relative h-5 min-w-[14px] flex-1 rounded-[3px] border transition-colors"
          :class="
            i === frameCtx.frameIndex
              ? 'border-sky-400 bg-sky-950/60'
              : 'border-slate-800 bg-slate-900 hover:bg-slate-800'
          "
          :data-testid="`anim-frame-${i}`"
          :title="`frame ${i}: ${f.width}×${f.height} at (${f.x},${f.y}), ${f.durationMs} ms, ${f.noBlend ? 'no blend' : 'blend'}, ${f.disposeBackground ? 'dispose' : 'keep'}${f.hasAlpha ? ', alpha' : ''}`"
          @click="selectFrame(i)"
        >
          <span
            class="absolute inset-x-0 bottom-0 rounded-b-[2px] bg-sky-700/70"
            :style="{ height: `${Math.min(100, (f.durationMs / 500) * 100)}%` }"
          />
        </button>
      </div>
    </div>

    <!-- View chips: the main image, the sub-images, auto-follow -->
    <div class="flex flex-wrap items-center gap-1 text-[10px]" data-testid="webp-view-chips">
        <AutoFollowChip
          :active="viewMode === 'auto'"
          active-class="rounded-full border border-sky-600 bg-sky-600 px-2 py-0.5 text-white transition-colors"
          idle-class="rounded-full border border-slate-700 px-2 py-0.5 text-slate-400 hover:bg-slate-800 transition-colors"
          title="Follow whichever image the timeline is currently decoding"
          @select="viewMode = 'auto'"
        />
      <template v-if="model?.animated">
        <button
          type="button"
          data-testid="canvas-view-toggle"
          class="rounded-full border px-2 py-0.5 transition-colors"
          :class="viewMode === 'canvas' && canvasView === 'shown' ? roleCss('canvas') : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
          title="The compositor's canvas — what the animation shows during this frame (the frame's decode paints onto it row by row)"
          @click="viewMode = 'canvas'; canvasView = 'shown'"
        >
          canvas
        </button>
        <button
          type="button"
          data-testid="canvas-after-toggle"
          class="rounded-full border px-2 py-0.5 transition-colors"
          :disabled="!frameFrame?.disposeBackground"
          :class="[
            viewMode === 'canvas' && canvasView === 'after' ? roleCss('canvas') : 'border-slate-700 text-slate-400 hover:bg-slate-800',
            !frameFrame?.disposeBackground ? 'cursor-not-allowed opacity-30 hover:bg-transparent' : '',
          ]"
          title="
            frameFrame?.disposeBackground
              ? 'The canvas after this frame\'s disposal — what the next frame starts from'
              : 'this frame is kept after showing — the canvas does not change'
          "
          @click="viewMode = 'canvas'; canvasView = 'after'"
        >
          after dispose
        </button>
      </template>
      <button
        type="button"
        data-testid="main-view-chip"
        class="rounded-full border px-2 py-0.5 transition-colors"
        :class="roleChipClass('main')"
        :title="isLossy ? 'The VP8 keyframe — the lossy image' : 'The main image'"
        @click="viewMode = 'main'"
      >
        {{ isLossy ? 'VP8 image' : 'main image' }}
      </button>

      <button
        v-if="model?.alphaPlane"
        type="button"
        data-testid="lossy-alpha-toggle"
        class="rounded-full border px-2 py-0.5 transition-colors"
        :class="roleChipClass('alpha')"
        title="The ALPH chunk's alpha image — a whole VP8L sub-image decoded before the VP8 keyframe (file order)"
        @click="viewMode = 'alpha'"
      >
        alpha (VP8L)
      </button>
      <button
        v-for="view in subImages"
        :key="view.role"
        type="button"
        class="rounded-full border px-2 py-0.5 transition-colors"
        :class="roleChipClass(view.role)"
        :title="
          isLossy
            ? `${view.width}×${view.height} — the alpha stream\'s own map, decoded before the alpha image`
            : `${view.width}×${view.height} — decoded before the main image`
        "
        @click="viewMode = view.role"
      >
        {{ view.label }}
      </button>
      <!-- The ALPHA view's toolbar (right side): the same controls a
           VP8L image gets — residual and prediction views, with the
           raw/error modes and the gain slider. -->
      <div
        v-if="alphaViewActive"
        class="ml-auto flex items-center gap-1"
        data-testid="alpha-toolbar"
      >
        <template v-if="alphaShowResidual && residualMode === 'error'">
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
          v-if="alphaShowResidual"
          class="flex items-center overflow-hidden rounded border border-slate-700"
          data-testid="residual-mode"
        >
          <button
            type="button"
            data-testid="residual-mode-error"
            class="px-1.5 py-0.5 text-[10px] transition-colors"
            :class="residualMode === 'error' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
            title="How wrong the alpha prediction was: the green residual, amber +/sky −, amplified"
            @click="residualMode = 'error'"
          >
            error
          </button>
          <button
            type="button"
            data-testid="residual-mode-raw"
            class="px-1.5 py-0.5 text-[10px] transition-colors"
            :class="residualMode === 'raw' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
            title="The actual coded ARGB bytes (only green matters — the decoder takes the green channel)"
            @click="residualMode = 'raw'"
          >
            raw
          </button>
        </div>
        <button
          type="button"
          data-testid="alpha-prediction-toggle"
          class="rounded border border-slate-700 px-2 py-0.5 text-[11px] transition-colors"
          :disabled="!alphaHasPredictorTransform"
          :class="[
            alphaShowPrediction ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800',
            !alphaHasPredictorTransform ? 'cursor-not-allowed opacity-30 hover:bg-transparent' : '',
          ]"
          :title="
            alphaHasPredictorTransform
              ? 'The alpha the VP8L predictors predict for every pixel — computed from the reconstructed alpha\'s real neighbors (prediction + residual = the stored green; pre the spatial filter)'
              : 'the alpha stream has no predictor transform — nothing is predicted'
          "
          @click="alphaShowPrediction = !alphaShowPrediction; if (alphaShowPrediction) alphaShowResidual = false"
        >
          prediction view
        </button>
        <button
          type="button"
          data-testid="alpha-residual-toggle"
          class="rounded border border-slate-700 px-2 py-0.5 text-[11px] transition-colors"
          :disabled="!alphaResidualAvailable"
          :class="[
            alphaShowResidual ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800',
            !alphaResidualAvailable ? 'cursor-not-allowed opacity-30 hover:bg-transparent' : '',
          ]"
          :title="
            alphaResidualAvailable
              ? 'The alpha stream\'s pre-transform residuals — what the entropy coder produced (only green matters)'
              : 'the raw ALPH method stores plain bytes — no residual stream'
          "
          @click="alphaShowResidual = !alphaShowResidual; if (alphaShowResidual) alphaShowPrediction = false"
        >
          residual view
        </button>
      </div>

      <!-- The lossy pipeline switcher: the image at every stage. Always
           rendered for lossy files (no layout shift when the view
           follows the alpha decode) — deactivated while another
           image (the alpha) is showing. -->
      <div
        v-if="isLossy && !alphaViewActive"
        class="ml-auto flex items-center gap-1 transition-opacity"
        :class="activeRole === 'main' ? '' : 'pointer-events-none opacity-30'"
        :title="activeRole === 'main' ? undefined : 'the pipeline views show the VP8 image — switch to it first'"
      >
        <button
          v-if="model?.animated"
          type="button"
          data-testid="frame-composited-toggle"
          class="rounded border border-slate-700 px-2 py-0.5 text-[11px] transition-colors"
          :disabled="lossyView !== 'final'"
          :class="[
            frameComposited && lossyView === 'final' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800',
            lossyView !== 'final' ? 'cursor-not-allowed opacity-30 hover:bg-transparent' : '',
          ]"
          title="The frame's pixels blended over the canvas backdrop, exactly as the compositor does — fully transparent pixels show the previous frame's content (the closest thing animated WebP has to inter prediction). Off = the raw decoded pixels as stored. Applies to the final view only — the pipeline stages read the raw stream."
          @click="frameComposited = !frameComposited"
        >
          over canvas
        </button>
        <template v-if="lossyView === 'residual' && currentLossyViews">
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
              class="rounded border border-slate-700 px-1.5 py-0.5 text-[10px] text-slate-400 transition-colors hover:bg-slate-800"
              data-testid="residual-gain-auto"
              @click="useAutoGain()"
            >
              auto ×{{ residualGainAuto.toFixed(1) }}
            </button>
          </template>
          <div class="flex overflow-hidden rounded border border-slate-700" data-testid="residual-mode">
            <button
              type="button"
              class="px-1.5 py-0.5 text-[10px] transition-colors"
              :class="residualMode === 'error' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
              data-testid="residual-mode-error"
              title="How wrong the prediction was: the luma delta, amber +/sky −, amplified"
              @click="residualMode = 'error'"
            >
              error
            </button>
            <button
              type="button"
              class="px-1.5 py-0.5 text-[10px] transition-colors"
              :class="residualMode === 'raw' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
              data-testid="residual-mode-raw"
              title="The delta bytes as stored — the academic view (near-black ≈ small +, near-white ≈ small −)"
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
          v-for="view in VP8_PIPELINE_VIEWS"
          :key="view"
          type="button"
          class="rounded border px-2 py-0.5 text-[11px] transition-colors"
          :class="
            lossyView === view
              ? 'border-sky-500 bg-sky-950/40 text-sky-200'
              : 'border-slate-700 text-slate-400 hover:bg-slate-800'
          "
          :data-testid="`vp8-pipeline-${view}`"
          :title="`${LOSSY_VIEW_TITLES[view]}${view === 'prefilter' || view === 'prediction' || view === 'residual' ? (currentLossyViews || lossyViewsLoading ? '' : ' (computes on first use)') : ''}`"
          @click="lossyView = view"
        >
          {{ LOSSY_VIEW_LABELS[view] }}
        </button>
      </div>

      <!-- Main-image display toggles (lossless): one right-aligned group,
           ordered so appearing controls grow to the LEFT — the
           residual and alpha buttons never move under the mouse. -->
      <div v-if="activeRole === 'main' && !isLossy" class="ml-auto flex items-center gap-1">
        <template v-if="showResidual && residualMode === 'error'">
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
          v-if="showResidual"
          class="flex items-center overflow-hidden rounded border border-slate-700"
          data-testid="residual-mode"
        >
          <button
            type="button"
            data-testid="residual-mode-error"
            class="px-1.5 py-0.5 text-[10px] transition-colors"
            :class="residualMode === 'error' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
            title="How wrong the prediction was — signed deltas as an amber/sky tint at a gain"
            @click="residualMode = 'error'"
          >
            error
          </button>
          <button
            type="button"
            data-testid="residual-mode-raw"
            class="px-1.5 py-0.5 text-[10px] transition-colors"
            :class="residualMode === 'raw' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
            title="The actual encoded bytes (small +δ ≈ black, small −δ ≈ saturated)"
            @click="residualMode = 'raw'"
          >
            raw
          </button>
        </div>
        <button
          v-if="model?.animated"
          type="button"
          data-testid="frame-composited-toggle"
          class="rounded border border-slate-700 px-2 py-0.5 text-[11px] transition-colors"
          :class="frameComposited ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
          title="The frame's pixels blended over the canvas backdrop, exactly as the compositor does — fully transparent pixels show the previous frame's content (the closest thing animated WebP has to inter prediction). Off = the raw decoded pixels as stored."
          @click="frameComposited = !frameComposited"
        >
          over canvas
        </button>
        <button
          type="button"
          data-testid="prediction-toggle"
          class="rounded border border-slate-700 px-2 py-0.5 text-[11px] transition-colors"
          :disabled="isLossy || !hasPredictorTransform"
          :class="[
            showPrediction ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800',
            isLossy || !hasPredictorTransform ? 'cursor-not-allowed opacity-30 hover:bg-transparent' : '',
          ]"
          :title="
            isLossy
              ? 'the prediction view is a lossless (VP8L) feature — the lossy pipeline has its own switcher'
              : hasPredictorTransform
                ? 'The image the predictors predict for every pixel — computed from the final image\'s real neighbors (the hover\'s per-pixel math, full-frame; prediction + residual = the image)'
                : 'this file has no predictor transform — nothing is predicted, the residuals are the pixels'
          "
          @click="showPrediction = !showPrediction; if (showPrediction) showResidual = false"
        >
          prediction view
        </button>
        <button
          type="button"
          data-testid="residual-toggle"
          class="rounded border border-slate-700 px-2 py-0.5 text-[11px] transition-colors"
          :disabled="isLossy || paletteEncoded"
          :class="[
            showResidual ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800',
            isLossy || paletteEncoded ? 'cursor-not-allowed opacity-30 hover:bg-transparent' : '',
          ]"
          :title="
            isLossy
              ? 'the residual view is a lossless (VP8L) feature — VP8 residuals are DCT coefficients, not pixels'
              : paletteEncoded
                ? 'palette-encoded — the entropy stream carries palette indices, not residuals'
                : 'Toggle between the final image and the residual stream the entropy coder actually produced'
          "
          @click="showResidual = !showResidual; if (showResidual) showPrediction = false"
        >
          residual view
        </button>
        <button
          type="button"
          data-testid="alpha-toggle"
          class="rounded border border-slate-700 px-2 py-0.5 transition-colors"
          :class="showAlpha ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
          title="Render the alpha channel alone as grayscale"
          @click="showAlpha = !showAlpha"
        >
          alpha view
        </button>
      </div>
    </div>

    <div class="flex min-h-0 flex-1 gap-3">
      <div class="flex min-w-0 flex-1 flex-col gap-2">
        <div class="flex items-center gap-2 text-[11px] text-slate-500">
          <span v-if="model">
            <template v-if="activeSubImage">
              {{ activeSubImage.label }} · {{ activeSubImage.width }}×{{ activeSubImage.height }}
              <span v-if="activeSubImage.role === 'predictor'">· color = prediction mode</span>
              <span v-else-if="activeSubImage.role === 'entropy'">· color = prefix code group</span>
            </template>
            <template v-else-if="activeRole === 'canvas' && frameCtx">
              {{
                canvasView === 'after'
                  ? `the canvas after frame ${frameCtx.frameIndex + 1}'s disposal — what the next frame starts from`
                  : `the composited canvas · frame ${frameCtx.frameIndex + 1} of ${model.animFrames!.length} · the frame's decode paints onto it row by row`
              }}
            </template>
            <template v-else-if="alphaViewActive">
              {{
                alphaShowResidual
                  ? `the alpha stream\'s residual (pre-transform) · ${model.alphaResidualWidth}×${model.height}`
                  : alphaShowPrediction
                    ? 'the predicted alpha · what the VP8L predictors predict from the reconstructed alpha (pre the spatial filter)'
                    : `alpha (ALPH) · ${model.width}×${model.height} · a VP8L sub-image decoded before the VP8 keyframe (file order) · spatial filter: ${ALPHA_FILTER_NAMES[model.alphaFilter]}`
              }}
            </template>
            <template v-else>
              {{ showResidual ? model.residualWidth : model.width }}×{{ model.height }}
              {{
                showResidual
                  ? 'residual (pre-transform)'
                  : showAlpha
                    ? 'alpha channel (ALPH)'
                    : isLossy && (lossyView === 'cb' || lossyView === 'cr')
                      ? `${LOSSY_VIEW_LABELS[lossyView]} plane (the real half-resolution chroma samples, upsampled for display)`
                      : isLossy && lossyView !== 'final'
                        ? `${LOSSY_VIEW_LABELS[lossyView]} stage`
                        : 'final image'
              }} ·
              {{ transformSummary }}
            </template>
          </span>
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

      <!-- The lossy overlay column: the macroblock map over the VP8
           image. In the ALPHA image view it is absent entirely (the
           alpha's own maps column takes its place — same width, no
           layout shift); in the alpha's map views it shows disabled —
           those aren't the VP8 image either. -->
      <div
        v-if="isLossy && activeRole !== 'alpha'"
        class="flex w-36 shrink-0 flex-col gap-2 transition-opacity"
        :class="lossyOverlayInactive ? 'pointer-events-none opacity-30' : ''"
        :title="
          lossyOverlayInactive
            ? activeRole === 'main'
              ? 'the residual stream has a different geometry — no macroblock map over it'
              : 'the alpha stream\'s map is showing — switch to the VP8 image for the macroblock map'
            : undefined
        "
        data-testid="overlay-panel"
      >
        <p class="text-[10px] uppercase tracking-wider text-slate-500">macroblock map</p>
        <div class="flex flex-col gap-1">
          <button
            v-for="(label, role) in LOSSY_OVERLAY_LABELS"
            :key="role"
            type="button"
            class="w-full rounded border px-2 py-1 text-left text-[10px] transition-colors"
            :class="lossyOverlay === role ? 'border-sky-500 bg-sky-950/40 text-sky-200' : 'border-slate-800 text-slate-400 hover:bg-slate-800'"
            :data-testid="`vp8-overlay-${role}`"
            :title="role === 'off' ? 'No overlay' : `Superimpose the macroblocks' ${label} onto the image`"
            @click="lossyOverlay = role"
          >
            {{ label }}
          </button>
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
            data-testid="overlay-opacity"
            :disabled="lossyOverlay === 'off'"
          />
        </label>
      </div>

      <!-- Overlay column (lossless main + the alpha view): superimpose
           the maps onto the image. Always rendered while one of those
           views shows (no layout shift) — deactivated (dimmed) while
           a residual/prediction view replaces the image. -->
      <div
        v-if="(activeRole === 'main' && !isLossy) || alphaViewActive"
        class="flex w-36 shrink-0 flex-col gap-2 transition-opacity"
        :class="overlayInactive ? 'pointer-events-none opacity-30' : ''"
        :title="
          overlayInactive
            ? 'the residual/prediction stream has a different geometry — no overlay over it'
            : undefined
        "
        data-testid="overlay-panel"
      >
        <p class="text-[10px] uppercase tracking-wider text-slate-500">overlay</p>
        <div class="flex flex-col gap-1">
          <button
            v-for="(_, role) in OVERLAY_LABELS"
            :key="role"
            type="button"
            class="w-full rounded border px-2 py-1 text-left text-[10px] transition-colors"
            :class="overlayRole === role ? 'border-sky-500 bg-sky-950/40 text-sky-200' : 'border-slate-800 text-slate-400 hover:bg-slate-800'"
            :data-testid="`overlay-${role}`"
            :disabled="role !== 'off' && !subImages.some((v) => v.role === role)"
            :title="role === 'off' ? 'No overlay' : `Superimpose the ${OVERLAY_LABELS[role]} onto the final image`"
            @click="overlayRole = role"
          >
            {{ OVERLAY_LABELS[role] }}
          </button>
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
            data-testid="overlay-opacity"
            :disabled="overlayRole === 'off'"
          />
        </label>
        <div v-if="overlayLegend" class="min-h-0 flex-1 space-y-1 overflow-y-auto text-[9px] text-slate-500" data-testid="overlay-legend">
          <template v-if="overlayLegend.kind === 'predictor'">
            <p
              v-for="entry in overlayLegend.entries"
              :key="entry.mode"
              class="flex items-center gap-1.5 leading-tight"
            >
              <span
                class="inline-block size-2.5 shrink-0 rounded-[2px] border border-black/30"
                :style="{ backgroundColor: `rgb(${entry.color.join(',')})` }"
              />
              <span class="min-w-0 break-words">
                {{ entry.mode }}: {{ entry.name }}
              </span>
            </p>
          </template>
          <template v-else>
            <p
              v-for="entry in overlayLegend.entries"
              :key="entry.group"
              class="flex items-center gap-1.5"
            >
              <span
                class="inline-block size-2.5 shrink-0 rounded-[2px] border border-black/30"
                :style="{ backgroundColor: `rgb(${entry.color.join(',')})` }"
              />
              group #{{ entry.group }}
            </p>
          </template>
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

    <!-- Hover inspector: the cell's meaning on the sub-image views, the
         prediction math on the main image -->
    <div
      v-if="hoverSub || hoverMain || hoverAlpha"
      class="shrink-0 rounded-xl border border-slate-800 bg-slate-900/60 p-3 font-mono text-xs"
      data-testid="predictor-math"
    >
      <!-- Sub-image cell explanation -->
      <template v-if="hoverSub">
        <p class="mb-1 flex items-center gap-2 text-slate-300">
          <span
            class="inline-block size-3 rounded-sm border border-black/30"
            :style="{ backgroundColor: `rgb(${hoverSub.swatch.join(',')})` }"
          />
          {{ hoverSub.title }}
        </p>
        <p v-for="line in hoverSub.lines" :key="line" class="text-[11px] leading-relaxed text-slate-400">
          {{ line }}
        </p>
      </template>

      <!-- The alpha image (ALPH): the byte's two-stage story -->
      <template v-else-if="hoverAlpha">
        <p class="mb-1 text-slate-300">
          pixel ({{ hovered!.x }}, {{ hovered!.y }}) — row {{ hoverAlpha.rowIndex }} — the alpha
          image (ALPH)
          <template v-if="hoverAlpha.vp8l">
            — VP8L predictor
            <span class="font-bold text-sky-300">{{ PREDICTOR_NAMES[hoverAlpha.vp8l.mode] }}</span>
          </template>
        </p>
        <p class="mb-1 flex items-center gap-2 text-slate-400">
          <span
            class="inline-block size-3 rounded-sm border border-black/30"
            :style="{ backgroundColor: `rgb(${hoverAlpha.alpha},${hoverAlpha.alpha},${hoverAlpha.alpha})` }"
          />
          alpha {{ hoverAlpha.alpha }}
        </p>
        <p
          v-if="hoverAlpha.vp8l"
          class="text-[11px] leading-relaxed text-slate-500"
          data-testid="alpha-hover-vp8l"
        >
          VP8L stage: predicted green
          <span class="text-sky-300">{{ hoverAlpha.vp8l.predGreen }}</span> + coded residual
          <span :class="hoverAlpha.vp8l.residual > 127 ? 'text-sky-300' : 'text-amber-300'">
            {{
              hoverAlpha.vp8l.residual > 127
                ? hoverAlpha.vp8l.residual - 256
                : `+${hoverAlpha.vp8l.residual}`
            }}
          </span>
          = stored green {{ hoverAlpha.stored }} (mod 256) — the entropy coder produced only the
          residual
        </p>
        <p class="mt-1 text-[11px] leading-relaxed text-slate-500" data-testid="alpha-hover-filter">
          <template v-if="hoverAlpha.filterPred !== null">
            filter stage ({{ ALPHA_FILTER_NAMES[hoverAlpha.filter] }}): predicted
            {{ hoverAlpha.filterPred }} from the unfiltered neighbors + stored
            {{ hoverAlpha.stored }} = alpha {{ hoverAlpha.alpha }} (mod 256)
          </template>
          <template v-else>
            filter stage: none — the stored byte {{ hoverAlpha.stored }} is the final alpha
          </template>
        </p>
      </template>

      <!-- Main image (lossy): the block, its mode, the prediction math -->
      <template v-else-if="lossyHover">
        <template v-if="lossyHover.plane">
          <p class="mb-1 text-slate-300">
            pixel ({{ hovered!.x }}, {{ hovered!.y }}) —
            <span class="font-bold text-sky-300">{{ lossyHover.planeName }}</span>
            raw sample {{ lossyHover.value }} (pre-filter)
            <span v-if="lossyHover.planeName !== 'Y'" class="text-slate-500">
              — the real half-resolution chroma sample, upsampled for display
            </span>
          </p>
        </template>
        <template v-else>
        <p class="mb-1 text-slate-300">
          pixel ({{ hovered!.x }}, {{ hovered!.y }}) — macroblock
          ({{ lossyHover.mbRow }},{{ lossyHover.mbCol }}){{
            model?.vp8?.mbs[lossyHover.mbRow * (model.vp8?.mbW ?? 1) + lossyHover.mbCol]?.ymode === 4
              ? `, sub-block ${lossyHover.sub}`
              : ''
          }}{{ lossyHover.segmentId ? `, segment ${lossyHover.segmentId}` : '' }}
          — luma predictor
          <span class="font-bold text-sky-300">{{ lossyHover.modeName }}</span>
        </p>
        <p class="mb-1 text-[11px] leading-relaxed text-slate-400" data-testid="vp8-hover-explanation">
          {{ lossyHover.explanation }}. Chroma: {{ lossyHover.chromaModeName }}.
        </p>
        <div class="flex flex-wrap items-center gap-x-6 gap-y-1">
          <span class="flex items-center gap-1 text-slate-400">
            RGBA:
            <span
              class="inline-block size-3 rounded-sm border border-black/30"
              :style="{ backgroundColor: `rgb(${lossyHover.rgba?.[0]}, ${lossyHover.rgba?.[1]}, ${lossyHover.rgba?.[2]})` }"
            />
            {{ lossyHover.rgba?.join(', ') }}
          </span>
          <span class="flex items-center gap-1 text-slate-500">
            L: <span class="inline-block size-3 rounded-sm border border-black/30" :style="{ backgroundColor: `rgb(${lossyHover.left ?? 0},${lossyHover.left ?? 0},${lossyHover.left ?? 0})` }" /> {{ lossyHover.left ?? '—' }}
          </span>
          <span class="flex items-center gap-1 text-slate-500">
            T: <span class="inline-block size-3 rounded-sm border border-black/30" :style="{ backgroundColor: `rgb(${lossyHover.top ?? 0},${lossyHover.top ?? 0},${lossyHover.top ?? 0})` }" /> {{ lossyHover.top ?? '—' }}
          </span>
          <span class="flex items-center gap-1 text-slate-500">
            TL: <span class="inline-block size-3 rounded-sm border border-black/30" :style="{ backgroundColor: `rgb(${lossyHover.topLeft ?? 0},${lossyHover.topLeft ?? 0},${lossyHover.topLeft ?? 0})` }" /> {{ lossyHover.topLeft ?? '—' }}
          </span>
        </div>
        <p class="mt-1 text-[11px] text-slate-400" data-testid="vp8-hover-math">
          predicted luma
          <span class="text-sky-300">{{ lossyHover.predLuma }}</span>
          + residual
          <span :class="lossyHover.delta >= 0 ? 'text-amber-300' : 'text-sky-300'">
            {{ lossyHover.delta >= 0 ? `+${lossyHover.delta}` : lossyHover.delta }}
          </span>
          = pre-filter luma {{ lossyHover.actualLuma }} — the deblocking filter may have
          nudged the final pixel
        </p>
        </template>
      </template>

      <!-- Main image: RGBA + prediction math -->
      <template v-else-if="hoverMain">
        <p class="mb-1 text-slate-300">
          pixel ({{ hovered!.x }}, {{ hovered!.y }}) — row {{ hoverMain.rowIndex }}
          <template v-if="hoverMain.prediction">
            — predictor <span class="font-bold text-sky-300">{{ PREDICTOR_NAMES[hoverMain.prediction.mode] }}</span>
          </template>
        </p>
        <div class="flex flex-wrap items-center gap-x-6 gap-y-1">
          <span class="flex items-center gap-1 text-slate-400">
            RGBA:
            <span
              class="inline-block size-3 rounded-sm border border-black/30"
              :style="{ backgroundColor: `rgb(${hoverMain.rgba[0]}, ${hoverMain.rgba[1]}, ${hoverMain.rgba[2]})` }"
            />
            {{ hoverMain.rgba.join(', ') }}
          </span>
          <span class="flex items-center gap-1 text-slate-500">
            L:
            <span
              v-if="hoverMain.left"
              class="inline-block size-3 rounded-sm border border-black/30"
              :style="{ backgroundColor: `rgb(${hoverMain.left[0]}, ${hoverMain.left[1]}, ${hoverMain.left[2]})` }"
            />
            {{ hoverMain.left?.slice(0, 3).join(', ') ?? '—' }}
          </span>
          <span class="flex items-center gap-1 text-slate-500">
            T:
            <span
              v-if="hoverMain.up"
              class="inline-block size-3 rounded-sm border border-black/30"
              :style="{ backgroundColor: `rgb(${hoverMain.up[0]}, ${hoverMain.up[1]}, ${hoverMain.up[2]})` }"
            />
            {{ hoverMain.up?.slice(0, 3).join(', ') ?? '—' }}
          </span>
          <span class="flex items-center gap-1 text-slate-500">
            TR:
            <span
              v-if="hoverMain.upRight"
              class="inline-block size-3 rounded-sm border border-black/30"
              :style="{ backgroundColor: `rgb(${hoverMain.upRight[0]}, ${hoverMain.upRight[1]}, ${hoverMain.upRight[2]})` }"
            />
            {{ hoverMain.upRight?.slice(0, 3).join(', ') ?? '—' }}
          </span>
          <span class="flex items-center gap-1 text-slate-500">
            TL:
            <span
              v-if="hoverMain.upLeft"
              class="inline-block size-3 rounded-sm border border-black/30"
              :style="{ backgroundColor: `rgb(${hoverMain.upLeft[0]}, ${hoverMain.upLeft[1]}, ${hoverMain.upLeft[2]})` }"
            />
            {{ hoverMain.upLeft?.slice(0, 3).join(', ') ?? '—' }}
          </span>
        </div>
        <p v-if="hoverMain.prediction" class="mt-1 text-[11px] leading-relaxed text-slate-500">
          final = predicted + residual, per channel mod 256 — predicted
          {{ hoverMain.prediction.pred.join(', ') }} + residual
          {{ hoverMain.residualDelta!.join(', ') }}.
          The swatches are the reconstructed neighbors the predictor read (TR wraps
          to the row start at the right edge).
        </p>
        <p v-else class="mt-1 text-[11px] text-slate-500">
          The pixel's alpha is composited over the checkerboard in the canvas —
          fully transparent shows the checker, opaque black shows black.
        </p>
      </template>
    </div>
  </div>
</template>
