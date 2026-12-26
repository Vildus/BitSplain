<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { OVERLAP } from '@/lib/opus/celt/mdct'
import type { CeltOverlapTrace } from '@/lib/opus/celt/frame'
import type { OverlapLaneTrace } from '@/lib/audio/overlap-view'
import MdctOverlapInspector from './MdctOverlapInspector.vue'
import { eband5ms, NB_EBANDS } from '@/lib/opus/celt/tables'
import { opusConfig } from '@/lib/opus/decode-packet'
import {
  decodeOpusPacketSteps,
  opusPacketPositionAtByte,
  opusScopeCursorPacket,
  opusScopePacketPosition,
  type OpusSegmentScope,
} from '@/lib/opus/decode-pcm'
import {
  clampView,
  fitView,
  pan,
  pixelOfSample,
  sampleAtPixel,
  samplesPerPixel,
  zoomAt,
  type WaveView,
} from '@/lib/audio/wave-view'

const fileStore = useFileStore()
const timeline = useTimelineStore()

// The opus model in scope: a direct opus file, or an MKV audio
// track's scope presenting as one (the container revolution).
const model = computed(() => {
  const scope = fileStore.scopeModel
  if (scope?.kind === 'opus') return scope
  return fileStore.model?.kind === 'opus' ? fileStore.model : null
})
const decode = computed(() => {
  if (fileStore.scopeKind !== 'opus') return null
  void fileStore.opusDecodeVersion // re-run when the decode grows
  return fileStore.opusDecode
})

/** Every decoded segment, index order (the energy map + coverage). */
const decodedSegments = computed(() => (decode.value ? fileStore.opusDecoded : []))

/** A flat per-packet view over the decoded segments (for lookups). */
const decodedPackets = computed(() => decodedSegments.value.flatMap((s) => s.perPacket))
const segment = computed(() => (fileStore.scopeKind === 'opus' ? fileStore.activeOpusSegment : null))

/** Decode segment 0 once, on first mount of this tab. */
watch(
  () => model.value?.fileName,
  () => {
    if (model.value) fileStore.ensureOpusAudio()
  },
  { immediate: true },
)

const SAMPLE_RATE = 48000
const SEGMENT_SIZES = [5, 10, 20, 50, 100]

const channels = computed(() => decode.value?.channels ?? model.value?.container.head.channels ?? 1)
/** The active segment's interchannel sample count (view units). */
const segmentSamples = computed(() =>
  segment.value ? Math.floor(segment.value.pcm.length / channels.value) : 0,
)
const totalSamples = computed(() => model.value?.container.totalSamples ?? 0)

/** Band edge in Hz (the 5 ms band table scales to 200 Hz steps at 48 kHz). */
function bandHz(band: number): number {
  return eband5ms[band]! * 200
}

// ---- playhead: the packet containing the current timeline step ----

const currentByte = computed<number | null>(() => {
  const step = timeline.currentStep
  if (!step) return null
  return step.bitStart / 8
})

/** The audio-packet POSITION the timeline currently sits in, if decoded.
 *  With a segment scope open, the scope's own packet ranges are the
 *  truth; the flat decoded-segment list is only a coverage view (its
 *  index is NOT a global position after a sparse seek). */
const currentPacket = computed<number | null>(() => {
  const m = model.value
  if (!m || timeline.current < 0) return null
  const scope = fileStore.activeOpusScope
  if (scope && scope.segment === segment.value) {
    return opusScopePacketPosition(scope, timeline.current)
  }
  const byte = currentByte.value
  if (byte === null) return null
  return opusPacketPositionAtByte(m.container, byte)
})

// ---- the current SILK frame's span (the frame band under the cursor) ----

/** The SILK frame the timeline cursor sits in, as a span of the
 *  packet's output — from the synthesis step under the cursor and the
 *  matching resample chunk. Null for CELT packets (and before the
 *  synthesis lands). */
const frameSpan = computed<{ start: number; end: number } | null>(() => {
  const s = fileStore.activeOpusScope
  if (!s || s.steps.length === 0) return null
  const cursor = Math.min(timeline.current, s.steps.length - 1)
  const p = opusScopeCursorPacket(s, cursor)
  if (!p) return null
  const scopeStart = s.packetStepIndex[p.localIndex]!
  const inPacket = cursor - scopeStart
  const soFar = p.steps.slice(0, Math.max(0, inPacket + 1))
  let frameIndex: number | null = null
  for (const st of soFar) {
    if (st.type === 'silk:synthesis') frameIndex = st.frameIndex
  }
  if (frameIndex === null) return null
  for (const st of p.steps) {
    if (st.type === 'silk:audio' && st.stage === 'resample' && st.frameIndex === frameIndex) {
      return {
        start: st.sampleStart,
        end: st.sampleStart + st.values.length / st.channels,
      }
    }
  }
  return null
})

// ---- view state: zoom + pan over the active segment ----

const view = ref<WaveView>({ start: 0, visible: 1 })

/** Every segment change (including the first) refits the view — the old
 *  once-only watch never fired because the first segment is set during
 *  setup (before the watcher registered), leaving the view at 8 samples. */
watch(
  () => segment.value?.index,
  (index, previous) => {
    if (segmentSamples.value > 0 && index !== previous) {
      view.value = fitView(segmentSamples.value)
    }
  },
)
// The first segment may already be set (setup order) — fit on mount too.
if (segmentSamples.value > 0) view.value = fitView(segmentSamples.value)

function onWheel(event: WheelEvent): void {
  const canvas = waveRef.value
  if (!canvas || segmentSamples.value === 0) return
  event.preventDefault()
  const rect = canvas.getBoundingClientRect()
  const fraction = (event.clientX - rect.left) / rect.width
  view.value = zoomAt(view.value, fraction, event.deltaY < 0 ? 1 : -1, segmentSamples.value)
}

let dragging = false
let dragX = 0

function onPointerDown(event: PointerEvent): void {
  dragging = true
  dragX = event.clientX
  const target = event.currentTarget
  if (target instanceof HTMLElement) target.setPointerCapture(event.pointerId)
}

function onPointerMove(event: PointerEvent): void {
  if (dragging && segmentSamples.value > 0) {
    const canvas = waveRef.value!
    const rect = canvas.getBoundingClientRect()
    const delta = ((event.clientX - dragX) / rect.width) * view.value.visible
    dragX = event.clientX
    view.value = pan(view.value, delta, segmentSamples.value)
  } else {
    waveHover(event)
  }
}

function onPointerUp(): void {
  dragging = false
}

// ---- canvases ----

const waveRef = ref<HTMLCanvasElement | null>(null)
const playheadRef = ref<HTMLCanvasElement | null>(null)
const mapRef = ref<HTMLCanvasElement | null>(null)
const overviewRef = ref<HTMLCanvasElement | null>(null)
const hover = ref<{ time: number; value: string } | null>(null)
const mapHover = ref<{ packet: number; band: number; energy: number } | null>(null)

/** Energy → color (slate → sky → amber), e in log2-amplitude units. */
function energyColor(e: number): [number, number, number] {
  const t = Math.min(1, Math.max(0, (e + 10) / 16))
  if (t < 0.5) {
    // slate-900 → sky-600
    const u = t / 0.5
    return [Math.round(15 + u * (2 - 15)), Math.round(23 + u * (132 - 23)), Math.round(42 + u * (204 - 42))]
  }
  // sky-600 → amber-400
  const u = (t - 0.5) / 0.5
  return [Math.round(2 + u * (251 - 2)), Math.round(132 + u * (191 - 132)), Math.round(204 + u * (36 - 204))]
}

/** The cursor packet's position within the active segment, if any. */
const openPacketPosition = computed<number | null>(() => {
  const seg = segment.value
  const position = currentPacket.value
  if (!seg || position == null || position < seg.packetStart || position >= seg.packetEnd) return null
  return position
})

/** The overlap inspector's switch. The traces are computed on demand
 *  for the open packet (replaying its segment from the entry snapshot),
 *  never stored in the step log. */
const showOverlap = ref(false)
const overlapError = ref('')
const overlapCache = new Map<number, CeltOverlapTrace[]>()
watch(segment, () => {
  overlapCache.clear()
  overlapError.value = ''
})
const openOverlaps = computed<CeltOverlapTrace[]>(() => {
  const position = openPacketPosition.value
  const seg = segment.value
  const m = model.value
  const d = decode.value
  const bytes = fileStore.bytes
  if (position == null || !seg || !m || !d || !bytes) return []
  const cached = overlapCache.get(position)
  if (cached) return cached
  try {
    const traces = decodeOpusPacketSteps(bytes, m.container, d, position).overlaps
    overlapError.value = ''
    overlapCache.set(position, traces)
    return traces
  } catch (error) {
    overlapError.value = error instanceof Error ? error.message : String(error)
    return []
  }
})
const overlapLanes = computed<OverlapLaneTrace[]>(() =>
  openOverlaps.value.map((trace) => ({
    label: `ch ${trace.channel} · block ${trace.block}`,
    previous: trace.previousContribution,
    current: trace.currentContribution,
    mixed: trace.mixed,
    sampleRate: 48000,
    leftContextStart: 0,
    leftContextEnd: trace.mixed.length,
    overlapStart: 0,
    overlapEnd: trace.mixed.length,
    note: 'The previous tail and the current folded head are windowed into the 120-sample overlap region (2.5 ms at 48 kHz). The next frame reuses this frame’s tail the same way — no future audio is mixed in.',
  })),
)
const overlapFreshNote = computed(() => {
  const seg = segment.value
  const position = openPacketPosition.value
  if (!seg || position == null || position !== seg.packetStart) return ''
  if (seg.index === 0) return 'stream start — no previous frame'
  if (seg.approximate) return 'fresh seek state — no left overlap (the previous tail is zero)'
  return ''
})

interface FrameSpan {
  mode: 'celt' | 'silk' | 'hybrid'
  start: number
  length: number
}
/** Per-frame sample spans within the active segment (for the overlap
 *  shading and the boundary lines). */
const frameSpans = computed<FrameSpan[]>(() => {
  const seg = segment.value
  if (!seg) return []
  const cc = channels.value
  const spans: FrameSpan[] = []
  for (let pi = seg.packetStart; pi < seg.packetEnd; pi++) {
    const entry = seg.perPacket[pi - seg.packetStart]
    if (!entry) continue
    let at = entry.sampleOffset - seg.sampleOffset
    for (const frame of entry.frames) {
      const length = frame.pcm.length / cc
      spans.push({ mode: entry.mode, start: at, length })
      at += length
    }
  }
  return spans
})

/** How many CELT/hybrid frames of the cursor packet have reached their
 *  final PCM synthesis step. CELT packets can carry several frames, so
 *  the waveform fills frame by frame rather than packet by packet. */
function celtPcmFramesDone(scope: OpusSegmentScope, localIndex: number, cursor: number): number {
  const from = scope.packetStepIndex[localIndex] ?? 0
  const to = Math.min(cursor, (scope.packetStepIndex[localIndex + 1] ?? scope.steps.length) - 1)
  let frames = 0
  for (let i = from; i <= to; i++) {
    const step = scope.steps[i]
    if (step?.type === 'celt:synthesis' && step.stage === 'pcm' && step.channel === 0) frames++
  }
  return frames
}

/** How many interchannel samples are "decoded" at the timeline cursor:
 *  when the timeline walks THIS segment's scope, only the frames up to
 *  the cursor exist — the waveform fills in as the decode progresses. */
const paintedSamples = computed(() => {
  const seg = segment.value
  if (!seg) return 0
  const scope = fileStore.activeOpusScope
  if (!scope || scope.segment !== seg) return Math.floor(seg.pcm.length / channels.value)
  const cursor = Math.min(timeline.current, scope.steps.length - 1)
  const packet = opusScopeCursorPacket(scope, cursor)
  if (!packet) return 0
  const entry = seg.perPacket[packet.localIndex]
  if (!entry) return 0
  // The packet under the cursor is still being decoded — its audio is
  // NOT painted yet. It counts as decoded only once the timeline reaches
  // its last step (the PCM synthesis is the final act).
  const finished =
    cursor >= scope.steps.length - 1 ||
    cursor >= (scope.packetStepIndex[packet.localIndex + 1] ?? scope.steps.length) - 1
  let samples = 0
  for (let i = 0; i < packet.localIndex && i < seg.perPacket.length; i++) {
    for (const frame of seg.perPacket[i]!.frames) samples += frame.pcm.length
  }
  if (finished || entry.mode === 'silk') {
    for (const frame of entry.frames) samples += frame.pcm.length
  } else {
    // CELT/hybrid: paint each frame as its own PCM synthesis lands.
    const done = Math.min(entry.frames.length, celtPcmFramesDone(scope, packet.localIndex, cursor))
    for (let f = 0; f < done; f++) samples += entry.frames[f]!.pcm.length
  }
  return Math.floor(samples / channels.value)
})

/** The static waveform layer — the active segment's min/max envelope. */
function drawWave(): void {
  const canvas = waveRef.value
  const seg = segment.value
  if (!canvas || !seg) return
  const parent = canvas.parentElement!
  const dpr = window.devicePixelRatio || 1
  const w = Math.max(1, Math.floor(parent.clientWidth))
  const h = Math.max(1, Math.floor(parent.clientHeight))
  canvas.width = w * dpr
  canvas.height = h * dpr
  const ctx = canvas.getContext('2d')!
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.fillStyle = '#0f172a'
  ctx.fillRect(0, 0, w, h)

  const cc = channels.value
  const count = Math.floor(seg.pcm.length / cc) // interchannel positions
  const v = clampView(view.value, count)
  const laneH = h / cc
  for (let ch = 0; ch < cc; ch++) {
    const mid = Math.round((ch + 0.5) * laneH)
    ctx.strokeStyle = '#1e293b'
    ctx.beginPath()
    ctx.moveTo(0, mid + 0.5)
    ctx.lineTo(w, mid + 0.5)
    ctx.stroke()
  }
  // Three render modes like FLAC: stems+dots when zoomed to individual
  // samples, a polyline for medium zoom, the min/max envelope beyond.
  const spp = samplesPerPixel(v, w)
  const midOf = (ch: number) => (ch + 0.5) * laneH
  const yOf = (ch: number, sample: number) => midOf(ch) - (sample / 32768) * (laneH / 2)
  for (let ch = 0; ch < cc; ch++) {
    ctx.fillStyle = ch === 0 ? '#38bdf8' : '#c084fc'
    if (spp < 0.5) {
      // Audacity-style stems from the center line + one dot per sample.
      // i iterates interchannel positions; pcm[i·cc+ch] is channel ch.
      const first = Math.max(0, Math.floor(v.start))
      const last = Math.min(count, paintedSamples.value, Math.ceil(v.start + v.visible))
      ctx.strokeStyle = ch === 0 ? 'rgba(56, 189, 248, 0.55)' : 'rgba(192, 132, 252, 0.55)'
      ctx.lineWidth = 1
      ctx.beginPath()
      for (let i = first; i < last; i++) {
        const x = pixelOfSample(v, i, w)
        ctx.moveTo(x, midOf(ch))
        ctx.lineTo(x, yOf(ch, seg.pcm[i * cc + ch]!))
      }
      ctx.stroke()
      for (let i = first; i < last; i++) {
        const x = pixelOfSample(v, i, w)
        const y = yOf(ch, seg.pcm[i * cc + ch]!)
        ctx.fillRect(Math.round(x) - 1, Math.round(y) - 1, 3, 3)
      }
    } else if (spp <= 8) {
      // Polyline through the samples.
      ctx.strokeStyle = ch === 0 ? '#38bdf8' : '#c084fc'
      ctx.lineWidth = 1.25
      ctx.beginPath()
      let started = false
      for (let col = 0; col < w; col++) {
        const i = Math.min(paintedSamples.value - 1, Math.floor(v.start + (col + 0.5) * spp))
        if (i < 0) break
        const x = col
        const y = yOf(ch, seg.pcm[i * cc + ch]!)
        if (!started) {
          ctx.moveTo(x, y)
          started = true
        } else ctx.lineTo(x, y)
      }
      ctx.stroke()
    } else {
      // Min/max envelope per pixel column, up to the painted boundary.
      const painted = paintedSamples.value
      for (let col = 0; col < w; col++) {
        const start = Math.floor(v.start + col * spp)
        const end = Math.min(count, painted, Math.floor(v.start + (col + 1) * spp) + 1)
        if (start >= end) continue
        let min = 32767
        let max = -32768
        for (let i = start; i < end; i++) {
          const s = seg.pcm[i * cc + ch]!
          if (s < min) min = s
          if (s > max) max = s
        }
        if (min > max) continue // empty column: nothing drawn
        const y1 = yOf(ch, max)
        const y2 = yOf(ch, min)
        ctx.fillRect(col, y1, 1, Math.max(1, y2 - y1))
      }
    }
  }
  // The MDCT overlap regions: the first OVERLAP samples of every
  // CELT/hybrid frame mix the previous frame's tail with this frame's
  // head. Shade them (clipped to what is actually decoded) so the
  // left-context is visible instead of mysterious.
  if (showOverlap.value) {
    const paintedNow = paintedSamples.value
    for (const span of frameSpans.value) {
      if (span.mode === 'silk') continue
      const start = Math.max(0, span.start)
      const end = Math.min(span.start + span.length, span.start + OVERLAP, paintedNow)
      if (end <= start) continue
      const x0 = pixelOfSample(v, start, w)
      const x1 = pixelOfSample(v, end, w)
      ctx.fillStyle = 'rgba(56, 189, 248, 0.14)'
      ctx.fillRect(x0, 0, Math.max(1, x1 - x0), h)
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.55)'
      ctx.lineWidth = 1
      ctx.beginPath()
      ctx.moveTo(x0 + 0.5, 0)
      ctx.lineTo(x0 + 0.5, h)
      ctx.stroke()
    }
  }

  // The undecoded remainder: a dim hatch (the decode will fill it in).
  const painted = paintedSamples.value
  if (painted < count) {
    const x = pixelOfSample(v, painted, w)
    ctx.fillStyle = 'rgba(148, 163, 184, 0.08)'
    ctx.fillRect(x, 0, w - x, h)
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.25)'
    ctx.beginPath()
    for (let hx = x; hx < w; hx += 8) {
      ctx.moveTo(hx, 0)
      ctx.lineTo(hx - 6, h)
    }
    ctx.stroke()
  }

  // The packet being decoded: its span in the waveform — where its audio
  // will land once the timeline finishes walking its steps.
  const openPos = openPacketPosition.value
  if (openPos != null && openPos >= seg.packetStart && openPos < seg.packetEnd) {
    const entry = seg.perPacket[openPos - seg.packetStart]
    if (entry) {
      const next = seg.perPacket[openPos - seg.packetStart + 1]?.sampleOffset ?? opusSegmentEnd(seg)
      const s0 = entry.sampleOffset - seg.sampleOffset
      const s1 = next - seg.sampleOffset
      const x0 = pixelOfSample(v, s0, w)
      const x1 = pixelOfSample(v, s1, w)
      ctx.fillStyle = 'rgba(251, 191, 36, 0.18)'
      ctx.fillRect(x0, 0, Math.max(2, x1 - x0), h)
      ctx.strokeStyle = '#f59e0b'
      ctx.lineWidth = 1.5
      ctx.strokeRect(x0 + 0.5, 0.5, Math.max(2, x1 - x0) - 1, h - 1)
    }
  }
}

/** The segment's end offset in the trimmed stream. */
function opusSegmentEnd(seg: NonNullable<typeof segment.value>): number {
  return Math.min(
    totalSamples.value,
    seg.sampleOffset + Math.floor(seg.pcm.length / channels.value),
  )
}

/** The overlay layer — the audio playhead + the timeline's packet marker.
 *  Cheap on purpose: redrawn on every timeline step while playing. */
function drawPlayhead(): void {
  const canvas = playheadRef.value
  if (!canvas) return
  const ctx = canvas.getContext('2d')!
  const dpr = window.devicePixelRatio || 1
  const cssW = canvas.clientWidth || 1
  const cssH = canvas.clientHeight || 1
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr)
    canvas.height = Math.round(cssH * dpr)
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssW, cssH)
  const seg = segment.value
  if (!seg || segmentSamples.value === 0) return
  const v = clampView(view.value, segmentSamples.value)

  // The audio playhead (playback position).
  if (playing.value || playheadSample.value > 0) {
    const x = pixelOfSample(v, playheadSample.value, cssW)
    if (x >= 0 && x <= cssW) {
      ctx.strokeStyle = '#fbbf24'
      ctx.lineWidth = 1.5
      ctx.beginPath()
      ctx.moveTo(x, 0)
      ctx.lineTo(x, cssH)
      ctx.stroke()
    }
  }

  // The packet the timeline cursor sits in (when it is inside this
  // segment) — a sky marker at the packet's first sample, plus an
  // amber band over the SILK frame under the cursor.
  const cur = currentPacket.value
  if (cur != null && cur >= seg.packetStart && cur < seg.packetEnd) {
    const entry = seg.perPacket[cur - seg.packetStart]
    if (entry) {
      const base = entry.sampleOffset - seg.sampleOffset
      const span = frameSpan.value
      if (span) {
        const x0 = pixelOfSample(v, base + span.start, cssW)
        const x1 = pixelOfSample(v, base + span.end, cssW)
        if (x1 >= 0 && x0 <= cssW) {
          ctx.fillStyle = 'rgba(245, 158, 11, 0.13)'
          ctx.fillRect(x0, 0, Math.max(2, x1 - x0), cssH)
          ctx.strokeStyle = 'rgba(245, 158, 11, 0.5)'
          ctx.lineWidth = 1
          ctx.beginPath()
          ctx.moveTo(x0 + 0.5, 0)
          ctx.lineTo(x0 + 0.5, cssH)
          ctx.moveTo(x1 - 0.5, 0)
          ctx.lineTo(x1 - 0.5, cssH)
          ctx.stroke()
        }
      }
      const x = pixelOfSample(v, base, cssW)
      if (x >= 0 && x <= cssW) {
        ctx.strokeStyle = '#38bdf8'
        ctx.lineWidth = 1.5
        ctx.beginPath()
        ctx.moveTo(x, 0)
        ctx.lineTo(x, cssH)
        ctx.stroke()
      }
    }
  }
}

/** The energy map — every packet decoded so far, one column stripe each. */
function drawMap(): void {
  const canvas = mapRef.value
  const d = decode.value
  if (!canvas || !d) return
  const dpr = window.devicePixelRatio || 1
  const w = Math.max(1, Math.floor(canvas.clientWidth))
  const h = Math.max(1, Math.floor(canvas.clientHeight))
  canvas.width = w * dpr
  canvas.height = h * dpr
  const ctx = canvas.getContext('2d')!
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.fillStyle = '#0f172a'
  ctx.fillRect(0, 0, w, h)
  const total = totalSamples.value
  if (total === 0) return

  const cc = channels.value
  for (let pi = 0; pi < decodedPackets.value.length; pi++) {
    const entry = decodedPackets.value[pi]!
    const nextOffset =
      decodedPackets.value[pi + 1]?.sampleOffset ??
      Math.max(entry.sampleOffset, entry.sampleOffset + (entry.frames.at(-1)?.pcm.length ?? 0) / cc)
    const x0 = (entry.sampleOffset / total) * w
    const x1 = Math.max(x0 + 0.5, (nextOffset / total) * w)
    const colW = x1 - x0
    const frames = entry.frames
    for (let f = 0; f < frames.length; f++) {
      const fx0 = x0 + (colW * f) / frames.length
      const fw = Math.max(1, colW / frames.length)
      const frame = frames[f]!
      for (let band = 0; band < NB_EBANDS; band++) {
        // The louder channel carries the color.
        let e = frame.energies[band] ?? -28
        for (let c = 1; c < cc; c++) e = Math.max(e, frame.energies[c * NB_EBANDS + band] ?? -28)
        const [r, g, b] = energyColor(e)
        ctx.fillStyle = `rgb(${r},${g},${b})`
        ctx.fillRect(fx0, ((NB_EBANDS - 1 - band) / NB_EBANDS) * h, fw, h / NB_EBANDS + 1)
      }
    }
  }
  // The active segment's extent + the opened packet's column.
  const seg = segment.value
  if (seg) {
    const x0 = (seg.sampleOffset / total) * w
    const x1 = (opusSegmentEnd(seg) / total) * w
    ctx.strokeStyle = '#fbbf24'
    ctx.lineWidth = 1
    ctx.strokeRect(x0 + 0.5, 0.5, Math.max(2, x1 - x0) - 1, h - 1)
  }
  const openPos = openPacketPosition.value
  if (openPos != null && seg) {
    const entry = seg.perPacket[openPos - seg.packetStart]
    if (entry) {
      const x = (entry.sampleOffset / total) * w
      ctx.strokeStyle = '#f59e0b'
      ctx.lineWidth = 1.5
      ctx.beginPath()
      ctx.moveTo(x + 0.5, 0)
      ctx.lineTo(x + 0.5, h)
      ctx.stroke()
    }
  }
}

/** The overview strip — the whole stream: decoded coverage + the segment. */
function drawOverview(): void {
  const canvas = overviewRef.value
  const d = decode.value
  if (!canvas || !d) return
  const dpr = window.devicePixelRatio || 1
  const w = Math.max(1, Math.floor(canvas.clientWidth))
  const h = Math.max(1, Math.floor(canvas.clientHeight))
  canvas.width = w * dpr
  canvas.height = h * dpr
  const ctx = canvas.getContext('2d')!
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.fillStyle = '#0f172a'
  ctx.fillRect(0, 0, w, h)
  const total = totalSamples.value
  if (total === 0) return
  // Decoded coverage: a subtle sky bar per decoded segment span.
  ctx.fillStyle = 'rgba(56, 189, 248, 0.45)'
  for (const seg of decodedSegments.value) {
    const x0 = (seg.sampleOffset / total) * w
    const x1 = (opusSegmentEnd(seg) / total) * w
    ctx.fillRect(x0, h - 3, Math.max(1, x1 - x0), 3)
  }
  // Per-packet tick marks (packet sizes → ink density).
  ctx.fillStyle = '#334155'
  for (const seg of decodedSegments.value) {
    const x = (seg.sampleOffset / total) * w
    ctx.fillRect(x, 2, 1, h - 6)
  }
  // The active segment's rect.
  const seg = segment.value
  if (seg) {
    const x0 = (seg.sampleOffset / total) * w
    const x1 = (opusSegmentEnd(seg) / total) * w
    ctx.fillStyle = 'rgba(251, 191, 36, 0.25)'
    ctx.fillRect(x0, 1, Math.max(2, x1 - x0), h - 2)
    ctx.strokeStyle = '#f59e0b'
    ctx.strokeRect(x0 + 0.5, 1.5, Math.max(2, x1 - x0) - 1, h - 3)
  }
}

function redrawStatic(): void {
  drawWave()
  drawMap()
  drawOverview()
}

let resizeObserver: ResizeObserver | null = null

onMounted(() => {
  resizeObserver = new ResizeObserver(() => {
    redrawStatic()
    drawPlayhead()
  })
  if (waveRef.value?.parentElement) resizeObserver.observe(waveRef.value.parentElement)
  if (mapRef.value) resizeObserver.observe(mapRef.value)
  if (overviewRef.value) resizeObserver.observe(overviewRef.value)
  redrawStatic()
  drawPlayhead()
})
onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  stop()
  if (playheadFrame !== null) cancelAnimationFrame(playheadFrame)
  void audioContext?.close()
})

// Static layers react to data/selection/view changes — NOT to timeline
// steps (the playhead overlay handles those, cheaply).
watch([decode, segment, view, showOverlap], redrawStatic)
watch([currentPacket, paintedSamples, frameSpan], () => {
  drawWave()
  drawPlayhead()
})
// ---- hover ----

function waveHover(event: PointerEvent): void {
  const seg = segment.value
  const canvas = waveRef.value
  if (!seg || !canvas || seg.pcm.length === 0) return
  const rect = canvas.getBoundingClientRect()
  const cc = channels.value
  const count = Math.floor(seg.pcm.length / cc)
  const v = clampView(view.value, count)
  const inter = Math.floor(sampleAtPixel(v, event.clientX - rect.left, rect.width))
  const lane = Math.min(cc - 1, Math.max(0, Math.floor(((event.clientY - rect.top) / rect.height) * cc)))
  if (inter < 0 || inter >= count) {
    hover.value = null
    return
  }
  hover.value = {
    time: (seg.sampleOffset + inter) / SAMPLE_RATE,
    value: `ch${lane}: ${seg.pcm[inter * cc + lane] ?? 0}`,
  }
}

function onMapHover(event: PointerEvent): void {
  const d = decode.value
  const canvas = mapRef.value
  if (!d || !canvas || totalSamples.value === 0) return
  const rect = canvas.getBoundingClientRect()
  const t = ((event.clientX - rect.left) / rect.width) * totalSamples.value
  const bandRow = Math.floor(((event.clientY - rect.top) / rect.height) * NB_EBANDS)
  const band = NB_EBANDS - 1 - bandRow
  // The last packet starting at or before t.
  let found = -1
  for (let i = decodedPackets.value.length - 1; i >= 0; i--) {
    if (decodedPackets.value[i]!.sampleOffset <= t) {
      found = i
      break
    }
  }
  if (found < 0 || band < 0 || band >= NB_EBANDS) {
    mapHover.value = null
    return
  }
  const entry = decodedPackets.value[found]!
  const frame = entry.frames[entry.frames.length - 1]
  const packet = decodedPacketsToPosition(entry)
  mapHover.value = frame
    ? { packet, band, energy: frame.energies[band] ?? -28 }
    : { packet, band, energy: -28 }
}

// ---- clicks ----

/** Waveform click: open the segment containing that time (audio follows). */
function onWaveClick(event: MouseEvent): void {
  const seg = segment.value
  const canvas = waveRef.value
  if (!seg || !canvas || seg.pcm.length === 0) return
  const rect = canvas.getBoundingClientRect()
  const cc = channels.value
  const count = Math.floor(seg.pcm.length / cc)
  const v = clampView(view.value, count)
  const inter = Math.floor(sampleAtPixel(v, event.clientX - rect.left, rect.width))
  const t = seg.sampleOffset + inter
  const position = packetPositionAtTime(t)
  if (position >= 0) fileStore.openOpusSegmentAt(position)
}

/** Energy-map click: open that packet's decode (the timeline scope). */
function onMapClick(event: MouseEvent): void {
  const d = decode.value
  const canvas = mapRef.value
  if (!d || !canvas || totalSamples.value === 0) return
  const rect = canvas.getBoundingClientRect()
  const t = ((event.clientX - rect.left) / rect.width) * totalSamples.value
  const position = packetPositionAtTime(t)
  if (position >= 0) openPacket(position)
}

/** Overview click: open the segment at that time. */
function onOverviewClick(event: MouseEvent): void {
  const canvas = overviewRef.value
  if (!canvas || totalSamples.value === 0) return
  const rect = canvas.getBoundingClientRect()
  const t = ((event.clientX - rect.left) / rect.width) * totalSamples.value
  const position = packetPositionAtTime(t)
  if (position >= 0) fileStore.openOpusSegmentAt(position)
}

/** The audio-packet position whose sample range contains t. Within the
 *  decoded range this is exact; beyond it, extrapolate by the average
 *  packet duration (navigation only — the decode corrects the offsets). */
function packetPositionAtTime(t: number): number {
  const m = model.value
  const list = decodedPackets.value
  if (!m || list.length === 0) return -1
  // Beyond every decoded segment: extrapolate by the stream's average
  // packet duration (navigation only — the decode computes real offsets).
  const decodedEnd = Math.max(...decodedSegments.value.map((s) => opusSegmentEnd(s)))
  if (t >= decodedEnd) {
    const count = m.container.audioPackets.length
    const avg = Math.max(1, m.container.totalSamples / count)
    return Math.min(count - 1, Math.floor(t / avg))
  }
  // Within the decoded range: the exact packet.
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]!.sampleOffset <= t) return decodedPacketsToPosition(list[i]!)
  }
  return 0
}

/** Map a perPacket entry back to its audio-packet position. */
function decodedPacketsToPosition(entry: { packetIndex: number }): number {
  const m = model.value
  if (!m) return 0
  return Math.max(0, entry.packetIndex - m.container.audioPackets[0]!.index)
}

/** Open a packet and jump the timeline to its first step (the TOC). */
function openPacket(pi: number): void {
  fileStore.openOpusPacketAt(pi)
  const scope = fileStore.activeOpusScope
  if (scope) {
    const local = Math.max(0, pi - scope.segment.packetStart)
    timeline.goTo(scope.packetStepIndex[local] ?? 0)
  }
}

/** The cursor packet's frames, for the detail strip. */
const openFrames = computed(() => {
  const seg = segment.value
  const position = currentPacket.value
  if (!seg || position == null || position < seg.packetStart || position >= seg.packetEnd) return null
  return seg.perPacket[position - seg.packetStart] ?? null
})

const openToc = computed(() => {
  const m = model.value
  const position = currentPacket.value
  if (!m || position == null) return null
  const packet = m.container.audioPackets[position]
  if (!packet) return null
  const tocByte = fileStore.bytes?.[packet.start]
  if (tocByte === undefined) return null
  const { mode, bandwidth, frameDurationMs } = opusConfig(tocByte >> 3)
  return { mode, bandwidth, frameDurationMs, stereo: m.container.head.channels === 2 }
})

/** Band-edge labels for the energy map's y axis. */
const bandLabels = [0, 4, 8, 12, 16, 19].map((b) => ({ band: b, hz: bandHz(b) }))

const decodedLabel = computed(() => {
  const progress = fileStore.opusProgress
  return `${((progress / SAMPLE_RATE) || 0).toFixed(2)}`
})

const zoomLabel = computed(() => {
  const count = segmentSamples.value
  if (!count) return ''
  const v = clampView(view.value, count)
  const ms = (v.visible / channels.value / SAMPLE_RATE) * 1000
  return `${Math.round(v.visible / channels.value).toLocaleString()} samples ≈ ${ms.toFixed(ms < 10 ? 1 : 0)} ms`
})

// ---- playback (Web Audio) ----

let audioContext: AudioContext | null = null
let source: AudioBufferSourceNode | null = null
let playStartedAt = 0
let playOffset = 0
const playing = ref(false)
const playheadSample = ref(0)

function pcmToAudioBuffer(context: AudioContext): AudioBuffer | null {
  const seg = segment.value
  const cc = channels.value
  if (!seg || cc === 0) return null
  const count = Math.floor(seg.pcm.length / cc)
  const buffer = context.createBuffer(cc, Math.max(1, count), SAMPLE_RATE)
  for (let c = 0; c < cc; c++) {
    const data = buffer.getChannelData(c)
    for (let i = 0; i < count; i++) data[i] = seg.pcm[i * cc + c]! / 32768
  }
  return buffer
}

function play(): void {
  const seg = segment.value
  if (!seg || seg.pcm.length === 0) return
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
    drawPlayhead()
  }
  playStartedAt = audioContext.currentTime
  const count = Math.floor(seg.pcm.length / channels.value)
  playOffset = playheadSample.value >= count - 1 ? 0 : playheadSample.value
  source.start(0, playOffset / SAMPLE_RATE)
  playing.value = true
  requestPlayhead()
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
  const count = Math.floor((segment.value?.pcm.length ?? 0) / channels.value)
  return Math.min(count, playOffset + elapsed * SAMPLE_RATE)
}

let playheadFrame: number | null = null
function requestPlayhead(): void {
  if (playheadFrame !== null) return
  playheadFrame = requestAnimationFrame(drawPlayheadFrame)
}

function drawPlayheadFrame(): void {
  playheadFrame = null
  if (playing.value) playheadSample.value = currentPlayheadSample()
  drawPlayhead()
  if (playing.value) requestPlayhead()
}
</script>

<template>
  <div data-testid="opus-audio-panel" class="flex h-full flex-col gap-2 overflow-y-auto p-4">
    <header class="flex flex-wrap items-baseline gap-x-5 gap-y-1">
      <h3 class="text-sm font-bold text-slate-200">
        Audio
        <span class="ml-2 text-[11px] font-normal text-slate-500">
          decoded in segments — click the waveform or the overview to move, the energy map to open a packet
        </span>
      </h3>
      <span v-if="decode" class="font-mono text-[11px] text-slate-400">
        48 kHz · {{ channels }} channel{{ channels === 1 ? '' : 's' }} ·
        {{ decodedLabel }} s of {{ (totalSamples / SAMPLE_RATE).toFixed(2) }} s decoded ·
        {{ decodedPackets.length.toLocaleString() }} packets in {{ decodedSegments.length }} segment{{ decodedSegments.length === 1 ? '' : 's' }}
        <span
          v-if="segment?.approximate"
          class="ml-1 rounded bg-amber-950/60 px-1 text-amber-300"
          title="This segment decoded from a fresh state (a seek): its first ~1–2 frames' energies are approximate until the prediction converges — exactly what libopus does when you seek."
        >
          ≈ seek
        </span>
      </span>
      <span v-else class="text-[11px] text-slate-500">decoding…</span>
      <span class="flex items-center gap-2 text-[10px] text-slate-500">
        <span v-if="zoomLabel" class="font-mono">{{ zoomLabel }}</span>
        <label class="ml-1 flex items-center gap-1">
          packets/segment
          <select
            data-testid="opus-segment-size"
            class="rounded bg-slate-800 px-1 py-0.5 text-slate-200"
            :value="fileStore.opusSegmentSize"
            @change="fileStore.setOpusSegmentSize(Number(($event.target as HTMLSelectElement).value))"
          >
            <option v-for="size in SEGMENT_SIZES" :key="size" :value="size">{{ size }}</option>
          </select>
        </label>
      </span>
      <button
        type="button"
        data-testid="play-button"
        class="rounded-lg bg-sky-600 px-3 py-1 text-xs font-semibold text-white hover:bg-sky-500"
        @click="playing ? pause() : play()"
      >
        {{ playing ? '❚❚ pause' : '▶ play segment' }}
      </button>
      <button
        type="button"
        data-testid="opus-overlap-toggle"
        class="rounded-lg border px-3 py-1 text-xs font-semibold transition-colors"
        :class="showOverlap ? 'border-sky-400 bg-sky-600 text-white' : 'border-slate-700 text-slate-300 hover:bg-slate-800'"
        title="Shade the MDCT overlap regions and show the previous-tail + current-head decomposition"
        @click="showOverlap = !showOverlap"
      >
        overlap
      </button>
    </header>

    <div class="relative min-h-[160px] flex-1">
      <canvas
        ref="waveRef"
        data-testid="opus-waveform"
        class="absolute inset-0 h-full w-full cursor-crosshair rounded-xl border border-slate-800"
        @wheel="onWheel"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointerleave="onPointerUp"
        @click="onWaveClick"
      />
      <canvas
        ref="playheadRef"
        class="pointer-events-none absolute inset-0 h-full w-full"
        data-testid="opus-playhead"
      />
      <p
        v-if="hover"
        class="pointer-events-none absolute right-2 top-2 rounded bg-slate-950/80 px-2 py-0.5 font-mono text-[10px] text-slate-300"
      >
        {{ hover.time.toFixed(3) }} s · {{ hover.value }}
      </p>
    </div>

    <div class="flex shrink-0 gap-2">
      <div class="relative min-w-0 flex-1">
        <canvas
          ref="mapRef"
          data-testid="opus-energy-map"
          class="h-40 w-full cursor-crosshair rounded-xl border border-slate-800"
          @pointermove="onMapHover"
          @pointerleave="mapHover = null"
          @click="onMapClick"
        />
        <p
          v-if="mapHover"
          class="pointer-events-none absolute right-2 top-2 rounded bg-slate-950/80 px-2 py-0.5 font-mono text-[10px] text-slate-300"
        >
          packet #{{ mapHover.packet }} · band {{ mapHover.band }} ({{ bandHz(mapHover.band) }}–{{
            bandHz(mapHover.band + 1)
          }} Hz) · E={{ mapHover.energy.toFixed(2) }}
        </p>
      </div>
      <div class="relative h-40 w-10 shrink-0 font-mono text-[9px] text-slate-600">
        <span
          v-for="label in bandLabels"
          :key="label.band"
          class="absolute right-0 -translate-y-1/2"
          :style="{ top: `${(((NB_EBANDS - 1 - label.band) / NB_EBANDS) * 100).toFixed(1)}%` }"
        >
          {{ label.hz >= 1000 ? `${label.hz / 1000}k` : label.hz }}
        </span>
        <span class="absolute bottom-0 right-0 translate-y-1/2">20k</span>
      </div>
    </div>

    <!-- Overview: the whole stream, decoded coverage, the active segment. -->
    <div class="flex shrink-0 items-center gap-2">
      <span class="text-[9px] uppercase tracking-wider text-slate-600">overview</span>
      <canvas
        ref="overviewRef"
        data-testid="opus-overview"
        class="h-9 min-w-0 flex-1 cursor-pointer rounded-lg border border-slate-800"
        @click="onOverviewClick"
      />
    </div>

    <section v-if="openFrames" class="shrink-0 rounded-xl border border-slate-800 bg-slate-900/40 p-3">
      <h4 class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
        Open packet #{{ openFrames.packetIndex }} — decoded frames
      </h4>
      <ul v-if="openToc" class="mb-2 flex flex-wrap gap-x-4 gap-y-0.5 text-[11px] text-slate-400">
        <li>{{ openToc.mode }} · {{ openToc.bandwidth }} · {{ openToc.frameDurationMs }} ms frames</li>
        <li>{{ openToc.stereo ? 'stereo' : 'mono' }}</li>
        <li>sample offset {{ openFrames.sampleOffset.toLocaleString() }}</li>
      </ul>
      <div v-for="(frame, f) in openFrames.frames" :key="f" class="mb-1.5 last:mb-0">
        <p class="mb-0.5 font-mono text-[10px] text-slate-500">
          frame {{ f }}
          <span v-if="frame.silence" class="text-slate-400">· silence</span>
          <span v-else-if="frame.isTransient" class="text-amber-400">· transient</span>
          · anti-collapse blocks: {{ frame.collapseMasks.filter((m) => m !== 0).length }}/{{
            frame.collapseMasks.length
          }}
          bands
        </p>
        <!-- The per-band final energies as a mini heat strip. -->
        <div class="flex h-3 overflow-hidden rounded" data-testid="opus-frame-energies">
          <div
            v-for="(e, band) in Array.from(frame.energies.slice(0, NB_EBANDS))"
            :key="band"
            :title="`band ${band}: ${e.toFixed(2)} log2 units`"
            :style="{
              flex: eband5ms[band + 1]! - eband5ms[band]!,
              background: `rgb(${energyColor(e).join(',')})`,
            }"
          />
        </div>
      </div>
    </section>

    <MdctOverlapInspector
      v-if="showOverlap"
      :traces="overlapLanes"
      :note="overlapFreshNote"
      :error="overlapError"
      :show-midpoint="true"
      testid="opus-overlap-inspector"
      :empty-text="openFrames?.mode === 'silk'
        ? 'SILK has no MDCT overlap — its continuity comes from LPC/LTP prediction and the resampler history.'
        : 'No MDCT overlap trace for this packet.'"
    />
  </div>
</template>
