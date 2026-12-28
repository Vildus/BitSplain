<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import {
  fitView,
  pan,
  sampleAtPixel,
  zoomAt,
  type WaveView,
} from '@/lib/audio/wave-view'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const segment = computed(() => fileStore.activeVorbisSegment)
const scope = computed(() => fileStore.activeVorbisScope)
const channels = computed(() => segment.value?.channels ?? 1)
const sampleRate = computed(() => segment.value?.sampleRateHz ?? 44100)
const sampleCount = computed(() =>
  segment.value ? Math.floor(segment.value.pcm.length / channels.value) : 0,
)
const duration = computed(() => (sampleRate.value > 0 ? sampleCount.value / sampleRate.value : 0))

const canvasRef = ref<HTMLCanvasElement | null>(null)
const overviewRef = ref<HTMLCanvasElement | null>(null)
const view = ref<WaveView>({ start: 0, visible: 1 })
const hovered = ref<{ sample: number; channel: number; value: number } | null>(null)
const playing = ref(false)
const playheadSample = ref(0)
let audioContext: AudioContext | null = null
let source: AudioBufferSourceNode | null = null
let startedAt = 0
let playOffset = 0
let playFrame: number | null = null

watch(
  [segment, () => fileStore.vorbisScopeModel],
  () => {
    view.value = fitView(sampleCount.value)
    playheadSample.value = 0
    hovered.value = null
    stopPlayback()
  },
  { immediate: true },
)

/** The sample position the timeline has decoded to (whole packets). */
const decodedSamples = computed(() => {
  const seg = segment.value
  if (!seg) return 0
  // With no packet scope open (back on the container/setup steps) the
  // whole segment is decoded audio, not a partially walked timeline.
  const open = scope.value
  if (open !== seg) return sampleCount.value
  const base = fileStore.model?.kind === 'mkv' || fileStore.model?.kind === 'mp4'
    ? fileStore.scopeModel?.steps.length ?? 0
    : 0
  const at = timeline.current - base
  let samples = 0
  for (const packet of seg.packets) {
    // stepEnd is exclusive; the packet's synthesis step is stepEnd - 1.
    if (at >= packet.stepEnd - 1) samples += packet.samplesPerChannel
    else break
  }
  return samples
})

function readSample(sample: number, channel: number): number {
  const seg = segment.value
  if (!seg || sample < 0 || sample >= sampleCount.value) return 0
  return seg.pcm[sample * channels.value + channel] ?? 0
}

function drawWave(canvas: HTMLCanvasElement | null, overview: boolean): void {
  if (!canvas) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const dpr = window.devicePixelRatio || 1
  const cssW = canvas.clientWidth || 600
  const cssH = canvas.clientHeight || (overview ? 48 : 220)
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr)
    canvas.height = Math.round(cssH * dpr)
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssW, cssH)
  ctx.fillStyle = '#0b1220'
  ctx.fillRect(0, 0, cssW, cssH)
  const ch = channels.value
  const count = sampleCount.value
  if (count === 0) return
  const laneH = cssH / ch
  const v = overview ? { start: 0, visible: count } : view.value
  const start = Math.max(0, Math.floor(v.start))
  const end = Math.min(count, Math.ceil(v.start + v.visible))
  const decoded = Math.min(count, decodedSamples.value)
  for (let c = 0; c < ch; c++) {
    const y0 = c * laneH
    ctx.strokeStyle = 'rgba(51,65,85,0.5)'
    ctx.beginPath()
    ctx.moveTo(0, y0 + laneH / 2)
    ctx.lineTo(cssW, y0 + laneH / 2)
    ctx.stroke()
    const cols = Math.max(1, Math.floor(cssW))
    for (let x = 0; x < cols; x++) {
      const s0 = start + Math.floor((x / cols) * (end - start))
      const s1 = Math.min(end, start + Math.max(1, Math.floor(((x + 1) / cols) * (end - start))))
      if (s1 <= s0) continue
      let min = 32767
      let max = -32768
      for (let s = s0; s < s1; s++) {
        const value = readSample(s, c)
        if (value < min) min = value
        if (value > max) max = value
      }
      const top = y0 + ((32767 - max) / 65535) * laneH
      const bottom = y0 + ((32767 - min) / 65535) * laneH
      const isDecoded = s0 < decoded
      ctx.strokeStyle = isDecoded ? '#38bdf8' : 'rgba(56,189,248,0.25)'
      ctx.beginPath()
      ctx.moveTo(x + 0.5, top)
      ctx.lineTo(x + 0.5, Math.max(top + 0.5, bottom))
      ctx.stroke()
    }
  }
  if (!overview) {
    const x = ((playheadSample.value - v.start) / v.visible) * cssW
    if (x >= 0 && x <= cssW) {
      ctx.strokeStyle = '#f59e0b'
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(x, 0)
      ctx.lineTo(x, cssH)
      ctx.stroke()
    }
  } else if (count > 0) {
    const x = (view.value.start / count) * cssW
    const w = (view.value.visible / count) * cssW
    ctx.strokeStyle = 'rgba(148,163,184,0.8)'
    ctx.strokeRect(x, 0.5, Math.max(1, w), cssH - 1)
  }
}
function paintAll(): void {
  drawWave(canvasRef.value, false)
  drawWave(overviewRef.value, true)
}
let paintFrame: number | null = null
function requestPaint(): void {
  if (paintFrame !== null) return
  paintFrame = requestAnimationFrame(() => {
    paintFrame = null
    paintAll()
  })
}
watch([segment, view, decodedSamples, playheadSample, channels], requestPaint)

function onWheel(event: WheelEvent): void {
  const canvas = canvasRef.value
  if (!canvas || sampleCount.value === 0) return
  event.preventDefault()
  const rect = canvas.getBoundingClientRect()
  const fraction = (event.clientX - rect.left) / rect.width
  view.value = zoomAt(view.value, fraction, event.deltaY < 0 ? 1 : -1, sampleCount.value)
}
let dragStart: { x: number; sample: number } | null = null
function onPointerDown(event: PointerEvent): void {
  if (event.button !== 0) return
  dragStart = { x: event.clientX, sample: sampleAtPixel(view.value, event.offsetX, (event.currentTarget as HTMLElement).clientWidth) }
  ;(event.target as HTMLElement).setPointerCapture?.(event.pointerId)
}
function onPointerMove(event: PointerEvent): void {
  const canvas = canvasRef.value
  if (!canvas) return
  const rect = canvas.getBoundingClientRect()
  if (dragStart) {
    const delta = -((event.clientX - dragStart.x) / rect.width) * view.value.visible
    view.value = pan(view.value, delta, sampleCount.value)
    dragStart.x = event.clientX
    return
  }
  const x = event.clientX - rect.left
  const y = event.clientY - rect.top
  const ch = Math.min(channels.value - 1, Math.max(0, Math.floor((y / rect.height) * channels.value)))
  const sample = Math.floor(sampleAtPixel(view.value, x, rect.width))
  if (sample < 0 || sample >= sampleCount.value) {
    hovered.value = null
    return
  }
  hovered.value = { sample, channel: ch, value: readSample(sample, ch) }
}
function onPointerUp(): void {
  dragStart = null
}
function onClick(): void {
  const h = hovered.value
  const seg = segment.value
  if (!h || !seg) return
  const packet = seg.packets.find(
    (p) => h.sample >= p.sampleOffset - seg.sampleOffset && h.sample < p.sampleOffset - seg.sampleOffset + p.samplesPerChannel,
  )
  if (!packet) return
  timeline.pause()
  stopPlayback()
  // Clicking the waveform while the container/setup scope is open must
  // first reopen the packet's segment; otherwise the timeline jump would
  // land on an unrelated container step.
  if (scope.value !== seg) fileStore.openVorbisPacketAt(packet.audioIndex)
  const open = fileStore.activeVorbisScope
  if (!open) return
  const local = packet.audioIndex - open.packetStart
  const base = fileStore.model?.kind === 'mkv' || fileStore.model?.kind === 'mp4'
    ? fileStore.scopeModel?.steps.length ?? 0
    : 0
  timeline.goTo(base + (open.packetStepIndex[local] ?? open.packetStepIndex[0] ?? 0))
}

function stopPlayback(): void {
  playing.value = false
  if (playFrame !== null) cancelAnimationFrame(playFrame)
  playFrame = null
  if (source) {
    try { source.stop() } catch { /* already stopped */ }
    source.disconnect()
    source = null
  }
}
function currentPlayhead(): number {
  if (!playing.value || !audioContext) return playheadSample.value
  return Math.min(sampleCount.value, playOffset + (audioContext.currentTime - startedAt) * sampleRate.value)
}
function tickPlayhead(): void {
  playFrame = null
  if (!playing.value) return
  playheadSample.value = currentPlayhead()
  if (playheadSample.value >= sampleCount.value - 1) {
    stopPlayback()
    return
  }
  const v = view.value
  if (playheadSample.value > v.start + v.visible * 0.9) {
    view.value = { start: playheadSample.value - v.visible * 0.5, visible: v.visible }
  }
  requestPaint()
  playFrame = requestAnimationFrame(tickPlayhead)
}
async function togglePlay(): Promise<void> {
  if (playing.value) {
    playheadSample.value = currentPlayhead()
    stopPlayback()
    return
  }
  const seg = segment.value
  if (!seg || sampleCount.value === 0) return
  audioContext ??= new AudioContext()
  await audioContext.resume()
  const buffer = audioContext.createBuffer(channels.value, sampleCount.value, sampleRate.value)
  for (let c = 0; c < channels.value; c++) {
    const data = buffer.getChannelData(c)
    for (let i = 0; i < sampleCount.value; i++) {
      data[i] = (seg.pcm[i * channels.value + c] ?? 0) / 32768
    }
  }
  source = audioContext.createBufferSource()
  source.buffer = buffer
  source.connect(audioContext.destination)
  playOffset = playheadSample.value >= sampleCount.value - 1 ? 0 : playheadSample.value
  startedAt = audioContext.currentTime
  source.onended = () => {
    if (playing.value) {
      playheadSample.value = sampleCount.value
      stopPlayback()
    }
  }
  source.start(0, playOffset / sampleRate.value)
  playing.value = true
  playFrame = requestAnimationFrame(tickPlayhead)
}

function zoomIn(): void { view.value = zoomAt(view.value, 0.5, 1, sampleCount.value) }
function zoomOut(): void { view.value = zoomAt(view.value, 0.5, -1, sampleCount.value) }
function zoomFit(): void { view.value = fitView(sampleCount.value) }
function openSegment(index: number): void {
  fileStore.openVorbisSegmentAt(index * fileStore.vorbisSegmentSize)
  const open = fileStore.activeVorbisScope
  if (!open) return
  const base = fileStore.model?.kind === 'mkv' || fileStore.model?.kind === 'mp4'
    ? fileStore.scopeModel?.steps.length ?? 0
    : 0
  timeline.goTo(base + (open.packetStepIndex[0] ?? 0))
}
const segmentCount = computed(() => {
  const packets = fileStore.vorbisScopeModel?.audioPackets.length ?? 0
  return Math.ceil(packets / Math.max(1, fileStore.vorbisSegmentSize))
})
function formatTime(sample: number): string {
  return `${(sample / Math.max(1, sampleRate.value)).toFixed(2)} s`
}
onMounted(requestPaint)
onBeforeUnmount(() => {
  stopPlayback()
  if (paintFrame !== null) cancelAnimationFrame(paintFrame)
  void audioContext?.close()
})
</script>

<template>
  <div v-if="segment" data-testid="audio-panel" class="flex h-full flex-col gap-2 p-4">
    <div class="flex flex-wrap items-center gap-2 text-xs">
      <button
        type="button"
        data-testid="audio-play"
        class="rounded bg-sky-600 px-3 py-1 font-semibold text-white hover:bg-sky-500"
        @click="togglePlay"
      >{{ playing ? 'pause' : 'play segment' }}</button>
      <span class="font-mono text-slate-400">
        {{ segment.index }} · packets {{ segment.packetStart }}–{{ segment.packetStart + segment.packetCount - 1 }} ·
        {{ channels }} ch · {{ sampleRate.toLocaleString() }} Hz
      </span>
      <span class="ml-auto flex gap-1">
        <button type="button" data-testid="vorbis-audio-prev" class="rounded bg-slate-800 px-2 py-0.5 text-slate-300 disabled:opacity-30" :disabled="segment.index === 0" @click="openSegment(segment.index - 1)">←</button>
        <button type="button" data-testid="vorbis-audio-next" class="rounded bg-slate-800 px-2 py-0.5 text-slate-300 disabled:opacity-30" :disabled="segment.index >= segmentCount - 1" @click="openSegment(segment.index + 1)">→</button>
      </span>
      <span class="flex gap-1">
        <button type="button" class="rounded bg-slate-800 px-2 py-0.5 text-slate-300" @click="zoomOut">−</button>
        <button type="button" class="rounded bg-slate-800 px-2 py-0.5 text-slate-300" @click="zoomIn">+</button>
        <button type="button" class="rounded bg-slate-800 px-2 py-0.5 text-slate-300" @click="zoomFit">fit</button>
      </span>
      <span class="font-mono text-[10px] text-slate-400" data-testid="audio-playhead-time">
        playhead {{ formatTime(playheadSample) }} / {{ duration.toFixed(2) }} s
      </span>
    </div>
    <canvas
      ref="canvasRef"
      data-testid="waveform-canvas"
      class="h-64 w-full flex-1 rounded-lg border border-slate-800 bg-slate-950"
      @wheel="onWheel"
      @pointerdown="onPointerDown"
      @pointermove="onPointerMove"
      @pointerup="onPointerUp"
      @pointerleave="hovered = null"
      @click="onClick"
    />
    <canvas
      ref="overviewRef"
      data-testid="audio-overview"
      class="h-12 w-full rounded border border-slate-800 bg-slate-950"
    />
    <p class="min-h-4 text-[11px] text-slate-500">
      <template v-if="hovered">
        sample {{ hovered.sample.toLocaleString() }} · ch {{ hovered.channel }} · {{ hovered.value }} · {{ formatTime(hovered.sample) }}
      </template>
      <template v-else>
        {{ decodedSamples.toLocaleString() }} of {{ sampleCount.toLocaleString() }} samples decoded · drag to pan, wheel to zoom, click a sample to jump to its packet
      </template>
    </p>
  </div>
  <div v-else class="p-4 text-xs text-slate-500">
    No decodable Vorbis segment is open. Open a packet from the sidebar to decode its audio.
  </div>
</template>