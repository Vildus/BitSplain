<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import type { PngImageInfo } from '@/lib/png/pixels'
import { ADAM7_PASSES, channelsPerPixel } from '@/lib/png/pixels'
import {
  clampPan,
  fitViewport,
  gridVisible,
  highlightRects,
  oneToOneViewport,
  screenToImage,
  zoomAt,
  zoomStep,
  type ScanlineLike,
  type Viewport,
} from '@/lib/png/canvas-math'

const props = withDefaults(defineProps<{
  pixels: Uint8Array
  /** The toolbar's interaction hint, overriding the default (the
   *  default mentions the pixel click-to-jump — true only when the
   *  parent listens to `pixel-click` and jumps the timeline; a panel
   *  that doesn't — the AVC Playback tab shows finished pictures,
   *  nothing to jump to — passes its own honest text). */
  hint?: string
  info: PngImageInfo
  scanlines: (ScanlineLike & { filterType: number })[]
  /** Number of scanlines decoded at the current timeline position. */
  completedCount: number
  /** Draw the amber current-row outline. Off for composite/transformed
   *  views whose reveal is carried by the pixel alpha mask instead. */
  showCurrentRow?: boolean
  /**
   * The filtered byte range the current step is decoding ([start, end)), or
   * null — the live highlight covers the pixels these bytes become.
   */
  byteRange: readonly [number, number] | null
  /**
   * An optional VECTOR overlay, painted over the image on every frame
   * (pan/zoom/hover/reveal): the ctx arrives translated and scaled into
   * IMAGE units, so constant-SCREEN strokes are lineWidth = w / vp.zoom
   * (the ZoomableCanvas convention). Never bake hairlines into the pixel
   * buffer instead — a baked hairline antialiases into dark seams the
   * moment the zoom changes (§6); the AVC panel's motion-vector overlay
   * is the user of this hook. The parent passes a fresh closure (a
   * computed) whenever the overlay's data or state changes; reading
   * timeline state inside the closure is fine — it evaluates at paint
   * time, and the revealed-row repaints ride the completedCount watch.
   */
  overlayPaint?: ((ctx: CanvasRenderingContext2D, vp: { zoom: number }) => void) | null
}>(), {
  showCurrentRow: true,
})

const emit = defineEmits<{
  hover: [pixel: { x: number; y: number } | null]
  pixelClick: [pixel: { x: number; y: number }]
}>()

const containerRef = ref<HTMLElement | null>(null)
const canvasRef = ref<HTMLCanvasElement | null>(null)
const minimapRef = ref<HTMLCanvasElement | null>(null)

const viewport = ref<Viewport>({ offsetX: 0, offsetY: 0, zoom: 1 })
const isPanning = ref(false)
const panStart = ref<{ x: number; y: number; offsetX: number; offsetY: number } | null>(null)
const didPan = ref(false)
const hoveredPixel = ref<{ x: number; y: number } | null>(null)

// --- viewport state ---
const fitted = ref(true)

function containerSize(): { w: number; h: number } {
  const el = containerRef.value
  return { w: el?.clientWidth ?? 0, h: el?.clientHeight ?? 0 }
}

function applyFit(): void {
  const { w, h } = containerSize()
  if (w > 0 && h > 0) {
    viewport.value = fitViewport(w, h, props.info.width, props.info.height)
    fitted.value = true
  }
}

function applyOneToOne(): void {
  viewport.value = oneToOneViewport()
  fitted.value = false
}

function zoomIn(): void {
  const { w, h } = containerSize()
  const next = zoomStep(viewport.value.zoom, 1)
  viewport.value = clampPan(
    zoomAt(viewport.value, w / 2, h / 2, next),
    w,
    h,
    props.info.width,
    props.info.height,
  )
  fitted.value = false
}

function zoomOut(): void {
  const { w, h } = containerSize()
  const next = zoomStep(viewport.value.zoom, -1)
  viewport.value = clampPan(
    zoomAt(viewport.value, w / 2, h / 2, next),
    w,
    h,
    props.info.width,
    props.info.height,
  )
  fitted.value = false
}

function onWheel(event: WheelEvent): void {
  event.preventDefault()
  const rect = containerRef.value?.getBoundingClientRect()
  if (!rect) return
  const screenX = event.clientX - rect.left
  const screenY = event.clientY - rect.top
  const next = zoomStep(viewport.value.zoom, event.deltaY < 0 ? 1 : -1)
  viewport.value = clampPan(
    zoomAt(viewport.value, screenX, screenY, next),
    rect.width,
    rect.height,
    props.info.width,
    props.info.height,
  )
  fitted.value = false
}

function onPointerDown(event: PointerEvent): void {
  if (event.button !== 0) return
  isPanning.value = true
  didPan.value = false
  panStart.value = {
    x: event.clientX,
    y: event.clientY,
    offsetX: viewport.value.offsetX,
    offsetY: viewport.value.offsetY,
  }
  ;(event.target as HTMLElement).setPointerCapture?.(event.pointerId)
}

function onPointerMove(event: PointerEvent): void {
  if (isPanning.value && panStart.value) {
    if (
      Math.abs(event.clientX - panStart.value.x) > 3 ||
      Math.abs(event.clientY - panStart.value.y) > 3
    ) {
      didPan.value = true
    }
    viewport.value = clampPan(
      {
        zoom: viewport.value.zoom,
        offsetX: panStart.value.offsetX + (event.clientX - panStart.value.x),
        offsetY: panStart.value.offsetY + (event.clientY - panStart.value.y),
      },
      containerSize().w,
      containerSize().h,
      props.info.width,
      props.info.height,
    )
    fitted.value = false
    return
  }
  // Hover tracking.
  const rect = containerRef.value?.getBoundingClientRect()
  if (!rect) return
  const image = screenToImage(viewport.value, event.clientX - rect.left, event.clientY - rect.top)
  const x = Math.floor(image.x)
  const y = Math.floor(image.y)
  if (x >= 0 && x < props.info.width && y >= 0 && y < props.info.height) {
    hoveredPixel.value = { x, y }
    emit('hover', { x, y })
  } else if (hoveredPixel.value) {
    hoveredPixel.value = null
    emit('hover', null)
  }
}

function onPointerUp(): void {
  isPanning.value = false
  panStart.value = null
}

function onClick(): void {
  // A pan gesture ends with a click event — don't treat it as a pixel jump.
  if (didPan.value) {
    didPan.value = false
    return
  }
  if (hoveredPixel.value) emit('pixelClick', hoveredPixel.value)
}

// --- painting ---
//
// Performance architecture: the decoded image is composed ONCE per decode
// progress into an offscreen image-sized canvas (via typed-array ImageData
// writes, incrementally — only newly completed scanlines), and every frame
// is a single drawImage blit of that canvas through the zoom/pan transform,
// plus a handful of overlay strokes. Repainting on hover/pan/zoom/timeline
// steps is therefore O(visible grid lines), never O(pixels). This is what
// keeps 1080p images smooth where per-pixel fillRect did not.

let paintFrame: number | null = null

/** Offscreen canvas holding decoded pixels + the undecoded checkerboard. */
let composeCanvas: HTMLCanvasElement | null = null
let composeCtx: CanvasRenderingContext2D | null = null
let composeImage: ImageData | null = null
/** The completedCount the compose canvas currently reflects. */
let composedCount = -1

const CHECKER_A: readonly [number, number, number] = [15, 23, 42] // #0f172a
const CHECKER_B: readonly [number, number, number] = [30, 41, 59] // #1e293b

/** Write one scanline's decoded pixels into the compose ImageData. */
function applyScanline(scanline: (typeof props.scanlines)[number]): void {
  const { width, height, interlaced } = props.info
  const geometry = interlaced ? ADAM7_PASSES[scanline.pass]! : null
  const y = geometry ? geometry.yStart + scanline.rowIndex * geometry.yStep : scanline.rowIndex
  if (y < 0 || y >= height) return
  const data = composeImage!.data
  const pixels = props.pixels
  const xStart = geometry ? geometry.xStart : 0
  const xStep = geometry ? geometry.xStep : 1
  // A view whose data is still computing (or a format that has no
  // pixels for this stage) must not read PAST its buffer: undefined
  // channels become NaN, clamp to 0, and paint opaque black over a
  // perfectly good image. Leave the not-yet-decoded checker instead;
  // the pixels watcher recomposes when the real buffer arrives.
  const rowEnd = (y * width + width) * 4
  if (pixels.length < rowEnd) return
  for (let x = xStart; x < width; x += xStep) {
    const o = (y * width + x) * 4
    // Alpha is composited over the undecoded checkerboard cell beneath:
    // transparent stays the checker (distinct from opaque black), partial
    // alpha blends. Formats with meaningful RGB under full transparency
    // (WebP lossless preserves it) would otherwise "bleed" that RGB.
    const a = pixels[o + 3]!
    if (a === 255) {
      data[o] = pixels[o]!
      data[o + 1] = pixels[o + 1]!
      data[o + 2] = pixels[o + 2]!
    } else {
      const checker = (x + y) & 1 ? CHECKER_B : CHECKER_A
      const t = a / 255
      const inv = 1 - t
      data[o] = pixels[o]! * t + checker[0] * inv
      data[o + 1] = pixels[o + 1]! * t + checker[1] * inv
      data[o + 2] = pixels[o + 2]! * t + checker[2] * inv
    }
    data[o + 3] = 255
  }
}

/** Full rebuild of the compose canvas (new image, or scrubbed backwards). */
function recomposeAll(): void {
  const { width, height } = props.info
  if (!composeCanvas || composeCanvas.width !== width || composeCanvas.height !== height) {
    composeCanvas = document.createElement('canvas')
    composeCanvas.width = width
    composeCanvas.height = height
    composeCtx = composeCanvas.getContext('2d')
    if (!composeCtx) return // jsdom: no 2D context; E2E does real pixels.
    composeImage = composeCtx.createImageData(width, height)
  }
  if (!composeCtx || !composeImage) return
  const data = composeImage.data
  const total = width * height
  for (let i = 0; i < total; i++) {
    const o = i * 4
    const checker = (((i % width) + ((i / width) | 0)) & 1) === 0 ? CHECKER_A : CHECKER_B
    data[o] = checker[0]
    data[o + 1] = checker[1]
    data[o + 2] = checker[2]
    data[o + 3] = 255
  }
  composedCount = 0
  for (let i = 0; i < props.completedCount; i++) {
    const scanline = props.scanlines[i]
    if (!scanline) break
    applyScanline(scanline)
    composedCount = i + 1
  }
  composeCtx.putImageData(composeImage, 0, 0)
}

/** Bring the compose canvas up to date (incremental when possible). */
function syncCompose(): void {
  if (!composeCanvas || !composeCtx || !composeImage) {
    recomposeAll()
    return
  }
  if (props.completedCount === composedCount) return
  if (props.completedCount < composedCount) {
    recomposeAll() // scrubbed backwards
    return
  }
  // Forward: only the newly completed scanlines.
  let dirtyMinY = Number.POSITIVE_INFINITY
  let dirtyMaxY = Number.NEGATIVE_INFINITY
  const rowOf = (scanline: (typeof props.scanlines)[number]): number => {
    const geometry = props.info.interlaced ? ADAM7_PASSES[scanline.pass]! : null
    return geometry ? geometry.yStart + scanline.rowIndex * geometry.yStep : scanline.rowIndex
  }
  for (let i = composedCount; i < props.completedCount; i++) {
    const scanline = props.scanlines[i]
    if (!scanline) break
    applyScanline(scanline)
    const y = rowOf(scanline)
    if (y >= 0 && y < props.info.height) {
      dirtyMinY = Math.min(dirtyMinY, y)
      dirtyMaxY = Math.max(dirtyMaxY, y)
    }
    composedCount = i + 1
  }
  if (dirtyMinY <= dirtyMaxY) {
    // Dirty-rect upload: only the rows that actually changed.
    composeCtx.putImageData(
      composeImage,
      0,
      0,
      0,
      dirtyMinY,
      composeImage.width,
      dirtyMaxY - dirtyMinY + 1,
    )
  }
}

function invalidateCompose(): void {
  composeCanvas = null
  composeCtx = null
  composeImage = null
  composedCount = -1
}

function paint(): void {
  paintFrame = null
  const canvas = canvasRef.value
  if (!canvas) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return // jsdom: no 2D context; E2E does real pixel verification.

  const { info } = props
  const { offsetX, offsetY, zoom } = viewport.value
  const dpr = window.devicePixelRatio || 1

  // The main canvas is container-sized; the image is transformed into it.
  const cssW = Math.max(1, Math.round(containerSize().w))
  const cssH = Math.max(1, Math.round(containerSize().h))
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr)
    canvas.height = Math.round(cssH * dpr)
  }

  syncCompose()

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssW, cssH)

  // One blit for the whole image, nearest-neighbour at zoom ≥ 1.
  if (composeCanvas) {
    ctx.imageSmoothingEnabled = zoom < 1
    ctx.drawImage(composeCanvas, offsetX, offsetY, info.width * zoom, info.height * zoom)
    ctx.imageSmoothingEnabled = true
  }

  // Overlays share the image's exact scale (the blit above). They must NOT
  // clamp the scale to ≥1: at zoom < 1 the image shrinks with margins around
  // it, and clamped overlays would draw at 1 px/pixel — overflowing the image
  // and offset from the cursor (the "two divergent scales" bug).
  const px = zoom
  const imgW = info.width * px

  // Pixel grid at high zoom (under the highlight overlays), clipped to the
  // visible image range so it stays O(visible), not O(image).
  if (gridVisible(zoom)) {
    const x0 = Math.max(0, Math.floor(-offsetX / px))
    const x1 = Math.min(info.width, Math.ceil((cssW - offsetX) / px))
    const y0 = Math.max(0, Math.floor(-offsetY / px))
    const y1 = Math.min(info.height, Math.ceil((cssH - offsetY) / px))
    const lines = (from: number, to: number, step: number, vertical: boolean) => {
      ctx.beginPath()
      for (let v = from; v <= to; v += step) {
        const s = Math.round((vertical ? offsetX : offsetY) + v * px) + 0.5
        if (vertical) {
          ctx.moveTo(s, Math.max(0, offsetY + y0 * px))
          ctx.lineTo(s, Math.min(cssH, offsetY + y1 * px))
        } else {
          ctx.moveTo(Math.max(0, offsetX + x0 * px), s)
          ctx.lineTo(Math.min(cssW, offsetX + x1 * px), s)
        }
      }
      ctx.stroke()
    }
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)'
    ctx.lineWidth = 1
    lines(x0, x1, 1, true)
    lines(y0, y1, 1, false)
    // Chunk lines every 8 px, stronger.
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.7)'
    lines(Math.ceil(x0 / 8) * 8, x1, 8, true)
    lines(Math.ceil(y0 / 8) * 8, y1, 8, false)
  }

  // The optional VECTOR overlay, painted per frame in image units —
  // ABOVE the pixel grid, UNDER the timeline affordances (the scanline
  // glow, the live-decode highlight, the hover outline).
  if (props.overlayPaint) {
    ctx.save()
    ctx.translate(offsetX, offsetY)
    ctx.scale(px, px)
    props.overlayPaint(ctx, { zoom: px })
    ctx.restore()
  }

  // Current scanline highlight: the most recently completed one glows amber.
  if (props.showCurrentRow !== false && props.completedCount > 0) {
    const s = props.scanlines[props.completedCount - 1]!
    const geometry = info.interlaced ? ADAM7_PASSES[s.pass]! : null
    const y = geometry ? geometry.yStart + s.rowIndex * geometry.yStep : s.rowIndex
    ctx.strokeStyle = '#fbbf24'
    ctx.lineWidth = Math.max(1.5, px * 0.15)
    ctx.strokeRect(offsetX, offsetY + y * px, imgW, px)
  }

  // Live decode highlight: the pixels the current step is writing (a literal
  // lights one pixel; a long match lights a strip, possibly across rows).
  if (props.byteRange) {
    const rects = highlightRects(props.byteRange[0], props.byteRange[1], props.scanlines, {
      width: info.width,
      height: info.height,
      bitDepth: info.bitDepth,
      channels: channelsPerPixel(info.colorType),
      interlaced: info.interlaced,
    })
    ctx.fillStyle = 'rgba(56, 189, 248, 0.55)'
    for (const rect of rects) {
      // At heavy zoom-out the highlight keeps a minimum visible size so the
      // decode position never disappears.
      ctx.fillRect(
        offsetX + rect.x * px,
        offsetY + rect.y * px,
        Math.max(2, rect.w * px),
        Math.max(2, px),
      )
    }
  }

  // Hovered pixel outline.
  if (hoveredPixel.value) {
    ctx.strokeStyle = '#38bdf8'
    ctx.lineWidth = 2
    ctx.strokeRect(
      offsetX + hoveredPixel.value.x * px,
      offsetY + hoveredPixel.value.y * px,
      px,
      px,
    )
  }

  const minimap = minimapRef.value
  if (minimap) paintMinimap(minimap)
}

function paintMinimap(minimap: HTMLCanvasElement): void {
  const ctx = minimap.getContext('2d')
  if (!ctx || !composeCanvas) return
  const { info } = props
  const maxW = 140
  const maxH = 100
  const scale = Math.min(maxW / info.width, maxH / info.height)
  const w = Math.max(1, Math.round(info.width * scale))
  const h = Math.max(1, Math.round(info.height * scale))
  if (minimap.width !== w || minimap.height !== h) {
    minimap.width = w
    minimap.height = h
  }
  ctx.clearRect(0, 0, w, h)
  ctx.imageSmoothingEnabled = true
  ctx.drawImage(composeCanvas, 0, 0, w, h)
  // Viewport rectangle.
  const rect = containerRef.value?.getBoundingClientRect()
  if (rect) {
    const { offsetX, offsetY, zoom } = viewport.value
    const visibleLeft = Math.max(0, -offsetX / zoom)
    const visibleTop = Math.max(0, -offsetY / zoom)
    const visibleW = Math.min(info.width, rect.width / zoom)
    const visibleH = Math.min(info.height, rect.height / zoom)
    ctx.strokeStyle = '#38bdf8'
    ctx.lineWidth = 1
    ctx.strokeRect(visibleLeft * scale, visibleTop * scale, visibleW * scale, visibleH * scale)
  }
}

function requestPaint(): void {
  if (paintFrame !== null) return
  paintFrame = requestAnimationFrame(paint)
}

// Repaint triggers — individual sources, never a deep watch over the pixel
// buffer (deep-watching a multi-megabyte Uint8Array was itself a frame cost).
watch(viewport, requestPaint)
watch(() => props.completedCount, requestPaint)
watch(() => props.byteRange, requestPaint)
watch(() => props.overlayPaint, requestPaint)
watch(hoveredPixel, requestPaint)
// A new image (pixels or dimensions) invalidates the compose cache.
// Only a GEOMETRY change re-fits: a new pixel buffer (a view switch,
// an overlay, the gain slider) keeps the zoom — nothing is more
// disorienting than the viewport snapping back on every toggle.
watch(
  () => [props.pixels, props.info.width, props.info.height] as const,
  (next, prev) => {
    invalidateCompose()
    if (next[1] !== prev[1] || next[2] !== prev[2]) applyFit()
    requestPaint()
  },
)

const zoomLabel = computed(() => {
  const zoom = viewport.value.zoom
  return zoom >= 1 ? `×${zoom >= 10 ? Math.round(zoom) : zoom.toFixed(1)}` : `${Math.round(zoom * 100)}%`
})

// Resize observer keeps fit mode correct.
let resizeObserver: ResizeObserver | null = null
onMounted(() => {
  applyFit()
  requestPaint()
  if (containerRef.value && 'ResizeObserver' in window) {
    resizeObserver = new ResizeObserver(() => {
      if (fitted.value) applyFit()
      requestPaint()
    })
    resizeObserver.observe(containerRef.value)
  }
})
onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  if (paintFrame !== null) cancelAnimationFrame(paintFrame)
})
</script>

<template>
  <div class="relative flex min-h-0 flex-1 flex-col">
    <!-- Toolbar -->
    <div class="mb-1 flex items-center gap-1 text-[11px] text-slate-500" data-testid="canvas-toolbar">
      <button
        type="button"
        class="rounded bg-slate-800 px-1.5 py-0.5 hover:bg-slate-700"
        title="Zoom out"
        data-testid="zoom-out"
        @click="zoomOut"
      >
        −
      </button>
      <span class="w-12 text-center tabular-nums text-slate-400" data-testid="zoom-label">{{ zoomLabel }}</span>
      <button
        type="button"
        class="rounded bg-slate-800 px-1.5 py-0.5 hover:bg-slate-700"
        title="Zoom in"
        data-testid="zoom-in"
        @click="zoomIn"
      >
        +
      </button>
      <button
        type="button"
        class="rounded bg-slate-800 px-1.5 py-0.5 hover:bg-slate-700"
        title="Fit to view"
        data-testid="zoom-fit"
        @click="applyFit"
      >
        fit
      </button>
      <button
        type="button"
        class="rounded bg-slate-800 px-1.5 py-0.5 hover:bg-slate-700"
        title="Actual size (1 image px = 1 screen px)"
        data-testid="zoom-100"
        @click="applyOneToOne"
      >
        1:1
      </button>
      <span class="ml-2 text-slate-600">{{ hint ?? 'scroll = zoom · drag = pan · click a pixel to jump' }}</span>
    </div>

    <!-- Canvas viewport -->
    <div
      ref="containerRef"
      class="relative min-h-0 flex-1 overflow-hidden rounded-xl border border-slate-800 bg-slate-950"
      data-testid="pixel-canvas-container"
      :data-zoom="viewport.zoom"
      :data-offset-x="viewport.offsetX"
      :data-offset-y="viewport.offsetY"
      @wheel="onWheel"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointerleave="onPointerUp"
      @click="onClick"
    >
      <canvas
        ref="canvasRef"
        data-testid="image-canvas"
        class="absolute inset-0 h-full w-full"
        :style="{ cursor: isPanning ? 'grabbing' : 'crosshair' }"
      />
      <!-- Minimap overlay -->
      <div class="absolute bottom-2 right-2 rounded border border-slate-700 bg-slate-950/90 p-1" data-testid="minimap">
        <canvas ref="minimapRef" data-testid="minimap-canvas" class="block" />
      </div>
    </div>
  </div>
</template>
