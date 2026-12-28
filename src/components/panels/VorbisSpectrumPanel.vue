<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import type { VorbisPcmPacket } from '@/lib/vorbis/decode-pcm'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const segment = computed(() => fileStore.activeVorbisScope)
const packetPin = ref<number | null>(null)
const channel = ref(0)
const mode = ref<'floor' | 'residue' | 'final'>('final')
const canvasRef = ref<HTMLCanvasElement | null>(null)
const hoveredBin = ref<number | null>(null)

const cursorPacket = computed(() => {
  const seg = segment.value
  if (!seg) return 0
  const base = fileStore.model?.kind === 'mkv' || fileStore.model?.kind === 'mp4'
    ? fileStore.scopeModel?.steps.length ?? 0
    : 0
  const at = timeline.current - base
  if (at < 0) return -1
  if (at === 0) return 0 // the segment intro precedes packet 0
  for (let i = 0; i < seg.packets.length; i++) {
    const p = seg.packets[i]!
    if (at >= p.stepStart && at < p.stepEnd) return i
  }
  return seg.packets.length - 1
})
const packetIndex = computed(() => packetPin.value ?? cursorPacket.value)
const packet = computed<VorbisPcmPacket | null>(() => segment.value?.packets[packetIndex.value] ?? null)
const channels = computed(() => segment.value?.channels ?? 1)
watch(channels, (count) => {
  if (channel.value >= count) channel.value = 0
})
const floor = computed(() => packet.value?.floors[channel.value] ?? null)
const residue = computed(() => packet.value?.residues[channel.value] ?? null)
const spectrum = computed(() => packet.value?.spectra[channel.value] ?? null)
const bins = computed(() => spectrum.value?.length ?? 0)
const hzPerBin = computed(() => {
  const rate = segment.value?.sampleRateHz ?? 44100
  return bins.value > 0 ? rate / 2 / bins.value : 0
})

function lineHeight(value: number, max: number): number {
  const mag = Math.abs(value)
  if (mag <= 0 || max <= 0) return 0
  return Math.log10(1 + (mag / max) * 9)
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
  const cssW = canvas.clientWidth || 640
  const cssH = canvas.clientHeight || 240
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr)
    canvas.height = Math.round(cssH * dpr)
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssW, cssH)
  ctx.fillStyle = '#0b1220'
  ctx.fillRect(0, 0, cssW, cssH)
  const values =
    mode.value === 'residue' ? residue.value : mode.value === 'floor' ? floor.value?.curve ?? null : spec
  if (!values) return
  let max = 0
  for (const v of values) max = Math.max(max, Math.abs(v))
  const barWidth = cssW / Math.max(1, values.length)
  if (max <= 0) {
    ctx.fillStyle = '#64748b'
    ctx.font = '12px monospace'
    ctx.textAlign = 'center'
    ctx.fillText(
      mode.value === 'floor' ? 'the floor is silent in this packet/channel' : 'all decoded values are zero in this packet/channel',
      cssW / 2,
      cssH / 2,
    )
  } else if (mode.value === 'floor') {
    // Floor-only view: the curve itself, not the post-floor spectrum.
    ctx.strokeStyle = '#a78bfa'
    ctx.lineWidth = 1.5
    ctx.beginPath()
    for (let i = 0; i < values.length; i++) {
      const x = (i / Math.max(1, values.length - 1)) * cssW
      const y = cssH - 2 - lineHeight(values[i]!, max) * (cssH - 12)
      if (i === 0) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    }
    ctx.stroke()
  } else {
    for (let i = 0; i < values.length; i++) {
      const v = values[i]!
      const h = lineHeight(v, max) * (cssH - 12)
      ctx.fillStyle = v > 0 ? '#38bdf8' : '#f472b6'
      ctx.fillRect(i * barWidth, cssH - 2 - h, Math.max(0.75, barWidth - 0.5), h)
    }
  }
  // Floor curve overlay on the final spectrum (violet), in the same
  // log-magnitude scale. The floor-only view already drew it above.
  const fl = floor.value
  if (fl && fl.nonzero && mode.value === 'final') {
    const curve = fl.curve
    let curveMax = 0
    for (const v of curve) curveMax = Math.max(curveMax, Math.abs(v))
    const norm = Math.max(max, curveMax)
    ctx.strokeStyle = 'rgba(167,139,250,0.9)'
    ctx.lineWidth = 1.5
    ctx.beginPath()
    for (let i = 0; i < curve.length; i++) {
      const x = (i / Math.max(1, curve.length - 1)) * cssW
      const y = cssH - 2 - lineHeight(curve[i]!, norm) * (cssH - 12)
      if (i === 0) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    }
    ctx.stroke()
  }
  const hovered = hoveredBin.value
  if (hovered !== null && hovered < values.length) {
    ctx.strokeStyle = 'rgba(251,191,36,0.5)'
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
watch([spectrum, residue, floor, channel, mode, hoveredBin], requestPaint)
watch(packetIndex, () => {
  hoveredBin.value = null
})
watch(
  [segment, () => fileStore.vorbisScopeModel],
  () => {
    packetPin.value = null
    hoveredBin.value = null
    channel.value = 0
  },
)
onMounted(requestPaint)
onBeforeUnmount(() => {
  if (paintFrame !== null) cancelAnimationFrame(paintFrame)
})
function onPointerMove(event: PointerEvent): void {
  const canvas = canvasRef.value
  if (!canvas || bins.value === 0) return
  const rect = canvas.getBoundingClientRect()
  hoveredBin.value = Math.max(
    0,
    Math.min(bins.value - 1, Math.floor(((event.clientX - rect.left) / rect.width) * bins.value)),
  )
}
const hoveredInfo = computed(() => {
  const bin = hoveredBin.value
  const p = packet.value
  if (bin === null || !p) return null
  return {
    bin,
    hz: Math.round(bin * hzPerBin.value),
    residue: p.residues[channel.value]?.[bin] ?? 0,
    floor: p.floors[channel.value]?.curve[bin] ?? 0,
    final: p.spectra[channel.value]?.[bin] ?? 0,
  }
})
function selectPacket(index: number): void {
  packetPin.value = index
  const seg = segment.value
  if (!seg) return
  timeline.pause()
  const base = fileStore.model?.kind === 'mkv' || fileStore.model?.kind === 'mp4'
    ? fileStore.scopeModel?.steps.length ?? 0
    : 0
  timeline.goTo(base + (seg.packetStepIndex[index] ?? 0))
}
</script>

<template>
  <div v-if="segment && packet" data-testid="spectrum-panel" class="flex h-full flex-col gap-2 p-4">
    <div class="flex flex-wrap items-center gap-2 text-xs">
      <span class="font-mono text-slate-400">
        packet #{{ packet.audioIndex }} · {{ packet.blockSize }} samples ·
        {{ packet.samplesPerChannel }} samples/channel
      </span>
      <span class="ml-auto flex gap-1">
        <button
          v-for="m in (['floor', 'residue', 'final'] as const)"
          :key="m"
          type="button"
          :data-testid="`vorbis-spectrum-${m}`"
          class="rounded border px-2 py-0.5 text-[11px]"
          :class="mode === m ? 'border-sky-500 bg-sky-950/40 text-sky-200' : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
          @click="mode = m"
        >{{ m }}</button>
      </span>
      <span class="flex gap-1">
        <button
          type="button"
          class="rounded border px-2 py-0.5 text-[11px]"
          :class="packetPin === null ? 'border-sky-500 bg-sky-600 text-white' : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
          @click="packetPin = null"
        >auto</button>
        <button
          v-for="(p, i) in segment.packets"
          :key="p.index"
          type="button"
          class="rounded border px-2 py-0.5 text-[11px]"
          :class="packetPin === i
            ? 'border-sky-500 bg-sky-950/40 text-sky-200'
            : packetPin === null && cursorPacket === i
              ? 'border-sky-500 text-sky-200'
              : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
          @click="selectPacket(i)"
        >{{ p.audioIndex }}</button>
      </span>
      <span class="flex gap-1">
        <button
          v-for="c in channels"
          :key="c"
          type="button"
          class="rounded border px-2 py-0.5 text-[11px]"
          :class="channel === c - 1 ? 'border-sky-500 bg-sky-950/40 text-sky-200' : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
          @click="channel = c - 1"
        >ch {{ c - 1 }}</button>
      </span>
    </div>
    <canvas
      ref="canvasRef"
      data-testid="vorbis-spectrum-canvas"
      class="h-64 w-full flex-1 rounded-lg border border-slate-800 bg-slate-950"
      @pointermove="onPointerMove"
      @pointerleave="hoveredBin = null"
    />
    <p class="min-h-4 text-[11px] text-slate-500">
      <template v-if="hoveredInfo">
        bin {{ hoveredInfo.bin }} · {{ hoveredInfo.hz.toLocaleString() }} Hz · residue {{ hoveredInfo.residue.toFixed(4) }} · floor {{ hoveredInfo.floor.toExponential(3) }} · final {{ hoveredInfo.final.toFixed(4) }}
      </template>
      <template v-else>
        <template v-if="mode === 'floor'">Violet line = floor curve (channel {{ channel }})</template>
        <template v-else-if="mode === 'residue'">Bars = residue vectors (channel {{ channel }})</template>
        <template v-else>Violet line = floor curve · bars = final spectrum (channel {{ channel }})</template>
      </template>
    </p>
  </div>
  <div v-else-if="segment" class="p-4 text-xs text-slate-500">
    The timeline is on the container/setup steps. Move it into a packet to inspect that packet's spectrum.
  </div>
  <div v-else class="p-4 text-xs text-slate-500">
    No decodable Vorbis segment is open.
  </div>
</template>