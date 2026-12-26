<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import {
  clampView,
  fitView,
  pan,
  pixelOfSample,
  sampleAtPixel,
  samplesPerPixel,
  zoomAt,
  type WaveView,
} from '@/lib/flac/waveform-math'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { decodeMp3FrameOverlaps } from '@/lib/mp3/mp3-model'
import type { Mp3OverlapTrace } from '@/lib/mp3/decode-mp3-segment'
import type { OverlapLaneTrace } from '@/lib/audio/overlap-view'
import MdctOverlapInspector from './MdctOverlapInspector.vue'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => {
  const scope = fileStore.scopeModel
  if (scope?.kind === 'mp3') return scope
  const m = fileStore.model
  return m?.kind === 'mp3' ? m : null
})
const segment = computed(() => fileStore.activeMp3Segment)

const canvasRef = ref<HTMLCanvasElement | null>(null)
const overviewRef = ref<HTMLCanvasElement | null>(null)
const playheadRef = ref<HTMLCanvasElement | null>(null)
const hovered = ref<{ sample: number; channel: number; value: number } | null>(null)

// ---- MDCT overlap inspector ----
const showOverlap = ref(false)
const overlapDomain = ref<'pcm' | 'imdct'>('pcm')
const subband = ref<number | 'auto'>('auto')
const overlapError = ref('')
const overlapCache = new Map<number, Mp3OverlapTrace[]>()
watch(segment, () => {
  overlapCache.clear()
  overlapError.value = ''
})

/** The frame the timeline is currently inside. Frame step ranges cover
 *  the whole decode, so the inspector follows the frame being decoded. */
const openFrameIndex = computed<number | null>(() => {
  const seg = segment.value
  if (!seg) return null
  const inFrame = seg.frames.find(
    (frame) => timeline.current >= frame.stepStart && timeline.current < frame.stepEnd,
  )
  if (inFrame) return inFrame.index
  let stepIndex = Math.min(timeline.current, timeline.steps.length - 1)
  while (stepIndex >= 0) {
    const step = timeline.steps[stepIndex]
    if (step?.type === 'mp3:synthesis') return step.frameIndex
    if (step?.type === 'mp3:segment') break
    stepIndex--
  }
  return null
})

const previousFrameIndex = computed<number | null>(() => {
  const seg = segment.value
  const frameIndex = openFrameIndex.value
  if (!seg || frameIndex === null) return null
  return seg.frames.some((frame) => frame.index === frameIndex - 1) ? frameIndex - 1 : null
})

const BLOCK_TYPE_NAMES = ['normal', 'start', 'short', 'stop']

/** The first subband with real energy — auto must not land on a flat
 *  all-zero subband. */
function firstActiveSubband(trace: Mp3OverlapTrace): number {
  let maxAbs = 0
  for (let i = 0; i < trace.mixed.length; i++) {
    maxAbs = Math.max(maxAbs, Math.abs(trace.mixed[i]!))
  }
  const threshold = Math.max(1e-12, maxAbs * 1e-4)
  for (let b = 0; b < trace.subbandCount; b++) {
    for (let i = b * trace.subbandSize; i < (b + 1) * trace.subbandSize; i++) {
      if (Math.abs(trace.mixed[i]!) > threshold) return b
    }
  }
  return 0
}

/** The non-silent spans of one subband: where the previous tail exists,
 *  and where both contributions are genuinely present. */
function subbandRegions(
  previous: Float64Array,
  current: Float64Array,
): Pick<OverlapLaneTrace, 'leftContextStart' | 'leftContextEnd' | 'overlapStart' | 'overlapEnd'> {
  let maxAbs = 0
  for (let i = 0; i < previous.length; i++) {
    maxAbs = Math.max(maxAbs, Math.abs(previous[i]!), Math.abs(current[i]!))
  }
  const epsilon = Math.max(1e-12, maxAbs * 1e-6)
  let leftStart = -1
  let leftEnd = 0
  let overlapStart = -1
  let overlapEnd = 0
  for (let i = 0; i < previous.length; i++) {
    const hasPrevious = Math.abs(previous[i]!) > epsilon
    const hasCurrent = Math.abs(current[i]!) > epsilon
    if (hasPrevious) {
      if (leftStart < 0) leftStart = i
      leftEnd = i + 1
    }
    if (hasPrevious && hasCurrent) {
      if (overlapStart < 0) overlapStart = i
      overlapEnd = i + 1
    }
  }
  return {
    leftContextStart: Math.max(0, leftStart),
    leftContextEnd: leftEnd,
    overlapStart: Math.max(0, overlapStart),
    overlapEnd,
  }
}

const overlapTitle = computed(() =>
  overlapDomain.value === 'pcm'
    ? 'PCM overlap — previous tail (A) + current head (B) → mixed (A+B)'
    : 'IMDCT overlap — one subband, previous tail (A) + current head (B) → mixed (A+B)',
)

const overlapTraces = computed<OverlapLaneTrace[]>(() => {
  const m = model.value
  const seg = segment.value
  const frameIndex = openFrameIndex.value
  const bytes = fileStore.bytes
  if (!m || !seg || frameIndex === null || !bytes) return []
  let traces = overlapCache.get(frameIndex)
  if (!traces) {
    try {
      traces = decodeMp3FrameOverlaps(bytes, m, frameIndex, fileStore.mp3SegmentSize)
      overlapError.value = ''
      overlapCache.set(frameIndex, traces)
    } catch (error) {
      overlapError.value = error instanceof Error ? error.message : String(error)
      return []
    }
  }
  if (overlapDomain.value === 'pcm') {
    return traces.map((trace) => ({
      label: `G${trace.granule} · ch ${trace.channel} · PCM`,
      previous: trace.pcm.previous,
      current: trace.pcm.current,
      mixed: trace.pcm.mixed,
      sampleRate: seg.sampleRateHz,
      note: 'Both paths run through the same polyphase QMF history; A is the exact difference the saved IMDCT tail makes to the output. The mixed lane is the integer PCM the waveform paints.',
    }))
  }
  return traces.map((trace) => {
    const b = subband.value === 'auto'
      ? firstActiveSubband(trace)
      : Math.max(0, Math.min(trace.subbandCount - 1, subband.value))
    const previous = trace.previous.slice(b * trace.subbandSize, (b + 1) * trace.subbandSize)
    const current = trace.current.slice(b * trace.subbandSize, (b + 1) * trace.subbandSize)
    const mixed = trace.mixed.slice(b * trace.subbandSize, (b + 1) * trace.subbandSize)
    return {
      label: `G${trace.granule} · ch ${trace.channel} · ${
        BLOCK_TYPE_NAMES[trace.blockType] ?? `type ${trace.blockType}`
      } · subband ${b}`,
      previous,
      current,
      mixed,
      sampleRate: seg.sampleRateHz,
      ...subbandRegions(previous, current),
      note: `One subband's 18 IMDCT outputs (short blocks pack three 6-sample IMDCTs). The DCT-II/QMF stage follows, so this is not the PCM waveform.`,
    }
  })
})

const overlapNote = computed(() => {
  const seg = segment.value
  const frameIndex = openFrameIndex.value
  if (!seg || frameIndex === null || frameIndex !== seg.frameStart || seg.index === 0) return ''
  return 'Segment seek reconstructs the reservoir and filter state silently — this frame keeps its exact IMDCT and QMF history.'
})

const channels = computed(() => segment.value?.channels ?? 2)
const sampleRate = computed(() => segment.value?.sampleRateHz ?? 44100)

/** Signed 16-bit sample read from the segment's replayed PCM bytes. */
function readSample(at: number): number {
  const pcm = segment.value?.pcm
  if (!pcm) return 0
  const lo = pcm[2 * at]!
  const hi = pcm[2 * at + 1]!
  // Sign-extend: `(hi << 8) | lo` alone turns -1 (0xFFFF) into 65535,
  // which clipped every negative sample to full positive height.
  return (((hi << 8) | lo) << 16) >> 16
}

/** Interleaved sample count (per channel). */
const sampleCount = computed(() =>
  segment.value ? segment.value.pcm.byteLength / (2 * channels.value) : 0,
)

const duration = computed(() => (sampleRate.value ? sampleCount.value / sampleRate.value : 0))

/** Sample-per-channel decoded so far, from the synthesis steps. */
const decodedPerChannel = computed(() => {
  const seg = segment.value
  if (!seg) return 0
  const current = timeline.current
  // The current step's own outputStart, or the last synthesis step at
  // or before it (the position where playback has arrived).
  let stepIndex = Math.min(current, timeline.steps.length - 1)
  while (stepIndex >= 0) {
    const step = timeline.steps[stepIndex]
    if (step?.type === 'mp3:synthesis') {
      return (step.outputStart + step.pcm.byteLength) / (2 * channels.value)
    }
    if (step?.type === 'mp3:segment') break
    stepIndex--
  }
  return 0
})

// ---- view state: zoom + pan ----
const view = ref<WaveView>({ start: 0, visible: 1 })
const viewInitialized = ref(false)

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
  dragStart = { x: event.clientX, sample: sampleAtPixel(view.value, event.offsetX, (event.currentTarget as HTMLElement).clientWidth || 1) }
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
  hovered.value = { sample, channel, value: readSample(sample * ch + channel) }
}

function onPointerUp(): void {
  dragStart = null
}

function onClick(): void {
  if (didDrag) return
  const h = hovered.value
  if (!h) return
  const meta = fileStore.outputMeta
  if (!meta) return
  const byte = (h.sample * channels.value + h.channel) * 2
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

/** Outline the previous and current frames — the overlap relationship
 *  is shown by the inspector, not by tinting whole granules. */
function drawFrameOutlines(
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
  const outline = (frameIndex: number | null, color: string, label: string) => {
    if (frameIndex === null) return
    const frame = seg.frames.find((f) => f.index === frameIndex)
    if (!frame) return
    const from = frame.outputStart / (2 * ch)
    const to = frame.outputEnd / (2 * ch)
    if (to <= from) return
    const x0 = pixelOfSample(v, from, cssW)
    const x1 = pixelOfSample(v, to, cssW)
    if (x1 < 0 || x0 > cssW) return
    ctx.strokeStyle = color
    ctx.fillStyle = color
    ctx.lineWidth = 1.5
    ctx.setLineDash([])
    ctx.strokeRect(x0 + 0.5, laneTop(0) + 0.5, Math.max(2, x1 - x0) - 1, laneHeight * ch - 1)
    ctx.font = '9px ui-monospace, monospace'
    ctx.fillText(label, x0 + 4, laneTop(0) + 11)
  }
  outline(previousFrameIndex.value, 'rgba(245, 158, 11, 0.9)', 'previous')
  outline(openFrameIndex.value, 'rgba(56, 189, 248, 0.95)', 'current')
}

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
  const done = decodedPerChannel.value
  const spp = samplesPerPixel(v, cssW)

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

  // The gapless region: an overlay bracket on channel 0 marking the
  // encoder delay (head) and padding (tail) the player trims.
  const gapless = model.value?.gapless
  if (gapless) {
    const segStartSample = seg.frameStart * seg.frames[0]!.header.frameSamples
    const from = gapless.startSkip - segStartSample
    const to = gapless.endKeep - segStartSample
    if (to > 0 && from < total) {
      const x0 = pixelOfSample(v, Math.max(0, from), cssW)
      const x1 = pixelOfSample(v, Math.min(total, to), cssW)
      ctx.strokeStyle = 'rgba(52, 211, 153, 0.7)'
      ctx.lineWidth = 1
      ctx.setLineDash([4, 3])
      ctx.beginPath()
      if (x0 > 0) {
        ctx.moveTo(x0, laneTop(0) + 1)
        ctx.lineTo(x0, laneTop(0) + laneHeight - 1)
      }
      if (x1 < cssW) {
        ctx.moveTo(x1, laneTop(0) + 1)
        ctx.lineTo(x1, laneTop(0) + laneHeight - 1)
      }
      ctx.stroke()
      ctx.setLineDash([])
    }
  }

  drawFrameOutlines(ctx, v, cssW, laneTop, laneHeight)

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
  const ch = channels.value
  ctx.fillStyle = '#38bdf8'
  const columns = Math.ceil(cssW)
  for (let x = 0; x < columns; x++) {
    const from = Math.floor(sampleAtPixel(v, x, cssW))
    const to = Math.max(from + 1, Math.floor(sampleAtPixel(v, x + 1, cssW)))
    let min = Infinity
    let max = -Infinity
    for (let i = from; i < to && i < done; i++) {
      const value = readSample(i * ch + c)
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
    const y = mid(c) - readSample(i * ch + c) * scale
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
    const y = mid(c) - readSample(i * ch + c) * scale
    ctx.moveTo(x, mid(c))
    ctx.lineTo(x, y)
  }
  ctx.stroke()
  ctx.fillStyle = '#38bdf8'
  const dot = 3
  for (let i = first; i < last; i++) {
    const x = pixelOfSample(v, i, cssW)
    const y = mid(c) - readSample(i * ch + c) * scale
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
  const done = decodedPerChannel.value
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
      const value = readSample(i * ch)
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
  if (!canvas) return
  const rect = canvas.getBoundingClientRect()
  const sample = ((event.clientX - rect.left) / rect.width) * sampleCount.value
  view.value = clampView({ start: sample - view.value.visible / 2, visible: view.value.visible }, sampleCount.value)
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

watch(
  [() => timeline.current, segment, decodedPerChannel, view, showOverlap],
  () => {
    requestPaint()
    requestPlayhead()
  },
)

/** The decode position of the current step, in samples (for autopan). */
const decodePosition = computed<number | null>(() => {
  const step = timeline.currentStep
  if (!step || step.type !== 'mp3:synthesis') return null
  return step.outputStart / (2 * channels.value)
})

watch(
  () => [timeline.playing, decodePosition.value] as const,
  ([, position]) => {
    if (position === null) return
    followPosition(position)
  },
)

function followPosition(position: number): void {
  const total = sampleCount.value
  if (view.value.visible >= total) return
  const v = clampView(view.value, total)
  const margin = v.visible * 0.1
  if (position >= v.start + v.visible - margin || position < v.start + margin) {
    view.value = clampView({ start: position - v.visible * 0.25, visible: v.visible }, total)
  }
}

// ---- playback (Web Audio) ----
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
  const pcmView = new Int16Array(seg.pcm.buffer, seg.pcm.byteOffset, seg.pcm.byteLength / 2)
  for (let c = 0; c < channels.value; c++) {
    const data = buffer.getChannelData(c)
    for (let i = 0; i < count; i++) {
      data[i] = pcmView[i * channels.value + c]! / 32768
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
  const cssH = canvas.clientHeight || 8
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr)
    canvas.height = Math.round(cssH * dpr)
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssW, cssH)
  const total = sampleCount.value
  if (total === 0) return
  const at = playing.value ? currentPlayheadSample() : playheadSample.value
  const x = pixelOfSample({ start: 0, visible: total }, at, cssW)
  ctx.fillStyle = '#fbbf24'
  ctx.fillRect(x - 1, 0, 2, cssH)
  // The timeline's decode position: a dimmer marker.
  const decoded = decodedPerChannel.value
  if (decoded > 0 && decoded < total) {
    const xd = pixelOfSample({ start: 0, visible: total }, Math.min(decoded, total - 1), cssW)
    ctx.fillStyle = 'rgba(56, 189, 248, 0.6)'
    ctx.fillRect(xd - 1, 0, 1.5, cssH)
  }
}

function animatePlayhead(): void {
  if (playing.value) {
    playheadSample.value = currentPlayheadSample()
    drawPlayhead()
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
}

const followAudio = ref(true)

onMounted(() => {
  requestPaint()
  requestPlayhead()
})
onBeforeUnmount(() => {
  stop()
  if (playheadFrame !== null) cancelAnimationFrame(playheadFrame)
  if (paintFrame !== null) cancelAnimationFrame(paintFrame)
})

watch(playing, (now) => {
  if (now) requestAnimationFrame(animatePlayhead)
  else {
    requestPaint()
    requestPlayhead()
  }
})
</script>

<template>
  <div v-if="segment" data-testid="audio-panel" class="flex h-full flex-col gap-2 p-4">
    <div class="flex items-center justify-between text-xs">
      <span class="font-mono text-slate-400">
        {{ sampleRate.toLocaleString() }} Hz · {{ channels }} ch ·
        {{ segment.frameCount }} frames · {{ duration.toFixed(2) }} s
        <span v-if="model?.gapless" class="text-slate-500">
          (gapless: {{ model.gapless.delay }} + {{ model.gapless.padding }} samples trimmed by players)
        </span>
      </span>
      <span v-if="hovered" class="font-mono text-sky-300">
        sample {{ hovered.sample.toLocaleString() }} · ch {{ hovered.channel }} ·
        {{ hovered.value.toLocaleString() }}
      </span>
      <span v-else class="text-slate-500">hover the waveform to inspect samples · click to jump the timeline</span>
    </div>

    <div class="relative min-h-0 flex-1">
      <canvas
        ref="canvasRef"
        data-testid="waveform-canvas"
        :data-overlap-current="openFrameIndex"
        :data-overlap-previous="previousFrameIndex"
        class="h-full w-full cursor-crosshair rounded-lg border border-slate-800 bg-slate-950"
        @wheel="onWheel"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointerleave="onPointerUp"
        @click="onClick"
      />
    </div>

    <div class="flex items-center gap-2">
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
        class="rounded bg-slate-800 px-2 py-1 text-xs text-slate-300 hover:bg-slate-700"
        @click="zoomIn()"
      >
        zoom +
      </button>
      <button
        type="button"
        class="rounded bg-slate-800 px-2 py-1 text-xs text-slate-300 hover:bg-slate-700"
        @click="zoomOut()"
      >
        zoom −
      </button>
      <button
        type="button"
        class="rounded bg-slate-800 px-2 py-1 text-xs text-slate-300 hover:bg-slate-700"
        @click="zoomFit()"
      >
        fit
      </button>
      <button
        type="button"
        data-testid="mp3-overlap-toggle"
        class="rounded border px-2 py-1 text-xs font-medium transition-colors"
        :class="showOverlap
          ? 'border-sky-400 bg-sky-600 text-white'
          : 'border-slate-700 text-slate-300 hover:bg-slate-800'"
        title="Outline the previous/current frames and show the overlap decomposition"
        @click="showOverlap = !showOverlap"
      >
        overlap
      </button>
      <label class="ml-2 flex items-center gap-1 text-[10px] text-slate-500">
        <input v-model="followAudio" type="checkbox" class="accent-sky-500" />
        follow playback
      </label>
    </div>

    <canvas
      ref="playheadRef"
      data-testid="audio-playhead"
      class="h-2 w-full rounded border border-slate-800 bg-slate-950"
    />
    <canvas
      ref="overviewRef"
      data-testid="audio-overview"
      class="h-9 w-full cursor-pointer rounded border border-slate-800 bg-slate-950"
      @pointerdown="overviewDragStart"
      @pointermove="overviewDragMove"
      @pointerup="overviewDrag = false"
    />

    <div
      v-if="showOverlap"
      data-testid="mp3-overlap-controls"
      class="flex flex-wrap items-center gap-2 text-[10px]"
    >
      <span class="text-slate-500">overlap view</span>
      <button
        type="button"
        data-testid="mp3-overlap-domain-pcm"
        class="rounded border px-2 py-0.5 font-medium transition-colors"
        :class="overlapDomain === 'pcm'
          ? 'border-sky-400 bg-sky-600 text-white'
          : 'border-slate-700 text-slate-300 hover:bg-slate-800'"
        @click="overlapDomain = 'pcm'"
      >
        PCM (after QMF)
      </button>
      <button
        type="button"
        data-testid="mp3-overlap-domain-imdct"
        class="rounded border px-2 py-0.5 font-medium transition-colors"
        :class="overlapDomain === 'imdct'
          ? 'border-sky-400 bg-sky-600 text-white'
          : 'border-slate-700 text-slate-300 hover:bg-slate-800'"
        @click="overlapDomain = 'imdct'"
      >
        IMDCT subband
      </button>
      <label v-if="overlapDomain === 'imdct'" class="flex items-center gap-1 text-slate-500">
        subband
        <select
          v-model="subband"
          data-testid="mp3-overlap-subband"
          class="rounded bg-slate-800 px-1 py-0.5 text-slate-200"
        >
          <option value="auto">auto</option>
          <option v-for="b in 32" :key="b - 1" :value="b - 1">{{ b - 1 }}</option>
        </select>
      </label>
    </div>

    <MdctOverlapInspector
      v-if="showOverlap"
      :traces="overlapTraces"
      :title="overlapTitle"
      :note="overlapNote"
      :error="overlapError"
      testid="mp3-overlap-inspector"
      empty-text="No IMDCT overlap trace for this frame."
    />
  </div>
</template>
