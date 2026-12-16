<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const segment = computed(() => fileStore.activeMp3Segment)

/**
 * The granule-channel pairs shown: every granule of the segment, both
 * channels. Selection follows the timeline — the granule the current
 * step belongs to.
 */
const granules = computed(() => {
  const seg = segment.value
  if (!seg) return []
  const list: { frameIndex: number; granule: number; channels: number[]; stepStart: number; stepEnd: number }[] = []
  for (const frame of seg.frames) {
    frame.spectra.forEach((perChannel, granule) => {
      list.push({
        frameIndex: frame.index,
        granule,
        channels: perChannel,
        stepStart: frame.stepStart,
        stepEnd: frame.stepEnd,
      })
    })
  }
  return list
})

/** The granule the timeline is inside (or the last one before it). */
const currentIndex = computed(() => {
  const seg = segment.value
  if (!seg) return -1
  const current = timeline.current
  const list = granules.value
  let found = -1
  for (let i = 0; i < list.length; i++) {
    if (current >= list[i]!.stepStart) found = i
    else break
  }
  return found
})

const selected = computed(() => granules.value[currentIndex.value] ?? granules.value[0] ?? null)

const canvasRef = ref<HTMLCanvasElement | null>(null)
const hoveredLine = ref<number | null>(null)

const channels = computed(() => segment.value?.channels ?? 2)

/** The selected granule's spectrum, channel to plot. */
const plotChannel = ref(0)
const spectrum = computed(() => {
  const sel = selected.value
  const seg = segment.value
  if (!sel || !seg) return null
  const index = sel.channels[plotChannel.value]
  if (index === undefined) return null
  return seg.spectra[index] ?? null
})

/** Log-scale magnitude for display (spectra span many orders). */
function lineHeight(value: number, maxValue: number): number {
  const mag = Math.abs(value)
  if (mag <= 0 || maxValue <= 0) return 0
  const log = Math.log10(1 + (mag / maxValue) * 9) // 0..1, shaped
  return log
}

let paintFrame: number | null = null

function paint(): void {
  paintFrame = null
  const canvas = canvasRef.value
  const spec = spectrum.value
  if (!canvas || !spec) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return

  const dpr = window.devicePixelRatio || 1
  const cssW = canvas.clientWidth || 600
  const cssH = canvas.clientHeight || 220
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr)
    canvas.height = Math.round(cssH * dpr)
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssW, cssH)
  ctx.fillStyle = '#0b1220'
  ctx.fillRect(0, 0, cssW, cssH)

  const values = spec.values
  let max = 0
  for (let i = 0; i < values.length; i++) max = Math.max(max, Math.abs(values[i]!))

  const hovered = hoveredLine.value
  const barWidth = cssW / values.length
  if (max <= 0) {
    // An all-zero granule (the Xing/Info frame decodes as silence):
    // show the empty baseline so the canvas is never blank.
    ctx.fillStyle = 'rgba(51, 65, 85, 0.6)'
    for (let i = 0; i < values.length; i++) {
      ctx.fillRect(i * barWidth, cssH - 1.5, Math.max(barWidth - 0.5, 0.75), 1.5)
    }
    ctx.fillStyle = '#64748b'
    ctx.font = '12px monospace'
    ctx.textAlign = 'center'
    ctx.fillText('all 576 lines zero — this granule carries no spectral data', cssW / 2, cssH / 2)
    return
  }
  for (let i = 0; i < values.length; i++) {
    const v = values[i]!
    const x = i * barWidth
    if (v === 0) {
      // A faint baseline tick so zero lines are visible.
      ctx.fillStyle = 'rgba(51, 65, 85, 0.6)'
      ctx.fillRect(x, cssH - 1.5, Math.max(barWidth - 0.5, 0.75), 1.5)
      continue
    }
    const h = lineHeight(v, max) * (cssH - 8)
    ctx.fillStyle = v > 0 ? '#38bdf8' : '#f472b6'
    if (i === hovered) ctx.fillStyle = '#fbbf24'
    ctx.fillRect(x, cssH - 2 - h, Math.max(barWidth - 0.5, 0.75), h)
  }

  // The hovered line's readout guide.
  if (hovered !== null && hovered < values.length) {
    ctx.strokeStyle = 'rgba(251, 191, 36, 0.4)'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(hovered * barWidth + barWidth / 2, 0)
    ctx.lineTo(hovered * barWidth + barWidth / 2, cssH)
    ctx.stroke()
  }
}

function requestPaint(): void {
  if (paintFrame !== null) return
  paintFrame = requestAnimationFrame(paint)
}

watch([spectrum, plotChannel, hoveredLine], requestPaint)
watch(selected, requestPaint)
onMounted(requestPaint)
onBeforeUnmount(() => {
  if (paintFrame !== null) cancelAnimationFrame(paintFrame)
})

function onPointerMove(event: PointerEvent): void {
  const canvas = canvasRef.value
  const spec = spectrum.value
  if (!canvas || !spec) return
  const rect = canvas.getBoundingClientRect()
  const x = event.clientX - rect.left
  hoveredLine.value = Math.max(0, Math.min(spec.values.length - 1, Math.floor((x / rect.width) * spec.values.length)))
}

/** Frequency of a spectrum line (line i of 576 for this sample rate). */
function lineHz(i: number): number {
  const seg = segment.value
  const rate = seg?.sampleRateHz || 44100
  return (i / 576) * (rate / 2)
}

const hoveredInfo = computed(() => {
  const spec = spectrum.value
  const i = hoveredLine.value
  if (!spec || i === null) return null
  return { line: i, hz: lineHz(i), value: spec.values[i]! }
})

function selectGranule(index: number): void {
  const g = granules.value[index]
  if (!g) return
  timeline.pause()
  timeline.goTo(g.stepStart)
}
</script>

<template>
  <div v-if="segment" data-testid="spectrum-panel" class="flex h-full flex-col gap-2 p-4">
    <div class="flex items-center justify-between text-xs">
      <span class="font-mono text-slate-400">
        <template v-if="selected">
          frame #{{ selected.frameIndex }} · granule {{ selected.granule }} ·
          {{ channels }} ch — 576 MDCT lines ({{ segment.sampleRateHz.toLocaleString() }} Hz Nyquist)
        </template>
        <template v-else>decode a segment to see its spectra</template>
      </span>
      <span v-if="hoveredInfo" class="font-mono text-sky-300">
        line {{ hoveredInfo.line }} · {{ hoveredInfo.hz.toFixed(0) }} Hz ·
        {{ hoveredInfo.value.toExponential(2) }}
      </span>
      <span v-else class="text-slate-500">hover the spectrum to inspect lines</span>
    </div>

    <div v-if="channels > 1" class="flex items-center gap-2 text-[10px] text-slate-500">
      <span>channel:</span>
      <button
        v-for="c in channels"
        :key="c"
        type="button"
        class="rounded px-2 py-0.5"
        :class="plotChannel === c - 1 ? 'bg-sky-600 text-white' : 'bg-slate-800 text-slate-300'"
        :data-testid="`spectrum-channel-${c - 1}`"
        @click="plotChannel = c - 1"
      >
        {{ c - 1 }}
      </button>
    </div>

    <div class="min-h-0 flex-1">
      <canvas
        ref="canvasRef"
        data-testid="spectrum-canvas"
        class="h-full w-full cursor-crosshair rounded-lg border border-slate-800 bg-slate-950"
        @pointermove="onPointerMove"
        @pointerleave="hoveredLine = null"
      />
    </div>

    <!-- The granule list: click to jump the timeline to a granule. -->
    <div class="max-h-32 overflow-y-auto">
      <div class="grid grid-cols-2 gap-1 text-[10px] lg:grid-cols-4">
        <button
          v-for="(g, i) in granules"
          :key="`${g.frameIndex}-${g.granule}`"
          type="button"
          class="rounded border px-2 py-1 text-left font-mono transition-colors"
          :class="i === currentIndex ? 'border-amber-400 bg-sky-950 text-sky-200' : 'border-slate-800 bg-slate-900/60 text-slate-400 hover:brightness-125'"
          @click="selectGranule(i)"
        >
          f{{ g.frameIndex }} g{{ g.granule }}
        </button>
      </div>
    </div>
  </div>
</template>
