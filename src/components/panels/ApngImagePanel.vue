<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'

import PixelCanvas from '@/components/PixelCanvas.vue'
import { ADAM7_PASSES } from '@/lib/png/pixels'
import { apngBlendName, apngDisposeName } from '@/lib/png/apng'
import type { PngFrameModel } from '@/lib/png/apng-types'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => {
  const m = fileStore.model
  return m?.kind === 'png' ? m : null
})
const animation = computed(() => model.value?.animation ?? null)
const frame = computed<PngFrameModel | null>(() => fileStore.activeApngFrame)
const view = computed(() => fileStore.activeApngView)
const isDefault = computed(() => view.value === 'default' || frame.value?.index === -1)
const separateDefault = computed(() => animation.value?.defaultImageIsFrame0 === false)

const viewMode = ref<'canvas' | 'frame'>('canvas')
const hovered = ref<{ x: number; y: number } | null>(null)

// The dimmed backdrop is constant per frame — cache it (the WebP rule:
// per-tick work must be O(changes), not O(pixels) of repeated math).
const dimmedCache = new WeakMap<PngFrameModel, Uint8Array>()
function dimmedBackdrop(f: PngFrameModel): Uint8Array {
  const cached = dimmedCache.get(f)
  if (cached) return cached
  const out = new Uint8Array(f.canvasBefore.length)
  for (let i = 0; i < out.length; i += 4) {
    out[i] = Math.round(f.canvasBefore[i]! * 0.3)
    out[i + 1] = Math.round(f.canvasBefore[i + 1]! * 0.3)
    out[i + 2] = Math.round(f.canvasBefore[i + 2]! * 0.3)
    out[i + 3] = 255
  }
  dimmedCache.set(f, out)
  return out
}

function scanlineGeometry(pass: number) {
  return model.value?.info.interlaced
    ? ADAM7_PASSES[pass]!
    : { xStart: 0, yStart: 0, xStep: 1, yStep: 1 }
}

/** Copy the pixels one decoded scanline reveals from `source` into `out`. */
function revealScanline(
  out: Uint8Array,
  source: Uint8Array,
  f: PngFrameModel,
  scanline: PngFrameModel['scanlines'][number],
  canvas: boolean,
): void {
  const m = model.value
  if (!m) return
  const geometry = scanlineGeometry(scanline.pass)
  const localY = geometry.yStart + scanline.rowIndex * geometry.yStep
  const y = canvas ? f.y + localY : localY
  const width = canvas ? m.info.width : f.width
  const height = canvas ? m.info.height : f.height
  if (y < 0 || y >= height) return
  for (let x = geometry.xStart; x < f.width; x += geometry.xStep) {
    const localX = x
    const outX = canvas ? f.x + localX : localX
    if (outX < 0 || outX >= width) continue
    const srcAt = canvas
      ? (y * m.info.width + outX) * 4
      : (localY * f.width + localX) * 4
    const outAt = (y * width + outX) * 4
    out[outAt] = source[srcAt]!
    out[outAt + 1] = source[srcAt + 1]!
    out[outAt + 2] = source[srcAt + 2]!
    out[outAt + 3] = source[srcAt + 3]!
  }
}

/** The canvas view's pixels: the final composited frame where its scanlines
 *  have decoded, the dimmed pre-frame canvas elsewhere. */
const canvasPixels = computed<Uint8Array>(() => {
  const f = frame.value
  const m = model.value
  if (!f || !m || f.index < 0) return new Uint8Array(0)
  const out = dimmedBackdrop(f).slice()
  const current = timeline.current
  for (const scanline of f.scanlines) {
    if (scanline.stepIndex > current) continue
    revealScanline(out, f.canvasShown, f, scanline, true)
  }
  return out
})

/** The raw frame view: only the decoded frame-rectangle pixels, with
 *  undecoded pixels a solid dark placeholder (not a fake transparent). */
const framePixels = computed<Uint8Array>(() => {
  const f = frame.value
  if (!f || f.index < 0) return new Uint8Array(0)
  const out = new Uint8Array(f.width * f.height * 4)
  for (let i = 0; i < out.length; i += 4) {
    out[i] = 15
    out[i + 1] = 23
    out[i + 2] = 42
    out[i + 3] = 255
  }
  const current = timeline.current
  for (const scanline of f.scanlines) {
    if (scanline.stepIndex > current) continue
    revealScanline(out, f.rawPixels, f, scanline, false)
  }
  return out
})

const defaultPixels = computed<Uint8Array>(() => model.value?.pixels ?? new Uint8Array(0))

const info = computed(() => {
  const m = model.value
  if (!m) return { width: 1, height: 1, bitDepth: 8, colorType: 6 as const, interlaced: false }
  if (isDefault.value) return m.info
  // The animation views are pre-masked full-row buffers, so the synthetic
  // reveal rows must be interpreted as non-interlaced full rows even when
  // the source frame used Adam7 (the real frame scanlines did the reveal).
  if (viewMode.value === 'canvas') return { ...m.info, interlaced: false }
  const f = frame.value
  if (!f) return { ...m.info, interlaced: false }
  return { ...m.info, width: f.width, height: f.height, interlaced: false }
})

const pixels = computed(() => {
  if (isDefault.value) return defaultPixels.value
  return viewMode.value === 'canvas' ? canvasPixels.value : framePixels.value
})

/** The default image uses its real IDAT scanlines; the animation views are
 *  pre-masked, so PixelCanvas gets synthetic full-frame reveal rows. */
const scanlines = computed(() => {
  const m = model.value
  if (!m) return []
  if (isDefault.value) {
    return m.scanlines.map((s) => ({
      pass: s.pass,
      rowIndex: s.rowIndex,
      filteredStart: s.filteredStart,
      filteredEnd: s.filteredEnd,
      stepIndex: s.stepIndex,
      filterType: s.filterType,
    }))
  }
  const w = viewMode.value === 'canvas' ? m.info.width : frame.value?.width ?? m.info.width
  const h = viewMode.value === 'canvas' ? m.info.height : frame.value?.height ?? m.info.height
  return Array.from({ length: h }, (_, row) => ({
    pass: 0,
    rowIndex: row,
    filteredStart: row * w * 4 - 1,
    filteredEnd: (row + 1) * w * 4,
    stepIndex: 0,
    filterType: 0,
  }))
})

const completedCount = computed(() => {
  if (!isDefault.value) return scanlines.value.length
  const current = timeline.current
  let count = 0
  for (const s of model.value?.scanlines ?? []) {
    if (s.stepIndex <= current) count++
    else break
  }
  return count
})

/** The frame rectangle, drawn as a vector outline over the canvas view. */
const overlayPaint = computed(() => {
  const f = frame.value
  if (isDefault.value || viewMode.value !== 'canvas' || !f) return null
  return (ctx: CanvasRenderingContext2D, vp: { zoom: number }) => {
    ctx.strokeStyle = 'rgba(251, 191, 36, 0.9)'
    ctx.lineWidth = 1 / vp.zoom
    ctx.strokeRect(f.x, f.y, f.width, f.height)
  }
})

function findScanline(
  scanlines: PngFrameModel['scanlines'],
  x: number,
  y: number,
) {
  const m = model.value
  if (!m) return null
  if (!m.info.interlaced) {
    return scanlines.find((s) => s.rowIndex === y) ?? null
  }
  for (const s of scanlines) {
    const g = ADAM7_PASSES[s.pass]!
    if (
      x >= g.xStart &&
      (x - g.xStart) % g.xStep === 0 &&
      y >= g.yStart &&
      (y - g.yStart) % g.yStep === 0 &&
      s.rowIndex === (y - g.yStart) / g.yStep
    ) {
      return s
    }
  }
  return null
}

function scanlineForPixel(f: PngFrameModel, x: number, y: number) {
  return findScanline(f.scanlines, x, y)
}

const hoverInfo = computed(() => {
  const m = model.value
  const f = frame.value
  const at = hovered.value
  if (!m || !at) return null
  if (isDefault.value) {
    const o = (at.y * m.info.width + at.x) * 4
    const scanline = findScanline(m.scanlines, at.x, at.y)
    const decoded = scanline !== null && scanline.stepIndex <= timeline.current
    return {
      x: at.x,
      y: at.y,
      rgba: decoded ? [...m.pixels.subarray(o, o + 4)] : [0, 0, 0, 0],
      canvasRgba: null as number[] | null,
      note: decoded ? 'default image (IDAT)' : 'not decoded yet at this timeline position (default image)',
    }
  }
  if (!f) return null
  const canvas = viewMode.value === 'canvas'
  const localX = canvas ? at.x - f.x : at.x
  const localY = canvas ? at.y - f.y : at.y
  const canvasOffset = (at.y * m.info.width + at.x) * 4
  const canvasRgba = [...canvasPixels.value.subarray(canvasOffset, canvasOffset + 4)]
  if (localX < 0 || localX >= f.width || localY < 0 || localY >= f.height) {
    return {
      x: at.x,
      y: at.y,
      rgba: canvasRgba,
      canvasRgba,
      note: 'outside the frame rectangle — canvas backdrop',
    }
  }
  const scanline = scanlineForPixel(f, localX, localY)
  const decoded = scanline !== null && scanline.stepIndex <= timeline.current
  const o = (localY * f.width + localX) * 4
  return {
    x: at.x,
    y: at.y,
    rgba: decoded ? [...f.rawPixels.subarray(o, o + 4)] : [0, 0, 0, 0],
    canvasRgba,
    note: decoded
      ? `frame ${f.index} raw RGBA · ${f.width}×${f.height} at (${f.x},${f.y}) · dispose ${apngDisposeName(f.disposeOp)} · blend ${apngBlendName(f.blendOp)}`
      : `not decoded yet at this timeline position (frame ${f.index})`,
  }
})

function onHover(pixel: { x: number; y: number } | null): void {
  hovered.value = pixel
}
function onPixelClick(pixel: { x: number; y: number }): void {
  const m = model.value
  const f = frame.value
  if (!m) return
  if (isDefault.value) {
    const scanline = findScanline(m.scanlines, pixel.x, pixel.y)
    if (scanline) {
      timeline.pause()
      timeline.goTo(scanline.stepIndex)
    }
    return
  }
  if (!f) return
  const localX = viewMode.value === 'canvas' ? pixel.x - f.x : pixel.x
  const localY = viewMode.value === 'canvas' ? pixel.y - f.y : pixel.y
  if (localX < 0 || localX >= f.width || localY < 0 || localY >= f.height) return
  const scanline = scanlineForPixel(f, localX, localY)
  if (!scanline) return
  timeline.pause()
  timeline.goTo(scanline.stepIndex)
}

// ---- playback ----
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
  const a = animation.value
  if (!a || a.frames.length < 2) return
  playing.value = true
  const step = (): void => {
    if (!playing.value) return
    const current = fileStore.activeApngFrame?.index ?? -1
    const next = current < 0 ? 0 : (current + 1) % a.frames.length
    fileStore.openApngFrameAt(next)
    const f = fileStore.activeApngFrame
    if (f) timeline.goTo(Math.max(f.stepStart, f.stepEnd - 1))
    const delay = Math.max(20, f?.delayMs ?? 100)
    playTimer = setTimeout(step, delay)
  }
  step()
}

function selectFrame(index: number): void {
  stopPlayback()
  timeline.pause()
  fileStore.openApngFrameAt(index)
  const f = fileStore.activeApngFrame
  if (f) timeline.goTo(f.stepStart)
}

function selectDefault(): void {
  stopPlayback()
  timeline.pause()
  fileStore.openApngDefaultAt()
  const f = fileStore.activeApngFrame
  if (f) timeline.goTo(f.stepStart)
}

function selectAnimation(): void {
  const current = frame.value && frame.value.index >= 0 ? frame.value.index : 0
  selectFrame(current)
}

watch(
  () => fileStore.activeApngFrame,
  () => {
    hovered.value = null
  },
)
onBeforeUnmount(stopPlayback)

const frameCells = computed(() => {
  const m = model.value
  const a = animation.value
  if (!m || !a) return []
  return a.frames.map((entry) => ({
    index: entry.index,
    decoded: m.frames.has(entry.index),
    current: !isDefault.value && frame.value?.index === entry.index,
    delayMs: (entry.delayNum * 1000) / (entry.delayDen === 0 ? 100 : entry.delayDen),
    dispose: apngDisposeName(entry.disposeOp),
    blend: apngBlendName(entry.blendOp),
  }))
})

const totalDurationMs = computed(() =>
  (animation.value?.frames ?? []).reduce(
    (sum, entry) => sum + (entry.delayNum * 1000) / (entry.delayDen === 0 ? 100 : entry.delayDen),
    0,
  ),
)
</script>

<template>
  <div data-testid="apng-image-panel" class="flex h-full flex-col gap-3 overflow-y-auto p-4">
    <template v-if="model && animation">
      <!-- Player block: animation only, above everything. -->
      <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-3">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="text-[11px] text-slate-400">
            <span class="font-bold text-slate-200">
              {{ isDefault ? 'default image' : `frame ${frame?.index ?? 0} of ${animation.frames.length}` }}
            </span>
            <span class="ml-2 font-mono text-slate-500">
              {{ model.info.width }}×{{ model.info.height }} ·
              {{ (totalDurationMs / 1000).toFixed(2) }}s ·
              {{ animation.numPlays === 0 ? 'loop forever' : `${animation.numPlays} plays` }}
            </span>
          </div>
          <button
            type="button"
            data-testid="apng-play"
            class="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-700 disabled:opacity-40"
            :disabled="animation.frames.length < 2"
            @click="togglePlayback"
          >
            {{ playing ? '⏸ pause' : '▶ play' }}
          </button>
        </div>

        <div
          class="mt-2 flex h-8 items-end gap-[2px] overflow-x-auto rounded-lg border border-slate-800 bg-slate-950 p-1"
          data-testid="apng-frame-scrubber"
        >
          <button
            v-for="cell in frameCells"
            :key="cell.index"
            type="button"
            :data-testid="`apng-frame-${cell.index}`"
            class="min-w-[8px] flex-1 rounded-sm"
            :class="cell.current ? 'bg-amber-400' : cell.decoded ? 'bg-lime-600' : 'bg-slate-700'"
            :style="{ height: `${Math.max(20, Math.min(100, 30 + cell.delayMs / 10))}%` }"
            :title="`frame ${cell.index} — ${(cell.delayMs / 1000).toFixed(3)}s · dispose ${cell.dispose} · blend ${cell.blend}${cell.decoded ? ' (decoded)' : ''}`"
            @click="selectFrame(cell.index)"
          />
        </div>
      </section>

      <!-- Image-selector chips only when the default image is a separate
           role; there is no auto mode. -->
      <div v-if="separateDefault" class="flex flex-wrap items-center gap-2">
        <button
          type="button"
          data-testid="apng-role-animation"
          class="rounded-full border px-3 py-1 text-[11px]"
          :class="!isDefault ? 'border-sky-400 bg-sky-600 text-white' : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
          @click="selectAnimation"
        >
          animation
        </button>
        <button
          type="button"
          data-testid="apng-role-default"
          class="rounded-full border px-3 py-1 text-[11px]"
          :class="isDefault ? 'border-sky-400 bg-sky-600 text-white' : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
          @click="selectDefault"
        >
          default image
        </button>
      </div>

      <!-- Toolbar: view switcher right-aligned. -->
      <div class="flex items-center gap-2 text-[11px] text-slate-500">
        <span>
          {{ isDefault ? 'IDAT default image' : viewMode === 'canvas' ? 'composited canvas' : 'raw frame rectangle' }}
        </span>
        <div v-if="!isDefault" class="ml-auto flex items-center overflow-hidden rounded border border-slate-700">
          <button
            type="button"
            data-testid="apng-view-canvas"
            class="px-2 py-0.5 text-[10px]"
            :class="viewMode === 'canvas' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
            title="The composited animation canvas after this frame's blend"
            @click="viewMode = 'canvas'"
          >
            canvas
          </button>
          <button
            type="button"
            data-testid="apng-view-frame"
            class="px-2 py-0.5 text-[10px]"
            :class="viewMode === 'frame' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
            title="The frame's own decoded rectangle before compositing"
            @click="viewMode = 'frame'"
          >
            frame
          </button>
        </div>
      </div>

      <div class="flex h-[45vh] min-h-[240px] shrink-0">
        <PixelCanvas
          data-testid="apng-canvas"
          :pixels="pixels"
          :info="info"
          :scanlines="scanlines"
          :completed-count="completedCount"
          :byte-range="null"
          :overlay-paint="overlayPaint"
          class="min-h-0 flex-1"
          @hover="onHover"
          @pixel-click="onPixelClick"
        />
      </div>

      <p
        data-testid="apng-frame-readout"
        class="min-h-4 font-mono text-[10px] leading-relaxed text-slate-500"
      >
        <template v-if="isDefault">
          default image · IDAT · {{ model.info.width }}×{{ model.info.height }}
        </template>
        <template v-else-if="frame">
          frame {{ frame.index }} · {{ frame.width }}×{{ frame.height }} at ({{ frame.x }},{{ frame.y }}) ·
          {{ (frame.delayMs / 1000).toFixed(3) }}s · dispose {{ apngDisposeName(frame.disposeOp) }} ·
          blend {{ apngBlendName(frame.blendOp) }}
        </template>
      </p>
      <p class="min-h-4 text-[10px] leading-relaxed text-slate-500">
        <template v-if="isDefault">
          The IDAT image is the APNG's static fallback and is not part of the animation.
        </template>
        <template v-else-if="viewMode === 'canvas'">
          The frame blended over the previous canvas; the amber outline is the frame rectangle.
          Undecoded scanlines stay dimmed until the timeline reaches them.
        </template>
        <template v-else>
          The frame's raw rectangle before compositing. Undecoded pixels are dark placeholders;
          transparent decoded pixels show the checkerboard.
        </template>
      </p>

      <div
        data-testid="apng-hover"
        class="min-h-[3.25rem] rounded-xl border border-slate-800 bg-slate-900/50 p-2 font-mono text-[10px] leading-relaxed text-slate-400"
      >
        <template v-if="hoverInfo">
          <span class="text-slate-200">({{ hoverInfo.x }}, {{ hoverInfo.y }})</span>
          <template v-if="hoverInfo.canvasRgba">
            <span class="ml-2">canvas [{{ hoverInfo.canvasRgba.join(', ') }}]</span>
          </template>
          <span class="ml-2">RGBA [{{ hoverInfo.rgba.join(', ') }}]</span>
          <span class="ml-2 text-slate-500">{{ hoverInfo.note }}</span>
        </template>
        <template v-else>
          Hover a pixel for its raw RGBA and frame/compositing context. Click a decoded pixel to
          jump to its scanline step.
        </template>
      </div>
    </template>
    <p v-else class="text-xs text-slate-500">Load an APNG to see its frames decode.</p>
  </div>
</template>