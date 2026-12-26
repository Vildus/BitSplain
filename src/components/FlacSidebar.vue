<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import {
  clampView,
  fitView,
  sampleAtPixel,
  zoomAt,
  type WaveView,
} from '@/lib/flac/waveform-math'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'
import { flacDuration } from '@/lib/flac/flac-model'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const viewStore = useViewStore()

// The FLAC model in scope: a direct FLAC file, or an MKV FLAC
// track's scope presenting as one (the container revolution).
const model = computed(() => {
  const scope = fileStore.scopeModel
  if (scope?.kind === 'flac') return scope
  const m = fileStore.model
  return m?.kind === 'flac' ? m : null
})

const duration = computed(() => (model.value ? flacDuration(model.value) : 0))
const segment = computed(() => fileStore.activeFlacSegment)
const frameCount = computed(() => model.value?.container.frames.length ?? 0)
const segmentCount = computed(() =>
  model.value && fileStore.flacSegmentSize > 0
    ? Math.ceil(model.value.container.frames.length / fileStore.flacSegmentSize)
    : 0,
)

const SEGMENT_SIZES = [1, 4, 8, 32, 128]

const scrubberRef = ref<HTMLCanvasElement | null>(null)

/**
 * The global frame index the timeline currently sits in (for the amber
 * marker), computed so the scrubber repaints only when it CHANGES — not on
 * every timeline step (files can have tens of thousands of frames).
 */
const currentFrameIndex = computed<number | null>(() => {
  const seg = segment.value
  if (!seg) return null
  const current = timeline.current
  for (const frame of seg.frames) {
    if (current >= frame.stepStart && current < frame.stepEnd) return frame.index
  }
  return null
})

// ---- scrubber view state (frames are the axis unit) ----
const MIN_VISIBLE_FRAMES = 4
const scrubView = ref<WaveView>({ start: 0, visible: 1 })
let viewInitialized = false

watch(
  frameCount,
  (count) => {
    if (!viewInitialized || count === 0) {
      scrubView.value = fitView(count)
      viewInitialized = count > 0
    }
  },
  { immediate: true },
)

const scrubZoomed = computed(() => scrubView.value.visible < frameCount.value - 1)

/** The frame under the cursor (for the hover highlight + readout). */
const hoveredFrame = ref<number | null>(null)

const hoveredInfo = computed(() => {
  const m = model.value
  const index = hoveredFrame.value
  if (!m || index === null || index >= m.container.frames.length) return null
  const frame = m.container.frames[index]!
  const rate = m.container.streamInfo.sampleRate || 44100
  // The time of this frame's first sample (from the frame index's running
  // sample position — frame numbers are not sample numbers).
  let samples = 0
  for (let i = 0; i < index; i++) samples += m.container.frames[i]!.blockSize
  const segmentIndex = Math.floor(index / Math.max(1, fileStore.flacSegmentSize))
  return {
    frame: index,
    time: samples / rate,
    blockSize: frame.blockSize,
    bytes: frame.byteLength,
    segment: segmentIndex + 1,
  }
})

let scrubberFrame: number | null = null

/**
 * The whole-file navigator: one bar per frame, height = the frame's
 * compressed size (a size profile of the file). The active segment's bars
 * are sky blue, the frame containing the current timeline step is amber,
 * the hovered frame is outlined bright, the rest slate. Wheel zooms toward
 * the cursor, drag pans, clicking decodes the segment under the cursor,
 * double-click fits.
 */
function paintScrubber(): void {
  scrubberFrame = null
  const canvas = scrubberRef.value
  const m = model.value
  if (!canvas || !m) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return // jsdom: no 2D context — E2E does the real pixel checks.

  const dpr = window.devicePixelRatio || 1
  const cssW = canvas.clientWidth || 264
  const cssH = canvas.clientHeight || 64
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr)
    canvas.height = Math.round(cssH * dpr)
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssW, cssH)
  ctx.fillStyle = '#0b1220'
  ctx.fillRect(0, 0, cssW, cssH)

  const frames = m.container.frames
  if (frames.length === 0) return
  const v = clampView(scrubView.value, frames.length, MIN_VISIBLE_FRAMES)
  const seg = segment.value
  const activeFirst = seg?.frameStart ?? -1
  const activeLast = seg ? seg.frameStart + seg.frameCount - 1 : -1
  const current = currentFrameIndex.value
  const hovered = hoveredFrame.value
  const maxLen = frames.reduce((max, f) => Math.max(max, f.byteLength), 1)

  const first = Math.max(0, Math.floor(v.start))
  const last = Math.min(frames.length, Math.ceil(v.start + v.visible))
  const barWidth = cssW / v.visible
  for (let i = first; i < last; i++) {
    const frame = frames[i]!
    const x = ((i - v.start) / v.visible) * cssW
    const height = Math.max(2, (frame.byteLength / maxLen) * (cssH - 4))
    ctx.fillStyle =
      i === current
        ? '#fbbf24'
        : i >= activeFirst && i <= activeLast
          ? i === hovered
            ? '#7dd3fc'
            : '#0ea5e9'
          : i === hovered
            ? '#64748b'
            : '#334155'
    ctx.fillRect(x, cssH - 2 - height, Math.max(barWidth - 0.5, 0.75), height)
    // Hover outline.
    if (i === hovered) {
      ctx.strokeStyle = '#e2e8f0'
      ctx.lineWidth = 1
      ctx.strokeRect(x + 0.5, 1.5, Math.max(barWidth - 1, 2), cssH - 3)
    }
  }

  // When zoomed in, show the zoomed-out extent as a bottom marker strip.
  if (v.visible < frames.length) {
    ctx.fillStyle = 'rgba(148, 163, 184, 0.25)'
    ctx.fillRect(0, cssH - 2, cssW, 2)
    ctx.fillStyle = '#38bdf8'
    const x0 = (v.start / frames.length) * cssW
    const x1 = ((v.start + v.visible) / frames.length) * cssW
    ctx.fillRect(x0, cssH - 2, Math.max(2, x1 - x0), 2)
  }
}

function requestScrubberPaint(): void {
  if (scrubberFrame !== null) return
  scrubberFrame = requestAnimationFrame(paintScrubber)
}

watch(
  [segment, currentFrameIndex, duration, hoveredFrame, scrubView],
  requestScrubberPaint,
)
watch(frameCount, requestScrubberPaint)

onMounted(requestScrubberPaint)
onBeforeUnmount(() => {
  if (scrubberFrame !== null) cancelAnimationFrame(scrubberFrame)
})

function frameAtEvent(event: MouseEvent): number | null {
  const canvas = scrubberRef.value
  const frames = model.value?.container.frames ?? []
  if (!canvas || frames.length === 0) return null
  const rect = canvas.getBoundingClientRect()
  const v = scrubView.value
  const frame = Math.floor(sampleAtPixel(v, event.clientX - rect.left, rect.width))
  return Math.max(0, Math.min(frames.length - 1, frame))
}

function onWheel(event: WheelEvent): void {
  event.preventDefault()
  const canvas = scrubberRef.value
  if (!canvas || frameCount.value === 0) return
  const rect = canvas.getBoundingClientRect()
  const fraction = (event.clientX - rect.left) / rect.width
  scrubView.value = zoomAt(scrubView.value, fraction, event.deltaY < 0 ? 1 : -1, frameCount.value, MIN_VISIBLE_FRAMES)
}

let dragStart: { x: number; start: number } | null = null
let didDrag = false

function onPointerDown(event: PointerEvent): void {
  if (event.button !== 0) return
  const canvas = scrubberRef.value
  if (!canvas) return
  const rect = canvas.getBoundingClientRect()
  dragStart = {
    x: event.clientX,
    start: sampleAtPixel(scrubView.value, event.clientX - rect.left, rect.width),
  }
  didDrag = false
  ;(event.target as HTMLElement).setPointerCapture?.(event.pointerId)
}

function onPointerMove(event: PointerEvent): void {
  const canvas = scrubberRef.value
  if (!canvas || frameCount.value === 0) return
  if (dragStart) {
    const rect = canvas.getBoundingClientRect()
    const deltaFrames = -((event.clientX - dragStart.x) / rect.width) * scrubView.value.visible
    if (Math.abs(deltaFrames) > 0.5) didDrag = true
    scrubView.value = clampView(
      { start: dragStart.start + deltaFrames, visible: scrubView.value.visible },
      frameCount.value,
      MIN_VISIBLE_FRAMES,
    )
    return
  }
  hoveredFrame.value = frameAtEvent(event)
}

function onPointerUp(): void {
  dragStart = null
}

function onClick(event: MouseEvent): void {
  if (didDrag) {
    didDrag = false
    return
  }
  const frame = frameAtEvent(event)
  if (frame !== null) fileStore.openFlacSegmentAt(frame)
}

function onDoubleClick(): void {
  scrubView.value = fitView(frameCount.value)
}

function setSegmentSize(size: number): void {
  fileStore.setFlacSegmentSize(size)
}

/** Is the current timeline step inside this frame? */
function isCurrentFrame(frameIndex: number): boolean {
  return currentFrameIndex.value === frameIndex
}

function selectBlock(frameIndex: number): void {
  // The frame models are keyed by their GLOBAL index — the local index
  // only matched segment 0, silently failing everywhere else.
  viewStore.selectBlock(0, frameIndex)
}
</script>

<template>
  <nav data-testid="flac-sidebar" class="space-y-4 p-3 text-xs" aria-label="File structure">
    <section v-if="model">
      <header class="mb-1 flex items-center gap-2">
        <h3 class="font-bold text-slate-300">FLAC stream</h3>
        <span class="text-[10px] text-slate-500">{{ model.fileSize.toLocaleString() }} B file</span>
      </header>
      <p class="mb-1 font-mono text-[11px] text-slate-400">
        {{ model.container.streamInfo.sampleRate.toLocaleString() }} Hz ·
        {{ model.container.streamInfo.channels }} ch ·
        {{ model.container.streamInfo.bitDepth }}-bit ·
        {{ duration.toFixed(1) }} s
      </p>

      <!-- Segment scrubber: the whole file, one bar per frame (its compressed
           size); the active segment is blue, the current frame amber. Wheel
           zooms toward the cursor, drag pans, click decodes, double-click
           fits. -->
      <h4 class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
        segments — click to decode · scroll = zoom · drag = pan
      </h4>
      <canvas
        ref="scrubberRef"
        data-testid="segment-scrubber"
        class="mb-1 h-16 w-full cursor-pointer rounded-lg border border-slate-800 bg-slate-950"
        :data-view-start="scrubView.start.toFixed(0)"
        :data-view-visible="Math.max(MIN_VISIBLE_FRAMES, scrubView.visible).toFixed(0)"
        :title="`${model.container.frames.length.toLocaleString()} frames, bar height = compressed size`"
        @wheel="onWheel"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointerleave="onPointerUp"
        @click="onClick"
        @dblclick="onDoubleClick"
      />
      <p
        v-if="hoveredInfo"
        class="mt-0.5 font-mono text-[10px] text-sky-300"
        data-testid="scrubber-hover-info"
      >
        frame #{{ hoveredInfo.frame }} · t={{ hoveredInfo.time.toFixed(2) }} s ·
        {{ hoveredInfo.blockSize.toLocaleString() }} samples · {{ hoveredInfo.bytes }} B ·
        segment {{ hoveredInfo.segment }}
      </p>
      <p v-else class="mt-0.5 text-[10px] text-slate-500">
        segment {{ (segment?.index ?? 0) + 1 }} of {{ segmentCount }} · frames
        {{ segment?.frameStart ?? 0 }}–{{ (segment?.frameStart ?? 0) + (segment?.frameCount ?? 0) - 1 }}
        <span v-if="scrubZoomed" class="text-slate-600">(zoomed: {{ Math.max(MIN_VISIBLE_FRAMES, scrubView.visible).toFixed(0) }} frames visible — double-click to fit)</span>
      </p>

      <!-- Segment size selector. -->
      <div class="mt-2 flex items-center gap-1 text-[10px] text-slate-500">
        <span>frames/segment:</span>
        <button
          v-for="size in SEGMENT_SIZES"
          :key="size"
          type="button"
          class="rounded px-1.5 py-0.5"
          :class="fileStore.flacSegmentSize === size ? 'bg-sky-600 text-white' : 'bg-slate-800 text-slate-300'"
          :data-testid="`segment-size-${size}`"
          @click="setSegmentSize(size)"
        >
          {{ size }}
        </button>
      </div>

      <!-- Frames in the active segment. -->
      <h4 class="mb-1 mt-3 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
        frames in this segment
      </h4>
      <ul class="space-y-1">
        <li v-for="frame in segment?.frames ?? []" :key="frame.index">
          <button
            type="button"
            :data-testid="`block-0-${frame.index}`"
            class="w-full rounded-lg border bg-sky-950 px-2 py-1 text-left text-sky-300 transition-colors hover:brightness-125"
            :class="{ 'ring-1 ring-amber-400': isCurrentFrame(frame.index) }"
            :title="`frame #${frame.index}: ${frame.blockSize.toLocaleString()} samples — click to jump the timeline to its first step`"
            @click="selectBlock(frame.index)"
          >
            <span class="flex items-center justify-between gap-2">
              <span class="font-semibold">
                frame #{{ frame.index }}
                <span v-if="isCurrentFrame(frame.index)" class="text-amber-400">◀ </span>
              </span>
              <span class="text-[9px]">{{ frame.blockSize.toLocaleString() }} samples</span>
            </span>
            <span class="mt-0.5 block text-[10px] opacity-80">
              {{ frame.subframes.map((s) => s.type + (s.order ? `:${s.order}` : '')).join(' · ') }}
            </span>
          </button>
        </li>
      </ul>

      <!-- Metadata blocks. -->
      <h4 class="mb-1 mt-3 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
        metadata blocks
      </h4>
      <ul class="space-y-1">
        <li v-for="(block, i) in model.container.metadataBlocks" :key="i">
          <button
            type="button"
            class="flex w-full items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-900/60 px-2 py-1 text-left transition-colors hover:brightness-125"
            :title="`bytes ${block.byteStart}–${block.byteEnd} — click to jump to its step`"
            @click="timeline.goTo(i + 1); timeline.pause()"
          >
            <span class="font-mono font-semibold text-slate-300">{{ block.name }}</span>
            <span class="text-[10px] text-slate-500">{{ block.byteEnd - block.byteStart }} B</span>
          </button>
        </li>
      </ul>

      <!-- Tags. -->
      <div v-if="model.container.vorbisComments.fields.length" class="mt-3">
        <h4 class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">tags</h4>
        <ul class="space-y-0.5 font-mono text-[10px] text-slate-400">
          <li v-for="[name, value] in model.container.vorbisComments.fields" :key="name">
            {{ name }} = {{ value }}
          </li>
        </ul>
      </div>

      <p v-if="model.error" class="mt-3 rounded border border-red-900 bg-red-950/50 p-2 text-red-300">
        {{ model.error }}
      </p>
      <p
        v-if="fileStore.flacOpenError"
        data-testid="flac-open-error"
        class="mt-3 rounded border border-red-900 bg-red-950/50 p-2 text-red-300"
      >
        Segment decode error: {{ fileStore.flacOpenError }}
      </p>
    </section>
  </nav>
</template>
