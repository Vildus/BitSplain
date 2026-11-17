<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => {
  const m = fileStore.model
  return m?.kind === 'flac' ? m : null
})
const segment = computed(() => fileStore.activeFlacSegment)

const canvasRef = ref<HTMLCanvasElement | null>(null)
const playheadRef = ref<HTMLCanvasElement | null>(null)
const hovered = ref<{ sample: number; channel: number; value: number } | null>(null)

/** Per-channel channel count and PCM decode helpers. */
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
  // Sign-extend.
  const top = 1 << (bpsBytes.value * 8 - 1)
  return (value ^ top) - top
}

const sampleCount = computed(() =>
  segment.value ? segment.value.pcm.length / (channels.value * bpsBytes.value) : 0,
)

/**
 * Progressive decode: per-channel, how many samples exist at the current
 * timeline position (replayed from the step log — single source of truth).
 */
const decodedPerChannel = computed(() => {
  const result = new Int32Array(channels.value)
  const steps = timeline.steps
  const base = model.value?.steps.length ?? 0
  const end = Math.min(timeline.current + 1, steps.length)
  for (let i = base; i < end; i++) {
    const step = steps[i]
    if (step?.type === 'flac:sample') {
      result[step.channel] = Math.max(result[step.channel]!, step.index + 1)
    } else if (step?.type === 'flac:constant') {
      result[step.channel] = step.count
    }
  }
  return result
})

const duration = computed(() => (sampleRate.value ? sampleCount.value / sampleRate.value : 0))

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
  const decoded = decodedPerChannel.value

  const laneTop = (c: number) => (c * cssH) / ch
  const laneHeight = cssH / ch
  const half = laneHeight / 2
  const mid = (c: number) => laneTop(c) + half
  const scale = half / 2 ** (bitDepth.value - 1)

  for (let c = 0; c < ch; c++) {
    // Lane background.
    ctx.fillStyle = '#0b1220'
    ctx.fillRect(0, laneTop(c), cssW, laneHeight)
    ctx.strokeStyle = '#1e293b'
    ctx.beginPath()
    ctx.moveTo(0, mid(c))
    ctx.lineTo(cssW, mid(c))
    ctx.stroke()

    const done = decoded[c] ?? 0
    if (done === 0) continue

    // Min/max envelope per pixel column — drawn progressively.
    ctx.strokeStyle = '#38bdf8'
    ctx.beginPath()
    const columns = Math.ceil(cssW)
    for (let x = 0; x < columns; x++) {
      const from = Math.floor((x * total) / cssW)
      const to = Math.max(from + 1, Math.floor(((x + 1) * total) / cssW))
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
      ctx.moveTo(x + 0.5, yMin)
      ctx.lineTo(x + 0.5, Math.max(yMax, yMin + 0.5))
    }
    ctx.stroke()

    // Undecoded remainder: dim hatch.
    if (done < total) {
      ctx.fillStyle = 'rgba(148, 163, 184, 0.08)'
      const x = (done / total) * cssW
      ctx.fillRect(x, laneTop(c), cssW - x, laneHeight)
    }
  }

  drawPlayhead()
}

function requestPaint(): void {
  if (paintFrame !== null) return
  paintFrame = requestAnimationFrame(paint)
}

watch(
  [() => timeline.current, segment, decodedPerChannel],
  () => {
    requestPaint()
    requestPlayhead()
  },
  { deep: false },
)

// ---- hover inspector ----
function onMove(event: MouseEvent): void {
  const canvas = canvasRef.value
  if (!canvas) return
  const rect = canvas.getBoundingClientRect()
  const x = event.clientX - rect.left
  const y = event.clientY - rect.top
  const ch = channels.value
  if (ch === 0) return
  const channel = Math.min(ch - 1, Math.max(0, Math.floor((y * ch) / rect.height)))
  const sample = Math.floor((x / rect.width) * sampleCount.value)
  if (sample < 0 || sample >= sampleCount.value || (decodedPerChannel.value[channel] ?? 0) <= sample) {
    hovered.value = null
    return
  }
  hovered.value = {
    sample,
    channel,
    value: readSample((sample * ch + channel) * bpsBytes.value),
  }
}

/** Jump to the step that produced the hovered sample. */
function onClick(): void {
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

// ---- playback (Web Audio) ----
let audioContext: AudioContext | null = null
let source: AudioBufferSourceNode | null = null
let playStartedAt = 0 // ctx time when playback began
let playOffset = 0 // sample offset within the segment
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
  if (playing.value) playheadSample.value = currentPlayheadSample()
  const x = (playheadSample.value / Math.max(1, sampleCount.value)) * cssW
  if (x > 0) {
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

onBeforeUnmount(() => {
  stop()
  if (paintFrame !== null) cancelAnimationFrame(paintFrame)
  if (playheadFrame !== null) cancelAnimationFrame(playheadFrame)
  void audioContext?.close()
})

const timeLabel = (samples: number): string => {
  const seconds = samples / (sampleRate.value || 44100)
  return `${seconds.toFixed(3)} s`
}

const hoverInfo = computed(() => {
  const h = hovered.value
  if (!h) return null
  const step = findOwningStep(h)
  return { ...h, step }
})

function findOwningStep(h: { sample: number; channel: number }): unknown | null {
  const meta = fileStore.outputMeta
  if (!meta) return null
  const byte = h.sample * channels.value * bpsBytes.value + h.channel * bpsBytes.value
  const index = meta.byteStepIndex[byte]
  return index === undefined ? null : timeline.steps[index]
}

/** Format the prediction math for the hovered sample's step. */
const hoverStepText = computed(() => {
  const step = hoverInfo.value?.step as
    | { description?: string; type?: string; riceParameter?: number; quotient?: number; remainder?: number; predicted?: number; residual?: number }
    | null
  if (!step || !('description' in step)) return null
  return step.description ?? null
})
</script>

<template>
  <div data-testid="audio-panel" class="flex h-full flex-col gap-3 p-4">
    <header class="flex flex-wrap items-baseline gap-x-6 gap-y-1">
      <h3 class="text-sm font-bold text-slate-200">
        Audio
        <span class="ml-2 text-[11px] font-normal text-slate-500">
          the decoded segment, painted as the timeline walks the steps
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
        @mousemove="onMove"
        @mouseleave="hovered = null"
        @click="onClick"
      />
      <canvas
        ref="playheadRef"
        class="pointer-events-none absolute inset-0 h-full w-full"
        data-testid="playhead-canvas"
      />
    </div>

    <div class="flex shrink-0 flex-wrap items-center gap-3">
      <button
        type="button"
        class="rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-500"
        data-testid="play-button"
        @click="playing ? pause() : play()"
      >
        {{ playing ? '⏸ pause' : '▶ play segment' }}
      </button>
      <span class="font-mono text-[11px] text-slate-400">
        playhead {{ timeLabel(playheadSample) }} / {{ duration.toFixed(2) }} s
      </span>
      <span
        v-if="hoverInfo"
        class="rounded-lg border border-slate-800 bg-slate-900/70 px-3 py-1 font-mono text-[11px] text-sky-300"
        data-testid="audio-hover-info"
      >
        sample {{ hoverInfo.sample.toLocaleString() }} · channel {{ hoverInfo.channel }} · value
        {{ hoverInfo.value }}
      </span>
      <span v-else class="text-[11px] text-slate-600">hover the waveform for exact sample values</span>
    </div>

    <p
      v-if="hoverStepText"
      class="shrink-0 rounded-lg border border-slate-800 bg-slate-900/60 p-2 font-mono text-[11px] leading-relaxed text-slate-300"
      data-testid="audio-hover-step"
    >
      {{ hoverStepText }}
    </p>

    <p class="shrink-0 text-[10px] leading-relaxed text-slate-600">
      Each lane is one channel's waveform (min/max envelope per pixel). The bright part is decoded at
      the current timeline position — scrub and watch it grow; the dim area is still to come. Hover
      for exact values and the prediction math of the step that produced the sample; click a sample
      to jump to its step.
    </p>
  </div>
</template>
