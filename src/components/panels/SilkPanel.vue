<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import type {
  OpusTocStep,
  SilkExcitationStep,
  SilkFlagsStep,
  SilkGainStep,
  SilkIndicesStep,
  SilkLsfStep,
} from '@/lib/steps'
import { opusScopeCursorPacket } from '@/lib/opus/decode-pcm'
import { decodePitchLags } from '@/lib/opus/silk/indices'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const scope = computed(() => {
  const s = fileStore.activeOpusScope
  return fileStore.scopeKind === 'opus' ? s : null
})

/** The packet under the timeline cursor. */
const packet = computed(() => {
  const s = scope.value
  if (!s) return null
  return opusScopeCursorPacket(s, Math.min(timeline.current, s.steps.length - 1))
})

/** The cursor packet's steps up to (and including) the cursor. */
const stepsSoFar = computed(() => {
  const p = packet.value
  if (!p) return []
  const scopeStart = scope.value!.packetStepIndex[p.localIndex]!
  const inPacket = Math.min(timeline.current, scope.value!.steps.length - 1) - scopeStart
  return p.steps.slice(0, Math.max(0, inPacket + 1))
})

/** The packet's TOC step (bandwidth, frame shape). */
const tocStep = computed<OpusTocStep | null>(() => {
  const p = packet.value
  if (!p) return null
  const step = p.steps.find((s) => s.type === 'opus:toc')
  return step && step.type === 'opus:toc' ? step : null
})

const fsKHz = computed(() => {
  const bw = tocStep.value?.bandwidth
  if (bw === 'NB') return 8
  if (bw === 'MB') return 12
  return 16
})

// ---- the frame views, accumulated from the steps walked so far ----

/** One frame of one channel, filling in as its steps land. */
interface FrameView {
  frameIndex: number
  channel: number
  gain?: SilkGainStep
  lsf?: SilkLsfStep
  excitation?: SilkExcitationStep
  indices?: SilkIndicesStep
}

const framesSoFar = computed<FrameView[]>(() => {
  const views: FrameView[] = []
  const perChannel = new Map<number, FrameView>()
  for (const step of stepsSoFar.value) {
    if (step.type === 'silk:gain') {
      const ch = step.channel
      const cur = perChannel.get(ch)
      // A gain step always starts a new frame (the emission order is
      // gain → lsf → excitation → indices per frame).
      const view: FrameView = { frameIndex: cur ? cur.frameIndex + 1 : 0, channel: ch }
      view.gain = step
      views.push(view)
      perChannel.set(ch, view)
    } else if (step.type === 'silk:lsf') {
      const view = perChannel.get(step.channel)
      if (view) view.lsf = step
    } else if (step.type === 'silk:excitation') {
      const view = perChannel.get(step.channel)
      if (view) view.excitation = step
    } else if (step.type === 'silk:indices') {
      const view = perChannel.get(step.channel)
      if (view) view.indices = step
    }
  }
  return views
})

/** The frame the cursor is in (the last one with any step landed). */
const currentFrame = computed<FrameView | null>(() => {
  const list = framesSoFar.value
  return list.length ? list[list.length - 1]! : null
})

/** The channel the cursor is in. */
const currentChannel = computed(() => currentFrame.value?.channel ?? 0)

/** The packet's flags step (VAD + LBRR per frame). */
const flagsStep = computed<SilkFlagsStep | null>(() => {
  const list = stepsSoFar.value.filter((s) => s.type === 'silk:flags')
  return list.length ? (list[list.length - 1] as SilkFlagsStep) : null
})

/** The signal type names, as the chips show them. */
const TYPE_NAMES = ['no activity', 'unvoiced', 'voiced'] as const

/** The pitch lags per subframe for the frames walked so far (voiced
 *  frames only) — [frame][subframe] in samples. */
const pitchTrack = computed(() => {
  return framesSoFar.value.map((f) => {
    if (!f.indices || f.indices.indices.signalType !== 2) return null
    return decodePitchLags(
      f.indices.indices.lagIndex,
      f.indices.indices.contourIndex,
      fsKHz.value,
      f.gain ? f.gain.gains.length : 4,
    )
  })
})

/** The per-frame gains in dB across the packet (for the gain row). */
const gainTrack = computed(() => framesSoFar.value.map((f) => f.gain?.gainsDb ?? null))

const progressLabel = computed(() => {
  const p = packet.value
  if (!p) return ''
  return `${timeline.current - scope.value!.packetStepIndex[p.localIndex]! + 1}/${p.steps.length} steps`
})

// ---- the envelope chart: the LPC spectral envelope + the LSFs ----

const envelopeRef = ref<HTMLCanvasElement | null>(null)
const envelopeHover = ref<{ hz: number; db: number } | null>(null)

/** |1/A(e^{jω}| in dB for a Q12 LPC vector, sampled over 0..fs/2. */
function envelopeDb(a: number[], points: number): number[] {
  const out: number[] = []
  for (let i = 0; i < points; i++) {
    const w = (Math.PI * i) / (points - 1)
    // Horner over z^-1 = e^{-jw}: P(z) = 1 + Σ a_k·z^-k.
    let re = 1
    let im = 0
    for (let k = 0; k < a.length; k++) {
      // (re + j·im) · e^{-jw} + a_k
      const nre = re * Math.cos(w) + im * Math.sin(w)
      const nim = im * Math.cos(w) - re * Math.sin(w)
      re = nre + a[k]! / 4096
      im = nim
    }
    const mag = Math.sqrt(re * re + im * im)
    out.push(-20 * Math.log10(Math.max(mag, 1e-9)))
  }
  return out
}

function drawEnvelope(): void {
  const canvas = envelopeRef.value
  const frame = currentFrame.value
  if (!canvas) return
  const dpr = window.devicePixelRatio || 1
  const w = Math.max(1, Math.floor(canvas.clientWidth))
  const h = Math.max(1, Math.floor(canvas.clientHeight))
  canvas.width = w * dpr
  canvas.height = h * dpr
  const ctx = canvas.getContext('2d')!
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.fillStyle = '#0f172a'
  ctx.fillRect(0, 0, w, h)
  const lsf = frame?.lsf
  if (!lsf) {
    ctx.fillStyle = '#475569'
    ctx.font = '10px ui-monospace, monospace'
    ctx.fillText('the envelope appears as the LSFs decode…', 8, h / 2)
    return
  }
  const fs = fsKHz.value * 1000
  const points = 256
  const dbRange = 40 // dB below the peak
  // The frame's two halves: the interpolated a0 (first half) and the
  // final a1 — the envelope they describe.
  const env0 = envelopeDb(lsf.predCoef[0], points)
  const env1 = envelopeDb(lsf.predCoef[1], points)
  const peak = Math.max(...env1, ...env0)
  const yOf = (db: number) => ((peak - db) / dbRange) * (h - 24)
  const xOf = (i: number) => (i / (points - 1)) * w

  // Frequency grid: 0..fs/2 with nice Hz ticks.
  ctx.strokeStyle = '#1e293b'
  ctx.fillStyle = '#475569'
  ctx.font = '8px ui-monospace, monospace'
  const stepHz = fs > 12000 ? 2000 : 1000
  for (let hz = 0; hz <= fs / 2; hz += stepHz) {
    const x = (hz / (fs / 2)) * w
    ctx.beginPath()
    ctx.moveTo(x + 0.5, 0)
    ctx.lineTo(x + 0.5, h - 14)
    ctx.stroke()
    const label = hz >= 1000 ? `${hz / 1000}k` : `${hz}`
    ctx.fillText(label, x + 2, h - 3)
  }

  const strokeEnv = (env: number[], color: string, dash: number[]) => {
    ctx.strokeStyle = color
    ctx.lineWidth = 1.5
    ctx.setLineDash(dash)
    ctx.beginPath()
    for (let i = 0; i < points; i++) {
      const y = Math.min(h - 24, yOf(env[i]!))
      if (i === 0) ctx.moveTo(xOf(i), y)
      else ctx.lineTo(xOf(i), y)
    }
    ctx.stroke()
    ctx.setLineDash([])
  }
  strokeEnv(env0, '#64748b', [4, 3])
  strokeEnv(env1, '#38bdf8', [])

  // The LSFs: vertical ticks where the two curves agree (every LSF
  // is a zero of A(z) or A(-z) — the envelope's notches).
  const drawLsfs = (nlsf: number[], color: string) => {
    ctx.strokeStyle = color
    ctx.lineWidth = 1
    for (const q of nlsf) {
      const hz = (q / 65536) * fs
      const x = (hz / (fs / 2)) * w
      ctx.beginPath()
      ctx.moveTo(x + 0.5, 0)
      ctx.lineTo(x + 0.5, h - 14)
      ctx.stroke()
    }
  }
  drawLsfs(lsf.nlsf, 'rgba(56, 189, 248, 0.45)')
  if (lsf.interpolated) drawLsfs(lsf.nlsf0, 'rgba(100, 116, 139, 0.35)')

  // The hover crosshair.
  if (envelopeHover.value) {
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.6)'
    ctx.beginPath()
    ctx.moveTo(envelopeHover.value.hz / (fs / 2) * w + 0.5, 0)
    ctx.lineTo(envelopeHover.value.hz / (fs / 2) * w + 0.5, h - 14)
    ctx.stroke()
  }
}

function onEnvelopeHover(event: PointerEvent): void {
  const canvas = envelopeRef.value
  if (!canvas) return
  const rect = canvas.getBoundingClientRect()
  const x = event.clientX - rect.left
  const fs = fsKHz.value * 1000
  const hz = (x / rect.width) * (fs / 2)
  // The current envelope value (a1) at this frequency.
  const frame = currentFrame.value
  let db = NaN
  if (frame?.lsf) {
    const env = envelopeDb(frame.lsf.predCoef[1], 256)
    const i = Math.round((x / rect.width) * 255)
    db = env[Math.max(0, Math.min(255, i))]!
  }
  envelopeHover.value = { hz, db }
}

// ---- the pitch + gain track: per-subframe values across the packet ----

const trackRef = ref<HTMLCanvasElement | null>(null)

function drawTrack(): void {
  const canvas = trackRef.value
  if (!canvas) return
  const dpr = window.devicePixelRatio || 1
  const w = Math.max(1, Math.floor(canvas.clientWidth))
  const h = Math.max(1, Math.floor(canvas.clientHeight))
  canvas.width = w * dpr
  canvas.height = h * dpr
  const ctx = canvas.getContext('2d')!
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.fillStyle = '#0f172a'
  ctx.fillRect(0, 0, w, h)
  if (framesSoFar.value.length === 0) {
    ctx.fillStyle = '#475569'
    ctx.font = '10px ui-monospace, monospace'
    ctx.fillText('pitch + gains appear as the frames decode…', 8, h / 2)
    return
  }
  const frames = framesSoFar.value
  const subs = frames[0]?.gain?.gains.length ?? 4
  const total = frames.length * subs
  const fs = fsKHz.value
  // Pitch: lag → Hz, plotted on a log axis (50..500 Hz).
  const yPitch = (hz: number) => {
    const lo = Math.log2(50)
    const hi = Math.log2(500)
    return h - ((Math.log2(Math.max(50, Math.min(500, hz))) - lo) / (hi - lo)) * (h - 30)
  }
  // The current frame's extent.
  const curFrame = frames.length - 1
  const x0 = (curFrame / frames.length) * w
  ctx.fillStyle = 'rgba(245, 158, 11, 0.06)'
  ctx.fillRect(x0, 0, w / frames.length, h)

  ctx.strokeStyle = '#f59e0b'
  ctx.fillStyle = '#fbbf24'
  ctx.lineWidth = 1.5
  pitchTrack.value.forEach((lags, f) => {
    if (!lags) return
    lags.forEach((lag, s) => {
      const hz = (fs * 1000) / lag
      const x = ((f * subs + s + 0.5) / total) * w
      const y = yPitch(hz)
      ctx.beginPath()
      ctx.arc(x, y, 2, 0, Math.PI * 2)
      ctx.fill()
      if (s > 0) {
        const prev = lags[s - 1]!
        ctx.beginPath()
        ctx.moveTo(((f * subs + s - 0.5) / total) * w, yPitch((fs * 1000) / prev))
        ctx.lineTo(x, y)
        ctx.stroke()
      }
    })
  })

  // Gains: dB bars at the bottom, −10..+40 dB.
  const gY = (db: number) => h - 8 - ((db + 10) / 50) * 26
  gainTrack.value.forEach((gains, f) => {
    if (!gains) return
    gains.forEach((db, s) => {
      const x = ((f * subs + s + 0.5) / total) * w
      ctx.fillStyle = f === curFrame ? '#34d399' : 'rgba(52, 211, 153, 0.5)'
      ctx.fillRect(x - 1, gY(db), 2, h - 8 - gY(db))
    })
  })
  // The gain axis labels.
  ctx.fillStyle = '#475569'
  ctx.font = '8px ui-monospace, monospace'
  ctx.fillText('+30dB', 2, gY(30) + 3)
  ctx.fillText('−10dB', 2, gY(-10) + 3)
  ctx.fillText('50Hz', 2, h - 32)
  ctx.fillText('500Hz', 2, 10)
}

// ---- the excitation + the synthesized speech ----

const pulsesRef = ref<HTMLCanvasElement | null>(null)
const speechRef = ref<HTMLCanvasElement | null>(null)

function drawPulses(): void {
  const canvas = pulsesRef.value
  const step = currentFrame.value?.excitation
  if (!canvas) return
  const dpr = window.devicePixelRatio || 1
  const w = Math.max(1, Math.floor(canvas.clientWidth))
  const h = Math.max(1, Math.floor(canvas.clientHeight))
  canvas.width = w * dpr
  canvas.height = h * dpr
  const ctx = canvas.getContext('2d')!
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.fillStyle = '#0f172a'
  ctx.fillRect(0, 0, w, h)
  ctx.strokeStyle = '#1e293b'
  ctx.beginPath()
  ctx.moveTo(0, h / 2 + 0.5)
  ctx.lineTo(w, h / 2 + 0.5)
  ctx.stroke()
  if (!step) return
  const n = step.pulses.length
  const maxAbs = Math.max(1, ...step.pulses.map((v) => Math.abs(v)))
  const colW = w / n
  for (let i = 0; i < n; i++) {
    const v = step.pulses[i]!
    if (v === 0) continue
    const barH = (Math.abs(v) / maxAbs) * (h / 2 - 4)
    ctx.fillStyle = v > 0 ? '#38bdf8' : '#f87171'
    ctx.fillRect(i * colW, v > 0 ? h / 2 - barH : h / 2, Math.max(1, colW * 0.8), barH)
  }
}

function drawSpeech(): void {
  const canvas = speechRef.value
  const step = currentFrame.value?.excitation
  if (!canvas) return
  const dpr = window.devicePixelRatio || 1
  const w = Math.max(1, Math.floor(canvas.clientWidth))
  const h = Math.max(1, Math.floor(canvas.clientHeight))
  canvas.width = w * dpr
  canvas.height = h * dpr
  const ctx = canvas.getContext('2d')!
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.fillStyle = '#0f172a'
  ctx.fillRect(0, 0, w, h)
  if (!step) {
    ctx.fillStyle = '#475569'
    ctx.font = '10px ui-monospace, monospace'
    ctx.fillText('the synthesized speech appears as the frame decodes…', 8, h / 2)
    return
  }
  const values = step.pcm
  let maxAbs = 0
  for (const v of values) maxAbs = Math.max(maxAbs, Math.abs(v))
  maxAbs = Math.max(1, maxAbs)
  const spp = values.length / w
  ctx.fillStyle = '#a78bfa'
  for (let col = 0; col < w; col++) {
    const i0 = Math.floor(col * spp)
    const i1 = Math.min(values.length, Math.floor((col + 1) * spp) + 1)
    let min = Infinity
    let max = -Infinity
    for (let i = i0; i < i1; i++) {
      const v = values[i]!
      if (v < min) min = v
      if (v > max) max = v
    }
    if (min === Infinity) continue
    const y1 = h / 2 - (max / maxAbs) * (h / 2 - 2)
    const y2 = h / 2 - (min / maxAbs) * (h / 2 - 2)
    ctx.fillRect(col, y1, 1, Math.max(1, y2 - y1))
  }
  // The ms scale.
  ctx.fillStyle = '#475569'
  ctx.font = '8px ui-monospace, monospace'
  const ms = (values.length / (fsKHz.value * 1000)) * 1000
  ctx.fillText(`0 ms`, 2, h - 3)
  ctx.fillText(`${ms.toFixed(0)} ms`, w - 34, h - 3)
}

function redraw(): void {
  drawEnvelope()
  drawTrack()
  drawPulses()
  drawSpeech()
}

let resizeObserver: ResizeObserver | null = null

onMounted(() => {
  resizeObserver = new ResizeObserver(redraw)
  for (const c of [envelopeRef.value, trackRef.value, pulsesRef.value, speechRef.value]) {
    if (c) resizeObserver.observe(c)
  }
  redraw()
})
onBeforeUnmount(() => resizeObserver?.disconnect())

watch(
  [packet, stepsSoFar, envelopeHover],
  redraw,
)
</script>

<template>
  <div data-testid="silk-panel" class="flex h-full flex-col gap-2 overflow-y-auto p-4">
    <template v-if="packet && tocStep && tocStep.mode !== 'celt'">
      <!-- Hybrid packets show the same speech model (their SILK half),
           minus nothing — the CELT tab covers the high band. -->
      <header class="flex flex-wrap items-baseline gap-x-5 gap-y-1">
        <h3 class="text-sm font-bold text-slate-200">
          SILK decode
          <span class="ml-2 text-[11px] font-normal text-slate-500">
            packet #{{ packet.entry.packetIndex }} — the speech model: a pulse excitation shaped by
            the LPC envelope, pitch-predicted when voiced
          </span>
        </h3>
        <span class="font-mono text-[11px] text-slate-400">{{ progressLabel }}</span>
      </header>

      <!-- The frame chips: signal type + VAD + LBRR per frame. -->
      <section class="flex flex-wrap items-center gap-2" data-testid="silk-frames">
        <div
          v-for="(frame, f) in framesSoFar"
          :key="`${frame.frameIndex}-${frame.channel}`"
          class="flex items-center gap-1 rounded-lg border px-2 py-1 font-mono text-[10px]"
          :class="
            f === framesSoFar.length - 1
              ? 'border-amber-500 bg-amber-500/10 text-amber-300'
              : 'border-slate-800 text-slate-400'
          "
        >
          <span>f{{ frame.frameIndex }}·{{ frame.channel === 0 ? 'mid' : 'side' }}</span>
          <span v-if="frame.indices" class="font-semibold">
            {{ TYPE_NAMES[frame.indices.indices.signalType] }}
          </span>
          <span v-else class="text-slate-600">…</span>
          <span v-if="frame.indices && frame.indices.indices.signalType === 2" class="text-amber-300">
            {{ ((fsKHz * 1000) / (pitchTrack[f]?.[0] ?? 1)).toFixed(0) }}Hz
          </span>
        </div>
        <p
          v-if="flagsStep"
          class="font-mono text-[10px] text-slate-500"
          data-testid="silk-flags"
        >
          VAD {{ flagsStep.vads.map((ch) => ch.join('')).join(' / ') }} ·
          LBRR {{ flagsStep.lbrrFlags.map((ch) => ch.join('')).join(' / ') }}
        </p>
      </section>

      <!-- The spectral envelope + LSFs. -->
      <section class="flex min-h-[140px] flex-1 flex-col">
        <h4 class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          LPC envelope &amp; LSFs
          <span class="ml-2 font-normal normal-case text-slate-600">
            the formants (resonance peaks) the filter describes — solid: the frame's second half,
            dashed: the interpolated first half; the ticks are the LSFs (the envelope's notches —
            they interleave with the formants)
          </span>
        </h4>
        <div class="relative min-h-0 flex-1">
          <canvas
            ref="envelopeRef"
            data-testid="silk-envelope"
            class="h-full w-full cursor-crosshair rounded-xl border border-slate-800"
            @pointermove="onEnvelopeHover"
            @pointerleave="envelopeHover = null"
          />
          <p
            v-if="envelopeHover"
            class="pointer-events-none absolute right-2 top-2 rounded bg-slate-950/80 px-2 py-0.5 font-mono text-[10px] text-slate-300"
            data-testid="silk-envelope-tooltip"
          >
            {{ (envelopeHover.hz / 1000).toFixed(2) }} kHz ·
            {{ Number.isNaN(envelopeHover.db) ? '…' : `${envelopeHover.db.toFixed(1)} dB` }}
          </p>
        </div>
      </section>

      <!-- The pitch track + the gains. -->
      <section class="flex shrink-0 flex-col">
        <h4 class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          pitch &amp; gains
          <span class="ml-2 font-normal normal-case text-slate-600">
            the per-subframe pitch (log Hz, amber — unvoiced frames have none) over the per-subframe
            gains (dB, green); the current frame is highlighted
          </span>
        </h4>
        <canvas
          ref="trackRef"
          data-testid="silk-track"
          class="h-24 w-full rounded-xl border border-slate-800"
        />
      </section>

      <!-- The excitation + the speech. -->
      <section class="flex shrink-0 flex-col gap-1">
        <h4 class="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          Excitation &amp; synthesized speech
          <span class="ml-2 font-normal normal-case text-slate-600">
            ch{{ currentChannel }} — the pulse train (the quantized excitation) and the frame it
            produces at {{ fsKHz }} kHz
          </span>
        </h4>
        <canvas
          ref="pulsesRef"
          data-testid="silk-pulses"
          class="h-16 w-full rounded-xl border border-slate-800"
        />
        <canvas
          ref="speechRef"
          data-testid="silk-speech"
          class="h-20 w-full rounded-xl border border-slate-800"
        />
      </section>
    </template>

    <div v-else class="m-auto max-w-md text-center text-xs text-slate-500">
      <p class="font-semibold text-slate-400">No SILK packet open</p>
      <p class="mt-1">
        Open a SILK packet (the speech samples — e.g. "Ogg Opus (SILK)") and its decode becomes the
        timeline; this panel walks the speech model — the LSF envelope, the pitch, the excitation —
        as the steps land.
      </p>
    </div>
  </div>
</template>
