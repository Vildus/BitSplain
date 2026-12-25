<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, toRaw, watch } from 'vue'

import AacBandMap from '@/components/AacBandMap.vue'
import { aacSpectrumAt, type AacSpectrumView } from '@/lib/aac/aac-spectrum'
import { AAC_OUTPUT_ORDERS } from '@/lib/aac/tables'
import type { AacFrameModel } from '@/lib/aac/aac-model'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => {
  const scope = fileStore.scopeModel
  return scope?.kind === 'aac' ? scope : null
})
const segment = computed(() => fileStore.activeAacSegment)
const channels = computed(() => segment.value?.channels ?? model.value?.config.channels ?? 0)
const channel = ref(0)
const showScalefactors = ref(true)

watch(channels, (count) => {
  if (channel.value >= count) channel.value = 0
})

/** The frame the timeline is inside; before the first frame (the
 *  config/ADTS headers) it is frame 0, and after the segment's last
 *  frame it stays on that frame. The spectrum only ever fills from
 *  steps at or before the cursor. */
const currentFrame = computed<AacFrameModel | null>(() => {
  const seg = segment.value
  if (!seg || seg.frames.length === 0) return null
  const current = timeline.current
  for (const frame of seg.frames) {
    if (current >= frame.stepStart && current < frame.stepEnd) return frame
  }
  if (current < seg.frames[0]!.stepStart) return seg.frames[0]!
  return seg.frames[seg.frames.length - 1]!
})

watch(
  () => currentFrame.value?.index,
  () => {
    if (channel.value >= channels.value) channel.value = 0
  },
)

/** The selector is the OUTPUT channel (the PCM order); the coefficient
 *  buffer is in the config's CODED order (SCE/CPE/LFE as they appear in
 *  the bitstream). Map through the generated output-order table. */
const codedChannel = computed(() => {
  const config = model.value?.config
  if (!config) return channel.value
  return AAC_OUTPUT_ORDERS[config.channelConfiguration]?.[channel.value] ?? channel.value
})

const spectrum = computed<AacSpectrumView | null>(() => {
  const seg = segment.value
  const frame = currentFrame.value
  if (!seg || !frame) return null
  // Per-cursor-move work must not walk Vue's reactive proxies.
  return aacSpectrumAt(toRaw(seg), toRaw(frame), codedChannel.value, timeline.current)
})

const canvasRef = ref<HTMLCanvasElement | null>(null)
const hoveredLine = ref<number | null>(null)

function lineHeight(value: number, maxValue: number): number {
  const mag = Math.abs(value)
  if (mag <= 0 || maxValue <= 0) return 0
  return Math.log10(1 + (mag / maxValue) * 9)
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

  const count = Math.max(1, spec.slotCount)
  const barWidth = cssW / count
  // Scalefactor-band shading and boundaries. Eight-short windows have
  // the band table repeated in each 128-slot row.
  for (let b = 0; b + 1 < spec.bands.length; b++) {
    const from = (spec.bands[b]! / count) * cssW
    const to = (spec.bands[b + 1]! / count) * cssW
    if (b % 2 === 1) {
      ctx.fillStyle = 'rgba(148, 163, 184, 0.06)'
      ctx.fillRect(from, 0, Math.max(0, to - from), cssH)
    }
    ctx.fillStyle = 'rgba(148, 163, 184, 0.18)'
    ctx.fillRect(from, 0, 0.5, cssH)
  }
  if (spec.ics?.windowSequence === 2) {
    ctx.fillStyle = 'rgba(148, 163, 184, 0.28)'
    for (let w = 1; w < 8; w++) ctx.fillRect((w * 128 * cssW) / count, 0, 1, cssH)
  }

  let max = 0
  for (let i = 0; i < spec.slotCount; i++) max = Math.max(max, Math.abs(spec.values[i]!))
  if (max <= 0) {
    ctx.fillStyle = '#64748b'
    ctx.font = '12px monospace'
    ctx.textAlign = 'center'
    ctx.fillText(
      spec.decodedLines === 0
        ? 'no spectral tuples decoded yet at this timeline position'
        : 'all decoded spectral lines are zero — this frame/channel carries no tonal coefficients',
      cssW / 2,
      cssH / 2,
    )
  } else {
    for (let i = 0; i < spec.slotCount; i++) {
      const x = i * barWidth
      const value = spec.values[i]!
      if (!spec.lineSteps[i]) {
        ctx.fillStyle = 'rgba(51, 65, 85, 0.35)'
        ctx.fillRect(x, cssH - 1, Math.max(barWidth - 0.5, 0.75), 1)
        continue
      }
      if (value === 0) {
        ctx.fillStyle = 'rgba(51, 65, 85, 0.6)'
        ctx.fillRect(x, cssH - 1.5, Math.max(barWidth - 0.5, 0.75), 1.5)
        continue
      }
      const h = lineHeight(value, max) * (cssH - 8)
      const current = i >= spec.currentLine && i < spec.currentLine + spec.currentWidth
      ctx.fillStyle = current ? '#fbbf24' : value > 0 ? '#38bdf8' : '#f472b6'
      ctx.fillRect(x, cssH - 2 - h, Math.max(barWidth - 0.5, 0.75), h)
    }
  }

  const hovered = hoveredLine.value
  if (hovered !== null && hovered < spec.slotCount) {
    ctx.strokeStyle = 'rgba(251, 191, 36, 0.45)'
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

watch([spectrum, channel, hoveredLine], requestPaint)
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
  hoveredLine.value = Math.max(
    0,
    Math.min(spec.slotCount - 1, Math.floor((x / Math.max(1, rect.width)) * spec.slotCount)),
  )
}

const hoveredInfo = computed(() => {
  const spec = spectrum.value
  const slot = hoveredLine.value
  const frame = currentFrame.value
  if (!spec || slot === null || !frame || slot >= spec.slotCount) return null
  const step = spec.lineSteps[slot]
  const short = spec.ics?.windowSequence === 2
  const shortN = frame.config.frameLength === 960 ? 120 : 128
  const bin = short ? slot % 128 : slot
  const hz = (bin / (short ? shortN : frame.config.frameLength)) * (frame.config.sampleRateHz / 2)
  return {
    slot,
    hz,
    value: spec.values[slot]!,
    decoded: spec.validSlots[slot] === 1 && (spec.final || !!step),
    reconstructed: spec.final && !step,
    window: short ? Math.floor(slot / 128) : null,
    sfb: step?.sfb ?? null,
    codebook: step?.codebook ?? null,
  }
})

function selectFrame(frame: AacFrameModel): void {
  timeline.pause()
  timeline.goTo(frame.stepStart)
}

const windowLabel = computed(() => {
  const seq = spectrum.value?.ics?.windowSequence
  return seq === undefined ? 'window info not decoded yet' : ['only long', 'long start', 'eight short', 'long stop'][seq]
})
</script>

<template>
  <div v-if="segment" data-testid="spectrum-panel" class="flex h-full flex-col gap-2 p-4">
    <div class="flex items-center justify-between gap-3 text-xs">
      <span class="font-mono text-slate-400">
        <template v-if="currentFrame">
          frame #{{ currentFrame.index }} · channel {{ channel }} (coded {{ codedChannel }}) ·
          {{ windowLabel }} · {{ spectrum?.decodedLines ?? 0 }}/{{ spectrum?.slotCount ?? 0 }} lines
          {{ spectrum?.final ? '· filterbank input' : 'decoded' }}
        </template>
        <template v-else>decode a segment to see its spectrum</template>
      </span>
      <div class="flex items-center gap-2">
        <span v-if="hoveredInfo" class="font-mono text-sky-300">
          slot {{ hoveredInfo.slot }} · {{ hoveredInfo.hz.toFixed(0) }} Hz
          <template v-if="hoveredInfo.window !== null"> · window {{ hoveredInfo.window }}</template>
          <template v-if="hoveredInfo.decoded">
            · {{ hoveredInfo.value.toExponential(2) }}
            <template v-if="hoveredInfo.reconstructed"> · reconstructed (PNS/stereo/TNS)</template>
            <template v-else> · sfb {{ hoveredInfo.sfb }} · cb {{ hoveredInfo.codebook }}</template>
          </template>
          <template v-else> · not decoded yet</template>
        </span>
        <span v-else class="text-slate-500">
          hover the coefficients to inspect them · the bands are the scalefactor-band table
        </span>
        <button
          type="button"
          data-testid="aac-scalefactors-toggle"
          class="shrink-0 rounded px-2 py-0.5"
          :class="showScalefactors ? 'bg-violet-600/70 text-white' : 'bg-slate-800 text-slate-400'"
          title="Show the per-band scalefactor gain staircase under the spectrum (the values the scalefactor Huffman codes set). The lane stays in place when hidden."
          @click="showScalefactors = !showScalefactors"
        >
          scalefactors
        </button>
      </div>
    </div>

    <div v-if="channels > 1" class="flex items-center gap-2 text-[10px] text-slate-500">
      <span>channel:</span>
      <button
        v-for="c in channels"
        :key="c"
        type="button"
        class="rounded px-2 py-0.5"
        :class="channel === c - 1 ? 'bg-sky-600 text-white' : 'bg-slate-800 text-slate-300'"
        :data-testid="`spectrum-channel-${c - 1}`"
        @click="channel = c - 1"
      >
        {{ c - 1 }}
      </button>
      <span class="ml-2">
        frame {{ currentFrame ? `#${currentFrame.index}` : '—' }} ·
        {{ model?.config.frameLength }} samples/channel
      </span>
    </div>

    <canvas
      ref="canvasRef"
      data-testid="spectrum-canvas"
      class="h-56 w-full shrink-0 cursor-crosshair rounded-lg border border-slate-800 bg-slate-950 lg:h-64"
      @pointermove="onPointerMove"
      @pointerleave="hoveredLine = null"
    />

    <div class="shrink-0 space-y-1">
      <div class="flex items-center justify-between text-[10px] text-slate-500">
        <span>scalefactor gain per band (dB)</span>
        <span>amber = current band · violet = noise · fuchsia = intensity</span>
      </div>
      <AacBandMap
        v-if="segment && currentFrame"
        :segment="segment"
        :frame="currentFrame"
        :channel="codedChannel"
        :timeline-index="timeline.current"
        mode="scalefactors"
        :enabled="showScalefactors"
        :height="84"
        test-id="aac-scalefactor-lane"
      />
    </div>

    <p class="text-[10px] leading-relaxed text-slate-500">
      While the frame is being read this fills with the dequantized AAC MDCT coefficients the spectral
      Huffman tuples have written; at the frame's synthesis step it becomes the exact
      post-PNS/stereo/intensity/pulse/TNS coefficient buffer the filterbank reads. Amber is the
      tuple the timeline is on; sky/pink are positive/negative coefficients; the alternating
      columns are the scalefactor bands. The channel selector is the output/PCM order; the
      coded index beside it is the bitstream's SCE/CPE/LFE order. For eight-short windows the
      eight 128-slot rows are shown side by side (960-sample frames use 120 lines per row,
      the reference's 128-stride layout).
    </p>

    <div data-testid="spectrum-frames" class="min-h-0 flex-1 overflow-y-auto">
      <div class="grid grid-cols-4 gap-1 text-[10px] lg:grid-cols-8">
        <button
          v-for="frame in segment.frames"
          :key="frame.index"
          type="button"
          class="rounded border px-2 py-1 text-left font-mono transition-colors"
          :class="frame.index === currentFrame?.index ? 'border-amber-400 bg-sky-950 text-sky-200' : 'border-slate-800 bg-slate-900/60 text-slate-400 hover:brightness-125'"
          :data-testid="`spectrum-frame-${frame.index}`"
          :title="`frame #${frame.index} — click to jump to its first step`"
          @click="selectFrame(frame)"
        >
          f{{ frame.index }}
        </button>
      </div>
    </div>
  </div>
  <div
    v-else-if="model?.error"
    data-testid="spectrum-error"
    class="m-4 rounded-xl border border-rose-900 bg-rose-950/40 p-4 text-sm text-rose-300"
  >
    AAC decode error: {{ model.error }}
  </div>
</template>