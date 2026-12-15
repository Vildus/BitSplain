<script setup lang="ts">
import { stepDescription } from '@/lib/step-description'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { eband5ms, eMeans, NB_EBANDS } from '@/lib/opus/celt/tables'
import type { CeltBandStep, CeltPvqStep, CeltSynthesisStep } from '@/lib/steps'
import { opusScopeCursorPacket } from '@/lib/opus/decode-pcm'
import {
  clampView,
  fitView,
  pan,
  pixelOfSample,
  sampleAtPixel,
  zoomAt,
  type WaveView,
} from '@/lib/audio/wave-view'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const scope = computed(() => {
  const s = fileStore.activeOpusScope
  return fileStore.scopeKind === 'opus' ? s : null
})

/** The packet under the timeline cursor (its steps are a slice of the
 *  segment scope's). */
const packet = computed(() => {
  const s = scope.value
  if (!s) return null
  return opusScopeCursorPacket(s, Math.min(timeline.current, s.steps.length - 1))
})

/** The cursor packet's steps up to (and including) the timeline cursor —
 *  the decode state to visualize. */
const stepsSoFar = computed(() => {
  const p = packet.value
  if (!p) return []
  const scopeStart = scope.value!.packetStepIndex[p.localIndex]!
  const inPacket = Math.min(timeline.current, scope.value!.steps.length - 1) - scopeStart
  return p.steps.slice(0, Math.max(0, inPacket + 1))
})

const bandsDone = computed(() =>
  stepsSoFar.value.filter((s): s is CeltBandStep => s.type === 'celt:band'),
)

// ---- the energy envelope: the opening's per-band energies, building up ----

/** The latest energy value per (channel, band) decoded so far. */
const energyState = computed(() => {
  const perChannel: number[][] = []
  const channels = packet.value?.entry.frames.length
    ? Math.max(1, packet.value.entry.frames[0]!.energies.length / NB_EBANDS)
    : 1
  for (let c = 0; c < channels; c++) perChannel.push(new Array<number>(NB_EBANDS).fill(NaN))
  for (const step of stepsSoFar.value) {
    if (step.type === 'celt:energy') perChannel[step.channel]![step.band] = step.energy
  }
  return perChannel
})

/** The latest energy step — the one being decoded now. */
const currentEnergy = computed(() => {
  const list = stepsSoFar.value.filter((s) => s.type === 'celt:energy')
  return list.length ? list[list.length - 1]! : null
})

/** The allocation summary, once decoded. */
const allocationStep = computed(() => {
  const list = stepsSoFar.value.filter((s) => s.type === 'celt:allocation')
  return list.length ? list[list.length - 1]! : null
})

/** The dynalloc boosts per band, filled as the opening walks them
 *  (Q3 bits) — unlike the allocation, these land band by band. */
const boostState = computed(() => {
  const boosts = new Array<number>(NB_EBANDS).fill(NaN)
  for (const step of stepsSoFar.value) {
    if (step.type === 'celt:boost') boosts[step.band] = step.boost
  }
  return boosts
})

/** The loudest boost so far — normalises the mini-row's fill. */
const maxBoost = computed(() => {
  let max = 0
  for (const b of boostState.value) if (!Number.isNaN(b) && b > max) max = b
  return Math.max(max, 1)
})

/** The energy bar height for a value in log2 units (−12…+6). */
function energyY(e: number): number {
  const t = Math.min(1, Math.max(0, (e + 12) / 18))
  return t
}

/** Vue's `v-for="n in N"` is 1-BASED — the band indices are 0-based. */
const ENERGY_BANDS = Array.from({ length: NB_EBANDS }, (_, i) => i)

/** The first CELT-coded band: hybrid packets start at 17 — SILK codes
 *  the speech band (0–8 kHz) below it, so those bars stay empty. */
const celtStart = computed(() => (packet.value?.entry.mode === 'hybrid' ? 17 : 0))

/** The hovered energy band (floating tooltip + column highlight). */
const energyHoverBand = ref<number | null>(null)

/** The energy tooltip's readout for the hovered band. */
const energyTooltip = computed(() => {
  const band = energyHoverBand.value
  if (band === null) return null
  const e = energyState.value[0]?.[band] ?? NaN
  const gain = effectiveGain.value[0]?.[band] ?? NaN
  return {
    band,
    hz: `${bandHz(band)}–${bandHz(band + 1)} Hz`,
    energy: Number.isNaN(e) ? '…' : e.toFixed(2),
    gain: Number.isNaN(gain) ? '…' : `${gain.toFixed(2)}×`,
    bits: allocationStep.value ? `${(allocationStep.value.bits[band] ?? 0) >> 3} bits` : '',
  }
})

/** Hz axis labels under the energy chart, at the band boundaries. */
const ENERGY_HZ_LABELS = [0, 5, 10, 20, 40, 80, 100].map((e) => ({
  // Position: e units of the 100-unit band axis (columns are proportional).
  leftPct: e,
  hz: e * 200,
}))

/** The effective LINEAR gain per band: 2^(E + eMean) — what actually
 *  multiplies the shapes at denormalise. Log-flat bars hide this: one
 *  log2 unit = 2×, and eMeans adds a fixed per-band tilt. */
const effectiveGain = computed(() =>
  energyState.value.map((ch) =>
    ch.map((e, b) => (Number.isNaN(e) ? NaN : Math.pow(2, Math.min(32, e + eMeans[b]!)))),
  ),
)

/** The max decoded gain — normalizes the linear row's heights. */
const maxGain = computed(() => {
  let max = 0
  for (const row of effectiveGain.value) for (const g of row) if (!Number.isNaN(g) && g > max) max = g
  return max
})
const currentPvq = computed<CeltPvqStep | null>(() => {
  const list = stepsSoFar.value.filter((s): s is CeltPvqStep => s.type === 'celt:pvq')
  return list.length ? list[list.length - 1]! : null
})

/** The PVQ steps per band, from the steps walked so far. */
const pvqByBand = computed(() => {
  const byBand = new Map<number, CeltPvqStep[]>()
  for (const step of stepsSoFar.value) {
    if (step.type === 'celt:pvq') {
      const list = byBand.get(step.band) ?? []
      list.push(step)
      byBand.set(step.band, list)
    }
  }
  return byBand
})

/** The band currently decoding: it has PVQ leaves landed but no band
 *  step yet — its shape is filling in leaf by leaf. */
const inProgressBand = computed(() => {
  const last = currentPvq.value
  if (!last) return null
  if (bandsDone.value.some((b) => b.band === last.band)) return null
  return { band: last.band, leaves: pvqByBand.value.get(last.band) ?? [] }
})

/** Whether leaf samples paint at their true frequency positions: in
 *  transient frames every band decodes in a tf-rearranged domain
 *  (Hadamard permutations + haar mixes) that the band step undoes —
 *  there, leaves only trace, and the band paints at completion. */
const leavesPaintExact = computed(() => !(allocationStep.value?.isTransient ?? false))
const synStages = computed(() =>
  stepsSoFar.value.filter((s): s is CeltSynthesisStep => s.type === 'celt:synthesis'),
)
type SynStage = CeltSynthesisStep['stage']

/** The stages this packet's synthesis walks, in emission order. */
const synStageOptions = computed<SynStage[]>(() => {
  const p = packet.value
  if (!p) return []
  const out: SynStage[] = []
  for (const s of p.steps) {
    if (s.type === 'celt:synthesis' && !out.includes(s.stage)) out.push(s.stage)
  }
  return out
})

/** The stage under the timeline cursor: the last synthesis step
 *  reached (null before synthesis starts). */
const activeSynStage = computed<SynStage | null>(() => {
  const list = synStages.value
  return list.length ? list[list.length - 1]!.stage : null
})

/** ONE stage at a time: the active stage, one lane per channel. */
const synLanes = computed<CeltSynthesisStep[]>(() => {
  const stage = activeSynStage.value
  if (!stage) return []
  const perChannel = new Map<number, CeltSynthesisStep>()
  for (const step of synStages.value) {
    if (step.stage === stage) perChannel.set(step.channel, step)
  }
  return [...perChannel.entries()].sort((a, b) => a[0] - b[0]).map(([, s]) => s)
})

/** The samples on the synthesis axis (all stages share the length). */
const synCount = computed(() => synLanes.value[0]?.values.length ?? 960)

/** Manually pick a stage: jump the timeline to that stage's first step
 *  in the current packet — the selector stays synced with the cursor
 *  (it IS the cursor's stage; the jump is what switches it). */
function selectSynStage(stage: SynStage): void {
  const p = packet.value
  const s = scope.value
  if (!p || !s) return
  const local = p.steps.findIndex(
    (st) => st.type === 'celt:synthesis' && st.stage === stage,
  )
  if (local < 0) return
  timeline.goTo(s.packetStepIndex[p.localIndex]! + local)
}

/** Band edge in Hz. */
function bandHz(band: number): number {
  return eband5ms[band]! * 200
}

// ---- the spectrum: decoded bands' unit norms, building up ----

const spectrumRef = ref<HTMLCanvasElement | null>(null)
const spectrumHover = ref<{ band: number; hz: string; value: number } | null>(null)

/** The full spectrum axis: bins 0..800 = 0..20 kHz (25 Hz/bin). */
const TOTAL_BINS = 8 * eband5ms[NB_EBANDS]!

/** Independent zoom state for the spectrum canvas (bins). */
const spectrumView = ref<WaveView>(fitView(TOTAL_BINS))
/** The crosshair x (CSS px) while hovering, for redraw. */
const spectrumHoverX = ref<number | null>(null)

/** Independent zoom state for the synthesis canvas (frame samples). */
const synView = ref<WaveView>(fitView(960))
/** The synthesis hover: x (CSS px) + the lane index, for the crosshair. */
const synHover = ref<{ x: number; lane: number } | null>(null)

/** Reset both views when the packet changes (frame sizes vary). */
watch(
  () => packet.value?.entry.packetIndex,
  () => {
    spectrumView.value = fitView(TOTAL_BINS)
    synView.value = fitView(synCount.value)
  },
)

/** The norms of each decoded band, per channel (from the band steps). */
const decodedBands = computed(() => bandsDone.value)

/** Zoom the spectrum around the cursor. */
function onSpectrumWheel(event: WheelEvent): void {
  const canvas = spectrumRef.value
  if (!canvas) return
  event.preventDefault()
  const rect = canvas.getBoundingClientRect()
  const fraction = (event.clientX - rect.left) / rect.width
  spectrumView.value = zoomAt(spectrumView.value, fraction, event.deltaY < 0 ? 1 : -1, TOTAL_BINS)
}

/** Drag-to-pan state, shared per canvas. */
let spectrumDragging = false
let spectrumDragX = 0

function onSpectrumPointerDown(event: PointerEvent): void {
  spectrumDragging = true
  spectrumDragX = event.clientX
  const target = event.currentTarget
  if (target instanceof HTMLElement) target.setPointerCapture(event.pointerId)
}

function onSpectrumPointerMove(event: PointerEvent): void {
  if (spectrumDragging) {
    const canvas = spectrumRef.value
    if (!canvas) return
    const rect = canvas.getBoundingClientRect()
    const delta = ((event.clientX - spectrumDragX) / rect.width) * spectrumView.value.visible
    spectrumDragX = event.clientX
    spectrumView.value = pan(spectrumView.value, delta, TOTAL_BINS)
  }
  onSpectrumHover(event)
}

function onSpectrumPointerUp(): void {
  spectrumDragging = false
}

/** Reset the spectrum view (button + double-click). */
function resetSpectrumView(): void {
  spectrumView.value = fitView(TOTAL_BINS)
}

/** Reset the synthesis view. */
function resetSynView(): void {
  synView.value = fitView(synCount.value)
}

/** The spectrum view is zoomed in (controls the reset button's hint). */
const spectrumZoomed = computed(() => spectrumView.value.visible < TOTAL_BINS * 0.99)
const synZoomed = computed(() => synView.value.visible < synCount.value * 0.99)

function drawSpectrum(): void {
  const canvas = spectrumRef.value
  const p = packet.value
  if (!canvas || !p) return
  const dpr = window.devicePixelRatio || 1
  const w = Math.max(1, Math.floor(canvas.clientWidth))
  const h = Math.max(1, Math.floor(canvas.clientHeight))
  canvas.width = w * dpr
  canvas.height = h * dpr
  const ctx = canvas.getContext('2d')!
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.fillStyle = '#0f172a'
  ctx.fillRect(0, 0, w, h)

  const v = clampView(spectrumView.value, TOTAL_BINS)
  const binW = Math.max(1, w / v.visible) // pixels per bin
  // Band separators + labels (visible bands only, when they fit).
  ctx.strokeStyle = '#1e293b'
  ctx.fillStyle = '#475569'
  ctx.font = '8px ui-monospace, monospace'
  for (let band = 0; band <= NB_EBANDS; band++) {
    const x = pixelOfSample(v, 8 * eband5ms[band]!, w)
    if (x < -1 || x > w + 1) continue
    ctx.beginPath()
    ctx.moveTo(x + 0.5, 0)
    ctx.lineTo(x + 0.5, h - 10)
    ctx.stroke()
    if (band < NB_EBANDS && pixelOfSample(v, 8 * eband5ms[band + 1]!, w) - x > 26) {
      ctx.fillText(`${bandHz(band) / 1000}k`, x + 2, h - 2)
    }
  }
  // The decoded bands' norms: one lane per channel, stems per bin.
  const channels = Math.max(
    decodedBands.value[0]?.norms.length ?? 1,
    packet.value.entry.frames[0] ? packet.value.entry.frames[0].energies.length / NB_EBANDS : 1,
  )
  const laneH = (h - 10) / channels
  const visLo = Math.floor(v.start)
  const visHi = Math.ceil(v.start + v.visible)
  for (const bandStep of decodedBands.value) {
    const bandLo = 8 * eband5ms[bandStep.band]!
    const bandHi = 8 * eband5ms[bandStep.band + 1]!
    if (bandHi < visLo || bandLo > visHi) continue
    for (let c = 0; c < channels; c++) {
      const norms = bandStep.norms[c] ?? []
      const mid = (c + 0.5) * laneH
      const scale = laneH / 2 / 2.5 // norms reach ~±2.5
      ctx.fillStyle = c === 0 ? '#38bdf8' : '#c084fc'
      for (let j = 0; j < norms.length; j++) {
        const bin = bandLo + j
        if (bin < visLo || bin > visHi) continue
        const value = norms[j]!
        const y = mid - value * scale
        const x = pixelOfSample(v, bin, w)
        ctx.fillRect(x, Math.min(mid, y), binW, Math.max(1, Math.abs(value * scale)))
      }
    }
    // The collapse mask as a thin bottom bar.
    if (bandStep.collapseMask === 0) {
      ctx.fillStyle = '#7f1d1d'
      ctx.fillRect(pixelOfSample(v, bandLo, w), h - 10, (bandHi - bandLo) * binW, 2)
    }
    // Folded leaves: the regions no PVQ codeword covered — noise-filled
    // at zero bits, the parts the amber traversal never visits.
    {
      const leaves = pvqByBand.value.get(bandStep.band) ?? []
      const intervals = leaves
        .map((l) => [l.offset, l.offset + l.n] as [number, number])
        .sort((a, b) => a[0] - b[0])
      let covered = 0
      ctx.fillStyle = '#b45309'
      const markFold = (from: number, to: number): void => {
        ctx.fillRect(
          pixelOfSample(v, bandLo + from, w),
          h - 12,
          Math.max(binW, (to - from) * binW),
          2,
        )
      }
      for (const [s, e] of intervals) {
        if (s > covered) markFold(covered, s)
        covered = Math.max(covered, e)
      }
      if (covered < bandHi - bandLo) markFold(covered, bandHi - bandLo)
    }
  }
  // The band under decode: its leaves land one by one, depth-first in
  // split order (the half with more bits goes first) — so the amber
  // region jumps around by design. Already-decoded leaves keep a
  // faint trace (the traversal reads as progress), and in steady
  // frames each leaf's samples paint the moment they land.
  const prog = inProgressBand.value
  if (prog) {
    const bandLo = 8 * eband5ms[prog.band]!
    for (const leaf of prog.leaves) {
      if (leaf === currentPvq.value) continue // the strong highlight below
      const x0 = pixelOfSample(v, bandLo + leaf.offset, w)
      ctx.fillStyle = 'rgba(251, 191, 36, 0.08)'
      ctx.fillRect(x0, 0, Math.max(2, leaf.n * binW), h - 10)
    }
    if (leavesPaintExact.value) {
      for (const leaf of prog.leaves) {
        const c = leaf.channel
        if (c >= channels) continue
        const mid = (c + 0.5) * laneH
        const scale = laneH / 2 / 2.5
        // Fainter than the band-step stems: stereo leaves are mid/side
        // until the band's merge, so this is the provisional shape.
        ctx.fillStyle = c === 0 ? 'rgba(56, 189, 248, 0.7)' : 'rgba(192, 132, 252, 0.7)'
        for (let j = 0; j < leaf.samples.length; j++) {
          const bin = bandLo + leaf.offset + j
          if (bin < visLo || bin > visHi) continue
          const value = leaf.samples[j]!
          const y = mid - value * scale
          ctx.fillRect(
            pixelOfSample(v, bin, w),
            Math.min(mid, y),
            binW,
            Math.max(1, Math.abs(value * scale)),
          )
        }
      }
    }
  }
  // The PVQ leaf under the cursor: its exact region in the spectrum —
  // where these pulses are landing right now.
  const pvq = currentPvq.value
  if (pvq && prog) {
    const bandLo = 8 * eband5ms[pvq.band]!
    const leafX0 = pixelOfSample(v, bandLo + pvq.offset, w)
    const leafW = Math.max(2, pvq.n * binW)
    ctx.fillStyle = 'rgba(251, 191, 36, 0.15)'
    ctx.fillRect(leafX0, 0, leafW, h - 10)
    ctx.strokeStyle = '#fbbf24'
    ctx.lineWidth = 1.5
    ctx.strokeRect(leafX0 + 0.5, 0.5, leafW - 1, h - 11)
  }
  // The current band (the one the cursor is in) — amber outline.
  const cur = bandsDone.value[bandsDone.value.length - 1]
  if (cur) {
    const x0 = pixelOfSample(v, 8 * eband5ms[cur.band]!, w)
    const x1 = pixelOfSample(v, 8 * eband5ms[cur.band + 1]!, w)
    ctx.strokeStyle = '#f59e0b'
    ctx.lineWidth = 1.5
    ctx.strokeRect(x0 + 0.5, 0.5, x1 - x0 - 1, h - 11)
  }
  // The hover crosshair.
  if (spectrumHoverX.value !== null) {
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.6)'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(spectrumHoverX.value + 0.5, 0)
    ctx.lineTo(spectrumHoverX.value + 0.5, h - 10)
    ctx.stroke()
  }
}

function onSpectrumHover(event: PointerEvent): void {
  const canvas = spectrumRef.value
  const p = packet.value
  if (!canvas || !p) return
  const rect = canvas.getBoundingClientRect()
  const x = event.clientX - rect.left
  spectrumHoverX.value = x
  const v = clampView(spectrumView.value, TOTAL_BINS)
  const bin = sampleAtPixel(v, x, rect.width)
  const band = eband5ms.findIndex((e, i) => i < NB_EBANDS && bin >= 8 * e! && bin < 8 * eband5ms[i + 1]!)
  const step = decodedBands.value.find((s) => s.band === band)
  const binInBand = band >= 0 ? Math.floor(bin - 8 * eband5ms[band]!) : -1
  let value = step && binInBand >= 0 ? (step.norms[0]?.[binInBand] ?? 0) : 0
  // A band still filling in: read from the leaves landed so far.
  if (!step && binInBand >= 0) {
    const leaf = (pvqByBand.value.get(band) ?? []).find(
      (l) => binInBand >= l.offset && binInBand < l.offset + l.n,
    )
    if (leaf) value = leaf.samples[binInBand - leaf.offset] ?? 0
  }
  spectrumHover.value =
    band >= 0
      ? { band, hz: `${(bin * 25 / 1000).toFixed(2)}k`, value }
      : null
}

// ---- the PVQ detail: the current leaf's pulse vector ----

const pvqRef = ref<HTMLCanvasElement | null>(null)

function drawPvq(): void {
  const canvas = pvqRef.value
  const step = currentPvq.value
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
  if (!step) return
  // The band map: the whole band as a strip, the leaf's region marked —
  // the pulses below land exactly in the marked region.
  const bandWidth = 8 * (eband5ms[step.band + 1]! - eband5ms[step.band]!)
  if (bandWidth > step.n) {
    const mapH = 6
    ctx.fillStyle = '#1e293b'
    ctx.fillRect(0, 2, w, mapH)
    ctx.fillStyle = 'rgba(251, 191, 36, 0.5)'
    ctx.fillRect((step.offset / bandWidth) * w, 2, (step.n / bandWidth) * w, mapH)
    ctx.strokeStyle = '#f59e0b'
    ctx.lineWidth = 1
    ctx.strokeRect((step.offset / bandWidth) * w + 0.5, 2.5, (step.n / bandWidth) * w - 1, mapH - 1)
  }
  ctx.strokeStyle = '#1e293b'
  ctx.beginPath()
  ctx.moveTo(0, h / 2 + 0.5)
  ctx.lineTo(w, h / 2 + 0.5)
  ctx.stroke()
  const n = step.iy.length
  const maxAbs = Math.max(1, ...step.iy.map((v) => Math.abs(v)))
  const colW = w / n
  for (let j = 0; j < n; j++) {
    const v = step.iy[j]!
    const x = j * colW
    const barH = (Math.abs(v) / maxAbs) * (h / 2 - 4)
    ctx.fillStyle = v === 0 ? '#334155' : v > 0 ? '#38bdf8' : '#f87171'
    if (v >= 0) ctx.fillRect(x + colW * 0.15, h / 2 - barH, colW * 0.7, barH)
    else ctx.fillRect(x + colW * 0.15, h / 2, colW * 0.7, barH)
  }
}

// ---- the synthesis: spectrum → time samples → PCM, progressively ----

const synRef = ref<HTMLCanvasElement | null>(null)

/** Hz per synthesis index (48 kHz, 960 bins covering 0..24 kHz —
 *  the coded spectrum occupies 0..20 kHz = 25 Hz/bin). */
const HZ_PER_INDEX = 48000 / 2 / 960

/** A "nice" tick step (Hz or ms) so ticks land >= 56 px apart. */
function niceStep(unitsPerPixel: number, candidates: number[]): number {
  for (const c of candidates) if (c / unitsPerPixel >= 56) return c
  return candidates[candidates.length - 1]!
}

function drawSyn(): void {
  const canvas = synRef.value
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
  const lanes = synLanes.value
  if (lanes.length === 0) {
    ctx.fillStyle = '#475569'
    ctx.font = '10px ui-monospace, monospace'
    ctx.fillText('synthesis starts after the last band decodes…', 8, h / 2)
    return
  }
  const stage = lanes[0]!.stage
  // Spectrum stages plot magnitude; time stages plot the waveform.
  const isSpectrum = stage === 'denormalise'
  const count = synCount.value
  const v = clampView(synView.value, count)
  // One lane per channel; the axis strip lives at the bottom.
  const perLane = (h - 18) / lanes.length
  for (let s = 0; s < lanes.length; s++) {
    const step = lanes[s]!
    const top = s * perLane
    const laneH = perLane - 16
    ctx.fillStyle = '#64748b'
    ctx.font = '9px ui-monospace, monospace'
    ctx.fillText(
      `ch${step.channel} ${stage === 'denormalise' ? 'denormalise: shape × 2^(E+eMean)' : stage}`,
      8,
      top + 10,
    )
    const values = step.values
    if (values.length === 0) continue
    let maxAbs = 0
    for (const value of values) maxAbs = Math.max(maxAbs, Math.abs(value))
    maxAbs = Math.max(1e-9, maxAbs)
    const spp = v.visible / w
    ctx.fillStyle = stage === 'pcm' ? '#34d399' : isSpectrum ? '#38bdf8' : '#a78bfa'
    for (let col = 0; col < w; col++) {
      const i0 = Math.floor(v.start + col * spp)
      const i1 = Math.min(values.length, Math.floor(v.start + (col + 1) * spp) + 1)
      let min = Infinity
      let max = -Infinity
      for (let i = i0; i < i1; i++) {
        const value = isSpectrum ? Math.abs(values[i]!) : values[i]!
        if (value < min) min = value
        if (value > max) max = value
      }
      if (min === Infinity) continue
      const mid = top + 14 + laneH / 2
      if (isSpectrum) {
        const barH = (max / maxAbs) * (laneH / 2)
        ctx.fillRect(col, mid - barH, 1, barH)
      } else {
        const y1 = mid - (max / maxAbs) * (laneH / 2)
        const y2 = mid - (min / maxAbs) * (laneH / 2)
        ctx.fillRect(col, y1, 1, Math.max(1, y2 - y1))
      }
    }
  }
  // The lane's scale: frequency ticks (denormalise) or time ticks.
  const axisY = h - 8
  ctx.strokeStyle = '#334155'
  ctx.fillStyle = '#64748b'
  ctx.font = '8px ui-monospace, monospace'
  ctx.lineWidth = 1
  if (isSpectrum) {
    const hzPerPixel = (HZ_PER_INDEX * v.visible) / w
    const stepHz = niceStep(hzPerPixel, [100, 250, 500, 1000, 2000, 5000])
    const firstHz = Math.ceil((v.start * HZ_PER_INDEX) / stepHz) * stepHz
    for (let hz = firstHz; hz <= (v.start + v.visible) * HZ_PER_INDEX; hz += stepHz) {
      const x = pixelOfSample(v, hz / HZ_PER_INDEX, w)
      ctx.beginPath()
      ctx.moveTo(x + 0.5, axisY - 4)
      ctx.lineTo(x + 0.5, axisY)
      ctx.stroke()
      const label = hz >= 1000 ? `${hz / 1000}k` : `${hz}`
      ctx.fillText(label, x + 2, axisY + 1)
    }
  } else {
    const msPerPixel = (1000 / 48000) * (v.visible / w)
    const stepMs = niceStep(msPerPixel, [0.5, 1, 2, 5, 10])
    const firstMs = Math.ceil((v.start / 48) / stepMs) * stepMs
    for (let ms = firstMs; ms <= ((v.start + v.visible) / 48); ms += stepMs) {
      const x = pixelOfSample(v, (ms * 48) / 1, w)
      ctx.beginPath()
      ctx.moveTo(x + 0.5, axisY - 4)
      ctx.lineTo(x + 0.5, axisY)
      ctx.stroke()
      ctx.fillText(`${ms}m`, x + 2, axisY + 1)
    }
  }
  // The hover crosshair.
  if (synHover.value !== null) {
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.6)'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(synHover.value.x + 0.5, 0)
    ctx.lineTo(synHover.value.x + 0.5, h)
    ctx.stroke()
  }
}

/** The synthesis hover: which lane, what x — drives the crosshair + tooltip. */
function onSynPointerMove(event: PointerEvent): void {
  const canvas = synRef.value
  const lanes = synLanes.value
  if (!canvas || lanes.length === 0) return
  const rect = canvas.getBoundingClientRect()
  const x = event.clientX - rect.left
  const y = event.clientY - rect.top
  const lane = Math.max(0, Math.min(lanes.length - 1, Math.floor((y / (rect.height - 18)) * lanes.length)))
  synHover.value = { x, lane }
}

/** The tooltip text for the synthesis hover position. */
const synTooltip = computed(() => {
  const hover = synHover.value
  const lanes = synLanes.value
  if (!hover || lanes.length === 0) return null
  const step = lanes[hover.lane]
  if (!step) return null
  const canvas = synRef.value
  const count = synCount.value
  const rectW = canvas?.clientWidth ?? 1
  const v = clampView(synView.value, count)
  const index = Math.max(0, Math.min(count - 1, Math.floor(sampleAtPixel(v, hover.x, rectW))))
  const value = step.values[index] ?? 0
  if (step.stage === 'denormalise') {
    return {
      title: `ch${step.channel} denormalise`,
      position: `${((index * HZ_PER_INDEX) / 1000).toFixed(2)} kHz`,
      value: `|${value.toFixed(3)}|`,
    }
  }
  return {
    title: `ch${step.channel} ${step.stage}`,
    position: `${(index / 48).toFixed(2)} ms`,
    value: `${value.toFixed(0)}`,
  }
})

/** Zoom the synthesis around the cursor. */
function onSynWheel(event: WheelEvent): void {
  const canvas = synRef.value
  if (!canvas) return
  event.preventDefault()
  const rect = canvas.getBoundingClientRect()
  const fraction = (event.clientX - rect.left) / rect.width
  synView.value = zoomAt(synView.value, fraction, event.deltaY < 0 ? 1 : -1, synCount.value)
}

let synDragging = false
let synDragX = 0

function onSynPointerDown(event: PointerEvent): void {
  synDragging = true
  synDragX = event.clientX
  const target = event.currentTarget
  if (target instanceof HTMLElement) target.setPointerCapture(event.pointerId)
}

function onSynPointerMoveFull(event: PointerEvent): void {
  if (synDragging) {
    const canvas = synRef.value
    if (canvas) {
      const rect = canvas.getBoundingClientRect()
      const delta = ((event.clientX - synDragX) / rect.width) * synView.value.visible
      synDragX = event.clientX
      synView.value = pan(synView.value, delta, synCount.value)
    }
  }
  onSynPointerMove(event)
}

function onSynPointerUp(): void {
  synDragging = false
}

function redraw(): void {
  drawSpectrum()
  drawPvq()
  drawSyn()
}

let resizeObserver: ResizeObserver | null = null

onMounted(() => {
  resizeObserver = new ResizeObserver(redraw)
  for (const c of [spectrumRef.value, pvqRef.value, synRef.value]) {
    if (c) resizeObserver.observe(c)
  }
  redraw()
})
onBeforeUnmount(() => resizeObserver?.disconnect())

// The full redraw happens on packet change; the timeline walk re-renders
// (the canvases are small — one packet's worth of data). Zoom/pan state
// changes redraw too.
watch([packet, stepsSoFar, spectrumView, synView, synHover, spectrumHoverX], redraw)

const pvqLabel = computed(() => {
  const step = currentPvq.value
  if (!step) return null
  return {
    n: step.n,
    k: step.k,
    index: step.index,
    ft: step.ft,
    nonzero: step.iy.filter((v) => v !== 0).length,
    spread: step.spread,
    band: step.band,
    channel: step.channel,
    offset: step.offset,
    path: step.path,
  }
})

const progressLabel = computed(() => {
  const p = packet.value
  if (!p) return null
  const total = p.steps.length
  const done = Math.min(timeline.current + 1, total)
  return `${done}/${total} steps · ${bandsDone.value.length}/21 bands`
})
</script>

<template>
  <div data-testid="celt-panel" class="flex h-full flex-col gap-2 overflow-y-auto p-4">
    <template v-if="packet">
      <header class="flex flex-wrap items-baseline gap-x-5 gap-y-1">
        <h3 class="text-sm font-bold text-slate-200">
          CELT decode
          <span class="ml-2 text-[11px] font-normal text-slate-500">
            packet #{{ packet.entry.packetIndex }} — the spectrum builds band by band as the timeline walks the decode
          </span>
        </h3>
        <span class="font-mono text-[11px] text-slate-400">{{ progressLabel }}</span>
      </header>

      <!-- The energy envelope: the opening's per-band energies fill as the
           coarse Laplace deltas decode; the fine bits then nudge them. -->
      <section class="flex shrink-0 flex-col" data-testid="celt-energies">
        <h4 class="mb-1 flex flex-wrap items-baseline gap-x-3 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          <span>band energies (log₂ units) — the envelope the decode predicts</span>
          <span v-if="celtStart > 0" class="font-mono text-[10px] font-normal normal-case text-sky-400/80">
            hybrid packet: bands 0–16 are SILK's speech band — the CELT decode starts at band 17
          </span>
          <span v-if="allocationStep" class="font-mono text-[10px] font-normal normal-case text-slate-400">
            {{ stepDescription(allocationStep) }}
          </span>
          <span v-else class="font-mono text-[10px] font-normal normal-case text-slate-600">
            flags + energies decode first — watch the bars fill
          </span>
        </h4>
        <div class="relative">
          <div
            class="flex items-end gap-px rounded-xl border border-slate-800 bg-slate-950/60 p-2"
            @pointerleave="energyHoverBand = null"
          >
          <div
            v-for="band in ENERGY_BANDS"
            :key="band"
            class="flex min-w-[1px] flex-col"
            :style="{ flex: eband5ms[band + 1]! - eband5ms[band]! }"
            :data-testid="`celt-energy-band-${band}`"
            :data-boost="boostState[band]!"
            @pointerenter="energyHoverBand = band"
          >
            <!-- One bar per channel, stacked horizontally within the band. -->
            <div
              class="flex h-24 items-end gap-px"
              :class="energyHoverBand === band ? 'rounded-t-sm ring-1 ring-slate-400' : ''"
            >
              <div
                v-for="(chEnergies, ch) in energyState"
                :key="ch"
                class="min-w-0 flex-1 rounded-t-sm transition-[height] duration-100"
                :class="[
                  ch === 0 ? 'bg-sky-500/80' : 'bg-purple-400/80',
                  currentEnergy && currentEnergy.type === 'celt:energy' && currentEnergy.band === band && currentEnergy.channel === ch
                    ? 'ring-2 ring-amber-400'
                    : '',
                ]"
                :style="{
                  height: `${Number.isNaN(chEnergies[band]!) ? 0 : Math.max(2, energyY(chEnergies[band]!) * 100)}%`,
                }"
              />
            </div>
            <!-- The dynalloc-boost mini-row: the per-band extra bits
                 claimed during the opening — these FILL band by band,
                 unlike the allocation below them. -->
            <div
              class="mt-0.5 h-1 rounded-b-sm bg-slate-700/40"
              :title="`band ${band}: dynalloc boost ${Number.isNaN(boostState[band]!) ? '…' : `${boostState[band]! >> 3} bits`} — extra PVQ bits claimed during the opening (fills band by band)`"
            >
              <div
                class="h-full rounded-b-sm bg-amber-500/70 transition-[width] duration-100"
                :style="{ width: `${Number.isNaN(boostState[band]!) ? 0 : Math.min(100, (boostState[band]! / maxBoost) * 100)}%` }"
              />
            </div>
            <!-- The allocation bits row: how many bits each band gets.
                 Lands in ONE shot — the per-band bits only exist once
                 every boost + the trim have decoded. -->
            <div
              v-if="allocationStep"
              class="mt-0.5 h-1.5 rounded-b-sm bg-slate-700"
              :title="`band ${band}: ${(allocationStep.bits[band] ?? 0) >> 3} bits PVQ, ${allocationStep.ebits[band] ?? 0} fine bits — lands in one shot (computed from the boosts + trim decoded just before)`"
            >
              <div
                class="h-full rounded-b-sm bg-emerald-500/70"
                :style="{ width: `${Math.min(100, ((allocationStep.bits[band] ?? 0) >> 3) / 8)}%` }"
              />
            </div>
            <!-- The effective LINEAR gain: 2^(E + eMean) — the multiplier
                 that actually scales this band's shape at denormalise.
                 Linear scale (normalized to the loudest band): this row
                 mirrors the spectrum's envelope — the log-flat bars above
                 hide how much the multiplier varies. -->
            <div
              class="mt-0.5 flex h-6 items-end gap-px rounded-b-sm bg-slate-800/60"
              data-testid="celt-gain-row"
              :title="`band ${band}: gain = 2^(${Number.isNaN(energyState[0]?.[band!] ?? NaN) ? '…' : (energyState[0]![band] ?? 0).toFixed(2) + ' + ' + eMeans[band]}) = ${Number.isNaN(effectiveGain[0]?.[band!] ?? NaN) ? '…' : (effectiveGain[0]![band] ?? 0).toFixed(2)}×`"
            >
              <div
                v-for="(chGains, ch) in effectiveGain"
                :key="ch"
                class="min-w-0 flex-1"
                :style="{
                  height: `${Number.isNaN(chGains[band]!) ? 0 : Math.max(2, (chGains[band]! / Math.max(1e-9, maxGain)) * 100)}%`,
                }"
                :class="ch === 0 ? 'bg-sky-400/70' : 'bg-purple-300/70'"
              />
            </div>
          </div>
          </div>
          <!-- The floating hover readout: band, frequency, energy, gain. -->
          <p
            v-if="energyTooltip"
            class="pointer-events-none absolute right-2 top-2 rounded bg-slate-950/90 px-2 py-0.5 font-mono text-[10px] text-slate-300"
            data-testid="celt-energy-tooltip"
          >
            band {{ energyTooltip.band }} · {{ energyTooltip.hz }} ·
            E = {{ energyTooltip.energy }} log₂ · gain {{ energyTooltip.gain }}{{ energyTooltip.bits ? ` · ${energyTooltip.bits}` : '' }}
          </p>
          <!-- The frequency axis: columns are proportional to band width,
               so the labels land on the true band boundaries. -->
          <div class="relative mt-0.5 h-3 font-mono text-[9px] text-slate-600" data-testid="celt-energy-axis">
            <span
              v-for="label in ENERGY_HZ_LABELS"
              :key="label.hz"
              class="absolute -translate-x-1/2"
              :style="{ left: `${label.leftPct}%` }"
            >
              {{ label.hz >= 1000 ? `${label.hz / 1000}k` : label.hz }}
            </span>
          </div>
        </div>
        <p class="mt-1 text-[10px] leading-relaxed text-slate-500">
          top: the energies in log₂ units (each unit = 6 dB — "flat-looking" bars differ by 2× per
          unit). the amber row under them: the per-band dynalloc boosts, which fill band by band
          as the opening decodes them. the green row: the PVQ bit allocation — it lands in ONE
          shot, because the per-band bits only exist once every boost + the trim have decoded.
          bottom row: the effective <em>linear</em> gain 2^(E+eMean) that denormalise
          multiplies each band's shape by — eMean is a fixed per-band tilt (~6.4 low → ~3.8 high)
          the centered energies don't show. hover a band for its exact numbers.
        </p>
        <p v-if="currentEnergy && currentEnergy.type === 'celt:energy'" class="mt-1 font-mono text-[10px] text-slate-400">
          {{ stepDescription(currentEnergy) }}
        </p>
      </section>

      <!-- The spectrum: decoded bands' shapes land one per band step. -->
      <section class="flex min-h-[150px] flex-1 flex-col">
        <h4 class="mb-1 flex flex-wrap items-baseline gap-x-3 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          Band shapes → spectrum
          <span class="font-normal normal-case text-slate-600">
            bands fill leaf by leaf as their codewords land (stereo leaves are mid/side until the
            band's merge; transient frames decode rearranged and paint at the band step) · a dark
            mark under a band = folded (noise-filled) region · a red bar = collapsed mask
          </span>
          <button
            v-if="spectrumZoomed"
            type="button"
            data-testid="celt-spectrum-reset"
            class="ml-auto rounded bg-slate-800 px-1.5 py-0.5 text-[9px] text-slate-300 hover:bg-slate-700"
            title="Reset the zoom (or double-click the canvas)"
            @click="resetSpectrumView"
          >
            ⤢ reset zoom
          </button>
        </h4>
        <div class="relative min-h-0 flex-1">
          <canvas
            ref="spectrumRef"
            data-testid="celt-spectrum"
            :data-view-start="spectrumView.start.toFixed(0)"
            :data-view-visible="spectrumView.visible.toFixed(0)"
            class="h-full w-full cursor-crosshair rounded-xl border border-slate-800"
            @wheel="onSpectrumWheel"
            @pointerdown="onSpectrumPointerDown"
            @pointermove="onSpectrumPointerMove"
            @pointerup="onSpectrumPointerUp"
            @pointerleave="onSpectrumPointerUp(); spectrumHover = null; spectrumHoverX = null"
            @dblclick="resetSpectrumView"
          />
          <p
            v-if="spectrumHover"
            data-testid="celt-spectrum-tooltip"
            class="pointer-events-none absolute right-2 top-2 rounded bg-slate-950/80 px-2 py-0.5 font-mono text-[10px] text-slate-300"
          >
            band {{ spectrumHover.band }} ({{ spectrumHover.hz }} Hz) · norm
            {{ spectrumHover.value.toFixed(3) }}
          </p>
        </div>
      </section>

      <!-- The PVQ detail of the leaf under the cursor. -->
      <section class="flex shrink-0 flex-col">
        <h4 class="mb-1 flex flex-wrap items-baseline gap-x-3 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          PVQ pulse vector
          <span v-if="pvqLabel" class="font-mono font-normal normal-case text-slate-400">
            band {{ pvqLabel.band }}{{ pvqLabel.channel ? ' · side' : '' }} →
            {{ pvqLabel.path || 'whole band' }} leaf · n={{ pvqLabel.n }} k={{ pvqLabel.k }} · codeword
            {{ pvqLabel.index.toLocaleString() }} / {{ pvqLabel.ft.toLocaleString() }} ·
            {{ pvqLabel.nonzero }} non-zero pulses
          </span>
          <span v-else class="ml-2 font-normal normal-case text-slate-600">
            walk into a band's PVQ steps to see its pulses
          </span>
        </h4>
        <canvas
          ref="pvqRef"
          data-testid="celt-pvq"
          class="h-24 w-full rounded-xl border border-slate-800"
        />
      </section>

      <!-- The synthesis stages. -->
      <section class="flex shrink-0 flex-col">
        <h4 class="mb-1 flex flex-wrap items-baseline gap-x-3 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          Synthesis — denormalise → inverse MDCT → de-emphasis
          <span class="font-normal normal-case text-slate-600">
            one stage at a time, following the timeline · click a stage to jump there · scroll to zoom, drag to pan
          </span>
          <span class="ml-auto flex items-center gap-1">
            <button
              v-for="stage in synStageOptions"
              :key="stage"
              type="button"
              :data-testid="`celt-synthesis-stage-${stage}`"
              class="rounded px-1.5 py-0.5 text-[9px]"
              :class="
                activeSynStage === stage
                  ? 'bg-slate-600 font-semibold text-slate-100'
                  : 'bg-slate-800 text-slate-400 hover:bg-slate-700'
              "
              :title="`Jump the timeline to this packet's ${stage} step`"
              @click="selectSynStage(stage)"
            >
              {{ stage }}
            </button>
            <button
              v-if="synZoomed"
              type="button"
              data-testid="celt-synthesis-reset"
              class="rounded bg-slate-800 px-1.5 py-0.5 text-[9px] text-slate-300 hover:bg-slate-700"
              title="Reset the zoom (or double-click the canvas)"
              @click="resetSynView"
            >
              ⤢ reset zoom
            </button>
          </span>
        </h4>
        <div class="relative">
          <canvas
            ref="synRef"
            data-testid="celt-synthesis"
            :data-view-start="synView.start.toFixed(0)"
            :data-view-visible="synView.visible.toFixed(0)"
            class="h-48 w-full cursor-crosshair rounded-xl border border-slate-800"
            @wheel="onSynWheel"
            @pointerdown="onSynPointerDown"
            @pointermove="onSynPointerMoveFull"
            @pointerup="onSynPointerUp"
            @pointerleave="onSynPointerUp(); synHover = null"
            @dblclick="resetSynView"
          />
          <p
            v-if="synTooltip"
            class="pointer-events-none absolute right-2 top-2 rounded bg-slate-950/80 px-2 py-0.5 font-mono text-[10px] text-slate-300"
            data-testid="celt-synthesis-tooltip"
          >
            {{ synTooltip.title }} · {{ synTooltip.position }} · {{ synTooltip.value }}
          </p>
        </div>
      </section>
    </template>

    <div v-else class="m-auto max-w-md text-center text-xs text-slate-500">
      <p class="font-semibold text-slate-400">No packet open</p>
      <p class="mt-1">
        Open a packet from the Overview tab's grid (or the Audio tab's energy map) — its CELT decode
        becomes the timeline, and this panel shows the bands, the PVQ pulses and the synthesis as
        you walk it.
      </p>
    </div>
  </div>
</template>
