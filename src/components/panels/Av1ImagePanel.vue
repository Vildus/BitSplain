<script setup lang="ts">
/** AV1 Image tab (the VP9 layout): the decoded picture by default,
 *  the AV1 post-filter pipeline, reference-slot views, temporal-unit
 *  member selection, block-map overlays and motion vectors. Raw
 *  samples are always the ones the current view actually shows. */
import { computed, ref, watch } from 'vue'

import PixelCanvas from '@/components/PixelCanvas.vue'
import Av1MemberChips from '@/components/panels/Av1MemberChips.vue'
import { applyAlphaPlane, av1DisplayPixels, av1PlanesToRgba } from '@/lib/av1/display'
import {
  AV1_INTER_MODE_NAMES,
  AV1_INTRA_MODE_NAMES,
  AV1_REF_ACTIVE,
  AV1_REF_FRAME_NAMES,
  AV1_REF_IDLE,
  AV1_TX_SIZE_NAMES,
  AV1_TX_TYPE_NAMES,
  AV1_UV_MODE_NAMES,
  av1BlockColor,
  av1Css,
  av1Legend,
  type Av1ColorMode,
} from '@/lib/av1/ui-constants'
import { resolveAv1PanelFrame, type Av1VideoSampleModel } from '@/lib/av1/model'
import {
  applyAvifTransforms,
  avifTransformLabel,
  avifTransformedSize,
  inverseAvifTransformPoint,
  type AvifTransformOp,
} from '@/lib/avif/avif-transform'
import type { Av1BlockInfo } from '@/lib/av1/frame-decoder'
import { gainToSlider, lumaDelta, residualAutoGain, sliderToGain, tintFor } from '@/lib/residual-view'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const sample = computed(() => fileStore.av1PanelModel)
const resolved = computed(() => {
  const s = sample.value
  return s ? resolveAv1PanelFrame(s, timeline.current, fileStore.av1MemberPin) : null
})
const frame = computed(() => resolved.value?.model ?? null)
const frameCursor = computed(() => resolved.value?.cursor ?? timeline.current)

type View = 'final' | 'deblocked' | 'cdef' | 'reconstruction' | 'prediction' | 'residual' | 'y' | 'cb' | 'cr'
const view = ref<View>('final')
const VIEW_LABELS: Record<View, string> = {
  final: 'final',
  deblocked: 'deblocked',
  cdef: 'CDEF',
  reconstruction: 'reconstruction',
  prediction: 'prediction',
  residual: 'residual',
  y: 'Y',
  cb: 'Cb',
  cr: 'Cr',
}
const VIEW_TITLES: Record<View, string> = {
  final: 'The decoded picture after deblocking, CDEF and loop restoration — what the decoder outputs',
  deblocked: 'The picture after the deblocking loop filter, before CDEF and loop restoration',
  cdef: 'The picture after CDEF, before loop restoration',
  reconstruction: 'Prediction + inverse-transform residual, before any loop filter',
  prediction: 'What the blocks predict with zero residual — intra neighbours, current-frame copies, or motion-compensated references',
  residual: 'The luma prediction error (amber + / sky −), or the raw delta bytes',
  y: 'The luma reconstruction plane at full resolution',
  cb: 'The Cb reconstruction plane at its real chroma resolution, nearest-upsampled for display',
  cr: 'The Cr reconstruction plane at its real chroma resolution, nearest-upsampled for display',
}
const VIEWS: View[] = ['final', 'cdef', 'deblocked', 'reconstruction', 'prediction', 'residual', 'y', 'cb', 'cr']
const availableViews = computed<View[]>(() =>
  frame.value?.color.monoChrome ? VIEWS.filter((v) => v !== 'cb' && v !== 'cr') : VIEWS,
)
watch(frame, (f) => {
  if (f?.color.monoChrome && (view.value === 'cb' || view.value === 'cr')) view.value = 'final'
})

/** The straight alpha plane for the current AVIF picture: the still
 *  composite's alpha, or the matching avis alpha sample. */
const alphaPlane = computed<Uint8Array | null>(() => {
  const f = frame.value
  if (!f) return null
  if (fileStore.avifItemOk) {
    // A grid tile's own decode has no per-tile alpha; the composite
    // alpha belongs to the whole canvas and must not be pasted onto
    // the selected tile.
    if (fileStore.avifGridOk) return null
    return fileStore.activeAvifComposed?.alpha ?? null
  }
  if (fileStore.av1SampleOk) {
    const alpha = fileStore.activeAv1AlphaSampleModel
    if (alpha && alpha.width === f.width && alpha.height === f.height) return alpha.y
  }
  return null
})
const alphaPremultiplied = computed(() => {
  if (fileStore.avifItemOk) {
    if (fileStore.avifGridOk) return false
    return fileStore.activeAvifComposed?.alphaPremultiplied ?? false
  }
  if (fileStore.av1SampleOk) return fileStore.activeAv1AlphaPremultiplied
  return false
})

const captionTitle = computed(() => {
  const f = frame.value
  const base = VIEW_TITLES[view.value]
  if (!f) return base
  const notes: string[] = []
  if (f.header.superresDenominator !== 8) {
    notes.push(`super-resolution ${f.header.frameWidth}→${f.header.upscaledWidth}`)
  }
  if (view.value === 'final' && f.header.filmGrainApply) notes.push('film grain applied')
  if (view.value === 'cb' || view.value === 'cr') {
    notes.push(f.color.subsamplingX === 0 && f.color.subsamplingY === 0
      ? 'full-resolution chroma'
      : 'half-resolution chroma')
  }
  if (view.value === 'final' && alphaPlane.value) notes.push('straight alpha auxiliary')
  return notes.length ? `${base} · ${notes.join(' · ')}` : base
})

const refView = computed(() => fileStore.av1RefView)
const refChips = computed(() => {
  const f = frame.value
  if (!f) return []
  const out: { type: number; name: string; slot: number; sourceSample?: number }[] = []
  for (let type = 1; type <= 7; type++) {
    const slot = f.header.refFrameIdx[type - 1]
    if (slot === undefined) continue
    const ref = f.references?.find((r) => r.slot === slot)
    if (!ref) continue
    out.push({
      type,
      name: AV1_REF_FRAME_NAMES[type]!,
      slot,
      sourceSample: ref.sourceSample,
    })
  }
  return out
})
const trackHasInter = computed(() => {
  const track = fileStore.activeAv1VideoTrack?.track
  return track?.samples.some((s) => s.av1FrameType === 'inter' || s.av1FrameType === 'switch') ?? false
})
const reference = computed(() => {
  const f = frame.value
  const type = refView.value
  if (!f || type === null) return null
  const slot = f.header.refFrameIdx[type - 1]
  if (slot === undefined) return null
  return f.references?.find((r) => r.slot === slot) ?? null
})
/** AVIF still-image transforms are display-only. A grid tile's own
 *  decode stays in coded orientation (the grid composite applies its
 *  transforms), and video AV1 has none. */
const avifTransformOps = computed<AvifTransformOp[]>(() => {
  if (fileStore.model?.kind !== 'avif' || fileStore.avifGridOk) return []
  const item = fileStore.activeAvifItem
  if (!item) return []
  const ops: AvifTransformOp[] = []
  for (const property of item.properties) {
    if (property.data.type === 'irot') ops.push({ type: 'irot', angle: property.data.angle })
    else if (property.data.type === 'imir') ops.push({ type: 'imir', axis: property.data.axis })
  }
  return ops
})
const avifTransformActive = computed(
  () => avifTransformOps.value.length > 0 && refView.value === null,
)
const referenceLabel = computed(() => {
  const type = refView.value
  const ref = reference.value
  if (type === null || !ref) return ''
  return `${AV1_REF_FRAME_NAMES[type]} reference · slot ${ref.slot}${ref.sourceSample !== undefined ? ` · sample ${ref.sourceSample + 1}` : ''}`
})

// A reference pin belongs to the frame it was pinned on. Switching to a
// member that does not use that reference type releases it (a pin on a
// picture this frame never reads would be a lie).
watch([frame, refView], () => {
  if (refView.value !== null && !reference.value) fileStore.clearAv1RefView()
})

async function openSample(index: number): Promise<void> {
  timeline.pause()
  const ok = await fileStore.openAv1SampleAt(index)
  if (ok) timeline.goTo(fileStore.av1PanelModel?.stepStart ?? 0)
}

const displayLabel = computed(() => {
  const color = frame.value?.color
  if (color?.monoChrome) return 'monochrome (alpha matte)'
  const matrix = color?.matrixCoefficients === 0
    ? 'RGB identity (G = Y, B = Cb, R = Cr)'
    : color?.matrixCoefficients === 1
      ? 'BT.709'
      : color?.matrixCoefficients === 5 || color?.matrixCoefficients === 6
        ? 'BT.601'
        : 'BT.601 default'
  const range = color?.colorRange === 1 ? 'full' : 'studio'
  return `${matrix} ${range}-range`
})

const info = computed(() => {
  const f = frame.value
  const size = avifTransformActive.value && f
    ? avifTransformedSize(f.width, f.height, avifTransformOps.value)
    : { width: f?.width ?? 0, height: f?.height ?? 0 }
  return {
    width: size.width,
    height: size.height,
    bitDepth: 8,
    colorType: 6 as const,
    interlaced: false,
  }
})

function planeRgba(
  plane: Uint8Array,
  width: number,
  height: number,
  ssX: number,
  ssY: number,
): Uint8Array {
  const out = new Uint8Array(width * height * 4)
  const stride = (width + (1 << ssX) - 1) >> ssX
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const sx = x >> ssX
      const sy = y >> ssY
      const value = plane[sy * stride + sx] ?? 0
      const o = (y * width + x) * 4
      out[o] = value
      out[o + 1] = value
      out[o + 2] = value
      out[o + 3] = 255
    }
  }
  return out
}

const stageCache = new WeakMap<Av1VideoSampleModel, Map<string, Uint8Array>>()
function stagePixels(f: Av1VideoSampleModel, v: View): Uint8Array {
  let cache = stageCache.get(f)
  if (!cache) {
    cache = new Map()
    stageCache.set(f, cache)
  }
  const hit = cache.get(v)
  if (hit) return hit
  let out: Uint8Array
  if (v === 'final') out = av1DisplayPixels(f)
  else if (v === 'y') out = planeRgba(f.ui?.preFilter.y ?? f.y, f.width, f.height, 0, 0)
  else if (v === 'cb') out = planeRgba(f.ui?.preFilter.u ?? f.u, f.width, f.height, f.color.subsamplingX, f.color.subsamplingY)
  else if (v === 'cr') out = planeRgba(f.ui?.preFilter.v ?? f.v, f.width, f.height, f.color.subsamplingX, f.color.subsamplingY)
  else if (v === 'residual') out = new Uint8Array(f.width * f.height * 4)
  else {
    const planes = v === 'deblocked'
      ? f.ui?.deblocked
      : v === 'cdef'
        ? f.ui?.cdef
        : v === 'reconstruction'
          ? f.ui?.preFilter
          : f.ui?.prediction
    out = planes
      ? av1PlanesToRgba(planes.y, planes.u, planes.v, f.width, f.height, f.color)
      : av1DisplayPixels(f)
  }
  cache.set(v, out)
  return out
}

// ---- Residual view (luma prediction error, VP9's treatment). ----
const residualCache = new WeakMap<Av1VideoSampleModel, { base: Uint8Array; gain: number }>()
function residualBase(f: Av1VideoSampleModel): { base: Uint8Array; gain: number } {
  const cached = residualCache.get(f)
  if (cached) return cached
  const base = new Uint8Array(f.width * f.height * 4)
  const pre = f.ui?.preFilter.y
  const pred = f.ui?.prediction.y
  if (pre && pred) {
    for (let i = 0; i < f.width * f.height; i++) {
      const d = (pre[i]! - pred[i]!) & 0xff
      const o = i * 4
      base[o] = d
      base[o + 1] = d
      base[o + 2] = d
      base[o + 3] = 255
    }
  }
  const gain = residualAutoGain(f.width * f.height, (i) => {
    const d = base[i * 4]!
    return lumaDelta(d, d, d)
  })
  const result = { base, gain }
  residualCache.set(f, result)
  return result
}
const gainIsAuto = ref(true)
const gainSlider = ref(50)
const residualMode = ref<'error' | 'raw'>('error')
const residualGainAuto = computed(() => {
  const f = frame.value
  return f ? residualBase(f).gain : 1
})
const residualGain = computed(() => (gainIsAuto.value ? residualGainAuto.value : sliderToGain(gainSlider.value)))
watch(residualGainAuto, (auto) => {
  if (gainIsAuto.value) gainSlider.value = gainToSlider(auto)
}, { immediate: true })
// AVIF still opens land on the decoded picture; the timeline can still
// be scrubbed back through the item's real decode.
watch(
  () => [fileStore.avifItemOk, fileStore.avifRevealEndPending] as const,
  ([ok, pending]) => {
    if (!ok || !pending) return
    const last = fileStore.timelineSteps.length - 1
    if (last >= 0) timeline.goTo(last)
    fileStore.clearAvifRevealEnd()
  },
  { immediate: true },
)
function useAutoGain(): void {
  gainIsAuto.value = true
  gainSlider.value = gainToSlider(residualGainAuto.value)
}

function hold(_f: Av1VideoSampleModel, pixels: Uint8Array): Uint8Array {
  return pixels
}

const referencePixels = computed<Uint8Array | null>(() => {
  const f = frame.value
  const ref = reference.value
  if (!f || !ref) return null
  return av1PlanesToRgba(ref.y, ref.u, ref.v, ref.width, ref.height, f.color)
})

const codedCanvasPixels = computed<Uint8Array>(() => {
  const f = frame.value
  if (!f) return new Uint8Array(0)
  if (referencePixels.value) return hold(f, referencePixels.value)
  if (view.value !== 'residual') {
    const base = stagePixels(f, view.value)
    const alpha = view.value === 'final' ? alphaPlane.value : null
    if (!alpha) return hold(f, base)
    return hold(f, applyAlphaPlane(base, alpha, alphaPremultiplied.value))
  }
  const { base } = residualBase(f)
  if (residualMode.value === 'raw') {
    const out = new Uint8Array(base.length)
    out.set(base)
    return hold(f, out)
  }
  const out = new Uint8Array(base.length)
  const gain = residualGain.value
  for (let i = 0; i < out.length; i += 4) {
    const d = base[i]!
    const [r, g, b] = tintFor(lumaDelta(d, d, d), gain)
    out[i] = r
    out[i + 1] = g
    out[i + 2] = b
    out[i + 3] = 255
  }
  return hold(f, out)
})

// ---- Row reveal from the real av1:row steps (absolute indices in the
//      temporal unit's combined timeline). ----
const revealScanlines = computed(() => {
  const f = frame.value
  if (!f) return []
  if (f.displayStep !== undefined && frameCursor.value >= f.displayStep) {
    return Array.from({ length: f.height }, (_, rowIndex) => ({
      pass: 0,
      rowIndex,
      filteredStart: rowIndex * f.width * 4 - 1,
      filteredEnd: (rowIndex + 1) * f.width * 4,
      stepIndex: f.displayStep!,
      filterType: 0,
    }))
  }
  const rows: { pass: number; rowIndex: number; filteredStart: number; filteredEnd: number; stepIndex: number; filterType: number }[] = []
  const rowStart = f.sourceStepStart ?? f.stepStart
  const rowEnd = f.sourceStepEnd ?? f.stepEnd
  for (let i = rowStart; i < rowEnd && i < f.steps.length; i++) {
    const step = f.steps[i]!
    if (step.type !== 'av1:row') continue
    const sb = step.sbSize ?? f.sbSize
    const start = step.miRow * 4
    const end = Math.min(f.height, start + sb)
    for (let y = start; y < end; y++) {
      rows.push({
        pass: 0,
        rowIndex: y,
        filteredStart: y * f.width * 4 - 1,
        filteredEnd: (y + 1) * f.width * 4,
        stepIndex: i,
        filterType: 0,
      })
    }
  }
  return rows
})
const completedCount = computed(() => {
  if (refView.value) return frame.value?.height ?? 0
  const cur = frameCursor.value
  let n = 0
  for (const row of revealScanlines.value) {
    if (row.stepIndex <= cur) n++
    else break
  }
  return n
})

/** With a display transform the coded rows are no longer the display
 *  rows: the alpha mask in `canvasPixels` carries the reveal, and the
 *  canvas copies every display row. */
const scanlines = computed(() => {
  if (!avifTransformActive.value) return revealScanlines.value
  const f = frame.value
  if (!f) return []
  const size = avifTransformedSize(f.width, f.height, avifTransformOps.value)
  return Array.from({ length: size.height }, (_, rowIndex) => ({
    pass: 0,
    rowIndex,
    filteredStart: 0,
    filteredEnd: 0,
    stepIndex: 0,
    filterType: 0,
  }))
})
const displayCompletedCount = computed(() => {
  if (!avifTransformActive.value) return completedCount.value
  const f = frame.value
  return f ? avifTransformedSize(f.width, f.height, avifTransformOps.value).height : 0
})

/** The transformed display buffer. Undecoded coded rows are masked
 *  transparent before the transform, so rotation/mirroring never
 *  exposes pixels the timeline has not reached. */
const canvasPixels = computed<Uint8Array>(() => {
  const coded = codedCanvasPixels.value
  if (!avifTransformActive.value) return coded
  const f = frame.value
  if (!f) return coded
  const out = coded.slice()
  const cur = frameCursor.value
  for (const row of revealScanlines.value) {
    if (row.stepIndex <= cur) continue
    const y = row.rowIndex
    if (y < 0 || y >= f.height) continue
    for (let x = 0; x < f.width; x++) out[(y * f.width + x) * 4 + 3] = 0
  }
  return applyAvifTransforms(out, f.width, f.height, avifTransformOps.value).pixels
})

// ---- Overlay map: block tints (modes/references) and vector arrows.
//      All elements use the slider's literal alpha; strokes are vector
//      with constant screen width, never baked hairlines. ----
type Overlay = 'off' | Av1ColorMode | 'vectors'
const overlay = ref<Overlay>('off')
const overlayPct = ref(50)
const overlayStrength = computed(() => (Math.round(overlayPct.value / 5) * 5) / 100)
const overlayInactive = computed(
  () => view.value === 'residual' || refView.value !== null || avifTransformActive.value,
)
const overlayLabels: Record<Exclude<Overlay, 'off'>, string> = {
  partition: 'block sizes',
  ymode: 'luma modes',
  uvmode: 'chroma modes',
  skip: 'skip bit',
  tx: 'transform sizes',
  txtype: 'transform types',
  ref: 'references',
  motion: 'motion modes',
  compound: 'compound / inter-intra',
  segment: 'segments',
  vectors: 'motion vectors',
}
const overlayModes = computed<Exclude<Overlay, 'off'>[]>(() => {
  const modes: Exclude<Overlay, 'off'>[] = [
    'partition', 'ymode', 'uvmode', 'skip', 'tx', 'txtype',
    'ref', 'motion', 'compound', 'segment', 'vectors',
  ]
  return frame.value?.color.monoChrome ? modes.filter((m) => m !== 'uvmode') : modes
})
const overlayLegend = computed(() => {
  if (overlay.value === 'off') return []
  if (overlay.value === 'vectors') {
    return [
      ...Object.entries(AV1_REF_FRAME_NAMES).slice(1).map(([id, label]) => ({
        label,
        color: av1BlockColor({ refFrame: Number(id), isInter: true } as Av1BlockInfo, 'ref'),
      })),
      { label: 'intra', color: av1BlockColor({ isInter: false } as Av1BlockInfo, 'ref') },
    ]
  }
  return av1Legend(overlay.value)
})

function paintOverlay(ctx: CanvasRenderingContext2D, vp: { zoom: number }): void {
  const f = frame.value
  if (!f || overlay.value === 'off') return
  const zoom = vp.zoom || 1
  const cur = frameCursor.value
  const strength = overlayStrength.value
  ctx.save()
  for (const block of f.blocks) {
    if (block.stepIndex > cur) continue
    ctx.globalAlpha = strength
    ctx.fillStyle = av1Css(
      overlay.value === 'vectors'
        ? av1BlockColor(block, 'ref')
        : av1BlockColor(block, overlay.value),
    )
    ctx.fillRect(block.x, block.y, block.width, block.height)
  }
  // Block boundaries are vector strokes, never baked hairlines.
  ctx.globalAlpha = strength
  ctx.strokeStyle = 'rgb(15, 23, 42)'
  ctx.lineWidth = 0.5 / zoom
  ctx.beginPath()
  for (const block of f.blocks) {
    if (block.stepIndex > cur) continue
    ctx.rect(block.x, block.y, block.width, block.height)
  }
  ctx.stroke()
  if (overlay.value === 'vectors') {
    ctx.lineWidth = 1.25 / zoom
    const head = 4 / zoom
    for (const block of f.blocks) {
      if (!block.isInter || block.stepIndex > cur) continue
      const color = av1BlockColor(block, 'ref')
      ctx.globalAlpha = strength
      ctx.strokeStyle = av1Css(color)
      ctx.fillStyle = ctx.strokeStyle
      const x0 = block.x + block.width / 2
      const y0 = block.y + block.height / 2
      const draw = (mv: { row: number; col: number }): void => {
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
  }
  ctx.restore()
}
const overlayPainter = computed(() => {
  void frameCursor.value
  void overlay.value
  void overlayStrength.value
  return (ctx: CanvasRenderingContext2D, vp: { zoom: number }): void => paintOverlay(ctx, vp)
})

// ---- Hover: the raw samples of the CURRENT view, plus the block. ----
const blockGrid = computed(() => {
  const f = frame.value
  if (!f) return null
  const cols = Math.max(1, Math.ceil(f.width / 4))
  const rows = Math.max(1, Math.ceil(f.height / 4))
  const cells = new Int32Array(cols * rows).fill(-1)
  for (let i = 0; i < f.blocks.length; i++) {
    const b = f.blocks[i]!
    for (let my = b.miRow; my < Math.min(rows, b.miRow + b.heightMi); my++) {
      for (let mx = b.miCol; mx < Math.min(cols, b.miCol + b.widthMi); mx++) {
        cells[my * cols + mx] = i
      }
    }
  }
  return { cells, cols, rows }
})
function blockAt(x: number, y: number): Av1BlockInfo | null {
  const f = frame.value
  const grid = blockGrid.value
  if (!f || !grid) return null
  const mx = x >> 2
  const my = y >> 2
  if (mx < 0 || my < 0 || mx >= grid.cols || my >= grid.rows) return null
  const index = grid.cells[my * grid.cols + mx]!
  const block = index >= 0 ? f.blocks[index]! : null
  return block && block.stepIndex <= frameCursor.value ? block : null
}
const hovered = ref<{ x: number; y: number } | null>(null)
const hover = computed(() => {
  const f = frame.value
  const h = hovered.value
  if (!f || !h) return null
  const coded = avifTransformActive.value
    ? inverseAvifTransformPoint(h.x, h.y, info.value.width, info.value.height, avifTransformOps.value)
    : { x: h.x, y: h.y, width: f.width, height: f.height }
  if (coded.x < 0 || coded.y < 0 || coded.x >= f.width || coded.y >= f.height) return null
  const ref = reference.value
  const withDims = (planes: { y: Uint8Array; u: Uint8Array; v: Uint8Array } | undefined) =>
    planes ? { ...planes, width: f.width, height: f.height } : null
  const source = ref
    ? { y: ref.y, u: ref.u, v: ref.v, width: ref.width, height: ref.height }
    : view.value === 'deblocked'
      ? withDims(f.ui?.deblocked)
      : view.value === 'cdef'
        ? withDims(f.ui?.cdef)
        : view.value === 'reconstruction' || view.value === 'y' || view.value === 'cb' || view.value === 'cr' || view.value === 'residual'
          ? withDims(f.ui?.preFilter)
          : view.value === 'prediction'
            ? withDims(f.ui?.prediction)
            : { y: f.y, u: f.u, v: f.v, width: f.width, height: f.height }
  const src = source ?? { y: f.y, u: f.u, v: f.v, width: f.width, height: f.height }
  const mono = f.color.monoChrome
  const ssX = mono ? 0 : f.color.subsamplingX
  const ssY = mono ? 0 : f.color.subsamplingY
  const cw = (src.width + (1 << ssX) - 1) >> ssX
  const sx = Math.min(coded.x, src.width - 1)
  const sy = Math.min(coded.y, src.height - 1)
  const yv = src.y[sy * src.width + sx]!
  const cb = mono ? 0 : src.u[(sy >> ssY) * cw + (sx >> ssX)]!
  const cr = mono ? 0 : src.v[(sy >> ssY) * cw + (sx >> ssX)]!
  const alpha = !mono && alphaPlane.value ? alphaPlane.value[sy * f.width + sx]! : null
  const block = blockAt(coded.x, coded.y)
  const mode = block
    ? block.useIntrabc
      ? `intra block copy from the current frame, DV (${block.mv.row},${block.mv.col})`
      : block.paletteY || block.paletteUv
        ? `palette${block.paletteY ? ` Y ${block.paletteY}` : ''}${block.paletteUv ? ` UV ${block.paletteUv}` : ''} colors`
        : block.isInter
          ? `${AV1_INTER_MODE_NAMES[block.mode] ?? `inter ${block.mode}`} from ${AV1_REF_FRAME_NAMES[block.refFrame] ?? block.refFrame}${block.refFrame1 > 0 ? ` + ${AV1_REF_FRAME_NAMES[block.refFrame1] ?? block.refFrame1}` : ''}, MV (${block.mv.row},${block.mv.col})${block.refFrame1 > 0 ? ` / (${block.mv1.row},${block.mv1.col})` : ''}`
          : `${AV1_INTRA_MODE_NAMES[block.mode] ?? block.mode} luma · UV ${AV1_UV_MODE_NAMES[block.uvMode] ?? block.uvMode}`
    : ''
  return {
    x: coded.x,
    y: coded.y,
    yv,
    cb,
    cr,
    mono,
    alpha,
    block,
    text: block
      ? `block (${block.miRow},${block.miCol}) ${block.width}×${block.height} · ${mode} · tx ${AV1_TX_SIZE_NAMES[block.txSize] ?? block.txSize} ${AV1_TX_TYPE_NAMES[block.txType ?? 0] ?? block.txType} · ${block.skip ? 'skip (no residual)' : 'coded'}`
      : '',
  }
})

function onImageClick({ x, y }: { x: number; y: number }): void {
  const f = frame.value
  if (!f || refView.value !== null) return
  const coded = avifTransformActive.value
    ? inverseAvifTransformPoint(x, y, info.value.width, info.value.height, avifTransformOps.value)
    : { x, y, width: f.width, height: f.height }
  if (coded.x < 0 || coded.y < 0 || coded.x >= f.width || coded.y >= f.height) return
  const block = blockAt(coded.x, coded.y)
  if (!block) return
  timeline.pause()
  timeline.goTo(block.stepIndex)
}
</script>

<template>
  <div data-testid="av1-image-panel" class="flex h-full min-h-0 flex-col gap-2 p-4">
    <template v-if="frame">
      <!-- Reference-role row (the VP9 layout): the frame, then the
           reference types this frame actually uses. -->
      <div v-if="trackHasInter" class="flex flex-wrap items-center gap-1" data-testid="av1-ref-chips">
        <span class="mr-1 shrink-0 text-[10px] uppercase tracking-wider text-slate-600">reference</span>
        <button
          type="button"
          class="rounded-full border px-2 py-0.5 font-mono text-[11px] transition-colors"
          :class="refView === null ? 'border-sky-400 bg-sky-600 text-white' : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
          data-testid="av1-ref-frame"
          title="Show the open coded frame itself"
          @click="fileStore.clearAv1RefView()"
        >frame</button>
        <button
          v-for="chip in refChips"
          :key="chip.type"
          type="button"
          class="rounded-full border px-2 py-0.5 font-mono text-[11px] transition-colors"
          :class="refView === chip.type ? AV1_REF_ACTIVE[chip.type] : AV1_REF_IDLE[chip.type]"
          :data-testid="`av1-ref-${chip.type}`"
          :title="`${chip.name} reference — slot ${chip.slot}${chip.sourceSample !== undefined ? ` (sample ${chip.sourceSample + 1})` : ''}; click to pin, ▸ opens its sample`"
          @click="fileStore.pinAv1Ref(chip.type)"
        >
          {{ chip.name }} · slot {{ chip.slot }}{{ chip.sourceSample !== undefined ? ` · s${chip.sourceSample + 1}` : '' }}
          <span
            v-if="chip.sourceSample !== undefined"
            class="ml-1 cursor-pointer underline"
            @click.stop="openSample(chip.sourceSample!)"
          >▸</span>
        </button>
        <span v-if="refChips.length === 0" class="text-[10px] text-slate-600" data-testid="av1-ref-none">
          this frame is intra-coded — it references nothing
        </span>
      </div>

      <Av1MemberChips
        :sample="sample"
        :pin="fileStore.av1MemberPin"
        :noun="fileStore.model?.kind === 'avif' ? 'tile' : 'coded frame'"
        @update:pin="fileStore.av1MemberPin = $event"
      />

      <!-- One right-aligned toolbar group: conditional residual controls
           grow LEFT of the stable view chips. -->
      <div class="flex items-center gap-2">
        <div
          class="ml-auto flex flex-wrap items-center justify-end gap-1"
          data-testid="av1-view-switcher"
          :class="refView !== null ? 'pointer-events-none opacity-30' : ''"
          :title="refView !== null ? 'a reference picture is a finished frame — the open frame\'s pipeline stages do not apply' : undefined"
        >
          <template v-if="view === 'residual' && refView === null">
            <template v-if="residualMode === 'error'">
              <input
                v-model.number="gainSlider"
                type="range"
                min="0"
                max="100"
                class="w-20"
                data-testid="av1-residual-gain"
                title="Amplify the error tint"
                @input="gainIsAuto = false"
              />
              <button
                type="button"
                class="rounded border border-slate-700 px-1.5 py-0.5 text-[10px] transition-colors"
                :class="gainIsAuto ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
                data-testid="av1-residual-auto"
                title="Auto-gain: the image's 99th-percentile error maps to full intensity"
                @click="useAutoGain"
              >auto ×{{ residualGainAuto.toFixed(1) }}</button>
            </template>
            <div class="flex items-center overflow-hidden rounded border border-slate-700" data-testid="av1-residual-mode">
              <button
                type="button"
                class="px-1.5 py-0.5 text-[10px] transition-colors"
                :class="residualMode === 'error' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
                data-testid="av1-residual-error"
                title="The luma delta, amber +/sky −, amplified"
                @click="residualMode = 'error'"
              >error</button>
              <button
                type="button"
                class="px-1.5 py-0.5 text-[10px] transition-colors"
                :class="residualMode === 'raw' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
                data-testid="av1-residual-raw"
                title="The raw delta bytes (small +δ ≈ black, small −δ ≈ saturated)"
                @click="residualMode = 'raw'"
              >raw</button>
            </div>
          </template>
          <button
            v-for="v in availableViews"
            :key="v"
            type="button"
            class="rounded border px-2 py-0.5 text-[11px] transition-colors"
            :class="view === v ? 'border-sky-500 bg-sky-950/40 text-sky-200' : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
            :title="VIEW_TITLES[v]"
            :data-testid="`av1-view-${v}`"
            @click="view = v"
          >{{ VIEW_LABELS[v] }}</button>
        </div>
      </div>

      <div class="flex min-h-0 flex-1 gap-3" data-testid="av1-image-canvas">
        <div class="flex min-w-0 flex-1 flex-col">
          <PixelCanvas
            :pixels="canvasPixels"
            :info="info"
            :scanlines="scanlines"
            :completed-count="displayCompletedCount"
            :show-current-row="!avifTransformActive"
            :byte-range="null"
            :overlay-paint="!overlayInactive && overlay !== 'off' ? overlayPainter : null"
            hint="scroll = zoom · drag = pan · click a pixel to open its block"
            @pixel-click="onImageClick"
            @hover="hovered = $event"
          />
        </div>

        <div
          class="flex w-36 shrink-0 flex-col gap-2 transition-opacity"
          :class="overlayInactive ? 'pointer-events-none opacity-30' : ''"
          :title="overlayInactive ? (avifTransformActive ? 'display transforms rotate the picture; the macroblock overlay stays in coded orientation and is hidden' : 'the residual stream or a reference picture has no macroblock map over it') : undefined"
          data-testid="av1-overlay-panel"
        >
          <p class="text-[10px] uppercase tracking-wider text-slate-500">macroblock map</p>
          <div class="flex flex-col gap-1">
            <button
              v-for="o in (['off', ...overlayModes] as const)"
              :key="o"
              type="button"
              class="w-full rounded border px-2 py-1 text-left text-[10px] transition-colors"
              :class="overlay === o ? 'border-sky-500 bg-sky-950/40 text-sky-200' : 'border-slate-800 text-slate-400 hover:bg-slate-800'"
              :data-testid="`av1-overlay-${o}`"
              @click="overlay = o"
            >{{ o === 'off' ? 'off' : overlayLabels[o] }}</button>
          </div>
          <div class="min-h-[4.5rem] text-[9px] text-slate-500" data-testid="av1-overlay-legend">
            <template v-if="overlay !== 'off'">
              <p class="mb-1 uppercase tracking-wider">{{ overlay === 'vectors' ? 'reference tint' : overlayLabels[overlay] }}</p>
              <div class="flex flex-wrap gap-x-2 gap-y-1">
                <span v-for="entry in overlayLegend" :key="entry.label" class="flex items-center gap-1">
                  <span class="size-2.5 rounded-[1px] border border-black/30" :style="{ backgroundColor: av1Css(entry.color) }" />
                  {{ entry.label }}
                </span>
              </div>
            </template>
          </div>
          <label class="flex flex-col gap-1 text-[9px] text-slate-500" title="Overlay opacity">
            opacity {{ overlayPct }}%
            <input
              v-model.number="overlayPct"
              type="range"
              min="0"
              max="100"
              step="5"
              class="accent-sky-500"
              data-testid="av1-overlay-opacity"
              :disabled="overlay === 'off'"
            />
          </label>
        </div>
      </div>

      <p class="min-h-[1rem] text-[11px] text-slate-500" data-testid="av1-caption">
        <template v-if="refView !== null">{{ referenceLabel }} — a silently decoded reference picture (no pipeline stages)</template>
        <template v-else>{{ captionTitle }}{{ avifTransformActive ? ` · ${avifTransformLabel(avifTransformOps)}` : '' }}{{ view === 'final' ? ` · display conversion: ${displayLabel}` : '' }}</template>
      </p>

      <div
        class="min-h-[3.25rem] rounded-xl border border-slate-800 bg-slate-950/50 px-3 py-2 text-[11px] text-slate-400"
        data-testid="av1-hover"
      >
        <template v-if="hover">
          <span class="font-mono text-slate-300">({{ hover.x }}, {{ hover.y }})</span>
          <span class="ml-3">{{ hover.mono ? 'alpha' : 'Y' }} <span class="font-mono text-slate-200">{{ hover.yv }}</span></span>
          <template v-if="!hover.mono">
            <span class="ml-2">Cb <span class="font-mono text-slate-200">{{ hover.cb }}</span></span>
            <span class="ml-2">Cr <span class="font-mono text-slate-200">{{ hover.cr }}</span></span>
          </template>
          <span v-if="hover.alpha !== null" class="ml-2">alpha <span class="font-mono text-slate-200">{{ hover.alpha }}</span></span>
          <span class="ml-2 text-slate-600">raw samples from the {{ refView !== null ? 'reference' : view }} view</span>
          <template v-if="hover.block">
            <span class="ml-3 text-slate-500">{{ hover.text }}</span>
          </template>
        </template>
        <span v-else class="text-slate-600">hover the picture for its raw Y/Cb/Cr samples and block mode</span>
      </div>
    </template>
    <p v-else class="text-sm text-slate-500">No AV1 sample is open.</p>
  </div>
</template>