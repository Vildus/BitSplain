<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import type { PngImageInfo } from '@/lib/png/pixels'
import { ADAM7_PASSES, channelsPerPixel } from '@/lib/png/pixels'
import {
  clampPan,
  fitViewport,
  gridVisible,
  oneToOneViewport,
  pixelCursor,
  screenToImage,
  zoomAt,
  zoomStep,
  type ScanlineLike,
  type Viewport,
} from '@/lib/png/canvas-math'

const props = defineProps<{
  pixels: Uint8Array
  info: PngImageInfo
  scanlines: (ScanlineLike & { filterType: number })[]
  /** Number of scanlines decoded at the current timeline position. */
  completedCount: number
  /** Live filtered-stream cursor (byte offset), or null. */
  byteOffset: number | null
}>()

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
let lastPaintedCount = -1
let paintFrame: number | null = null

/** Which pixels are decoded: 1 per decoded pixel (interlace-accurate). */
let decodedMask: Uint8Array | null = null

function rebuildMask(): void {
  const total = props.info.width * props.info.height
  if (!decodedMask || decodedMask.length !== total) {
    decodedMask = new Uint8Array(total)
  } else {
    decodedMask.fill(0)
  }
  for (let i = 0; i < props.completedCount; i++) {
    const s = props.scanlines[i]
    if (!s) break
    const geometry = props.info.interlaced ? ADAM7_PASSES[s.pass]! : { xStart: 0, yStart: 0, xStep: 1, yStep: 1 }
    const y = geometry.yStart + s.rowIndex * geometry.yStep
    if (y >= props.info.height) continue
    for (let x = geometry.xStart; x < props.info.width; x += geometry.xStep) {
      decodedMask[y * props.info.width + x] = 1
    }
  }
}

function paint(): void {
  paintFrame = null
  const canvas = canvasRef.value
  const minimap = minimapRef.value
  if (!canvas) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return // jsdom: no 2D context; E2E does real pixel verification.

  const { info, pixels } = props
  const zoom = viewport.value.zoom
  const dpr = window.devicePixelRatio || 1
  const cssW = Math.max(1, Math.round(info.width * zoom))
  const cssH = Math.max(1, Math.round(info.height * zoom))
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr)
    canvas.height = Math.round(cssH * dpr)
  }
  canvas.style.width = `${cssW}px`
  canvas.style.height = `${cssH}px`

  if (props.completedCount !== lastPaintedCount) {
    rebuildMask()
    lastPaintedCount = props.completedCount
  }

  // Draw pixel by pixel at the current zoom (image → canvas transform).
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssW, cssH)

  const showGrid = gridVisible(zoom)
  const px = Math.max(1, zoom)
  const mask = decodedMask!

  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      const idx = y * info.width + x
      if (mask[idx]) {
        const offset = idx * 4
        ctx.fillStyle = `rgb(${pixels[offset]}, ${pixels[offset + 1]}, ${pixels[offset + 2]})`
        ctx.fillRect(x * px, y * px, px, px)
      } else {
        // Undecoded: dark checkerboard.
        ctx.fillStyle = ((x + y) & 1) === 0 ? '#0f172a' : '#1e293b'
        ctx.fillRect(x * px, y * px, px, px)
      }
    }
  }

  // Pixel grid at high zoom (under the highlight overlays).
  if (showGrid) {
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)'
    ctx.lineWidth = 1
    ctx.beginPath()
    for (let x = 0; x <= info.width; x++) {
      const sx = Math.round(x * px) + 0.5
      ctx.moveTo(sx, 0)
      ctx.lineTo(sx, cssH)
    }
    for (let y = 0; y <= info.height; y++) {
      const sy = Math.round(y * px) + 0.5
      ctx.moveTo(0, sy)
      ctx.lineTo(cssW, sy)
    }
    ctx.stroke()
    // Chunk lines every 8 px, stronger.
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.7)'
    ctx.beginPath()
    for (let x = 0; x <= info.width; x += 8) {
      const sx = Math.round(x * px) + 0.5
      ctx.moveTo(sx, 0)
      ctx.lineTo(sx, cssH)
    }
    for (let y = 0; y <= info.height; y += 8) {
      const sy = Math.round(y * px) + 0.5
      ctx.moveTo(0, sy)
      ctx.lineTo(cssW, sy)
    }
    ctx.stroke()
  }

  // Current scanline highlight: the most recently completed one glows amber.
  if (props.completedCount > 0) {
    const s = props.scanlines[props.completedCount - 1]!
    const geometry = info.interlaced ? ADAM7_PASSES[s.pass]! : { xStart: 0, yStart: 0, xStep: 1, yStep: 1 }
    const y = geometry.yStart + s.rowIndex * geometry.yStep
    ctx.strokeStyle = '#fbbf24'
    ctx.lineWidth = Math.max(1.5, px * 0.15)
    ctx.strokeRect(0, y * px, cssW, px)
  }

  // Live within-row byte cursor.
  if (props.byteOffset !== null) {
    const cursor = pixelCursor(props.byteOffset, props.scanlines, {
      width: info.width,
      height: info.height,
      bitDepth: info.bitDepth,
      channels: channelsPerPixel(info.colorType),
      interlaced: info.interlaced,
    })
    if (cursor) {
      ctx.fillStyle = 'rgba(56, 189, 248, 0.9)'
      ctx.fillRect(cursor.x * px, cursor.y * px, Math.max(2, px * 0.2), px)
    }
  }

  // Hovered pixel outline.
  if (hoveredPixel.value) {
    ctx.strokeStyle = '#38bdf8'
    ctx.lineWidth = 2
    ctx.strokeRect(hoveredPixel.value.x * px, hoveredPixel.value.y * px, px, px)
  }

  // Minimap.
  if (minimap) {
    paintMinimap(minimap)
  }
}

function paintMinimap(minimap: HTMLCanvasElement): void {
  const ctx = minimap.getContext('2d')
  if (!ctx) return
  const { info, pixels } = props
  const maxW = 140
  const maxH = 100
  const scale = Math.min(maxW / info.width, maxH / info.height)
  minimap.width = Math.max(1, Math.round(info.width * scale))
  minimap.height = Math.max(1, Math.round(info.height * scale))
  ctx.clearRect(0, 0, minimap.width, minimap.height)
  ctx.fillStyle = '#0f172a'
  ctx.fillRect(0, 0, minimap.width, minimap.height)
  const mask = decodedMask!
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      const idx = y * info.width + x
      if (mask[idx]) {
        const offset = idx * 4
        ctx.fillStyle = `rgb(${pixels[offset]}, ${pixels[offset + 1]}, ${pixels[offset + 2]})`
        ctx.fillRect(x * scale, y * scale, Math.max(1, scale), Math.max(1, scale))
      }
    }
  }
  // Viewport rectangle.
  const rect = containerRef.value?.getBoundingClientRect()
  const canvasRect = canvasRef.value?.getBoundingClientRect()
  if (rect && canvasRect) {
    const visibleLeft = Math.max(0, (rect.left - canvasRect.left) / viewport.value.zoom)
    const visibleTop = Math.max(0, (rect.top - canvasRect.top) / viewport.value.zoom)
    const visibleW = Math.min(info.width, rect.width / viewport.value.zoom)
    const visibleH = Math.min(info.height, rect.height / viewport.value.zoom)
    ctx.strokeStyle = '#38bdf8'
    ctx.lineWidth = 1
    ctx.strokeRect(visibleLeft * scale, visibleTop * scale, visibleW * scale, visibleH * scale)
  }
}

function requestPaint(): void {
  if (paintFrame !== null) return
  paintFrame = requestAnimationFrame(paint)
}

watch(
  () => [viewport.value, props.completedCount, props.byteOffset, hoveredPixel.value, props.pixels],
  requestPaint,
  { deep: true },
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
      <span class="ml-2 text-slate-600">scroll = zoom · drag = pan · click a pixel to jump</span>
    </div>

    <!-- Canvas viewport -->
    <div
      ref="containerRef"
      class="relative min-h-0 flex-1 overflow-hidden rounded-xl border border-slate-800 bg-slate-950"
      data-testid="pixel-canvas-container"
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
        class="absolute"
        :style="{
          left: `${viewport.offsetX}px`,
          top: `${viewport.offsetY}px`,
          imageRendering: viewport.zoom < 3 ? 'pixelated' : 'auto',
          cursor: isPanning ? 'grabbing' : 'crosshair',
        }"
      />
      <!-- Minimap overlay -->
      <div class="absolute bottom-2 right-2 rounded border border-slate-700 bg-slate-950/90 p-1" data-testid="minimap">
        <canvas ref="minimapRef" data-testid="minimap-canvas" class="block" />
      </div>
    </div>
  </div>
</template>
