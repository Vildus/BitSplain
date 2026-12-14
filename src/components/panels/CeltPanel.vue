<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { eband5ms, eMeans, NB_EBANDS } from '@/lib/opus/celt/tables'
import type { CeltBandStep, CeltPvqStep, CeltSynthesisStep } from '@/lib/steps'
import { opusScopeCursorPacket } from '@/lib/opus/decode-pcm'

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

/** The energy bar height for a value in log2 units (−12…+6). */
function energyY(e: number): number {
  const t = Math.min(1, Math.max(0, (e + 12) / 18))
  return t
}

/** Vue's `v-for="n in N"` is 1-BASED — the band indices are 0-based. */
const ENERGY_BANDS = Array.from({ length: NB_EBANDS }, (_, i) => i)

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
const synStages = computed(() =>
  stepsSoFar.value.filter((s): s is CeltSynthesisStep => s.type === 'celt:synthesis'),
)
/** The latest synthesis stage reached, per channel. */
const latestSyn = computed(() => {
  const perChannel = new Map<number, CeltSynthesisStep>()
  for (const step of synStages.value) perChannel.set(step.channel, step)
  return [...perChannel.values()]
})

/** Band edge in Hz. */
function bandHz(band: number): number {
  return eband5ms[band]! * 200
}

// ---- the spectrum: decoded bands' unit norms, building up ----

const spectrumRef = ref<HTMLCanvasElement | null>(null)
const spectrumHover = ref<{ band: number; hz: string; value: number } | null>(null)

/** The norms of each decoded band, per channel (from the band steps). */
const decodedBands = computed(() => bandsDone.value)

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

  const totalBins = 8 * eband5ms[NB_EBANDS]!
  // Band separators + labels.
  ctx.strokeStyle = '#1e293b'
  ctx.fillStyle = '#475569'
  ctx.font = '8px ui-monospace, monospace'
  for (let band = 0; band <= NB_EBANDS; band++) {
    const x = ((8 * eband5ms[band]!) / totalBins) * w
    ctx.beginPath()
    ctx.moveTo(x + 0.5, 0)
    ctx.lineTo(x + 0.5, h - 10)
    ctx.stroke()
    if (band < NB_EBANDS && eband5ms[band]! >= 4) {
      ctx.fillText(`${bandHz(band) / 1000}k`, x + 2, h - 2)
    }
  }
  // The decoded bands' norms: one lane per channel, stems per bin.
  const channels = decodedBands.value[0]?.norms.length ?? 1
  const laneH = (h - 10) / channels
  for (const bandStep of decodedBands.value) {
    const x0 = ((8 * eband5ms[bandStep.band]!) / totalBins) * w
    const x1 = ((8 * eband5ms[bandStep.band + 1]!) / totalBins) * w
    const bw = Math.max(1, x1 - x0 - 1)
    for (let c = 0; c < channels; c++) {
      const norms = bandStep.norms[c] ?? []
      const mid = (c + 0.5) * laneH
      const scale = laneH / 2 / 2.5 // norms reach ~±2.5
      ctx.fillStyle = c === 0 ? '#38bdf8' : '#c084fc'
      for (let j = 0; j < norms.length; j++) {
        const v = norms[j]!
        const y = mid - v * scale
        ctx.fillRect(x0 + (j * bw) / norms.length, Math.min(mid, y), Math.max(1, bw / norms.length), Math.abs(v * scale))
      }
    }
    // The collapse mask as a thin bottom bar.
    if (bandStep.collapseMask === 0) {
      ctx.fillStyle = '#7f1d1d'
      ctx.fillRect(x0, h - 10, x1 - x0, 2)
    }
  }
  // The PVQ leaf under the cursor: its exact region in the spectrum —
  // where these pulses are landing right now.
  const pvq = currentPvq.value
  if (pvq) {
    const bandX0 = ((8 * eband5ms[pvq.band]!) / totalBins) * w
    const bandX1 = ((8 * eband5ms[pvq.band + 1]!) / totalBins) * w
    const bandW = bandX1 - bandX0
    const leafX0 = bandX0 + (pvq.offset / (bandW > 0 ? 8 * (eband5ms[pvq.band + 1]! - eband5ms[pvq.band]!) : 1)) * bandW
    const leafW = Math.max(2, (pvq.n / (8 * (eband5ms[pvq.band + 1]! - eband5ms[pvq.band]!))) * bandW)
    ctx.fillStyle = 'rgba(251, 191, 36, 0.15)'
    ctx.fillRect(leafX0, 0, leafW, h - 10)
    ctx.strokeStyle = '#fbbf24'
    ctx.lineWidth = 1.5
    ctx.strokeRect(leafX0 + 0.5, 0.5, leafW - 1, h - 11)
  }
  // The current band (the one the cursor is in) — amber outline.
  const cur = bandsDone.value[bandsDone.value.length - 1]
  if (cur) {
    const x0 = ((8 * eband5ms[cur.band]!) / totalBins) * w
    const x1 = ((8 * eband5ms[cur.band + 1]!) / totalBins) * w
    ctx.strokeStyle = '#f59e0b'
    ctx.lineWidth = 1.5
    ctx.strokeRect(x0 + 0.5, 0.5, x1 - x0 - 1, h - 11)
  }
}

function onSpectrumHover(event: PointerEvent): void {
  const canvas = spectrumRef.value
  const p = packet.value
  if (!canvas || !p) return
  const rect = canvas.getBoundingClientRect()
  const totalBins = 8 * eband5ms[NB_EBANDS]!
  const bin = ((event.clientX - rect.left) / rect.width) * totalBins
  const band = eband5ms.findIndex((e, i) => i < NB_EBANDS && bin >= 8 * e! && bin < 8 * eband5ms[i + 1]!)
  const step = decodedBands.value.find((s) => s.band === band)
  const binInBand = band >= 0 ? Math.floor(bin - 8 * eband5ms[band]!) : -1
  const value = step && binInBand >= 0 ? (step.norms[0]?.[binInBand] ?? 0) : 0
  spectrumHover.value =
    band >= 0
      ? { band, hz: `${(bandHz(band) / 1000).toFixed(1)}k`, value }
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
  const stages = latestSyn.value
  if (stages.length === 0) {
    ctx.fillStyle = '#475569'
    ctx.font = '10px ui-monospace, monospace'
    ctx.fillText('synthesis starts after the last band decodes…', 8, h / 2)
    return
  }
  const perStage = h / stages.length
  for (let s = 0; s < stages.length; s++) {
    const step = stages[s]!
    const top = s * perStage
    const laneH = perStage - 14
    ctx.fillStyle = '#64748b'
    ctx.font = '9px ui-monospace, monospace'
    ctx.fillText(`ch${step.channel} ${step.stage === 'denormalise' ? 'denormalise: shape × 2^(E+eMean)' : step.stage}`, 8, top + 10)
    const values = step.values
    if (values.length === 0) continue
    // Spectrum stages plot magnitude; time stages plot the waveform.
    const isSpectrum = step.stage === 'denormalise'
    let maxAbs = 0
    for (const v of values) maxAbs = Math.max(maxAbs, isSpectrum ? Math.abs(v) : Math.abs(v))
    maxAbs = Math.max(1e-9, maxAbs)
    const spp = values.length / w
    ctx.fillStyle = step.stage === 'pcm' ? '#34d399' : isSpectrum ? '#38bdf8' : '#a78bfa'
    for (let col = 0; col < w; col++) {
      const i0 = Math.floor(col * spp)
      const i1 = Math.min(values.length, Math.floor((col + 1) * spp) + 1)
      let min = Infinity
      let max = -Infinity
      for (let i = i0; i < i1; i++) {
        const v = isSpectrum ? Math.abs(values[i]!) : values[i]!
        if (v < min) min = v
        if (v > max) max = v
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
// (the canvases are small — one packet's worth of data).
watch([packet, stepsSoFar], redraw)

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
          <span v-if="allocationStep" class="font-mono text-[10px] font-normal normal-case text-slate-400">
            {{ allocationStep.description }}
          </span>
          <span v-else class="font-mono text-[10px] font-normal normal-case text-slate-600">
            flags + energies decode first — watch the bars fill
          </span>
        </h4>
        <div class="flex items-end gap-px rounded-xl border border-slate-800 bg-slate-950/60 p-2">
          <div
            v-for="band in ENERGY_BANDS"
            :key="band"
            class="flex min-w-0 flex-1 flex-col"
            :data-testid="`celt-energy-band-${band}`"
            :title="`band ${band} (${bandHz(band)}–${bandHz(band + 1)} Hz)`"
          >
            <!-- One bar per channel, stacked horizontally within the band. -->
            <div class="flex h-24 items-end gap-px">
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
            <!-- The allocation bits row: how many bits each band gets. -->
            <div
              v-if="allocationStep"
              class="mt-0.5 h-1.5 rounded-b-sm bg-slate-700"
              :title="`band ${band}: ${(allocationStep.bits[band] ?? 0) >> 3} bits PVQ, ${allocationStep.ebits[band] ?? 0} fine bits`"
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
        <p class="mt-1 text-[10px] leading-relaxed text-slate-500">
          top: the energies in log₂ units (each unit = 6 dB — "flat-looking" bars differ by 2× per
          unit). bottom row: the effective <em>linear</em> gain 2^(E+eMean) that denormalise
          multiplies each band's shape by — eMean is a fixed per-band tilt (~6.4 low → ~3.8 high)
          the centered energies don't show.
        </p>
        <p v-if="currentEnergy && currentEnergy.type === 'celt:energy'" class="mt-1 font-mono text-[10px] text-slate-400">
          {{ currentEnergy.description }}
        </p>
      </section>

      <!-- The spectrum: decoded bands' shapes land one per band step. -->
      <section class="flex min-h-[150px] flex-1 flex-col">
        <h4 class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          Band shapes → spectrum
          <span class="ml-2 font-normal normal-case text-slate-600">
            stems are the decoded unit norms; a red bar under a band marks a collapsed (zero) mask
          </span>
        </h4>
        <div class="relative min-h-0 flex-1">
          <canvas
            ref="spectrumRef"
            data-testid="celt-spectrum"
            class="h-full w-full cursor-crosshair rounded-xl border border-slate-800"
            @pointermove="onSpectrumHover"
            @pointerleave="spectrumHover = null"
          />
          <p
            v-if="spectrumHover"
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
        <h4 class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          Synthesis — denormalise → inverse MDCT → de-emphasis
          <span class="ml-2 font-normal normal-case text-slate-600">
            each stage appears as the timeline reaches it
          </span>
        </h4>
        <canvas
          ref="synRef"
          data-testid="celt-synthesis"
          class="h-40 w-full rounded-xl border border-slate-800"
        />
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
