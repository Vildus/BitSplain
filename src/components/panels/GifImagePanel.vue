<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'

import ZoomableCanvas from '@/components/ZoomableCanvas.vue'
import type { Viewport } from '@/lib/png/canvas-math'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { interlaceDest } from '@/lib/gif/interlace'
import type { GifFrameModel } from '@/lib/gif/gif-model'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => {
  const m = fileStore.model
  return m?.kind === 'gif' ? m : null
})
const frame = computed<GifFrameModel | null>(() => fileStore.activeGifFrame)

const DISPOSAL_NAMES = [
  'none (keep)',
  'do not dispose (keep)',
  'restore to background',
  'restore to previous',
]

// ---- the offscreen layers (composited frame + decode-progress mask) ----

/** Code-step raster positions, cached per frame object (interlace-aware). */
const rasterMaps = new WeakMap<GifFrameModel, Int32Array | null>()
function rasterMapFor(f: GifFrameModel): Int32Array | null {
  let map = rasterMaps.get(f)
  if (map === undefined) {
    map = f.interlaced ? interlaceDest(f.width, f.height) : null
    rasterMaps.set(f, map)
  }
  return map
}

/** The frame's gif:code steps, in log order. */
const codeSteps = computed(() =>
  frame.value ? frame.value.steps.filter((s) => s.type === 'gif:code') : [],
)

// Offscreen layers, rebuilt only when their source changes (the
// BWT-matrix lesson: per-tick work must be O(changes), not O(pixels)).
let shownCanvas: HTMLCanvasElement | null = null
let shownCanvasFor: GifFrameModel | null = null
let maskCanvas: HTMLCanvasElement | null = null
/** How many decoded codes the mask currently reflects. */
let maskSyncedCodes = 0

function ensureLayers(W: number, H: number): void {
  if (!shownCanvas) shownCanvas = document.createElement('canvas')
  if (!maskCanvas) maskCanvas = document.createElement('canvas')
  for (const c of [shownCanvas, maskCanvas]) {
    if (c!.width !== W || c!.height !== H) {
      c!.width = W
      c!.height = H
    }
  }
}

/** Rebuild the shown layer for the current frame (once per frame). */
function syncShownLayer(f: GifFrameModel, W: number, H: number): void {
  if (shownCanvasFor === f) return
  ensureLayers(W, H)
  const ctx = shownCanvas!.getContext('2d')
  if (!ctx) return
  const img = ctx.createImageData(W, H)
  img.data.set(f.canvasShown.subarray(0, W * H * 4))
  ctx.putImageData(img, 0, 0)
  shownCanvasFor = f
  maskSyncedCodes = -1 // force a mask rebuild
}

/** Clear a code's pixels from the dim mask (they are now decoded). */
function revealCode(
  maskCtx: CanvasRenderingContext2D,
  f: GifFrameModel,
  stepIndex: number,
  W: number,
): void {
  const step = codeSteps.value[stepIndex]
  if (!step || step.type !== 'gif:code') return
  const map = rasterMapFor(f)
  maskCtx.globalCompositeOperation = 'destination-out'
  for (let p = 0; p < step.pixels.length; p++) {
    const at = step.decodeStart + p
    const raster = map ? map[at]! : at
    maskCtx.fillRect(raster % W, Math.floor(raster / W), 1, 1)
  }
  maskCtx.globalCompositeOperation = 'source-over'
}

/** The composited content, in image space (transform pre-applied). */
function paintContent(ctx: CanvasRenderingContext2D, _viewport: Viewport): void {
  const m = model.value
  const f = frame.value
  if (!m || !f) return
  const W = m.container.width
  const H = m.container.height

  syncShownLayer(f, W, H)

  // The dim mask: rebuilt on backward scrubs, extended incrementally
  // forward. -1 = needs full rebuild.
  const decoded = decodedCount.value
  const mctx = maskCanvas!.getContext('2d')!
  if (maskSyncedCodes < 0 || decoded < maskSyncedCodes) {
    mctx.globalCompositeOperation = 'source-over'
    mctx.clearRect(0, 0, W, H)
    mctx.fillStyle = 'rgba(11, 18, 32, 0.78)'
    mctx.fillRect(0, 0, W, H)
    maskSyncedCodes = 0
  }
  while (maskSyncedCodes < decoded) {
    revealCode(mctx, f, maskSyncedCodes, W)
    maskSyncedCodes++
  }

  ctx.clearRect(0, 0, W, H)
  if (shownCanvas) ctx.drawImage(shownCanvas, 0, 0)
  if (decoded < f.codeCount && maskCanvas) ctx.drawImage(maskCanvas, 0, 0)

  // The current code's pixels glow amber.
  const step = timeline.currentStep
  if (step && step.type === 'gif:code' && step.frameIndex === f.index) {
    const map = rasterMapFor(f)
    ctx.fillStyle = 'rgba(251, 191, 36, 0.85)'
    for (let p = 0; p < step.pixels.length; p++) {
      const at = step.decodeStart + p
      const raster = map ? map[at]! : at
      ctx.fillRect(raster % W, Math.floor(raster / W), 1, 1)
    }
  }
}

/** The minimap: just the composited frame. */
function paintMinimapContent(ctx: CanvasRenderingContext2D): void {
  const m = model.value
  const f = frame.value
  if (!m || !f) return
  syncShownLayer(f, m.container.width, m.container.height)
  if (shownCanvas) ctx.drawImage(shownCanvas, 0, 0)
}

/** How many of the frame's codes are decoded at the cursor. */
const decodedCount = computed(() => {
  const f = frame.value
  if (!f) return 0
  const steps = timeline.steps
  let n = 0
  for (let i = f.stepStart; i <= Math.min(timeline.current, f.stepEnd - 1); i++) {
    if (steps[i]?.type === 'gif:code') n++
  }
  return n
})

const zoomable = ref<InstanceType<typeof ZoomableCanvas> | null>(null)

watch([frame, decodedCount, () => timeline.current], () => {
  zoomable.value?.repaint()
})
onBeforeUnmount(() => {
  stopPlayback()
})

// ---- animation player ----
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
  if (!m || m.container.frames.length < 2) return
  playing.value = true
  const step = (): void => {
    if (!playing.value) return
    const mm = model.value
    const current = fileStore.activeGifFrame?.index ?? 0
    const next = (current + 1) % mm!.container.frames.length
    fileStore.openGifFrameAt(next)
    const f = fileStore.activeGifFrame
    if (f) timeline.goTo(f.stepEnd - 1) // end of the frame's steps: fully decoded
    const delay = Math.max(20, (f?.delayCs ?? 10) * 10)
    playTimer = setTimeout(step, delay)
  }
  step()
}

/** A frame-cell summary for the scrubber strip. */
const scrubberCells = computed(() => {
  const m = model.value
  if (!m) return []
  return m.container.frames.map((entry) => ({
    index: entry.index,
    decoded: m.frames.has(entry.index),
    current: frame.value?.index === entry.index,
    delayCs: entry.gce?.delayCs ?? 0,
  }))
})

function selectFrame(index: number): void {
  stopPlayback()
  timeline.pause()
  fileStore.openGifFrameAt(index)
  const f = fileStore.activeGifFrame
  if (f) timeline.goTo(f.stepStart)
}
</script>

<template>
  <div data-testid="gif-image-panel" class="space-y-4 p-4">
    <template v-if="model">
      <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <div class="mb-2 flex flex-wrap items-baseline justify-between gap-2">
          <h3 class="text-sm font-bold text-slate-200">
            Frame {{ frame?.index ?? 0 }} of {{ model.container.frames.length }}
            <span class="ml-2 text-[11px] font-normal text-slate-500">
              {{ model.container.width }}×{{ model.container.height }} logical screen
            </span>
          </h3>
          <div class="flex items-center gap-2">
            <button
              type="button"
              data-testid="gif-play-button"
              class="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 transition-colors hover:bg-slate-700"
              :disabled="model.container.frames.length < 2"
              @click="togglePlayback"
            >
              {{ playing ? '⏸ pause' : '▶ play' }}
            </button>
          </div>
        </div>

        <div class="flex h-[32rem] overflow-hidden rounded-lg border border-slate-800 bg-slate-950">
          <ZoomableCanvas
            v-if="frame"
            ref="zoomable"
            data-testid="gif-canvas"
            :image-width="model.container.width"
            :image-height="model.container.height"
            :paint="paintContent"
            :paint-minimap="paintMinimapContent"
          />
          <p v-else class="p-4 text-xs text-slate-500">
            Open a frame from the sidebar to decode it.
          </p>
        </div>

        <p v-if="frame" class="mt-2 font-mono text-[11px] text-slate-500" data-testid="gif-frame-readout">
          {{ frame.width }}×{{ frame.height }} at ({{ frame.left }},{{ frame.top }}) ·
          {{ decodedCount.toLocaleString() }}/{{ frame.codeCount.toLocaleString() }} codes ·
          {{ frame.minCodeSize }}-bit min code{{ frame.interlaced ? ' · interlaced (watch the passes fill in)' : '' }} ·
          delay {{ (frame.delayCs / 100).toFixed(2) }}s · disposal: {{ DISPOSAL_NAMES[frame.disposal] ?? frame.disposal }}
        </p>
      </section>

      <!-- Frame scrubber: one bar per frame, height = compressed size. -->
      <section>
        <h3 class="mb-2 text-sm font-bold text-slate-200">
          Frames
          <span class="ml-2 text-[11px] font-normal text-slate-500">
            decoded frames are lime, the current one amber — click to jump
          </span>
        </h3>
        <div
          class="flex h-8 items-end gap-[2px] overflow-hidden rounded-lg border border-slate-800 bg-slate-950 p-1"
          data-testid="gif-frame-scrubber"
        >
          <button
            v-for="cell in scrubberCells"
            :key="cell.index"
            type="button"
            class="min-w-[6px] flex-1 rounded-sm"
            :class="cell.current ? 'bg-amber-400' : cell.decoded ? 'bg-lime-600' : 'bg-slate-700'"
            :style="{ height: `${Math.max(20, Math.min(100, 30 + cell.delayCs))}%` }"
            :title="`frame ${cell.index} — ${(cell.delayCs / 100).toFixed(2)}s${cell.decoded ? ' (decoded)' : ''}`"
            @click="selectFrame(cell.index)"
          />
        </div>
      </section>

      <p class="text-[11px] leading-relaxed text-slate-500">
        The canvas shows the composited logical screen — every frame drawn per its disposal
        method, transparency skipping for later frames. Undecoded pixels stay dimmed while
        you scrub the LZW codes; interlaced frames fill in their four row passes visibly.
      </p>
    </template>
    <p v-else class="text-xs text-slate-500">Load a GIF to see it decode.</p>
  </div>
</template>
