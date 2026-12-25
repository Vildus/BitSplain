<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, toRaw, watch } from 'vue'

import { aacSpectrumAt, type AacSpectrumView } from '@/lib/aac/aac-spectrum'
import type { AacFrameModel, AacSegmentModel } from '@/lib/aac/aac-model'
import { useTimelineStore } from '@/stores/timeline-store'

const props = withDefaults(
  defineProps<{
    segment: AacSegmentModel
    frame: AacFrameModel
    channel: number
    height?: number
  }>(),
  { height: 64 },
)

const timeline = useTimelineStore()
const canvasRef = ref<HTMLCanvasElement | null>(null)
const view = computed<AacSpectrumView>(() =>
  aacSpectrumAt(toRaw(props.segment), toRaw(props.frame), props.channel, timeline.current),
)

const currentBand = computed(() => {
  const step = timeline.currentStep
  if (step?.type === 'aac:spectral' && step.channel === props.channel) {
    return { sfb: step.sfb, start: step.lineStart, end: step.lineStart + step.lineCount }
  }
  return null
})

function lineHeight(value: number, max: number): number {
  const mag = Math.abs(value)
  if (mag <= 0 || max <= 0) return 0
  return Math.log10(1 + (mag / max) * 9)
}

let paintFrame: number | null = null
function requestPaint(): void {
  if (paintFrame !== null) return
  paintFrame = requestAnimationFrame(draw)
}
function draw(): void {
  paintFrame = null
  const canvas = canvasRef.value
  if (!canvas) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const spec = view.value
  const dpr = window.devicePixelRatio || 1
  const cssW = canvas.clientWidth || 600
  const cssH = props.height
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr)
    canvas.height = Math.round(cssH * dpr)
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssW, cssH)
  ctx.fillStyle = '#0b1220'
  ctx.fillRect(0, 0, cssW, cssH)

  const slots = Math.max(1, spec.slotCount)
  for (let b = 0; b + 1 < spec.bands.length; b++) {
    if (b % 2 === 0) continue
    const x0 = (spec.bands[b]! / slots) * cssW
    const x1 = (spec.bands[b + 1]! / slots) * cssW
    ctx.fillStyle = 'rgba(148, 163, 184, 0.06)'
    ctx.fillRect(x0, 0, x1 - x0, cssH)
  }
  let max = 0
  for (let i = 0; i < spec.slotCount; i++) max = Math.max(max, Math.abs(spec.values[i]!))
  const barWidth = cssW / slots
  for (let i = 0; i < spec.slotCount; i++) {
    const x = i * barWidth
    if (!spec.lineSteps[i] && !spec.final) {
      ctx.fillStyle = 'rgba(51, 65, 85, 0.35)'
      ctx.fillRect(x, cssH - 1, Math.max(barWidth - 0.5, 0.75), 1)
      continue
    }
    const value = spec.values[i]!
    if (value === 0) {
      ctx.fillStyle = 'rgba(51, 65, 85, 0.6)'
      ctx.fillRect(x, cssH - 1.5, Math.max(barWidth - 0.5, 0.75), 1.5)
      continue
    }
    const h = lineHeight(value, max) * (cssH - 5)
    const current = i >= spec.currentLine && i < spec.currentLine + spec.currentWidth
    ctx.fillStyle = current ? '#fbbf24' : value > 0 ? '#38bdf8' : '#f472b6'
    ctx.fillRect(x, cssH - 2 - h, Math.max(barWidth - 0.5, 0.75), h)
  }
}

watch([view, () => props.channel, () => props.height], requestPaint)
onMounted(requestPaint)
onBeforeUnmount(() => {
  if (paintFrame !== null) cancelAnimationFrame(paintFrame)
})
</script>

<template>
  <div data-testid="aac-mini-spectrum" class="space-y-1">
    <canvas
      ref="canvasRef"
      class="w-full rounded border border-slate-800 bg-slate-950"
      :style="{ height: `${height}px` }"
    />
    <p class="font-mono text-[10px] text-slate-500">
      spectrum so far: {{ view.decodedLines }}/{{ view.slotCount }} lines
      <template v-if="currentBand">
        · band {{ currentBand.sfb }} (lines {{ currentBand.start }}–{{ currentBand.end - 1 }})
      </template>
      · amber = the tuple just decoded
      <template v-if="view.final"> · final filterbank input</template>
    </p>
  </div>
</template>
