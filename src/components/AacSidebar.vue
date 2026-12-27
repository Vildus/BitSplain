<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import {
  AAC_SEGMENT_SIZES,
  aacDuration,
  type AacFileModel,
} from '@/lib/aac/aac-model'
import { clampView, fitView, sampleAtPixel, zoomAt, type WaveView } from '@/lib/audio/wave-view'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const viewStore = useViewStore()

const model = computed<AacFileModel | null>(() => {
  const scope = fileStore.scopeModel
  return scope?.kind === 'aac' ? scope : null
})
const segment = computed(() => fileStore.activeAacSegment)
const frameCount = computed(() => model.value?.accessUnits.length ?? 0)
const duration = computed(() => (model.value ? aacDuration(model.value) : 0))
const segmentCount = computed(() =>
  model.value && fileStore.aacSegmentSize > 0
    ? Math.ceil(model.value.accessUnits.length / fileStore.aacSegmentSize)
    : 0,
)
const SEGMENT_SIZES = AAC_SEGMENT_SIZES
const WINDOW_NAMES = ['only long', 'long start', 'eight short', 'long stop']

/** Scrubber bar normalization: one pass per model, not per paint/step. */
const maxFrameBytes = computed(() => {
  const frames = model.value?.accessUnits ?? []
  let max = 1
  for (const frame of frames) {
    const length = frame.byteEnd - frame.byteStart
    if (length > max) max = length
  }
  return max
})

const currentFrame = computed<number | null>(() => {
  const seg = segment.value
  if (!seg) return null
  const current = timeline.current
  for (const frame of seg.frames) {
    if (current >= frame.stepStart && current < frame.stepEnd) return frame.index
  }
  return null
})

const scrubberRef = ref<HTMLCanvasElement | null>(null)
const hoveredFrame = ref<number | null>(null)
const scrubView = ref<WaveView>({ start: 0, visible: 1 })
let viewInitialized = false

watch(
  frameCount,
  (count) => {
    if (!viewInitialized || count === 0) {
      scrubView.value = fitView(Math.max(1, count))
      viewInitialized = count > 0
    }
  },
  { immediate: true },
)

const scrubZoomed = computed(() => scrubView.value.visible < frameCount.value - 1)
const hoveredInfo = computed(() => {
  const m = model.value
  const index = hoveredFrame.value
  if (!m || index === null || index >= m.accessUnits.length) return null
  const unit = m.accessUnits[index]!
  return {
    frame: index,
    time: (index * m.config.frameLength) / (m.sampleRateHz || 44100),
    bytes: unit.byteEnd - unit.byteStart,
    segment: Math.floor(index / Math.max(1, fileStore.aacSegmentSize)) + 1,
  }
})

function frameAtEvent(event: MouseEvent): number | null {
  const canvas = scrubberRef.value
  const count = frameCount.value
  if (!canvas || count === 0) return null
  const rect = canvas.getBoundingClientRect()
  const frame = Math.floor(sampleAtPixel(scrubView.value, event.clientX - rect.left, rect.width))
  return Math.max(0, Math.min(count - 1, frame))
}

function onWheel(event: WheelEvent): void {
  event.preventDefault()
  const canvas = scrubberRef.value
  const count = frameCount.value
  if (!canvas || count === 0) return
  const rect = canvas.getBoundingClientRect()
  const fraction = (event.clientX - rect.left) / rect.width
  scrubView.value = zoomAt(scrubView.value, fraction, event.deltaY < 0 ? 1 : -1, count)
}

let dragStart: { x: number; start: number } | null = null
let didDrag = false
function onPointerDown(event: PointerEvent): void {
  if (event.button !== 0) return
  dragStart = { x: event.clientX, start: scrubView.value.start }
  didDrag = false
  ;(event.target as HTMLElement).setPointerCapture?.(event.pointerId)
}
function onPointerMove(event: PointerEvent): void {
  if (dragStart) {
    const canvas = scrubberRef.value
    if (!canvas) return
    const rect = canvas.getBoundingClientRect()
    const delta = -((event.clientX - dragStart.x) / rect.width) * scrubView.value.visible
    if (Math.abs(delta) > 0.25) didDrag = true
    scrubView.value = clampView(
      { start: dragStart.start + delta, visible: scrubView.value.visible },
      frameCount.value,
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
  if (frame === null) return
  timeline.pause()
  fileStore.openAacSegmentAt(frame)
  const opened = fileStore.activeAacSegment?.frames.find((f) => f.index === frame)
  if (opened) timeline.goTo(opened.stepStart)
}
function onDoubleClick(): void {
  scrubView.value = fitView(Math.max(1, frameCount.value))
}

function setSegmentSize(size: number): void {
  fileStore.setAacSegmentSize(size)
}
function selectFrame(frameIndex: number): void {
  viewStore.selectBlock(0, frameIndex)
}

let paintFrame: number | null = null
function requestPaint(): void {
  if (paintFrame !== null) return
  paintFrame = requestAnimationFrame(paint)
}
function paint(): void {
  paintFrame = null
  const canvas = scrubberRef.value
  const m = model.value
  if (!canvas || !m) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return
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
  const frames = m.accessUnits
  if (frames.length === 0) return
  const v = clampView(scrubView.value, frames.length)
  const seg = segment.value
  const activeFirst = seg?.frameStart ?? -1
  const activeLast = seg ? seg.frameStart + seg.frameCount - 1 : -1
  const current = currentFrame.value
  const hovered = hoveredFrame.value
  const maxLen = maxFrameBytes.value
  const first = Math.max(0, Math.floor(v.start))
  const last = Math.min(frames.length, Math.ceil(v.start + v.visible))
  const barWidth = cssW / v.visible
  for (let i = first; i < last; i++) {
    const frame = frames[i]!
    const x = ((i - v.start) / v.visible) * cssW
    const height = Math.max(2, ((frame.byteEnd - frame.byteStart) / maxLen) * (cssH - 4))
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
    if (i === hovered) {
      ctx.strokeStyle = '#e2e8f0'
      ctx.lineWidth = 1
      ctx.strokeRect(x + 0.5, 1.5, Math.max(barWidth - 1, 2), cssH - 3)
    }
  }
  if (v.visible < frames.length) {
    ctx.fillStyle = 'rgba(148, 163, 184, 0.25)'
    ctx.fillRect(0, cssH - 2, cssW, 2)
    ctx.fillStyle = '#38bdf8'
    const x0 = (v.start / frames.length) * cssW
    const x1 = ((v.start + v.visible) / frames.length) * cssW
    ctx.fillRect(x0, cssH - 2, Math.max(2, x1 - x0), 2)
  }
}

watch([segment, currentFrame, duration, hoveredFrame, scrubView], requestPaint)
watch([frameCount, maxFrameBytes], requestPaint)
onMounted(requestPaint)
onBeforeUnmount(() => {
  if (paintFrame !== null) cancelAnimationFrame(paintFrame)
})
</script>

<template>
  <nav data-testid="aac-sidebar" class="space-y-4 p-3 text-xs" aria-label="AAC file structure">
    <section v-if="model">
      <header class="mb-1 flex items-center gap-2">
        <span class="text-sm">🎵</span>
        <h3 class="font-bold text-slate-300">AAC-LC stream</h3>
        <span class="text-[10px] text-slate-500">{{ model.fileSize.toLocaleString() }} B file</span>
      </header>
      <p class="font-mono text-[11px] text-slate-400">
        {{ model.sampleRateHz.toLocaleString() }} Hz · {{ model.config.channels }} ch ·
        {{ model.config.frameLength }} samples/frame · {{ duration.toFixed(2) }} s
      </p>
      <p class="mt-0.5 font-mono text-[10px] text-slate-500">
        {{ model.config.source === 'adts' ? 'ADTS transport' : 'AudioSpecificConfig' }} ·
        object type {{ model.config.audioObjectType }} ·
        {{ frameCount.toLocaleString() }} frame{{ frameCount === 1 ? '' : 's' }}
      </p>
      <p v-if="model.trimStart > 0" class="mt-0.5 font-mono text-[10px] text-emerald-400">
        presentation trim: samples {{ model.trimStart.toLocaleString() }}–{{ model.trimEnd.toLocaleString() }}
        ({{ (model.trimStart / model.sampleRateHz).toFixed(3) }} s of encoder priming)
      </p>
      <p
        v-if="model.error"
        data-testid="aac-error"
        class="mt-2 rounded border border-rose-900 bg-rose-950/30 p-2 text-[11px] leading-relaxed text-rose-300"
      >
        {{ model.error }}
      </p>

      <h4 class="mb-1 mt-3 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
        segments — click to decode · scroll = zoom · drag = pan
      </h4>
      <canvas
        ref="scrubberRef"
        data-testid="segment-scrubber"
        class="mb-1 h-16 w-full cursor-pointer rounded-lg border border-slate-800 bg-slate-950"
        :data-view-start="scrubView.start.toFixed(0)"
        :data-view-visible="scrubView.visible.toFixed(0)"
        :title="`${frameCount.toLocaleString()} AAC frames, bar height = access-unit size`"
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
        {{ hoveredInfo.bytes }} B · segment {{ hoveredInfo.segment }}
      </p>
      <p v-else class="mt-0.5 text-[10px] text-slate-500">
        segment {{ (segment?.index ?? 0) + 1 }} of {{ segmentCount }} · frames
        {{ segment?.frameStart ?? 0 }}–{{ (segment?.frameStart ?? 0) + (segment?.frameCount ?? 0) - 1 }}
        <span v-if="scrubZoomed" class="text-slate-600">
          (zoomed: {{ scrubView.visible.toFixed(0) }} frames visible — double-click to fit)
        </span>
      </p>
      <p
        v-if="segment?.seekPnsApproximate"
        data-testid="aac-seek-pns-note"
        class="mt-1 rounded border border-amber-900 bg-amber-950/30 p-1.5 text-[10px] leading-relaxed text-amber-300"
      >
        Seek seeds the PNS noise generator fresh at this segment (the filterbank tail still
        comes from the preceding frame), so noise bands differ from a decode from frame 0.
      </p>

      <div class="mt-2 flex items-center gap-1 text-[10px] text-slate-500">
        <span>frames/segment:</span>
        <button
          v-for="size in SEGMENT_SIZES"
          :key="size"
          type="button"
          class="rounded px-1.5 py-0.5"
          :class="fileStore.aacSegmentSize === size ? 'bg-sky-600 text-white' : 'bg-slate-800 text-slate-300'"
          :data-testid="`segment-size-${size}`"
          @click="setSegmentSize(size)"
        >
          {{ size }}
        </button>
      </div>

      <h4 class="mb-1 mt-3 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
        frames in this segment
      </h4>
      <ul class="space-y-1">
        <li v-for="frame in segment?.frames ?? []" :key="frame.index">
          <button
            type="button"
            :data-testid="`block-0-${frame.index}`"
            class="w-full rounded-lg border bg-sky-950 px-2 py-1 text-left text-sky-300 transition-colors hover:brightness-125"
            :class="{ 'ring-1 ring-amber-400': currentFrame === frame.index }"
            :title="`frame #${frame.index}: ${frame.config.frameLength} samples/channel — click to jump the timeline to its first step`"
            @click="selectFrame(frame.index)"
          >
            <span class="flex items-center justify-between gap-2">
              <span class="font-semibold">
                frame #{{ frame.index }}
                <span v-if="currentFrame === frame.index" class="text-amber-400">◀</span>
              </span>
              <span class="text-[9px]">{{ frame.byteEnd - frame.byteStart }} B</span>
            </span>
            <span class="mt-0.5 block text-[10px] opacity-80">
              {{ frame.windowSequences.map((s) => WINDOW_NAMES[s]).join(', ') }} ·
              {{ frame.config.channels }} ch
            </span>
          </button>
        </li>
      </ul>
    </section>
  </nav>
</template>