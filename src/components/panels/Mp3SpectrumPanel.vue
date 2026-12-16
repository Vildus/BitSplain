<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import { granuleProgressAt, granuleScfAt, type GranuleProgress, type GranuleScf } from '@/lib/mp3/decode-state'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const segment = computed(() => fileStore.activeMp3Segment)
const channels = computed(() => segment.value?.channels ?? 2)
const plotChannel = ref(0)
/** The scalefactor-floor overlay (the per-band quantization staircase). */
const showFloor = ref(true)

/**
 * The granule list: one entry per (frame, granule), keyed to that
 * granule's OWN step (the first channel's) — so clicking "f4 g0" jumps
 * to f4 g0's decode, not to the frame start.
 */
interface GranuleEntry {
  frameIndex: number
  granule: number
  /** Timeline step index of each channel's granule step. */
  stepIndices: number[]
  /** Timeline step index where the granule's decode begins (first channel's first step). */
  startStep: number
}

const granules = computed<GranuleEntry[]>(() => {
  const seg = segment.value
  if (!seg) return []
  const list: GranuleEntry[] = []
  const offset = seg.stepStart
  for (let i = 0; i < seg.steps.length; i++) {
    const step = seg.steps[i]
    if (step.type !== 'mp3:granule') continue
    let entry = list[list.length - 1]
    if (!entry || entry.frameIndex !== step.frameIndex || entry.granule !== step.granule) {
      entry = { frameIndex: step.frameIndex, granule: step.granule, stepIndices: [], startStep: offset + i }
      list.push(entry)
    }
    entry.stepIndices[step.channel] = offset + i
  }
  return list
})

/**
 * The granule the timeline is decoding: from the current step's own
 * frame/granule when it carries them (side info, scalefactors, Huffman,
 * the granule step itself), else the last granule started so far.
 */
const currentIndex = computed(() => {
  const list = granules.value
  if (list.length === 0) return -1
  const step = timeline.currentStep
  if (step && 'granule' in step && 'frameIndex' in step) {
    const at = list.findIndex((g) => g.frameIndex === step.frameIndex && g.granule === step.granule)
    if (at >= 0) return at
  }
  // Before or between granules: the last granule whose decode started.
  const current = timeline.current
  let found = -1
  for (let i = 0; i < list.length; i++) {
    if (current >= list[i]!.startStep) found = i
    else break
  }
  return found
})

const selected = computed(() => granules.value[currentIndex.value] ?? null)

const canvasRef = ref<HTMLCanvasElement | null>(null)
const hoveredLine = ref<number | null>(null)

/**
 * The plotted spectrum: the live decode state when the timeline is
 * inside the selected granule's decode (of the plotted channel), else
 * the finished spectrum.
 */
const spectrum = computed<{ values: Float32Array; lines: number; currentLine: number; currentWidth: number; bands: number[]; live: boolean } | null>(() => {
  const seg = segment.value
  const sel = selected.value
  if (!seg || !sel) return null
  const progress: GranuleProgress | null = granuleProgressAt(seg, timeline.current - seg.stepStart)
  if (progress && progress.frameIndex === sel.frameIndex && progress.granule === sel.granule && progress.channel === plotChannel.value) {
    return { values: progress.values, lines: progress.lines, currentLine: progress.currentLine, currentWidth: progress.currentWidth, bands: progress.bands, live: !progress.complete }
  }
  // The finished spectrum of the selected granule (plotted channel).
  const index = sel.stepIndices[plotChannel.value]
  if (index === undefined) return null
  const step = seg.steps[index - seg.stepStart]
  if (!step || step.type !== 'mp3:granule') return null
  const final = seg.spectra[step.spectrumIndex]
  if (!final) return null
  return { values: final.values, lines: 576, currentLine: -1, currentWidth: 0, bands: step.bands, live: false }
})

/**
 * The scalefactor floor of the plotted granule: the same staircase the
 * Blocks & Codes scf stage shows, overlaid under the lines. scf[b] is
 * the smallest nonzero line magnitude band b can represent — the per-
 * band quantization floor the encoder chose.
 */
const floor = computed<GranuleScf | null>(() => {
  const seg = segment.value
  const sel = selected.value
  if (!seg || !sel) return null
  const live = granuleScfAt(seg, timeline.current - seg.stepStart)
  if (live && live.frameIndex === sel.frameIndex && live.granule === sel.granule && live.channel === plotChannel.value) {
    return live
  }
  return granuleScfAt(seg, timeline.current - seg.stepStart, {
    frameIndex: sel.frameIndex,
    granule: sel.granule,
    channel: plotChannel.value,
  })
})

/** Log-scale magnitude for display (spectra span many orders). */
function lineHeight(value: number, maxValue: number): number {
  const mag = Math.abs(value)
  if (mag <= 0 || maxValue <= 0) return 0
  return Math.log10(1 + (mag / maxValue) * 9) // 0..1, shaped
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
  const cssH = canvas.clientHeight || 200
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
  for (let i = 0; i < spec.lines; i++) max = Math.max(max, Math.abs(values[i]!))

  const hovered = hoveredLine.value
  const barWidth = cssW / 576

  // Scalefactor-band shading (alternating) with boundaries.
  for (let b = 0; b + 1 < spec.bands.length; b++) {
    if (b % 2 === 1) {
      ctx.fillStyle = 'rgba(148, 163, 184, 0.06)'
      ctx.fillRect((spec.bands[b]! / 576) * cssW, 0, ((spec.bands[b + 1]! - spec.bands[b]!) / 576) * cssW, cssH)
    }
    ctx.fillStyle = 'rgba(148, 163, 184, 0.18)'
    ctx.fillRect((spec.bands[b]! / 576) * cssW, 0, 0.5, cssH)
  }

  // The scalefactor floor: one violet step per band at the smallest
  // nonzero magnitude that band can represent — the staircase of
  // quantization the encoder carved, under the lines it produced.
  const fl = showFloor.value ? floor.value : null
  if (fl) {
    const nBands = Math.min(fl.db.length, fl.bands.length - 1)
    // Normalize by the lines when they exist (so the floor and the
    // lines share a scale), else by the floor's own loudest band.
    let norm = max
    if (norm <= 0) {
      for (let b = 0; b < nBands; b++) norm = Math.max(norm, fl.scf[b]!)
    }
    ctx.strokeStyle = 'rgba(167, 139, 250, 0.85)'
    ctx.lineWidth = 2
    for (let b = 0; b < nBands; b++) {
      const g = fl.groups.find((gr) => b >= gr.bandStart && b < gr.bandStart + gr.values.length)
      if (!g || !g.read) continue
      const from = (fl.bands[b]! / 576) * cssW
      const to = (fl.bands[b + 1]! / 576) * cssW
      const y = cssH - 3 - lineHeight(fl.scf[b]!, norm) * (cssH - 8)
      ctx.strokeStyle = g.reused ? 'rgba(167, 139, 250, 0.35)' : 'rgba(167, 139, 250, 0.85)'
      ctx.beginPath()
      ctx.moveTo(from, y)
      ctx.lineTo(to, y)
      ctx.stroke()
      // A faint riser between consecutive steps.
      if (b > 0) {
        ctx.strokeStyle = 'rgba(167, 139, 250, 0.25)'
        ctx.lineWidth = 1
        ctx.beginPath()
        ctx.moveTo(from, y)
        ctx.lineTo(from, cssH - 3 - lineHeight(fl.scf[b - 1]!, norm) * (cssH - 8))
        ctx.stroke()
        ctx.lineWidth = 2
      }
    }
  }

  if (max <= 0) {
    // An all-zero (or not-yet-decoded) granule: never a blank canvas.
    ctx.fillStyle = 'rgba(51, 65, 85, 0.6)'
    for (let i = 0; i < 576; i++) {
      ctx.fillRect(i * barWidth, cssH - 1.5, Math.max(barWidth - 0.5, 0.75), 1.5)
    }
    ctx.fillStyle = '#64748b'
    ctx.font = '12px monospace'
    ctx.textAlign = 'center'
    ctx.fillText(
      spec.live ? 'no lines decoded yet at this timeline position' : 'all 576 lines zero — this granule carries no spectral data',
      cssW / 2,
      cssH / 2,
    )
  } else {
    for (let i = 0; i < 576; i++) {
      const x = i * barWidth
      if (i >= spec.lines) {
        // Not decoded yet at this timeline position: faint tick.
        ctx.fillStyle = 'rgba(51, 65, 85, 0.35)'
        ctx.fillRect(x, cssH - 1, Math.max(barWidth - 0.5, 0.75), 1)
        continue
      }
      const v = values[i]!
      if (v === 0) {
        ctx.fillStyle = 'rgba(51, 65, 85, 0.6)'
        ctx.fillRect(x, cssH - 1.5, Math.max(barWidth - 0.5, 0.75), 1.5)
        continue
      }
      const h = lineHeight(v, max) * (cssH - 8)
      const isCurrent = i >= spec.currentLine && i < spec.currentLine + spec.currentWidth
      ctx.fillStyle = isCurrent ? '#fbbf24' : v > 0 ? '#38bdf8' : '#f472b6'
      ctx.fillRect(x, cssH - 2 - h, Math.max(barWidth - 0.5, 0.75), h)
    }
  }

  // The hovered line's guide.
  if (hovered !== null && hovered < 576) {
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

watch([spectrum, floor, showFloor, plotChannel, hoveredLine, selected], requestPaint)
onMounted(requestPaint)
onBeforeUnmount(() => {
  if (paintFrame !== null) cancelAnimationFrame(paintFrame)
})

function onPointerMove(event: PointerEvent): void {
  const canvas = canvasRef.value
  if (!canvas) return
  const rect = canvas.getBoundingClientRect()
  const x = event.clientX - rect.left
  hoveredLine.value = Math.max(0, Math.min(575, Math.floor((x / rect.width) * 576)))
}

/** Frequency of a spectrum line (line i of 576 for this sample rate). */
function lineHz(i: number): number {
  const rate = segment.value?.sampleRateHz || 44100
  return (i / 576) * (rate / 2)
}

const hoveredInfo = computed(() => {
  const spec = spectrum.value
  const i = hoveredLine.value
  if (!spec || i === null) return null
  const decoded = i < spec.lines
  // The band's scalefactor floor, when the overlay is on.
  let floorValue: number | null = null
  const fl = showFloor.value ? floor.value : null
  if (fl) {
    let b = 0
    while (b + 1 < fl.bands.length && fl.bands[b + 1]! <= i) b++
    if (b < fl.scf.length) floorValue = fl.scf[b]!
  }
  return { line: i, hz: lineHz(i), value: spec.values[i]!, decoded, floorValue }
})

function selectGranule(index: number): void {
  const g = granules.value[index]
  if (!g) return
  // Jump to THIS granule's own step (of the plotted channel when present).
  const stepIndex = g.stepIndices[plotChannel.value] ?? g.stepIndices[0] ?? g.startStep
  timeline.pause()
  timeline.goTo(stepIndex)
}
</script>

<template>
  <div v-if="segment" data-testid="spectrum-panel" class="flex h-full flex-col gap-2 p-4">
    <div class="flex items-center justify-between text-xs">
      <span class="font-mono text-slate-400">
        <template v-if="selected">
          frame #{{ selected.frameIndex }} · granule {{ selected.granule }} ·
          {{ channels }} ch — 576 MDCT lines ({{ segment.sampleRateHz.toLocaleString() }} Hz Nyquist)
          <template v-if="spectrum?.live"> · decoding: {{ spectrum.lines }}/576 lines</template>
        </template>
        <template v-else>decode a segment to see its spectra</template>
      </span>
      <span v-if="hoveredInfo" class="font-mono text-sky-300">
        line {{ hoveredInfo.line }} · {{ hoveredInfo.hz.toFixed(0) }} Hz ·
        <template v-if="hoveredInfo.decoded">{{ hoveredInfo.value.toExponential(2) }}</template>
        <template v-else>not decoded yet</template>
        <template v-if="hoveredInfo.floorValue !== null">
          · floor {{ hoveredInfo.floorValue.toExponential(1) }}
        </template>
      </span>
      <span v-else class="text-slate-500">hover the spectrum to inspect lines</span>
      <button
        type="button"
        data-testid="spectrum-floor-toggle"
        class="rounded px-2 py-0.5"
        :class="showFloor ? 'bg-violet-600/70 text-white' : 'bg-slate-800 text-slate-400'"
        title="The scalefactor staircase: each band's smallest representable nonzero line magnitude — every nonzero line in the band is a multiple of it, so it is the band's quantization floor. Steps appear as their scalefactor group is read; dim steps were reused from granule 0 via scfsi."
        @click="showFloor = !showFloor"
      >
        scalefactor floor
      </button>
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
      <span class="ml-2">granule {{ selected ? `#${selected.granule} of frame #${selected.frameIndex}` : '—' }}</span>
    </div>

    <!-- Fixed-height canvas so the granule selector below stays visible. -->
    <canvas
      ref="canvasRef"
      data-testid="spectrum-canvas"
      class="h-56 w-full shrink-0 cursor-crosshair rounded-lg border border-slate-800 bg-slate-950 lg:h-64"
      @pointermove="onPointerMove"
      @pointerleave="hoveredLine = null"
    />

    <!-- The granule list: click to jump to that granule's decode. -->
    <div data-testid="spectrum-granules" class="min-h-0 flex-1 overflow-y-auto">
      <div class="grid grid-cols-2 gap-1 text-[10px] lg:grid-cols-4">
        <button
          v-for="(g, i) in granules"
          :key="`${g.frameIndex}-${g.granule}`"
          type="button"
          class="rounded border px-2 py-1 text-left font-mono transition-colors"
          :class="i === currentIndex ? 'border-amber-400 bg-sky-950 text-sky-200' : 'border-slate-800 bg-slate-900/60 text-slate-400 hover:brightness-125'"
          :data-testid="`spectrum-granule-${g.frameIndex}-${g.granule}`"
          :title="`frame #${g.frameIndex} granule ${g.granule} — click to jump to its decode`"
          @click="selectGranule(i)"
        >
          f{{ g.frameIndex }} g{{ g.granule }}
        </button>
      </div>
    </div>
  </div>
</template>
