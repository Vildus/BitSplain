<script setup lang="ts">
import { stepDescription } from '@/lib/step-description'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import {
  buildPredictionOverlay,
  clampView,
  decodedPerChannel as decodedPerChannelOf,
  fitView,
  fixedTaps,
  pan,
  pixelOfSample,
  sampleAtPixel,
  samplesPerPixel,
  zoomAt,
  type PredictionOverlay,
  type WaveView,
} from '@/lib/flac/waveform-math'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

// The FLAC model in scope: a direct FLAC file, or an MKV FLAC
// track's scope presenting as one (the container revolution).
const model = computed(() => {
  const scope = fileStore.scopeModel
  if (scope?.kind === 'flac') return scope
  const m = fileStore.model
  return m?.kind === 'flac' ? m : null
})
const segment = computed(() => fileStore.activeFlacSegment)

const canvasRef = ref<HTMLCanvasElement | null>(null)
const overviewRef = ref<HTMLCanvasElement | null>(null)
const playheadRef = ref<HTMLCanvasElement | null>(null)
const hovered = ref<{ sample: number; channel: number; value: number } | null>(null)

const channels = computed(() => model.value?.container.streamInfo.channels ?? 0)
const bitDepth = computed(() => model.value?.container.streamInfo.bitDepth ?? 16)
const sampleRate = computed(() => model.value?.container.streamInfo.sampleRate ?? 44100)
const bpsBytes = computed(() => Math.ceil(bitDepth.value / 8))

/** Signed little-endian sample read from the segment PCM. */
function readSample(at: number): number {
  const pcm = segment.value?.pcm
  if (!pcm) return 0
  let value = 0
  for (let b = bpsBytes.value - 1; b >= 0; b--) {
    value = (value << 8) | pcm[at + b]!
  }
  const top = 1 << (bpsBytes.value * 8 - 1)
  return (value ^ top) - top
}

const sampleCount = computed(() =>
  segment.value ? segment.value.pcm.length / (channels.value * bpsBytes.value) : 0,
)

/**
 * Progressive decode: per-channel, how many samples exist at the current
 * timeline position. Sample steps carry the index WITHIN THEIR FRAME, so
 * this is a running counter (+1 per sample step, +count per constant step)
 * — a max over in-frame indices would pin at the first frame's block size.
 */
const decodedPerChannel = computed(() =>
  decodedPerChannelOf(timeline.steps, model.value?.steps.length ?? 0, timeline.current + 1, channels.value),
)

const duration = computed(() => (sampleRate.value ? sampleCount.value / sampleRate.value : 0))

// ---- prediction overlay for the current sample step ----

/** Per (frame, channel) table of channel-space values, for side-mode partners. */
interface ChannelValues {
  constant?: number
  samples?: Map<number, number>
}
let channelValues: Map<string, ChannelValues> | null = null
let channelValuesSegment: unknown = null

function partnerValueAt(frameIndex: number, channel: number, index: number): number | null {
  const seg = segment.value
  if (!seg) return null
  if (channelValuesSegment !== seg) {
    const map = new Map<string, ChannelValues>()
    for (const step of seg.steps) {
      if (step.type === 'flac:sample') {
        const key = `${step.frameIndex}:${step.channel}`
        const entry = map.get(key) ?? {}
        ;(entry.samples ??= new Map()).set(step.index, step.value)
        map.set(key, entry)
      } else if (step.type === 'flac:constant') {
        map.set(`${step.frameIndex}:${step.channel}`, { constant: step.value })
      }
    }
    channelValues = map
    channelValuesSegment = seg
  }
  const values = channelValues!.get(`${frameIndex}:${channel}`)
  if (!values) return null
  return values.samples?.get(index) ?? values.constant ?? null
}

const overlay = computed<PredictionOverlay | null>(() => {
  const step = timeline.currentStep
  if (!step || step.type !== 'flac:sample' || step.kind !== 'residual') return null
  const seg = segment.value
  const frame = seg?.frames.find((f) => f.index === step.frameIndex)
  if (!seg || !frame) return null
  const sub = frame.subframes[step.channel]
  if (!sub) return null
  const taps = sub.type === 'lpc' && sub.coefficients ? sub.coefficients : fixedTaps(sub.order)
  const frameOffset = frame.outputStart / (channels.value * bpsBytes.value)
  const partner = partnerValueAt(step.frameIndex, step.channel === 0 ? 1 : 0, step.index)
  return buildPredictionOverlay(step, frameOffset, sub.order, taps, partner, frame.channelAssignment)
})

const overlayReadout = computed(() => {
  const o = overlay.value
  if (!o) return null
  return {
    channel: o.channel,
    predicted: o.predictedOutput,
    actual: o.actualOutput,
    residual: o.actualOutput - o.predictedOutput,
  }
})

// ---- view state: zoom + pan ----
const view = ref<WaveView>({ start: 0, visible: 1 })
const viewInitialized = ref(false)

watch(
  sampleCount,
  (count) => {
    // Fit on (re)load of a segment; keep the current window when only the
    // decoded count changes.
    if (!viewInitialized.value || count === 0) {
      view.value = fitView(count)
      viewInitialized.value = count > 0
    }
  },
  { immediate: true },
)

function onWheel(event: WheelEvent): void {
  event.preventDefault()
  const canvas = canvasRef.value
  if (!canvas) return
  const rect = canvas.getBoundingClientRect()
  const fraction = (event.clientX - rect.left) / rect.width
  view.value = zoomAt(view.value, fraction, event.deltaY < 0 ? 1 : -1, sampleCount.value)
}

let dragStart: { x: number; sample: number } | null = null
let didDrag = false

function onPointerDown(event: PointerEvent): void {
  if (event.button !== 0) return
  dragStart = { x: event.clientX, sample: sampleAtPixel(view.value, event.offsetX, event.currentTarget ? (event.currentTarget as HTMLElement).clientWidth : 1) }
  didDrag = false
  ;(event.target as HTMLElement).setPointerCapture?.(event.pointerId)
}

function onPointerMove(event: PointerEvent): void {
  if (dragStart) {
    const canvas = canvasRef.value
    if (!canvas) return
    const deltaPixels = event.clientX - dragStart.x
    const deltaSamples = -(deltaPixels / canvas.clientWidth) * view.value.visible
    if (Math.abs(deltaSamples) > 0) didDrag = true
    view.value = pan(view.value, deltaSamples, sampleCount.value)
    return
  }
  // Hover tracking.
  const rect = canvasRef.value?.getBoundingClientRect()
  if (!rect) return
  const ch = channels.value
  if (ch === 0) return
  const x = event.clientX - rect.left
  const y = event.clientY - rect.top
  const channel = Math.min(ch - 1, Math.max(0, Math.floor((y * ch) / rect.height)))
  const sample = Math.floor(sampleAtPixel(view.value, x, rect.width))
  if (sample < 0 || sample >= sampleCount.value) {
    hovered.value = null
    return
  }
  hovered.value = {
    sample,
    channel,
    value: readSample((sample * ch + channel) * bpsBytes.value),
  }
}

/** True when the hovered sample is ahead of the current decode position. */
const hoveredIsFuture = computed(() => {
  const h = hovered.value
  if (!h) return false
  return (decodedPerChannel.value[h.channel] ?? 0) <= h.sample
})

function onPointerUp(): void {
  dragStart = null
}

function onClick(): void {
  if (didDrag) return // a pan gesture — not a sample jump
  const h = hovered.value
  if (!h) return
  const meta = fileStore.outputMeta
  if (!meta) return
  const byte = h.sample * channels.value * bpsBytes.value + h.channel * bpsBytes.value
  const stepIndex = meta.byteStepIndex[byte]
  if (stepIndex !== undefined) {
    timeline.pause()
    timeline.goTo(stepIndex)
  }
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

// ---- painting ----
let paintFrame: number | null = null

function paint(): void {
  paintFrame = null
  const canvas = canvasRef.value
  const seg = segment.value
  if (!canvas || !seg) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return // jsdom — E2E does the real checks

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
  const decoded = decodedPerChannel.value
  const spp = samplesPerPixel(v, cssW)

  const laneTop = (c: number) => (c * cssH) / ch
  const laneHeight = cssH / ch
  const half = laneHeight / 2
  const mid = (c: number) => laneTop(c) + half
  const scale = half / 2 ** (bitDepth.value - 1)

  for (let c = 0; c < ch; c++) {
    ctx.fillStyle = '#0b1220'
    ctx.fillRect(0, laneTop(c), cssW, laneHeight)
    ctx.strokeStyle = '#1e293b'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(0, mid(c))
    ctx.lineTo(cssW, mid(c))
    ctx.stroke()

    const done = decoded[c] ?? 0
    if (done === 0) continue

    if (spp < 0.5) {
      drawSampleView(ctx, c, v, cssW, mid, scale, done)
    } else if (spp <= 8) {
      drawPolyline(ctx, c, v, cssW, mid, scale, done)
    } else {
      drawEnvelope(ctx, c, v, cssW, mid, scale, done, half)
    }

    // Undecoded remainder: dim hatch from the decoded position.
    if (done < total) {
      const x = pixelOfSample(v, Math.min(done, v.start + v.visible), cssW)
      ctx.fillStyle = 'rgba(148, 163, 184, 0.08)'
      ctx.fillRect(x, laneTop(c), cssW - x, laneHeight)
    }
  }

  drawPredictionOverlay(ctx, v, cssW, mid, scale, laneTop, laneHeight)
  paintOverview()
  drawPlayhead()
}

/**
 * The prediction story of the current sample step, in the lane's output
 * space: violet history trail (tap-weighted), a hollow marker at the
 * predicted value, and an amber segment between predicted and actual —
 * the prediction error, literally visible as a gap.
 */
function drawPredictionOverlay(
  ctx: CanvasRenderingContext2D,
  v: WaveView,
  cssW: number,
  mid: (c: number) => number,
  scale: number,
  laneTop: (c: number) => number,
  laneHeight: number,
): void {
  const o = overlay.value
  if (!o) return
  const c = o.channel
  const x = pixelOfSample(v, o.interchannel, cssW)

  // History trail: violet bands at the predictor's input positions.
  for (const item of o.history) {
    const hx = pixelOfSample(v, item.interchannel, cssW)
    if (hx < -2 || hx > cssW + 2) continue
    ctx.fillStyle = `rgba(139, 92, 246, ${0.12 + 0.25 * item.weight})`
    const width = Math.max(2, cssW / v.visible)
    ctx.fillRect(hx - width / 2, laneTop(c), width, laneHeight)
    // A tick at the history sample's own value.
    const value = readSample((item.interchannel * channels.value + c) * bpsBytes.value)
    const y = mid(c) - value * scale
    ctx.fillStyle = `rgba(139, 92, 246, ${0.45 + 0.5 * item.weight})`
    ctx.fillRect(hx - 1.5, y - 1.5, 3, 3)
  }

  // The predicted value: hollow marker + dashed stem.
  const yPred = mid(c) - o.predictedOutput * scale
  const yActual = mid(c) - o.actualOutput * scale
  ctx.strokeStyle = '#a78bfa'
  ctx.lineWidth = 1
  ctx.setLineDash([3, 3])
  ctx.beginPath()
  ctx.moveTo(x, mid(c))
  ctx.lineTo(x, yPred)
  ctx.stroke()
  ctx.setLineDash([])
  ctx.strokeRect(x - 3, yPred - 3, 6, 6)

  // The residual: an amber segment from predicted to actual. Real residuals
  // are often sub-pixel, so the connector keeps a small minimum visible
  // length (sign-preserving) — the marker positions themselves stay exact.
  const residual = o.actualOutput - o.predictedOutput
  let yFrom = yPred
  let yTo = yActual
  if (residual !== 0 && Math.abs(yTo - yFrom) < 4) {
    const direction = yTo > yFrom || (yTo === yFrom && residual > 0) ? 1 : -1
    yTo = yFrom + 4 * direction
  }
  ctx.strokeStyle = '#f59e0b'
  ctx.lineWidth = 2
  ctx.beginPath()
  ctx.moveTo(x, yFrom)
  ctx.lineTo(x, yTo)
  ctx.stroke()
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
  const ch = channels.value
  ctx.fillStyle = '#38bdf8'
  const columns = Math.ceil(cssW)
  for (let x = 0; x < columns; x++) {
    const from = Math.floor(sampleAtPixel(v, x, cssW))
    const to = Math.max(from + 1, Math.floor(sampleAtPixel(v, x + 1, cssW)))
    let min = Infinity
    let max = -Infinity
    for (let i = from; i < to && i < done; i++) {
      const value = readSample((i * ch + c) * bpsBytes.value)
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
  const ch = channels.value
  ctx.strokeStyle = '#38bdf8'
  ctx.lineWidth = 1.25
  ctx.lineJoin = 'round'
  ctx.beginPath()
  let started = false
  const first = Math.max(0, Math.floor(v.start))
  const last = Math.min(done, Math.ceil(v.start + v.visible))
  for (let i = first; i < last; i++) {
    const x = pixelOfSample(v, i, cssW)
    const y = mid(c) - readSample((i * ch + c) * bpsBytes.value) * scale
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
  const ch = channels.value
  const first = Math.max(0, Math.floor(v.start))
  const last = Math.min(done, Math.ceil(v.start + v.visible))
  ctx.strokeStyle = 'rgba(56, 189, 248, 0.55)'
  ctx.lineWidth = 1
  ctx.beginPath()
  for (let i = first; i < last; i++) {
    const x = pixelOfSample(v, i, cssW)
    const y = mid(c) - readSample((i * ch + c) * bpsBytes.value) * scale
    ctx.moveTo(x, mid(c))
    ctx.lineTo(x, y)
  }
  ctx.stroke()
  ctx.fillStyle = '#38bdf8'
  const dot = 3
  for (let i = first; i < last; i++) {
    const x = pixelOfSample(v, i, cssW)
    const y = mid(c) - readSample((i * ch + c) * bpsBytes.value) * scale
    // Integer coordinates keep the dots crisp (no antialiasing).
    ctx.fillRect(Math.round(x) - 1, Math.round(y) - 1, dot, dot)
  }
}

/** The overview strip: the whole segment's envelope + the viewport rect. */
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

  const ch = channels.value
  const total = sampleCount.value
  const decoded = decodedPerChannel.value
  const half = cssH / 2
  const scale = half / 2 ** (bitDepth.value - 1)

  // Whole-segment envelope (only the first channel — it is an overview).
  ctx.fillStyle = '#1e3a5f'
  const columns = Math.ceil(cssW)
  for (let x = 0; x < columns; x++) {
    const from = Math.floor((x * total) / cssW)
    const to = Math.max(from + 1, Math.floor(((x + 1) * total) / cssW))
    let min = Infinity
    let max = -Infinity
    for (let i = from; i < to && i < (decoded[0] ?? 0); i++) {
      const value = readSample((i * ch + 0) * bpsBytes.value)
      if (value < min) min = value
      if (value > max) max = value
    }
    if (min === Infinity) continue
    const yMin = half - max * scale
    const height = Math.max(1, max * scale - min * scale)
    ctx.fillRect(x, yMin, 1, height)
  }

  // Viewport rectangle.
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
  if (!canvas) return
  const rect = canvas.getBoundingClientRect()
  const sample = ((event.clientX - rect.left) / rect.width) * sampleCount.value
  view.value = clampView(
    { start: sample - view.value.visible / 2, visible: view.value.visible },
    sampleCount.value,
  )
}

function overviewDragStart(event: PointerEvent): void {
  overviewDrag = true
  overviewClick(event)
}

function overviewDragMove(event: PointerEvent): void {
  if (overviewDrag) overviewClick(event)
}

function requestPaint(): void {
  if (paintFrame !== null) return
  paintFrame = requestAnimationFrame(paint)
}

watch(
  [() => timeline.current, segment, decodedPerChannel, view],
  () => {
    requestPaint()
    requestPlayhead()
  },
)

/** The interchannel decode position of the current step, for autopan. */
const decodePosition = computed<number | null>(() => {
  const step = timeline.currentStep
  if (!step || !segment.value) return null
  if (step.type === 'flac:sample') {
    const frame = segment.value.frames.find((f) => f.index === step.frameIndex)
    if (!frame) return null
    return frame.outputStart / (channels.value * bpsBytes.value) + step.index
  }
  if (step.type === 'flac:constant') {
    const frame = segment.value.frames.find((f) => f.index === step.frameIndex)
    if (!frame) return null
    return frame.outputStart / (channels.value * bpsBytes.value) + step.count
  }
  return null
})

/**
 * Autopan while playing, zoomed in: keep the decode position (timeline
 * playback) or the playhead (Web Audio playback) near the leading edge.
 * A paused view is never moved — only playback drives this.
 */
// The view follows the decode position whenever it moves — during
// playback AND on manual timeline shifts (step buttons, scrubbing, sample
// clicks). A manual waveform pan never fights this: panning does not move
// the timeline, and the follow only acts when the position left the view.
// The view follows the decode position whenever it moves — during playback
// AND on manual timeline shifts (step buttons, scrubbing, sample clicks) —
// and once more when playback starts, so pressing play recenters even from
// the segment's last steps. A manual waveform pan never fights this: panning
// does not move the timeline, and the follow only acts when the position
// left the view.
watch(
  () => [timeline.playing, decodePosition.value] as const,
  ([, position]) => {
    if (position === null) return
    followPosition(position)
  },
)

function followPosition(position: number): void {
  const total = sampleCount.value
  if (view.value.visible >= total) return // fit — nothing to follow
  const v = clampView(view.value, total)
  const margin = v.visible * 0.1
  if (position >= v.start + v.visible - margin || position < v.start + margin) {
    view.value = clampView(
      { start: position - v.visible * 0.25, visible: v.visible },
      total,
    )
  }
}

// ---- playback (Web Audio) ----
/** Whether Web Audio playback scrolls the zoomed view to the playhead. */
const followAudio = ref(true)

let audioContext: AudioContext | null = null
let source: AudioBufferSourceNode | null = null
let playStartedAt = 0
let playOffset = 0
const playing = ref(false)
const playheadSample = ref(0)

function pcmToAudioBuffer(context: AudioContext): AudioBuffer | null {
  const seg = segment.value
  if (!seg || channels.value === 0) return null
  const count = sampleCount.value
  const buffer = context.createBuffer(channels.value, Math.max(1, count), sampleRate.value || 44100)
  const full = 2 ** (bitDepth.value - 1)
  for (let c = 0; c < channels.value; c++) {
    const data = buffer.getChannelData(c)
    for (let i = 0; i < count; i++) {
      data[i] = readSample((i * channels.value + c) * bpsBytes.value) / full
    }
  }
  return buffer
}

function play(): void {
  const seg = segment.value
  if (!seg) return
  stop()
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
  playOffset = currentPlayheadSample()
  stop()
  playing.value = false
}

function stop(): void {
  if (source) {
    source.onended = null
    source.stop()
    source.disconnect()
    source = null
  }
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
  if (playing.value) {
    playheadSample.value = currentPlayheadSample()
    // Follow the playhead when zoomed in (if enabled).
    if (followAudio.value) followPosition(playheadSample.value)
  }
  const v = clampView(view.value, sampleCount.value)
  const x = pixelOfSample(v, playheadSample.value, cssW)
  if (x >= 0 && x <= cssW) {
    ctx.strokeStyle = '#fbbf24'
    ctx.lineWidth = 1.5
    ctx.beginPath()
    ctx.moveTo(x, 0)
    ctx.lineTo(x, cssH)
    ctx.stroke()
  }
  if (playing.value) requestPlayhead()
}

watch(playing, (isPlaying) => {
  if (isPlaying) requestPlayhead()
})

// Paint on mount (the tab switch) — the canvas is blank until something
// changes otherwise — and on container resizes.
let resizeObserver: ResizeObserver | null = null

onMounted(() => {
  requestPaint()
  if (canvasRef.value && 'ResizeObserver' in window) {
    resizeObserver = new ResizeObserver(() => requestPaint())
    resizeObserver.observe(canvasRef.value)
  }
})

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  stop()
  if (paintFrame !== null) cancelAnimationFrame(paintFrame)
  if (playheadFrame !== null) cancelAnimationFrame(playheadFrame)
  void audioContext?.close()
})

const timeLabel = (samples: number): string => {
  const seconds = samples / (sampleRate.value || 44100)
  return `${seconds.toFixed(3)} s`
}

const zoomLabel = computed(() => {
  const v = clampView(view.value, sampleCount.value)
  const ms = ((v.visible / (sampleRate.value || 44100)) * 1000).toFixed(0)
  return `${v.visible.toLocaleString()} samples ≈ ${ms} ms`
})

const hoverStepText = computed(() => {
  const h = hovered.value
  if (!h) return null
  const meta = fileStore.outputMeta
  if (!meta) return null
  const byte = h.sample * channels.value * bpsBytes.value + h.channel * bpsBytes.value
  const index = meta.byteStepIndex[byte]
  if (index === undefined) return null
  const step = timeline.steps[index]
  return step ? stepDescription(step) : null
})
</script>

<template>
  <div data-testid="audio-panel" class="flex h-full flex-col gap-2 p-4">
    <header class="flex flex-wrap items-baseline gap-x-6 gap-y-1">
      <h3 class="text-sm font-bold text-slate-200">
        Audio
        <span class="ml-2 text-[11px] font-normal text-slate-500">
          painted progressively as the timeline walks the sample steps
        </span>
      </h3>
      <span class="font-mono text-[11px] text-slate-400">
        {{ sampleRate.toLocaleString() }} Hz · {{ channels }} channel{{ channels === 1 ? '' : 's' }} ·
        {{ bitDepth }}-bit · segment {{ (segment?.index ?? 0) + 1 }}:
        {{ sampleCount.toLocaleString() }} samples ({{ duration.toFixed(2) }} s)
      </span>
    </header>

    <div class="relative min-h-0 flex-1">
      <canvas
        ref="canvasRef"
        data-testid="waveform-canvas"
        class="absolute inset-0 h-full w-full cursor-crosshair rounded-xl border border-slate-800"
        :data-view-start="view.start.toFixed(0)"
        :data-view-visible="view.visible.toFixed(0)"
        @wheel="onWheel"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointerleave="onPointerUp"
        @click="onClick"
      />
      <canvas
        ref="playheadRef"
        class="pointer-events-none absolute inset-0 h-full w-full"
        data-testid="playhead-canvas"
      />
    </div>

    <!-- Overview strip (segment minimap with the viewport rect). -->
    <div class="flex shrink-0 items-center gap-2">
      <span class="text-[9px] uppercase tracking-wider text-slate-600">overview</span>
      <canvas
        ref="overviewRef"
        data-testid="waveform-overview"
        class="h-9 min-w-0 flex-1 cursor-pointer rounded-lg border border-slate-800"
        @pointerdown="overviewDragStart"
        @pointermove="overviewDragMove"
        @pointerup="overviewDrag = false"
        @pointerleave="overviewDrag = false"
      />
    </div>

    <div class="flex shrink-0 flex-wrap items-center gap-2">
      <button
        type="button"
        class="rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-500"
        data-testid="play-button"
        @click="playing ? pause() : play()"
      >
        {{ playing ? '⏸ pause' : '▶ play segment' }}
      </button>
      <label
        class="flex cursor-pointer select-none items-center gap-1 text-[11px] text-slate-500"
        title="Scroll the zoomed view to the playhead during audio playback"
      >
        <input
          type="checkbox"
          class="accent-sky-500"
          data-testid="follow-audio-checkbox"
          :checked="followAudio"
          @change="followAudio = ($event.target as HTMLInputElement).checked"
        />
        follow
      </label>
      <div class="flex items-center gap-1 text-[11px] text-slate-500">
        <button
          type="button"
          class="rounded bg-slate-800 px-1.5 py-0.5 hover:bg-slate-700"
          data-testid="wave-zoom-out"
          title="Zoom out"
          @click="zoomOut"
        >
          −
        </button>
        <span class="w-36 text-center tabular-nums text-slate-400" data-testid="wave-zoom-label">{{ zoomLabel }}</span>
        <button
          type="button"
          class="rounded bg-slate-800 px-1.5 py-0.5 hover:bg-slate-700"
          title="Zoom in"
          data-testid="wave-zoom-in"
          @click="zoomIn"
        >
          +
        </button>
        <button
          type="button"
          class="rounded bg-slate-800 px-1.5 py-0.5 hover:bg-slate-700"
          data-testid="wave-zoom-fit"
          title="Fit the whole segment"
          @click="zoomFit"
        >
          fit
        </button>
      </div>
      <span class="font-mono text-[11px] text-slate-400">
        playhead {{ timeLabel(playheadSample) }} / {{ duration.toFixed(2) }} s
      </span>
      <span
        v-if="hovered"
        class="rounded-lg border border-slate-800 bg-slate-900/70 px-3 py-1 font-mono text-[11px] text-sky-300"
        data-testid="audio-hover-info"
      >
        sample {{ hovered.sample.toLocaleString() }} · channel {{ hovered.channel }} · value
        {{ hovered.value }}
        <span v-if="hoveredIsFuture" class="text-slate-500">
          (ahead of the decode position — click to jump to its step)
        </span>
      </span>
      <span v-else class="text-[11px] text-slate-600">
        hover for exact values · click a sample to jump · scroll = zoom · drag = pan
      </span>
    </div>

    <p
      v-if="hoverStepText"
      class="shrink-0 rounded-lg border border-slate-800 bg-slate-900/60 p-2 font-mono text-[11px] leading-relaxed text-slate-300"
      data-testid="audio-hover-step"
    >
      {{ hoverStepText }}
    </p>

    <p
      v-if="overlayReadout"
      class="shrink-0 rounded-lg border border-violet-900/50 bg-violet-950/20 px-3 py-1.5 font-mono text-[11px] text-violet-300"
      data-testid="prediction-readout"
    >
      prediction on channel {{ overlayReadout.channel }}: predicted
      <span class="text-violet-200">{{ overlayReadout.predicted }}</span> → actual
      <span class="text-sky-300">{{ overlayReadout.actual }}</span> (residual
      <span class="text-amber-400">{{ overlayReadout.residual >= 0 ? '+' : '' }}{{ overlayReadout.residual }}</span>)
      — violet marks show where the prediction was calculated from
    </p>
  </div>
</template>
