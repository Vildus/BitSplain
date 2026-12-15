<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import type {
  OpusTocStep,
  SilkAudioStep,
  SilkFlagsStep,
  SilkGainStep,
  SilkLsfStep,
  SilkPitchStep,
  SilkSynthesisStep,
  SilkTypeStep,
} from '@/lib/steps'
import { opusScopeCursorPacket } from '@/lib/opus/decode-pcm'
import { nlsf2a } from '@/lib/opus/silk/nlsf'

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

const channels = computed(() => (tocStep.value?.stereo ? 2 : 1))

// ---- the frame views, accumulated from the steps walked so far ----

/** One frame of one channel, filling in as its steps land. */
interface FrameView {
  frameIndex: number
  channel: number
  type?: SilkTypeStep
  /** The latest gain landing — the partial vector grows per subframe. */
  gain?: SilkGainStep
  pitch?: SilkPitchStep
  /** The latest LSF landing — the estimate refines per coefficient,
   *  the final step carrying the exact vector + LPC halves. */
  lsf?: SilkLsfStep
  /** The pulse magnitudes per landed 16-sample block. */
  pulseBlocks: number[][]
  /** The full signed vector (the sign pass's result). */
  pulseSigned?: number[]
  synthesis: Partial<Record<SilkSynthesisStep['stage'], SilkSynthesisStep>>
}

const framesSoFar = computed<FrameView[]>(() => {
  const views: FrameView[] = []
  const perChannel = new Map<number, FrameView>()
  for (const step of stepsSoFar.value) {
    if (step.type === 'silk:type') {
      // The frame's first landing: the signal type read opens the view.
      const ch = step.channel
      const cur = perChannel.get(ch)
      const view: FrameView = {
        frameIndex: cur ? cur.frameIndex + 1 : 0,
        channel: ch,
        pulseBlocks: [],
        synthesis: {},
      }
      view.type = step
      views.push(view)
      perChannel.set(ch, view)
    } else if (step.type === 'silk:gain') {
      const view = perChannel.get(step.channel)
      if (view) view.gain = step
    } else if (step.type === 'silk:pitch') {
      const view = perChannel.get(step.channel)
      if (view) view.pitch = step
    } else if (step.type === 'silk:lsf') {
      const view = perChannel.get(step.channel)
      if (view) view.lsf = step
    } else if (step.type === 'silk:pulses') {
      const view = perChannel.get(step.channel)
      if (!view) continue
      if (step.stage === 'block') {
        view.pulseBlocks[step.blockIndex ?? 0] = step.pulses
      } else {
        view.pulseSigned = step.pulses
      }
    } else if (step.type === 'silk:synthesis') {
      const view = perChannel.get(step.channel)
      if (view) view.synthesis[step.stage] = step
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

/** The audio-path steps of the frames walked so far, per frame. */
const audioByFrame = computed<Map<number, { msLr?: SilkAudioStep; resample?: SilkAudioStep }>>(() => {
  const map = new Map<number, { msLr?: SilkAudioStep; resample?: SilkAudioStep }>()
  for (const step of stepsSoFar.value) {
    if (step.type !== 'silk:audio') continue
    const cur = map.get(step.frameIndex) ?? {}
    if (step.stage === 'ms-lr') cur.msLr = step
    else cur.resample = step
    map.set(step.frameIndex, cur)
  }
  return map
})

/** The current frame's audio-path chunk (the resample step's output). */
const currentAudio = computed(() => audioByFrame.value.get(currentFrame.value?.frameIndex ?? -1) ?? null)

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
  return framesSoFar.value.map((f) => f.pitch?.lags ?? null)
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

  const strokeEnv = (env: number[], peak: number, color: string, dash: number[]) => {
    const yOf = (db: number) => ((peak - db) / dbRange) * (h - 24)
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

  if (lsf.stage !== 'final') {
    // The estimate refining: the landed coefficients exact, the unread
    // at their predicted values — the curve sharpens per landing.
    const a1 = nlsf2a(lsf.nlsfSoFar!, lsf.nlsfSoFar!.length)
    const env = envelopeDb(a1, points)
    const peak = Math.max(...env)
    strokeEnv(env, peak, '#38bdf8', [])
    drawLsfs(lsf.nlsfSoFar!, 'rgba(56, 189, 248, 0.45)')
  } else {
    // The final: the frame's two halves — the interpolated a0 (first
    // half) and the exact a1.
    const env0 = envelopeDb(lsf.predCoef![0], points)
    const env1 = envelopeDb(lsf.predCoef![1], points)
    const peak = Math.max(...env1, ...env0)
    strokeEnv(env0, peak, '#64748b', [4, 3])
    strokeEnv(env1, peak, '#38bdf8', [])
    drawLsfs(lsf.nlsf!, 'rgba(56, 189, 248, 0.45)')
    if (lsf.interpolated) drawLsfs(lsf.nlsf0!, 'rgba(100, 116, 139, 0.35)')
  }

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
    const a =
      frame.lsf.stage === 'final'
        ? frame.lsf.predCoef![1]
        : nlsf2a(frame.lsf.nlsfSoFar!, frame.lsf.nlsfSoFar!.length)
    const env = envelopeDb(a, 256)
    const i = Math.round((x / rect.width) * 255)
    db = env[Math.max(0, Math.min(255, i))]!
  }
  envelopeHover.value = { hz, db }
}

// ---- the pitch and the gains: two panels, each with its own axis ----

const pitchRef = ref<HTMLCanvasElement | null>(null)
const gainsRef = ref<HTMLCanvasElement | null>(null)

function drawPitch(): void {
  const canvas = pitchRef.value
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
  const frames = framesSoFar.value
  // The axis: log scale, 50..500 Hz, labels on the left.
  const lo = Math.log2(50)
  const hi = Math.log2(500)
  const yPitch = (hz: number) =>
    h - 6 - ((Math.log2(Math.max(50, Math.min(500, hz))) - lo) / (hi - lo)) * (h - 22)
  ctx.strokeStyle = '#1e293b'
  for (const hz of [50, 100, 200, 500]) {
    ctx.beginPath()
    ctx.moveTo(24, yPitch(hz) + 0.5)
    ctx.lineTo(w, yPitch(hz) + 0.5)
    ctx.stroke()
  }
  ctx.fillStyle = '#475569'
  ctx.font = '8px ui-monospace, monospace'
  for (const hz of [50, 100, 200, 500]) {
    ctx.fillText(`${hz}`, 2, yPitch(hz) + 3)
  }
  ctx.fillText('Hz', 2, 9)
  if (frames.length === 0) {
    ctx.fillText('pitch appears as the frames decode…', 30, h / 2)
    return
  }
  // NB: the subframe count comes from the TOC's frame duration — the
  // partial gain vector grows as the subframes land, which would
  // rescale the axis mid-frame.
  const subs = tocStep.value && tocStep.value.frameDurationMs <= 10 ? 2 : 4
  const total = frames.length * subs
  const fs = fsKHz.value
  const curFrame = frames.length - 1
  // The current frame's extent.
  ctx.fillStyle = 'rgba(245, 158, 11, 0.06)'
  ctx.fillRect((curFrame / frames.length) * w, 0, w / frames.length, h)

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
}

function drawGains(): void {
  const canvas = gainsRef.value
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
  const frames = framesSoFar.value
  // The axis: 0..90 dB true dB — the codec's own quantizer spans
  // 2..88 dB (64 levels, ~1.36 dB/step), so the whole legal range
  // fits with headroom and quiet/loud frames compare honestly.
  const gY = (db: number) => h - 8 - (Math.min(Math.max(db, 0), 90) / 90) * (h - 20)
  ctx.strokeStyle = '#1e293b'
  for (const db of [0, 20, 40, 60, 80]) {
    ctx.beginPath()
    ctx.moveTo(24, gY(db) + 0.5)
    ctx.lineTo(w, gY(db) + 0.5)
    ctx.stroke()
  }
  ctx.fillStyle = '#475569'
  ctx.font = '8px ui-monospace, monospace'
  for (const db of [0, 20, 40, 60, 80]) {
    ctx.fillText(`${db}`, 2, gY(db) + 3)
  }
  ctx.fillText('dB', 2, 9)
  if (frames.length === 0) {
    ctx.fillText('gains appear as the frames decode…', 30, h / 2)
    return
  }
  // NB: the subframe count comes from the TOC's frame duration — the
  // partial gain vector grows as the subframes land, which would
  // rescale the axis mid-frame.
  const subs = tocStep.value && tocStep.value.frameDurationMs <= 10 ? 2 : 4
  const total = frames.length * subs
  const curFrame = frames.length - 1
  ctx.fillStyle = 'rgba(52, 211, 153, 0.06)'
  ctx.fillRect((curFrame / frames.length) * w, 0, w / frames.length, h)
  gainTrack.value.forEach((gains, f) => {
    if (!gains) return
    gains.forEach((db, s) => {
      const x = ((f * subs + s + 0.5) / total) * w
      ctx.fillStyle = f === curFrame ? '#34d399' : 'rgba(52, 211, 153, 0.5)'
      ctx.fillRect(x - 1, gY(db), 2, h - 8 - gY(db))
    })
  })
}

// ---- the excitation pulses (stems — one bar per sample) ----

const pulsesRef = ref<HTMLCanvasElement | null>(null)

function drawPulses(): void {
  const canvas = pulsesRef.value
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
  ctx.strokeStyle = '#1e293b'
  ctx.beginPath()
  ctx.moveTo(0, h / 2 + 0.5)
  ctx.lineTo(w, h / 2 + 0.5)
  ctx.stroke()
  if (!frame) return
  const signed = frame.pulseSigned
  if (signed) {
    // The sign pass completed the vector — the final blue/red stems.
    const maxAbs = Math.max(1, ...signed.map((v) => Math.abs(v)))
    const colW = w / signed.length
    for (let i = 0; i < signed.length; i++) {
      const v = signed[i]!
      if (v === 0) continue
      const barH = (Math.abs(v) / maxAbs) * (h / 2 - 4)
      ctx.fillStyle = v > 0 ? '#38bdf8' : '#f87171'
      ctx.fillRect(i * colW, v > 0 ? h / 2 - barH : h / 2, Math.max(1, colW * 0.8), barH)
    }
    return
  }
  // The blocks landing one at a time — magnitudes only, the signs
  // come later (a neutral slate until then).
  const n = frame.pulseBlocks.length * 16
  if (n === 0) return
  let maxAbs = 1
  for (const block of frame.pulseBlocks) {
    for (const v of block) maxAbs = Math.max(maxAbs, Math.abs(v))
  }
  const colW = w / n
  for (let b = 0; b < frame.pulseBlocks.length; b++) {
    const block = frame.pulseBlocks[b]!
    for (let i = 0; i < 16; i++) {
      const v = block[i]!
      if (v === 0) continue
      const barH = (Math.abs(v) / maxAbs) * (h / 2 - 4)
      ctx.fillStyle = '#64748b'
      ctx.fillRect((b * 16 + i) * colW, h / 2 - barH, Math.max(1, colW * 0.8), barH)
    }
  }
}

// ---- the staged synthesis: excitation → pitch → LPC output ----

const speechRef = ref<HTMLCanvasElement | null>(null)

type SynStage = SilkSynthesisStep['stage']
const SYN_STAGES: SynStage[] = ['excitation', 'ltp', 'xq']
const SYN_LABELS: Record<SynStage, string> = {
  excitation: 'excitation',
  ltp: 'after pitch',
  xq: 'output',
}

/** The stage under the cursor: the last synthesis stage reached for
 *  the current frame + channel (null before synthesis starts). */
const activeSynStage = computed<SynStage | null>(() => {
  const f = currentFrame.value
  if (!f) return null
  for (const stage of [...SYN_STAGES].reverse()) {
    if (f.synthesis[stage]) return stage
  }
  return null
})

/** Manually pick a stage: jump the timeline to that stage's step of
 *  the current frame (the first frame that has it, if early). */
function selectSynStage(stage: SynStage): void {
  const p = packet.value
  const s = scope.value
  if (!p || !s) return
  const wantFrame = currentFrame.value?.frameIndex ?? 0
  let local = p.steps.findIndex(
    (st) => st.type === 'silk:synthesis' && st.stage === stage && st.frameIndex === wantFrame,
  )
  if (local < 0) {
    local = p.steps.findIndex((st) => st.type === 'silk:synthesis' && st.stage === stage)
  }
  if (local < 0) return
  timeline.goTo(s.packetStepIndex[p.localIndex]! + local)
}

/**
 * Draw a signal into a canvas lane: a connected polyline when there
 * are fewer samples than ~1.5 pixels each (a frame at the internal
 * rate), the min/max envelope beyond (dense 48 kHz chunks) — never
 * the dotted half-empty columns a naive envelope gives at low
 * sample counts.
 */
function drawSignal(
  ctx: CanvasRenderingContext2D,
  values: number[],
  x0: number,
  w: number,
  mid: number,
  half: number,
  color: string,
): void {
  if (values.length === 0) return
  let maxAbs = 0
  for (const v of values) maxAbs = Math.max(maxAbs, Math.abs(v))
  maxAbs = Math.max(1, maxAbs)
  const spp = values.length / Math.max(1, w)
  ctx.fillStyle = color
  if (spp < 1.5) {
    // A connected line: every sample gets its own x.
    ctx.strokeStyle = color
    ctx.lineWidth = 1.25
    ctx.beginPath()
    for (let i = 0; i < values.length; i++) {
      const x = x0 + (i / values.length) * w
      const y = mid - (values[i]! / maxAbs) * (half - 2)
      if (i === 0) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    }
    ctx.stroke()
    return
  }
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
    const y1 = mid - (max / maxAbs) * (half - 2)
    const y2 = mid - (min / maxAbs) * (half - 2)
    ctx.fillRect(x0 + col, y1, 1, Math.max(1, y2 - y1))
  }
}

function drawSpeech(): void {
  const canvas = speechRef.value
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
  const stage = activeSynStage.value
  const step = stage ? currentFrame.value?.synthesis[stage] : null
  if (!step) {
    ctx.fillStyle = '#475569'
    ctx.font = '10px ui-monospace, monospace'
    ctx.fillText('the synthesis appears once the pulses have been read…', 8, h / 2)
    return
  }
  drawSignal(ctx, step.values, 0, w, h / 2, h / 2, '#a78bfa')
  // The ms scale.
  ctx.fillStyle = '#475569'
  ctx.font = '8px ui-monospace, monospace'
  const ms = (step.values.length / (fsKHz.value * 1000)) * 1000
  ctx.fillText(`0 ms`, 2, h - 3)
  ctx.fillText(`${ms.toFixed(0)} ms`, w - 34, h - 3)
}

/** The LTP tap strip: the pitch predictor's 5 coefficients per
 *  subframe — the b[] that weight the lag-delayed history in
 *  afterPitch[n] = excitation[n] + Σ b[j]·afterPitch[n − lag + 2 − j].
 *  Lands with the 'after pitch' stage; unvoiced frames have none. */
const ltpRef = ref<HTMLCanvasElement | null>(null)

function drawLtp(): void {
  const canvas = ltpRef.value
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
  const step = currentFrame.value?.synthesis.ltp
  const taps = step?.ltpTaps
  ctx.font = '8px ui-monospace, monospace'
  if (!taps || taps.length === 0) {
    ctx.fillStyle = '#475569'
    ctx.fillText(
      step ? 'unvoiced — no pitch predictor' : 'the taps land with the after-pitch stage…',
      8,
      h / 2 - 3,
    )
    return
  }
  // One group per subframe: 5 centered bars (Q14, signed) + the lag
  // in samples at the internal rate.
  const gw = w / taps.length
  let maxAbs = 1
  for (const g of taps) for (const v of g.b) maxAbs = Math.max(maxAbs, Math.abs(v))
  for (let g = 0; g < taps.length; g++) {
    const { lag, b } = taps[g]!
    const bw = gw / b.length
    for (let i = 0; i < b.length; i++) {
      const v = b[i]!
      if (v === 0) continue
      const barH = (Math.abs(v) / maxAbs) * (h / 2 - 12)
      ctx.fillStyle = v > 0 ? '#38bdf8' : '#f87171'
      ctx.fillRect(
        g * gw + i * bw + bw * 0.15,
        v > 0 ? h / 2 - barH : h / 2,
        Math.max(1, bw * 0.7),
        barH,
      )
    }
    ctx.fillStyle = '#64748b'
    ctx.fillText(`lag ${lag}`, g * gw + 2, 8)
  }
}

// ---- the audio path: MS→LR and the resampled 48 kHz chunk ----

const mslrRef = ref<HTMLCanvasElement | null>(null)
const resampleRef = ref<HTMLCanvasElement | null>(null)

function drawMslr(): void {
  const canvas = mslrRef.value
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
  const step = currentAudio.value?.msLr
  if (!step) {
    ctx.fillStyle = '#475569'
    ctx.font = '10px ui-monospace, monospace'
    ctx.fillText('L/R appear after the frame decodes…', 8, h / 2)
    return
  }
  const laneH = h / 2
  const left: number[] = []
  const right: number[] = []
  for (let i = 0; i < step.values.length; i += 2) {
    left.push(step.values[i]!)
    right.push(step.values[i + 1]!)
  }
  drawSignal(ctx, left, 0, w, laneH / 2, laneH / 2, '#38bdf8')
  drawSignal(ctx, right, 0, w, laneH / 2 + laneH, laneH / 2, '#c084fc')
}

function drawResample(): void {
  const canvas = resampleRef.value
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
  const step = currentAudio.value?.resample
  if (!step) {
    ctx.fillStyle = '#475569'
    ctx.font = '10px ui-monospace, monospace'
    ctx.fillText('the 48 kHz output appears after the frame decodes…', 8, h / 2)
    return
  }
  const cc = channels.value
  const laneH = h / cc
  for (let ch = 0; ch < cc; ch++) {
    const lane: number[] = []
    for (let i = ch; i < step.values.length; i += cc) lane.push(step.values[i]!)
    drawSignal(ctx, lane, 0, w, (ch + 0.5) * laneH, laneH / 2, ch === 0 ? '#38bdf8' : '#c084fc')
  }
  // The ms scale — this chunk spans the frame's share of the packet.
  ctx.fillStyle = '#475569'
  ctx.font = '8px ui-monospace, monospace'
  const ms = (step.values.length / cc / 48) | 0
  ctx.fillText(`@${(step.sampleStart / 48).toFixed(1)} ms`, 2, h - 3)
  ctx.fillText(`+${ms} ms`, w - 34, h - 3)
}

function redraw(): void {
  drawEnvelope()
  drawPitch()
  drawGains()
  drawPulses()
  drawSpeech()
  drawLtp()
  drawMslr()
  drawResample()
}

let resizeObserver: ResizeObserver | null = null

onMounted(() => {
  resizeObserver = new ResizeObserver(redraw)
  for (const c of [
    envelopeRef.value,
    pitchRef.value,
    gainsRef.value,
    pulsesRef.value,
    speechRef.value,
    ltpRef.value,
    mslrRef.value,
    resampleRef.value,
  ]) {
    if (c) resizeObserver.observe(c)
  }
  redraw()
})
onBeforeUnmount(() => resizeObserver?.disconnect())

watch(
  [packet, stepsSoFar, envelopeHover, activeSynStage],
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
              ? 'border-sky-500/60 bg-sky-500/10 text-sky-200'
              : 'border-slate-700 bg-slate-900/60 text-slate-400'
          "
        >
          <span class="text-slate-500">f{{ frame.frameIndex }}</span>
          <span v-if="frame.type">{{ TYPE_NAMES[frame.type.signalType] }}</span>
          <span v-else class="text-slate-600">…</span>
          <span v-if="frame.pitch" class="text-amber-300">
            {{ Math.round((fsKHz * 1000) / (frame.pitch.lags[0] ?? 1)) }} Hz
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

      <!-- The pitch and the gains: side by side, each with its own axis. -->
      <section class="grid shrink-0 grid-cols-2 gap-2">
        <div class="flex flex-col">
          <h4 class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
            pitch
            <span class="ml-1 font-normal normal-case text-slate-600">
              per subframe, log Hz — voiced frames only
            </span>
          </h4>
          <canvas
            ref="pitchRef"
            data-testid="silk-pitch"
            class="h-24 w-full rounded-xl border border-slate-800"
          />
        </div>
        <div class="flex flex-col">
          <h4 class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
            gains
            <span class="ml-1 font-normal normal-case text-slate-600">
              per subframe, dB — the scale each half-frame applies
            </span>
          </h4>
          <canvas
            ref="gainsRef"
            data-testid="silk-gains"
            class="h-24 w-full rounded-xl border border-slate-800"
          />
        </div>
      </section>

      <!-- The excitation pulses. -->
      <section class="flex shrink-0 flex-col gap-1">
        <h4 class="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          Excitation pulses
          <span class="ml-2 font-normal normal-case text-slate-600">
            ch{{ currentChannel }} — the quantized amplitudes, one stem per sample, landing the
            moment their bits are read
          </span>
        </h4>
        <canvas
          ref="pulsesRef"
          data-testid="silk-pulses"
          class="h-16 w-full rounded-xl border border-slate-800"
        />
      </section>

      <!-- The staged synthesis. -->
      <section class="flex shrink-0 flex-col gap-1">
        <h4 class="flex flex-wrap items-baseline gap-x-3 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          Synthesis — excitation → pitch prediction → LPC output
          <span class="font-normal normal-case text-slate-600">
            ch{{ currentChannel }} at {{ fsKHz }} kHz · click a stage to jump there
          </span>
          <span class="ml-auto flex items-center gap-1">
            <button
              v-for="stage in SYN_STAGES"
              :key="stage"
              type="button"
              :data-testid="`silk-synthesis-stage-${stage}`"
              class="rounded px-1.5 py-0.5 text-[9px]"
              :class="
                activeSynStage === stage
                  ? 'bg-slate-600 font-semibold text-slate-100'
                  : 'bg-slate-800 text-slate-400 hover:bg-slate-700'
              "
              :title="`Jump the timeline to this frame's ${SYN_LABELS[stage]} step`"
              @click="selectSynStage(stage)"
            >
              {{ SYN_LABELS[stage] }}
            </button>
          </span>
        </h4>
        <p class="font-mono text-[9px] text-slate-500" data-testid="silk-synthesis-formula">
          excitation + pitch prediction (5 LTP taps × the lag-delayed history) → the envelope's
          1/A formant filter → × subframe gain → output
        </p>
        <canvas
          ref="speechRef"
          data-testid="silk-speech"
          class="h-20 w-full rounded-xl border border-slate-800"
        />
        <canvas
          ref="ltpRef"
          data-testid="silk-ltp"
          class="h-14 w-full rounded-xl border border-slate-800"
        />
      </section>

      <!-- The audio path: what the audio tab receives for this frame. -->
      <section class="flex shrink-0 flex-col gap-1">
        <h4 class="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          Audio path — {{ channels === 2 ? 'mid/side → L/R, then' : '' }} {{ fsKHz }} kHz → 48 kHz
          <span class="ml-2 font-normal normal-case text-slate-600">
            frame {{ currentFrame?.frameIndex ?? 0 }}'s chunk of the packet's output — what the
            audio tab receives{{ tocStep.mode === 'hybrid' ? ' (before CELT\'s high band adds on)' : '' }}
          </span>
        </h4>
        <canvas
          v-if="channels === 2"
          ref="mslrRef"
          data-testid="silk-mslr"
          class="h-14 w-full rounded-xl border border-slate-800"
        />
        <canvas
          ref="resampleRef"
          data-testid="silk-resampled"
          class="h-16 w-full rounded-xl border border-slate-800"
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
