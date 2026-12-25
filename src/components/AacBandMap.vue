<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, toRaw, watch } from 'vue'

import {
  aacGroupWindows,
  aacScalefactorDb,
  aacScalefactorsAt,
  aacWindowGroupLabel,
  type AacBandLayout,
  type AacBandState,
  type AacScalefactorView,
} from '@/lib/aac/aac-bands'
import type { AacFrameModel, AacSegmentModel } from '@/lib/aac/aac-model'
import { useTimelineStore } from '@/stores/timeline-store'

const props = withDefaults(
  defineProps<{
    segment: AacSegmentModel
    frame: AacFrameModel
    /** Coded channel index (the bitstream's SCE/CPE/LFE order). */
    channel: number
    timelineIndex: number
    mode?: 'scalefactors' | 'codebooks'
    enabled?: boolean
    height?: number
    testId?: string
  }>(),
  { mode: 'scalefactors', enabled: true, height: 84, testId: 'aac-band-map' },
)

const timeline = useTimelineStore()
const canvasRef = ref<HTMLCanvasElement | null>(null)
const hovered = ref<AacBandState | null>(null)
const hoverWindow = ref(0)

const view = computed<AacScalefactorView>(() =>
  aacScalefactorsAt(toRaw(props.segment), toRaw(props.frame), props.channel, props.timelineIndex),
)
const layout = computed<AacBandLayout | null>(() => view.value.layout)
const slotCount = computed(
  () =>
    layout.value?.slotCount ??
    (props.frame.windowSequences[props.channel] === 2 ? 1024 : props.frame.config.frameLength),
)

const CODEBOOK_COLORS = [
  '#1e293b', '#0ea5e9', '#38bdf8', '#22d3ee', '#2dd4bf', '#34d399',
  '#a3e635', '#facc15', '#fbbf24', '#fb923c', '#f97316', '#ef4444',
  '#64748b', '#8b5cf6', '#d946ef', '#ec4899',
]

function bandColor(band: AacBandState): string {
  if (band.codebook === 13) return '#8b5cf6'
  if (band.codebook === 14 || band.codebook === 15) return '#d946ef'
  return '#38bdf8'
}

function dbRange(bands: AacBandState[]): { min: number; max: number } {
  let min = -12
  let max = 12
  for (const band of bands) {
    if (!band.read || band.value === null) continue
    if (band.codebook === 14 || band.codebook === 15) continue
    const db = aacScalefactorDb(band.value)
    min = Math.min(min, db)
    max = Math.max(max, db)
  }
  return {
    min: Math.max(-96, Math.floor((min - 3) / 6) * 6),
    max: Math.min(96, Math.ceil((max + 3) / 6) * 6),
  }
}

function isCurrent(band: AacBandState): boolean {
  const v = view.value
  if (v.currentBand && v.currentBand.group === band.group && v.currentBand.sfb === band.sfb) return true
  if (
    v.currentSection &&
    v.currentSection.group === band.group &&
    band.sfb >= v.currentSection.sfbStart &&
    band.sfb < v.currentSection.sfbEnd
  ) {
    return true
  }
  return false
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

  const lay = layout.value
  if (!props.enabled) {
    ctx.fillStyle = '#475569'
    ctx.font = '11px monospace'
    ctx.textAlign = 'center'
    ctx.fillText('scalefactor overlay hidden', cssW / 2, cssH / 2)
    return
  }
  if (!lay) {
    ctx.fillStyle = '#475569'
    ctx.font = '11px monospace'
    ctx.textAlign = 'center'
    ctx.fillText('window info not decoded yet', cssW / 2, cssH / 2)
    return
  }

  const slots = slotCount.value
  const bands = view.value.bands
  if (props.mode === 'codebooks') {
    for (const band of bands) {
      for (const w of aacGroupWindows(lay, band.group)) {
        const base = lay.windowSlotStart[w] ?? 0
        const x0 = ((base + band.start) / slots) * cssW
        const x1 = ((base + band.end) / slots) * cssW
        const cb = band.codebook ?? 0
        const h = band.codebook === null ? 3 : 6 + (cb / 15) * (cssH - 22)
        ctx.fillStyle = band.codebook === null ? '#1e293b' : CODEBOOK_COLORS[cb] ?? '#38bdf8'
        ctx.globalAlpha = band.codebook === null ? 0.5 : 0.8
        ctx.fillRect(x0, cssH - 2 - h, Math.max(1, x1 - x0 - 0.5), h)
        ctx.globalAlpha = 1
        if (isCurrent(band)) {
          ctx.strokeStyle = '#fbbf24'
          ctx.lineWidth = 1.5
          ctx.strokeRect(x0 + 0.5, cssH - 1.5 - h, Math.max(1, x1 - x0 - 1), h)
        }
      }
    }
  } else {
    const range = dbRange(bands)
    const yOf = (db: number): number => {
      const t = (db - range.min) / Math.max(1, range.max - range.min)
      return cssH - 4 - Math.max(0, Math.min(1, t)) * (cssH - 14)
    }
    // Zero-dB reference.
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.25)'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(0, yOf(0))
    ctx.lineTo(cssW, yOf(0))
    ctx.stroke()
    ctx.fillStyle = 'rgba(100, 116, 139, 0.8)'
    ctx.font = '8px monospace'
    ctx.textAlign = 'left'
    ctx.fillText(`${range.max} dB`, 2, 9)
    ctx.fillText(`${range.min} dB`, 2, cssH - 2)

    for (const band of bands) {
      const color = bandColor(band)
      for (const w of aacGroupWindows(lay, band.group)) {
        const base = lay.windowSlotStart[w] ?? 0
        const x0 = ((base + band.start) / slots) * cssW
        const x1 = ((base + band.end) / slots) * cssW
        if (!band.read || band.value === null) {
          ctx.fillStyle = 'rgba(51, 65, 85, 0.55)'
          ctx.fillRect(x0, cssH - 3, Math.max(1, x1 - x0 - 0.5), 2)
          continue
        }
        if (band.codebook === 14 || band.codebook === 15) {
          // Intensity position is not a gain — mark it categorically
          // instead of plotting it on the dB axis.
          ctx.fillStyle = `${color}66`
          ctx.fillRect(x0, cssH - 10, Math.max(1, x1 - x0 - 0.5), 8)
          ctx.strokeStyle = color
          ctx.lineWidth = 1
          ctx.beginPath()
          ctx.moveTo(x0, cssH - 10)
          ctx.lineTo(x1, cssH - 10)
          ctx.stroke()
          if (isCurrent(band)) {
            ctx.strokeStyle = '#fbbf24'
            ctx.lineWidth = 1.5
            ctx.strokeRect(x0 + 0.5, cssH - 11, Math.max(1, x1 - x0 - 1), 10)
          }
          continue
        }
        const db = aacScalefactorDb(band.value)
        const y = yOf(db)
        ctx.fillStyle = `${color}33`
        ctx.fillRect(x0, y, Math.max(1, x1 - x0 - 0.5), cssH - y - 2)
        ctx.strokeStyle = color
        ctx.lineWidth = 1.5
        ctx.beginPath()
        ctx.moveTo(x0, y)
        ctx.lineTo(x1, y)
        ctx.stroke()
        if (isCurrent(band)) {
          ctx.strokeStyle = '#fbbf24'
          ctx.lineWidth = 1.5
          ctx.strokeRect(x0 + 0.5, 1.5, Math.max(1, x1 - x0 - 1), cssH - 4)
        }
      }
    }
  }

  if (lay.short) {
    ctx.fillStyle = 'rgba(148, 163, 184, 0.22)'
    for (let w = 1; w < 8; w++) ctx.fillRect((w * 128 * cssW) / slots, 0, 1, cssH)
  }

  const hoveredBand = hovered.value
  if (hoveredBand) {
    const w = hoverWindow.value
    const base = lay.windowSlotStart[w] ?? 0
    const x0 = ((base + hoveredBand.start) / slots) * cssW
    const x1 = ((base + hoveredBand.end) / slots) * cssW
    ctx.strokeStyle = 'rgba(226, 232, 240, 0.8)'
    ctx.lineWidth = 1
    ctx.strokeRect(x0 + 0.5, 0.5, Math.max(1, x1 - x0 - 1), cssH - 1)
  }
}

watch(
  [view, () => props.mode, () => props.enabled, () => props.height, () => props.channel, slotCount],
  requestPaint,
)
onMounted(requestPaint)
onBeforeUnmount(() => {
  if (paintFrame !== null) cancelAnimationFrame(paintFrame)
})

function bandAtEvent(event: PointerEvent): { band: AacBandState; window: number } | null {
  const canvas = canvasRef.value
  const lay = layout.value
  if (!canvas || !lay) return null
  const rect = canvas.getBoundingClientRect()
  const slot = ((event.clientX - rect.left) / Math.max(1, rect.width)) * slotCount.value
  for (const band of view.value.bands) {
    for (const w of aacGroupWindows(lay, band.group)) {
      const base = lay.windowSlotStart[w] ?? 0
      if (slot >= base + band.start && slot < base + band.end) return { band, window: w }
    }
  }
  return null
}

function onPointerMove(event: PointerEvent): void {
  const hit = bandAtEvent(event)
  hovered.value = hit?.band ?? null
  hoverWindow.value = hit?.window ?? 0
}
function onPointerLeave(): void {
  hovered.value = null
}
function onClick(event: PointerEvent): void {
  const hit = bandAtEvent(event)
  if (!hit) return
  const step = hit.band.scalefactorStep >= 0 ? hit.band.scalefactorStep : hit.band.sectionStep
  if (step >= 0) {
    timeline.pause()
    timeline.goTo(step)
  }
}

const readout = computed(() => {
  const band = hovered.value
  const lay = layout.value
  if (!band || !lay) {
    return props.mode === 'codebooks'
      ? 'hover a band for its codebook · click to jump to the section'
      : 'hover a band for its scalefactor · click to jump to its decode'
  }
  const group = aacWindowGroupLabel(lay, band.group)
  const cb =
    band.codebook === null
      ? 'codebook not read yet'
      : band.codebook === 0
        ? 'codebook 0 (zero)'
        : band.codebook === 13
          ? 'codebook 13 (noise)'
          : band.codebook === 14 || band.codebook === 15
            ? `codebook ${band.codebook} (intensity)`
            : `codebook ${band.codebook}`
  if (props.mode === 'codebooks' || !band.read || band.value === null) {
    return `${group} · sfb ${band.sfb} · lines ${band.start}–${band.end - 1} · ${cb}`
  }
  if (band.codebook === 14 || band.codebook === 15) {
    return `${group} · sfb ${band.sfb} · lines ${band.start}–${band.end - 1} · ${cb} · intensity position ${band.value}`
  }
  const db = aacScalefactorDb(band.value)
  const kind = band.codebook === 13 ? 'noise ' : ''
  return `${group} · sfb ${band.sfb} · lines ${band.start}–${band.end - 1} · ${cb} · ${kind}value ${band.value} (${db >= 0 ? '+' : ''}${db.toFixed(1)} dB)`
})
</script>

<template>
  <div :data-testid="testId" class="space-y-1">
    <canvas
      ref="canvasRef"
      class="w-full cursor-crosshair rounded border border-slate-800 bg-slate-950"
      :style="{ height: `${height}px` }"
      @pointermove="onPointerMove"
      @pointerleave="onPointerLeave"
      @click="onClick"
    />
    <p class="h-4 truncate font-mono text-[10px] text-slate-500" :title="readout">
      {{ readout }}
    </p>
  </div>
</template>
