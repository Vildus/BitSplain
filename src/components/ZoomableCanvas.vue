<script setup lang="ts">
/**
 * The shared zoomable image canvas: PixelCanvas's viewport conventions
 * (wheel ×1.25 toward the cursor, drag pan, fit / 1:1 buttons, minimap
 * with the viewport rect, pixel grid at high zoom), with the content
 * painted by a callback prop in IMAGE coordinates (the transform is
 * pre-applied).
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'

import {
  GRID_THRESHOLD,
  fitScale,
  screenToImage,
  zoomAt,
  zoomStep,
  type Viewport,
} from '@/lib/png/canvas-math'

const props = defineProps<{
  imageWidth: number
  imageHeight: number
  /** Content painter: image-space coordinates, transform pre-applied. */
  paint: (ctx: CanvasRenderingContext2D, viewport: Viewport) => void
  /** Minimap content painter: whole image, no transform. */
  paintMinimap?: (ctx: CanvasRenderingContext2D) => void
}>()

const emit = defineEmits<{
  /** A click (not a drag) at image coordinates. */
  imageClick: [{ x: number; y: number }]
  /** Hover at image coordinates (null when leaving the canvas). */
  imageHover: [{ x: number; y: number } | null]
}>()

const containerRef = ref<HTMLDivElement | null>(null)
const canvasRef = ref<HTMLCanvasElement | null>(null)
const minimapRef = ref<HTMLCanvasElement | null>(null)
const viewport = ref<Viewport>({ offsetX: 0, offsetY: 0, zoom: 1 })
/** The minimap size (the image aspect, capped). */
const minimapSize = ref({ w: 96, h: 96 })

let paintFrame: number | null = null

function containerSize(): { w: number; h: number } {
  const el = containerRef.value
  return { w: el?.clientWidth ?? 300, h: el?.clientHeight ?? 200 }
}

function applyFit(): void {
  const { w, h } = containerSize()
  const zoom = fitScale(w, h, props.imageWidth, props.imageHeight)
  viewport.value = {
    zoom,
    offsetX: (w - props.imageWidth * zoom) / 2,
    offsetY: (h - props.imageHeight * zoom) / 2,
  }
}

function applyOneToOne(): void {
  const { w, h } = containerSize()
  viewport.value = {
    zoom: 1,
    offsetX: (w - props.imageWidth) / 2,
    offsetY: (h - props.imageHeight) / 2,
  }
}

function zoomIn(): void {
  const { w, h } = containerSize()
  const next = zoomStep(viewport.value.zoom, 1)
  viewport.value = zoomAt(viewport.value, w / 2, h / 2, next)
}

function zoomOut(): void {
  const { w, h } = containerSize()
  const next = zoomStep(viewport.value.zoom, -1)
  viewport.value = zoomAt(viewport.value, w / 2, h / 2, next)
}

// The pointer's last CLIENT position, so a viewport change under a
// stationary cursor (wheel zoom, drag pan, fit/1:1) can re-hit-test
// the image coordinate. Without it the hover readout/outline keeps
// the MB from BEFORE the zoom — the "white highlight is stuck"
// glitch. `pointerInside` gates emission to the canvas.
let lastPointer: { clientX: number; clientY: number } | null = null
let pointerInside = false

function emitHoverAt(clientX: number, clientY: number): void {
  const canvas = canvasRef.value
  if (!canvas || !pointerInside) return
  const rect = canvas.getBoundingClientRect()
  const { x, y } = screenToImage(viewport.value, clientX - rect.left, clientY - rect.top)
  emit('imageHover', { x: Math.floor(x), y: Math.floor(y) })
}

function emitHoverFromLastPointer(): void {
  if (!lastPointer) return
  emitHoverAt(lastPointer.clientX, lastPointer.clientY)
}

function onWheel(event: WheelEvent): void {
  event.preventDefault()
  const canvas = canvasRef.value
  if (!canvas) return
  lastPointer = { clientX: event.clientX, clientY: event.clientY }
  pointerInside = true
  const rect = canvas.getBoundingClientRect()
  const screenX = event.clientX - rect.left
  const screenY = event.clientY - rect.top
  const next = zoomStep(viewport.value.zoom, event.deltaY < 0 ? 1 : -1)
  viewport.value = zoomAt(viewport.value, screenX, screenY, next)
  emitHoverAt(event.clientX, event.clientY)
}

// ---- drag pan ----
let dragging = false
let dragMoved = false
let dragStart = { x: 0, y: 0 }
let dragOrigin = { x: 0, y: 0 }

function onPointerDown(event: PointerEvent): void {
  if (event.button !== 0) return
  lastPointer = { clientX: event.clientX, clientY: event.clientY }
  pointerInside = true
  dragging = true
  dragMoved = false
  dragStart = { x: event.clientX, y: event.clientY }
  dragOrigin = { x: viewport.value.offsetX, y: viewport.value.offsetY }
  ;(event.target as HTMLElement).setPointerCapture?.(event.pointerId)
}

function onPointerMove(event: PointerEvent): void {
  lastPointer = { clientX: event.clientX, clientY: event.clientY }
  pointerInside = true
  if (!dragging) {
    emitHoverAt(event.clientX, event.clientY)
    return
  }
  const dx = event.clientX - dragStart.x
  const dy = event.clientY - dragStart.y
  if (Math.abs(dx) + Math.abs(dy) > 3) dragMoved = true
  viewport.value = { ...viewport.value, offsetX: dragOrigin.x + dx, offsetY: dragOrigin.y + dy }
  // The viewport watch re-emits the hover; do it here too so the
  // hover follows the drag even if the watcher's flush is deferred.
  emitHoverAt(event.clientX, event.clientY)
}

function onPointerEnter(event: PointerEvent): void {
  lastPointer = { clientX: event.clientX, clientY: event.clientY }
  pointerInside = true
  emitHoverAt(event.clientX, event.clientY)
}

function onPointerLeave(): void {
  pointerInside = false
  lastPointer = null
  emit('imageHover', null)
}

function onPointerUp(event: PointerEvent): void {
  if (!dragging) return
  dragging = false
  if (!dragMoved) {
    // A click: report image coordinates.
    const canvas = canvasRef.value
    if (canvas) {
      const rect = canvas.getBoundingClientRect()
      const { x, y } = screenToImage(
        viewport.value,
        event.clientX - rect.left,
        event.clientY - rect.top,
      )
      if (x >= 0 && y >= 0 && x < props.imageWidth && y < props.imageHeight) {
        emit('imageClick', { x: Math.floor(x), y: Math.floor(y) })
      }
    }
  }
}

// ---- painting ----
function repaint(): void {
  paintFrame = null
  const canvas = canvasRef.value
  if (!canvas) return
  // A HIDDEN canvas (display:none) reports 0×0 client size: painting
  // would flap the backing store to the 300×200 fallback. Skip — the
  // ResizeObserver repaints at the real size on show. (jsdom has no
  // ResizeObserver and reports 0 everywhere: keep its fallback paint.)
  if (typeof ResizeObserver !== 'undefined' && canvas.clientWidth === 0 && canvas.clientHeight === 0) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return // jsdom
  const dpr = window.devicePixelRatio || 1
  const cssW = canvas.clientWidth || 300
  const cssH = canvas.clientHeight || 200
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr)
    canvas.height = Math.round(cssH * dpr)
  }
  const { zoom, offsetX, offsetY } = viewport.value
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.fillStyle = '#0b1220'
  ctx.fillRect(0, 0, cssW, cssH)
  ctx.setTransform(dpr * zoom, 0, 0, dpr * zoom, dpr * offsetX, dpr * offsetY)
  ctx.imageSmoothingEnabled = zoom < 1

  props.paint(ctx, viewport.value)

  // The pixel grid at high zoom — CLIPPED to the visible image range
  // (the unclipped loop drew every line in the image on every paint:
  // fine at 4 px per macroblock, a 1280×720 vector map would stroke
  // 2000 lines per repaint).
  if (zoom >= GRID_THRESHOLD) {
    ctx.save()
    ctx.imageSmoothingEnabled = false
    ctx.lineWidth = 1 / zoom
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)'
    const vx0 = Math.max(0, Math.floor(-offsetX / zoom))
    const vx1 = Math.min(props.imageWidth, Math.ceil((cssW - offsetX) / zoom))
    const vy0 = Math.max(0, Math.floor(-offsetY / zoom))
    const vy1 = Math.min(props.imageHeight, Math.ceil((cssH - offsetY) / zoom))
    for (let x = vx0; x <= vx1; x++) {
      ctx.beginPath()
      ctx.moveTo(x, 0)
      ctx.lineTo(x, props.imageHeight)
      ctx.stroke()
    }
    for (let y = vy0; y <= vy1; y++) {
      ctx.beginPath()
      ctx.moveTo(0, y)
      ctx.lineTo(props.imageWidth, y)
      ctx.stroke()
    }
    ctx.restore()
  }

  // The minimap.
  const mini = minimapRef.value
  if (mini) {
    const mctx = mini.getContext('2d')
    if (mctx) {
      mctx.setTransform(1, 0, 0, 1, 0, 0)
      mctx.fillStyle = '#0b1220'
      mctx.fillRect(0, 0, minimapSize.value.w, minimapSize.value.h)
      const scale = Math.min(
        minimapSize.value.w / props.imageWidth,
        minimapSize.value.h / props.imageHeight,
      )
      mctx.save()
      mctx.scale(scale, scale)
      props.paintMinimap?.(mctx)
      mctx.restore()
      // The viewport rectangle.
      const vw = (cssW / zoom) * scale
      const vh = (cssH / zoom) * scale
      const vx = (-offsetX / zoom) * scale
      const vy = (-offsetY / zoom) * scale
      mctx.strokeStyle = '#38bdf8'
      mctx.lineWidth = 1
      mctx.strokeRect(vx, vy, vw, vh)
    }
  }
}

function requestRepaint(): void {
  if (paintFrame !== null) return
  paintFrame = requestAnimationFrame(repaint)
}

watch([viewport, () => props.imageWidth, () => props.imageHeight], () => {
  // The image moved under a stationary cursor (wheel, pan, fit, 1:1):
  // re-hit-test so hover-driven outlines follow the cursor instead of
  // keeping the pre-zoom macroblock.
  emitHoverFromLastPointer()
  // Size the minimap to the image aspect.
  const aspect = props.imageWidth / Math.max(1, props.imageHeight)
  minimapSize.value =
    aspect >= 1 ? { w: 96, h: Math.max(24, Math.round(96 / aspect)) } : { w: Math.max(24, Math.round(96 * aspect)), h: 96 }
  requestRepaint()
})

let resizeObserver: ResizeObserver | null = null
let lastContainer = { w: 0, h: 0 }
onMounted(() => {
  applyFit()
  lastContainer = containerSize()
  if (containerRef.value && typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      // A GEOMETRY change re-fits (the PixelCanvas rule: refit on
      // geometry, repaint only on buffer changes). The old behavior —
      // repaint but never refit — kept the viewport fitted to a
      // container that no longer existed: the anatomy section
      // appearing below the canvas shrank it mid-walk, the map drew
      // cropped, and clicks mapped through the stale fit onto the
      // wrong macroblock.
      const size = containerSize()
      // A HIDDEN container (display:none — a v-show'd canvas behind
      // the sibling view) reports 0×0. That is not a geometry change
      // the user made: ignore it and keep the viewport (and the
      // zero-size in lastContainer) — otherwise the show transition
      // (0×0 → the same real size) would be counted as a change and
      // re-fit, resetting the zoom on every view switch.
      if (size.w === 0 || size.h === 0) return
      if (size.w !== lastContainer.w || size.h !== lastContainer.h) {
        lastContainer = size
        applyFit()
      } else {
        requestRepaint()
      }
    })
    resizeObserver.observe(containerRef.value)
  }
  requestRepaint()
})
onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  if (paintFrame !== null) cancelAnimationFrame(paintFrame)
})

defineExpose({ applyFit, repaint: requestRepaint })
</script>

<template>
  <div ref="containerRef" class="relative min-h-0 flex-1 overflow-hidden rounded-lg border border-slate-800 bg-slate-950" data-testid="zoomable-canvas">
    <canvas
      ref="canvasRef"
      class="absolute inset-0 h-full w-full touch-none"
      :style="{ cursor: 'grab' }"
      @wheel="onWheel"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointerenter="onPointerEnter"
      @pointerleave="onPointerLeave"
    />
    <!-- Controls. -->
    <div class="absolute left-2 top-2 flex gap-1">
      <button
        v-for="action of [
          { id: 'fit', label: 'fit', fn: applyFit },
          { id: '1-1', label: '1:1', fn: applyOneToOne },
          { id: 'in', label: '+', fn: zoomIn },
          { id: 'out', label: '−', fn: zoomOut },
        ]"
        :key="action.id"
        type="button"
        class="rounded bg-slate-800/90 px-2 py-0.5 text-[10px] text-slate-200 hover:bg-slate-700"
        :data-testid="`zoom-${action.id}`"
        @click="action.fn()"
      >
        {{ action.label }}
      </button>
    </div>
    <!-- The zoom readout. -->
    <span
      class="absolute right-2 top-2 rounded bg-slate-900/90 px-1.5 py-0.5 font-mono text-[10px] text-slate-400"
      data-testid="zoom-ratio"
    >
      {{ viewport.zoom >= 1 ? `${viewport.zoom.toFixed(1)}×` : `${viewport.zoom.toFixed(2)}×` }}
    </span>
    <!-- The minimap. -->
    <canvas
      ref="minimapRef"
      class="absolute bottom-2 right-2 rounded border border-slate-700 bg-slate-950"
      :width="minimapSize.w"
      :height="minimapSize.h"
      data-testid="zoomable-minimap"
    />
  </div>
</template>
