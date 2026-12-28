<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, toRaw, watch } from 'vue'

import {
  clampView,
  fitView,
  pixelOfSample,
  sampleAtPixel,
  samplesPerPixel,
  zoomAt,
  type WaveView,
} from '@/lib/flac/waveform-math'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import {
  decodeVorbisPacketOverlaps,
  type VorbisOverlapTrace,
  type VorbisPcmPacket,
} from '@/lib/vorbis/decode-pcm'
import type { OverlapLaneTrace } from '@/lib/audio/overlap-view'
import MdctOverlapInspector from './MdctOverlapInspector.vue'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => {
  const scope = fileStore.scopeModel
  if (scope?.kind === 'vorbis') return scope
  const track = fileStore.activeMediaTrackScope
  if (track?.kind === 'vorbis') return track
  const m = fileStore.model
  return m?.kind === 'vorbis' ? m : null
})
const segment = computed(() => fileStore.activeVorbisSegment)
const scopeOpen = computed(() => fileStore.activeVorbisScope !== null)
const channels = computed(() => segment.value?.channels ?? model.value?.identification.channels ?? 1)
const sampleRate = computed(() => segment.value?.sampleRateHz ?? model.value?.sampleRateHz ?? 44100)
const sampleCount = computed(() =>
  segment.value ? Math.floor(segment.value.pcm.length / Math.max(1, channels.value)) : 0,
)
const duration = computed(() => (sampleRate.value > 0 ? sampleCount.value / sampleRate.value : 0))

const canvasRef = ref<HTMLCanvasElement | null>(null)
const overviewRef = ref<HTMLCanvasElement | null>(null)
const playheadRef = ref<HTMLCanvasElement | null>(null)
const hovered = ref<{ sample: number; channel: number; value: number } | null>(null)
const view = ref<WaveView>({ start: 0, visible: 1 })
const viewInitialized = ref(false)
const renderMode = ref<'envelope' | 'polyline' | 'samples'>('envelope')

// ---- MDCT overlap inspector -------------------------------------------
const showOverlap = ref(false)
const overlapError = ref('')
const overlapCache = new Map<number, VorbisOverlapTrace[]>()

/** Container-hosted Vorbis prepends its scope steps to the packet
 *  timeline; direct Ogg segment steps already include their intro. */
const stepBase = computed(() => {
  if (fileStore.model?.kind !== 'mkv' && fileStore.model?.kind !== 'mp4') return 0
  return fileStore.scopeModel?.kind === 'vorbis' ? fileStore.scopeModel.steps.length : 0
})

/** The packet whose own decode steps contain the timeline cursor. */
const overlapPacket = computed<VorbisPcmPacket | null>(() => {
  const seg = segment.value
  if (!seg || !scopeOpen.value) return null
  const at = timeline.current - stepBase.value
  return seg.packets.find((packet) => at >= packet.stepStart && at < packet.stepEnd) ?? null
})

/** The previous AUDIO packet when it lives in the same segment, for the
 *  waveform outline. A segment's first packet still has its exact left
 *  overlap, but its predecessor is not part of this waveform. */
const previousOverlapPacket = computed<VorbisPcmPacket | null>(() => {
  const current = overlapPacket.value
  if (!current || current.audioIndex === 0) return null
  return (
    segment.value?.packets.find((packet) => packet.audioIndex === current.audioIndex - 1) ?? null
  )
})

function overlapTraceNote(trace: VorbisOverlapTrace): string {
  const previous =
    trace.previousAudioIndex === null
      ? 'stream start — no previous packet'
      : `previous packet #${trace.previousAudioIndex} (${trace.previousBlockSize}-sample ${
          trace.previousLongBlock ? 'long' : 'short'
        } block)`
  const flags = trace.longBlock
    ? `; window flags previous=${trace.previousWindowFlag ? 'long' : 'short'}, next=${
        trace.nextWindowFlag ? 'long' : 'short'
      }`
    : ''
  return `${previous}; current packet #${trace.audioIndex} (${trace.blockSize}-sample ${
    trace.longBlock ? 'long' : 'short'
  } block${flags}). A is the previous packet's windowed tail, B is this packet's windowed head.`
}

const overlapData = computed<VorbisOverlapTrace[]>(() => {
  const m = model.value
  const packet = overlapPacket.value
  if (!m || !packet) return []
  const cached = overlapCache.get(packet.audioIndex)
  if (cached) {
    overlapError.value = ''
    return cached
  }
  try {
    const traces = decodeVorbisPacketOverlaps(toRaw(m), toRaw(packet))
    overlapError.value = ''
    overlapCache.set(packet.audioIndex, traces)
    return traces
  } catch (error) {
    overlapError.value = error instanceof Error ? error.message : String(error)
    return []
  }
})

const overlapTraces = computed<OverlapLaneTrace[]>(() => {
  const rate = model.value?.sampleRateHz
  return overlapData.value.map((trace) => ({
    label: `ch ${trace.channel} · ${trace.blockSize} ${trace.longBlock ? 'long' : 'short'}`,
    previous: trace.previous,
    current: trace.current,
    mixed: trace.mixed,
    sampleRate: rate,
    leftContextStart: trace.leftContextStart,
    leftContextEnd: trace.leftContextEnd,
    overlapStart: trace.overlapStart,
    overlapEnd: trace.overlapEnd,
    note: overlapTraceNote(trace),
  }))
})

const overlapNote = computed(() => {
  const seg = segment.value
  const packet = overlapPacket.value
  if (!seg || !packet) return ''
  if (packet.audioIndex === 0) {
    return 'The first audio packet primes the overlap and returns no PCM; packet #1 is the first with output.'
  }
  const trace = overlapData.value[0]
  const hop = trace
    ? `hop = (${trace.previousBlockSize} + ${trace.blockSize}) / 4 = ${trace.hop.toLocaleString()} samples${
        trace.samplesPerChannel !== trace.hop
          ? `; ${trace.samplesPerChannel.toLocaleString()} presented samples remain after the container trim`
          : ''
      }`
    : ''
  if (packet.audioIndex === seg.packetStart) {
    return `Segment seek decodes the preceding packet silently, so this packet keeps its exact left overlap — Vorbis has no other cross-packet entropy state.${hop ? ` ${hop}.` : ''}`
  }
  return hop ? `${hop}. The lanes are the exact float contributions before int16 conversion.` : ''
})

const overlapEmptyText = computed(() => {
  const packet = overlapPacket.value
  if (!packet) return 'Open a packet’s decode steps to inspect its MDCT overlap.'
  if (packet.samplesPerChannel === 0) {
    return packet.audioIndex === 0
      ? 'This priming packet produces no PCM; its windowed tail becomes the left overlap of the next packet.'
      : 'The container trim leaves this packet with no presented PCM; its windowed tail still feeds the next packet.'
  }
  return 'No MDCT overlap trace for this packet.'
})

watch(
  sampleCount,
  (count) => {
    if (!viewInitialized.value || count === 0) {
      view.value = fitView(count)
      viewInitialized.value = count > 0
    }
  },
  { immediate: true },
)
watch(segment, () => {
  view.value = fitView(sampleCount.value)
  playheadSample.value = 0
  hovered.value = null
  overlapCache.clear()
  overlapError.value = ''
  stopPlayback()
})

function readSample(sample: number, channel: number): number {
  const seg = segment.value
  if (!seg || sample < 0 || sample >= sampleCount.value) return 0
  return seg.pcm[sample * channels.value + channel] ?? 0
}

/** Samples per channel written by packet synthesis steps at or before
 *  the timeline cursor. Packet ranges avoid walking the reactive step
 *  log on every cursor move (a packet can contain thousands of reads).
 *  With the packet scope closed the retained segment is a complete
 *  decode, so the whole waveform is shown. */
const decodedSamples = computed(() => {
  const seg = segment.value
  if (!seg) return 0
  if (!scopeOpen.value) return sampleCount.value
  const base =
    fileStore.model?.kind === 'mkv' || fileStore.model?.kind === 'mp4'
      ? fileStore.scopeModel?.kind === 'vorbis'
        ? fileStore.scopeModel.steps.length
        : 0
      : 0
  const at = timeline.current - base
  let samples = 0
  for (const packet of seg.packets) {
    // stepEnd is exclusive; the packet's synthesis step is stepEnd - 1.
    if (at >= packet.stepEnd - 1) samples += packet.samplesPerChannel
    else break
  }
  return Math.min(sampleCount.value, samples)
})

function onWheel(event: WheelEvent): void {
  event.preventDefault()
  const canvas = canvasRef.value
  if (!canvas || sampleCount.value === 0) return
  const rect = canvas.getBoundingClientRect()
  const fraction = (event.clientX - rect.left) / Math.max(1, rect.width)
  view.value = zoomAt(view.value, fraction, event.deltaY < 0 ? 1 : -1, sampleCount.value)
}

let dragStart: { x: number; start: number } | null = null
let didDrag = false
function onPointerDown(event: PointerEvent): void {
  if (event.button !== 0) return
  dragStart = { x: event.clientX, start: view.value.start }
  didDrag = false
  ;(event.target as HTMLElement).setPointerCapture?.(event.pointerId)
}
function onPointerMove(event: PointerEvent): void {
  const canvas = canvasRef.value
  if (!canvas) return
  const rect = canvas.getBoundingClientRect()
  if (dragStart) {
    const delta = (-(event.clientX - dragStart.x) / Math.max(1, rect.width)) * view.value.visible
    if (Math.abs(delta) > 0.25) didDrag = true
    view.value = clampView(
      { start: dragStart.start + delta, visible: view.value.visible },
      sampleCount.value,
    )
    return
  }
  const ch = channels.value
  if (ch === 0) return
  const x = event.clientX - rect.left
  const y = event.clientY - rect.top
  const channel = Math.min(ch - 1, Math.max(0, Math.floor((y * ch) / Math.max(1, rect.height))))
  const sample = Math.floor(sampleAtPixel(view.value, x, rect.width))
  if (sample < 0 || sample >= sampleCount.value) {
    hovered.value = null
    return
  }
  hovered.value = { sample, channel, value: readSample(sample, channel) }
}
function onPointerUp(): void {
  dragStart = null
}

function onClick(): void {
  if (didDrag) {
    didDrag = false
    return
  }
  const h = hovered.value
  const seg = segment.value
  if (!h || !seg) return
  const packet = seg.packets.find((p) => {
    const start = p.sampleOffset - seg.sampleOffset
    return h.sample >= start && h.sample < start + p.samplesPerChannel
  })
  if (!packet) return
  timeline.pause()
  stopPlayback()
  if (!scopeOpen.value) fileStore.openVorbisPacketAt(packet.audioIndex)
  const open = fileStore.activeVorbisScope
  if (!open) return
  const opened = open.packets.find((p) => p.audioIndex === packet.audioIndex)
  if (!opened) return
  const base =
    fileStore.model?.kind === 'mkv' || fileStore.model?.kind === 'mp4'
      ? fileStore.scopeModel?.kind === 'vorbis'
        ? fileStore.scopeModel.steps.length
        : 0
      : 0
  const byte = (h.sample * channels.value + h.channel) * 2
  const stepIndex = fileStore.outputMeta?.byteStepIndex[byte]
  timeline.goTo(stepIndex ?? base + opened.stepEnd - 1)
}

function zoomIn(): void {
  view.value = zoomAt(view.value, 0.5, 1, sampleCount.value)
}
function zoomOut(): void {
  view.value = zoomAt(view.value, 0.5, -1, sampleCount.value)
}
function zoomFit(): void {
  view.value = fitView(sampleCount.value)
}

function formatTime(sample: number): string {
  const seconds = sample / (sampleRate.value || 44100)
  const minutes = Math.floor(seconds / 60)
  const rest = seconds - minutes * 60
  return `${minutes}:${rest.toFixed(3).padStart(6, '0')}`
}

// ---- painting: the same three-mode renderer as AAC/MP3 -------------------
let paintFrame: number | null = null

/** Outline the packets whose overlap is being inspected. Vorbis packets
 *  are short and may sit at different block sizes, so both outlines can
 *  be visible at once without tinting the whole scope. */
function drawOverlapOutlines(
  ctx: CanvasRenderingContext2D,
  v: WaveView,
  cssW: number,
  laneTop: (c: number) => number,
  laneHeight: number,
): void {
  if (!showOverlap.value) return
  const seg = segment.value
  const ch = channels.value
  if (!seg || ch === 0) return
  const outline = (
    packet: VorbisPcmPacket | null,
    color: string,
    label: string,
  ): void => {
    if (!packet) return
    const from = packet.sampleOffset - seg.sampleOffset
    const to = from + packet.samplesPerChannel
    if (to <= from) return
    const x0 = pixelOfSample(v, from, cssW)
    const x1 = pixelOfSample(v, to, cssW)
    if (x1 < 0 || x0 > cssW) return
    ctx.strokeStyle = color
    ctx.fillStyle = color
    ctx.lineWidth = 1.5
    ctx.setLineDash([])
    ctx.strokeRect(
      x0 + 0.5,
      laneTop(0) + 0.5,
      Math.max(2, x1 - x0) - 1,
      laneHeight * ch - 1,
    )
    ctx.font = '9px ui-monospace, monospace'
    ctx.fillText(label, x0 + 4, laneTop(0) + 11)
  }
  outline(previousOverlapPacket.value, 'rgba(245, 158, 11, 0.9)', 'previous')
  outline(overlapPacket.value, 'rgba(56, 189, 248, 0.95)', 'current')
}

function paint(): void {
  paintFrame = null
  const canvas = canvasRef.value
  const seg = segment.value
  if (!canvas || !seg) return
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

  const ch = channels.value
  const total = sampleCount.value
  if (total === 0 || ch === 0) return
  const v = clampView(view.value, total)
  const done = Math.min(total, decodedSamples.value)
  const spp = samplesPerPixel(v, cssW)
  renderMode.value = spp < 0.5 ? 'samples' : spp <= 8 ? 'polyline' : 'envelope'
  const laneTop = (c: number) => (c * cssH) / ch
  const laneHeight = cssH / ch
  const half = laneHeight / 2
  const mid = (c: number) => laneTop(c) + half
  const scale = half / 32768

  for (let c = 0; c < ch; c++) {
    ctx.fillStyle = '#0b1220'
    ctx.fillRect(0, laneTop(c), cssW, laneHeight)
    ctx.strokeStyle = '#1e293b'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(0, mid(c))
    ctx.lineTo(cssW, mid(c))
    ctx.stroke()

    if (done === 0) continue
    if (spp < 0.5) drawSampleView(ctx, c, v, cssW, mid, scale, done)
    else if (spp <= 8) drawPolyline(ctx, c, v, cssW, mid, scale, done)
    else drawEnvelope(ctx, c, v, cssW, mid, scale, done, half)

    if (done < total) {
      const x = pixelOfSample(v, Math.min(done, v.start + v.visible), cssW)
      ctx.fillStyle = 'rgba(148, 163, 184, 0.08)'
      ctx.fillRect(x, laneTop(c), cssW - x, laneHeight)
    }
  }

  drawOverlapOutlines(ctx, v, cssW, laneTop, laneHeight)
  paintOverview()
  drawPlayhead()
}

/** Zoomed out: min/max envelope as solid 1px filled columns. */
function drawEnvelope(
  ctx: CanvasRenderingContext2D,
  c: number,
  v: WaveView,
  cssW: number,
  mid: (c: number) => number,
  scale: number,
  done: number,
  half: number,
): void {
  ctx.fillStyle = '#38bdf8'
  const columns = Math.ceil(cssW)
  for (let x = 0; x < columns; x++) {
    const from = Math.floor(sampleAtPixel(v, x, cssW))
    const to = Math.max(from + 1, Math.floor(sampleAtPixel(v, x + 1, cssW)))
    let min = Infinity
    let max = -Infinity
    for (let i = from; i < to && i < done; i++) {
      const value = readSample(i, c)
      if (value < min) min = value
      if (value > max) max = value
    }
    if (min === Infinity) continue
    const yMin = mid(c) - max * scale
    const yMax = mid(c) - min * scale
    const height = Math.max(1, Math.min(2 * half, yMax - yMin))
    ctx.fillRect(x, yMin, 1, height)
  }
}

/** Medium zoom: a connected polyline through the sample values. */
function drawPolyline(
  ctx: CanvasRenderingContext2D,
  c: number,
  v: WaveView,
  cssW: number,
  mid: (c: number) => number,
  scale: number,
  done: number,
): void {
  ctx.strokeStyle = '#38bdf8'
  ctx.lineWidth = 1.25
  ctx.lineJoin = 'round'
  ctx.beginPath()
  let started = false
  const first = Math.max(0, Math.floor(v.start))
  const last = Math.min(done, Math.ceil(v.start + v.visible))
  for (let i = first; i < last; i++) {
    const x = pixelOfSample(v, i, cssW)
    const y = mid(c) - readSample(i, c) * scale
    if (!started) {
      ctx.moveTo(x, y)
      started = true
    } else {
      ctx.lineTo(x, y)
    }
  }
  ctx.stroke()
}

/** Zoomed in: Audacity-style stems from the center line + one dot per sample. */
function drawSampleView(
  ctx: CanvasRenderingContext2D,
  c: number,
  v: WaveView,
  cssW: number,
  mid: (c: number) => number,
  scale: number,
  done: number,
): void {
  const first = Math.max(0, Math.floor(v.start))
  const last = Math.min(done, Math.ceil(v.start + v.visible))
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.55)'
  ctx.lineWidth = 1
  ctx.beginPath()
  for (let i = first; i < last; i++) {
    const x = pixelOfSample(v, i, cssW)
    const y = mid(c) - readSample(i, c) * scale
    ctx.moveTo(x, mid(c))
    ctx.lineTo(x, y)
  }
  ctx.stroke()
  ctx.fillStyle = '#38bdf8'
  for (let i = first; i < last; i++) {
    const x = pixelOfSample(v, i, cssW)
    const y = mid(c) - readSample(i, c) * scale
    ctx.fillRect(Math.round(x) - 1, Math.round(y) - 1, 3, 3)
  }
}

function paintOverview(): void {
  const canvas = overviewRef.value
  if (!canvas) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const dpr = window.devicePixelRatio || 1
  const cssW = canvas.clientWidth || 600
  const cssH = canvas.clientHeight || 36
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr)
    canvas.height = Math.round(cssH * dpr)
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssW, cssH)
  ctx.fillStyle = '#0b1220'
  ctx.fillRect(0, 0, cssW, cssH)

  const total = sampleCount.value
  const done = decodedSamples.value
  if (total === 0) return
  const half = cssH / 2
  const scale = half / 32768
  ctx.fillStyle = '#1e3a5f'
  const columns = Math.ceil(cssW)
  for (let x = 0; x < columns; x++) {
    const from = Math.floor((x * total) / cssW)
    const to = Math.max(from + 1, Math.floor(((x + 1) * total) / cssW))
    let min = Infinity
    let max = -Infinity
    for (let i = from; i < to && i < done; i++) {
      const value = readSample(i, 0)
      if (value < min) min = value
      if (value > max) max = value
    }
    if (min === Infinity) continue
    const yMin = half - max * scale
    const height = Math.max(1, max * scale - min * scale)
    ctx.fillRect(x, yMin, 1, height)
  }

  const v = clampView(view.value, total)
  const x0 = pixelOfSample({ start: 0, visible: total }, v.start, cssW)
  const x1 = pixelOfSample({ start: 0, visible: total }, v.start + v.visible, cssW)
  ctx.strokeStyle = '#38bdf8'
  ctx.lineWidth = 1
  ctx.strokeRect(x0, 0.5, Math.max(2, x1 - x0), cssH - 1)
}

let overviewDrag = false
function overviewClick(event: MouseEvent): void {
  const canvas = overviewRef.value
  if (!canvas || sampleCount.value === 0) return
  const rect = canvas.getBoundingClientRect()
  const sample = ((event.clientX - rect.left) / Math.max(1, rect.width)) * sampleCount.value
  view.value = clampView(
    { start: sample - view.value.visible / 2, visible: view.value.visible },
    sampleCount.value,
  )
}
function overviewDragStart(event: PointerEvent): void {
  overviewDrag = true
  overviewClick(event)
}
function overviewDragMove(event: MouseEvent): void {
  if (overviewDrag) overviewClick(event)
}

function requestPaint(): void {
  if (paintFrame !== null) return
  paintFrame = requestAnimationFrame(paint)
}
watch([() => timeline.current, segment, decodedSamples, view, showOverlap], () => {
  requestPaint()
  requestPlayhead()
})

// ---- playhead / timeline following --------------------------------------
const decodePosition = computed<number | null>(() => {
  const step = timeline.currentStep
  if (!step || step.type !== 'vorbis:synthesis') return null
  return step.outputStart / (2 * Math.max(1, channels.value))
})
function followPosition(position: number): void {
  const total = sampleCount.value
  if (view.value.visible >= total) return
  const v = clampView(view.value, total)
  const margin = v.visible * 0.1
  if (position >= v.start + v.visible - margin || position < v.start + margin) {
    view.value = clampView(
      { start: position - v.visible * 0.25, visible: v.visible },
      total,
    )
  }
}
watch(
  () => [timeline.playing, decodePosition.value] as const,
  ([, position]) => {
    if (position !== null) followPosition(position)
  },
)

// ---- playback (Web Audio) ----------------------------------------------
let audioContext: AudioContext | null = null
let source: AudioBufferSourceNode | null = null
let playStartedAt = 0
let playOffset = 0
const playing = ref(false)
const playheadSample = ref(0)
const followAudio = ref(true)

function pcmToAudioBuffer(context: AudioContext): AudioBuffer | null {
  const seg = segment.value
  if (!seg || channels.value === 0) return null
  const count = sampleCount.value
  const buffer = context.createBuffer(channels.value, Math.max(1, count), sampleRate.value || 44100)
  for (let c = 0; c < channels.value; c++) {
    const data = buffer.getChannelData(c)
    for (let i = 0; i < count; i++) {
      data[i] = (seg.pcm[i * channels.value + c] ?? 0) / 32768
    }
  }
  return buffer
}

function stopPlayback(): void {
  playing.value = false
  if (source) {
    try {
      source.onended = null
      source.stop()
      source.disconnect()
    } catch {
      /* already stopped */
    }
    source = null
  }
}
function play(): void {
  const seg = segment.value
  if (!seg) return
  stopPlayback()
  audioContext ??= new AudioContext()
  void audioContext.resume()
  const buffer = pcmToAudioBuffer(audioContext)
  if (!buffer) return
  source = audioContext.createBufferSource()
  source.buffer = buffer
  source.connect(audioContext.destination)
  source.onended = () => {
    playing.value = false
    playOffset = 0
    playheadSample.value = 0
    source = null
  }
  playStartedAt = audioContext.currentTime
  playOffset = playheadSample.value >= sampleCount.value - 1 ? 0 : playheadSample.value
  source.start(0, playOffset / (sampleRate.value || 44100))
  playing.value = true
}
function pause(): void {
  if (!audioContext || !source) return
  const at = currentPlayheadSample()
  playOffset = at
  playheadSample.value = at
  stopPlayback()
}
function currentPlayheadSample(): number {
  if (!playing.value || !audioContext) return playheadSample.value
  const elapsed = audioContext.currentTime - playStartedAt
  return Math.min(sampleCount.value, playOffset + elapsed * (sampleRate.value || 44100))
}

let playheadFrame: number | null = null
function requestPlayhead(): void {
  if (playheadFrame !== null) return
  playheadFrame = requestAnimationFrame(drawPlayhead)
}
function drawPlayhead(): void {
  playheadFrame = null
  const canvas = playheadRef.value
  if (!canvas) return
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
  const total = sampleCount.value
  if (total === 0) return
  const v = clampView(view.value, total)
  const at = playing.value ? currentPlayheadSample() : playheadSample.value
  const x = pixelOfSample(v, at, cssW)
  if (x >= 0 && x <= cssW) {
    ctx.strokeStyle = '#fbbf24'
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.moveTo(x, 0)
    ctx.lineTo(x, cssH)
    ctx.stroke()
  }
  const decoded = decodedSamples.value
  if (decoded > 0 && decoded < total) {
    const xd = pixelOfSample(v, Math.min(decoded, total - 1), cssW)
    if (xd >= 0 && xd <= cssW) {
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.6)'
      ctx.lineWidth = 1.5
      ctx.beginPath()
      ctx.moveTo(xd, 0)
      ctx.lineTo(xd, cssH)
      ctx.stroke()
    }
  }
}
function animatePlayhead(): void {
  if (!playing.value) return
  playheadSample.value = currentPlayheadSample()
  drawPlayhead()
  if (playheadSample.value >= sampleCount.value) {
    stopPlayback()
    return
  }
  if (view.value.visible < sampleCount.value && followAudio.value) {
    const v = clampView(view.value, sampleCount.value)
    if (playheadSample.value > v.start + v.visible * 0.9) {
      view.value = clampView(
        { start: playheadSample.value - v.visible * 0.5, visible: v.visible },
        sampleCount.value,
      )
    }
  }
  requestAnimationFrame(animatePlayhead)
}
watch(playing, (now) => {
  if (now) requestAnimationFrame(animatePlayhead)
  else {
    requestPaint()
    requestPlayhead()
  }
})

onMounted(() => {
  requestPaint()
  requestPlayhead()
})
onBeforeUnmount(() => {
  stopPlayback()
  if (audioContext) {
    void audioContext.close()
    audioContext = null
  }
  if (playheadFrame !== null) cancelAnimationFrame(playheadFrame)
  if (paintFrame !== null) cancelAnimationFrame(paintFrame)
})
</script>

<template>
  <div
    v-if="segment"
    data-testid="audio-panel"
    class="flex h-full flex-col gap-2 p-4"
    :data-decoded-samples="decodedSamples"
  >
    <div class="flex items-center justify-between gap-2 text-xs">
      <span class="font-mono text-slate-400">
        {{ sampleRate.toLocaleString() }} Hz · {{ channels }} ch ·
        segment {{ segment.index }} · packets
        {{ segment.packetStart }}–{{ segment.packetStart + segment.packetCount - 1 }} ·
        {{ duration.toFixed(2) }} s
      </span>
      <span v-if="hovered" data-testid="audio-hover-info" class="font-mono text-sky-300">
        sample {{ hovered.sample.toLocaleString() }} · ch {{ hovered.channel }} ·
        {{ hovered.value.toLocaleString() }}
      </span>
      <span v-else class="text-slate-500">
        hover the waveform to inspect samples · click to jump the timeline
      </span>
    </div>

    <div class="relative min-h-0 flex-1">
      <canvas
        ref="canvasRef"
        data-testid="waveform-canvas"
        :data-view-start="view.start"
        :data-view-visible="view.visible"
        :data-render-mode="renderMode"
        :data-overlap-current="overlapPacket?.audioIndex ?? null"
        :data-overlap-previous="previousOverlapPacket?.audioIndex ?? null"
        class="absolute inset-0 h-full w-full cursor-crosshair rounded-lg border border-slate-800 bg-slate-950"
        @wheel="onWheel"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointerleave="onPointerUp(); hovered = null"
        @click="onClick"
      />
      <canvas
        ref="playheadRef"
        data-testid="audio-playhead-overlay"
        :data-playhead-sample="Math.floor(playheadSample)"
        class="pointer-events-none absolute inset-0 h-full w-full"
      />
    </div>

    <div class="flex flex-wrap items-center gap-2">
      <button
        type="button"
        data-testid="audio-play"
        class="rounded bg-sky-600 px-3 py-1 text-xs font-medium text-white hover:bg-sky-500"
        @click="playing ? pause() : play()"
      >
        {{ playing ? '⏸ Pause' : '▶ Play' }}
      </button>
      <button
        type="button"
        data-testid="wave-zoom-in"
        class="rounded bg-slate-800 px-2 py-1 text-xs text-slate-300 hover:bg-slate-700"
        @click="zoomIn()"
      >zoom +</button>
      <button
        type="button"
        data-testid="wave-zoom-out"
        class="rounded bg-slate-800 px-2 py-1 text-xs text-slate-300 hover:bg-slate-700"
        @click="zoomOut()"
      >zoom −</button>
      <button
        type="button"
        data-testid="wave-zoom-fit"
        class="rounded bg-slate-800 px-2 py-1 text-xs text-slate-300 hover:bg-slate-700"
        @click="zoomFit()"
      >fit</button>
      <button
        type="button"
        data-testid="vorbis-overlap-toggle"
        class="rounded border px-2 py-1 text-xs font-medium transition-colors"
        :class="showOverlap
          ? 'border-sky-400 bg-sky-600 text-white'
          : 'border-slate-700 text-slate-300 hover:bg-slate-800'"
        title="Outline the previous/current packets and show the exact windowed overlap decomposition"
        @click="showOverlap = !showOverlap"
      >
        overlap
      </button>
      <label class="ml-2 flex items-center gap-1 text-[10px] text-slate-500">
        <input v-model="followAudio" data-testid="follow-audio-checkbox" type="checkbox" class="accent-sky-500" />
        follow playback
      </label>
      <span class="ml-auto font-mono text-[10px] text-slate-400" data-testid="audio-playhead-time">
        playhead {{ formatTime(playheadSample) }} / {{ duration.toFixed(2) }} s
      </span>
    </div>

    <canvas
      ref="overviewRef"
      data-testid="audio-overview"
      class="h-9 w-full cursor-pointer rounded border border-slate-800 bg-slate-950"
      @pointerdown="overviewDragStart"
      @pointermove="overviewDragMove"
      @pointerup="overviewDrag = false"
    />

    <MdctOverlapInspector
      v-if="showOverlap"
      :traces="overlapTraces"
      :note="overlapNote"
      :error="overlapError"
      :empty-text="overlapEmptyText"
      testid="vorbis-overlap-inspector"
    />
  </div>
  <div v-else class="p-4 text-xs text-slate-500">
    No decodable Vorbis segment is open. Open a packet from the sidebar to decode its audio.
  </div>
</template>
