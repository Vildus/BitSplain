<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { eband5ms, NB_EBANDS } from '@/lib/opus/celt/tables'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => (fileStore.model?.kind === 'opus' ? fileStore.model : null))
const pcm = computed(() => (fileStore.scopeKind === 'opus' ? fileStore.opusPcm : null))

/** Decode the whole stream once, on first mount of this tab. */
watch(
  () => model.value?.fileName,
  () => {
    if (model.value) fileStore.ensureOpusPcm()
  },
  { immediate: true },
)

const SAMPLE_RATE = 48000
const channels = computed(() => pcm.value?.channels ?? model.value?.container.head.channels ?? 1)
const duration = computed(() => (pcm.value ? pcm.value.samples / SAMPLE_RATE : 0))

/** Band edge in Hz (the 5 ms band table scales to 200 Hz steps at 48 kHz). */
function bandHz(band: number): number {
  return eband5ms[band]! * 200
}

/** The packet column under a given x pixel of the energy map. */
function packetAtX(x: number, width: number): number {
  const p = pcm.value
  if (!p || p.samples === 0) return -1
  const t = (x / width) * p.samples
  // perPacket is in stream order; find the last packet starting at or
  // before t (sampleOffset values are monotonic).
  let lo = 0
  let hi = p.perPacket.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (p.perPacket[mid]!.sampleOffset <= t) {
      found = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return found
}

// ---- playhead: the packet containing the current timeline step ----

/** The byte position of the current step, if it maps into the stream. */
const currentByte = computed<number | null>(() => {
  const step = timeline.currentStep
  if (!step) return null
  return step.bitStart / 8
})

/** The index (into audioPackets/perPacket) the timeline currently sits in. */
const currentPacket = computed<number | null>(() => {
  const m = model.value
  const byte = currentByte.value
  if (!m || byte === null) return null
  const packets = m.container.audioPackets
  for (let i = packets.length - 1; i >= 0; i--) {
    if (byte >= packets[i]!.start) return i
  }
  return null
})

// ---- canvases ----

const waveRef = ref<HTMLCanvasElement | null>(null)
const mapRef = ref<HTMLCanvasElement | null>(null)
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

function drawWave(): void {
  const canvas = waveRef.value
  const p = pcm.value
  if (!canvas || !p) return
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
  const laneH = h / cc
  // Column boundaries per channel: min/max envelope.
  for (let ch = 0; ch < cc; ch++) {
    const mid = Math.round((ch + 0.5) * laneH)
    ctx.strokeStyle = '#1e293b'
    ctx.beginPath()
    ctx.moveTo(0, mid + 0.5)
    ctx.lineTo(w, mid + 0.5)
    ctx.stroke()
  }
  const samplesPerCol = Math.max(1, Math.ceil(p.samples / w))
  for (let col = 0; col < w; col++) {
    const start = col * samplesPerCol
    if (start >= p.samples) break
    const end = Math.min(p.samples, start + samplesPerCol)
    for (let ch = 0; ch < cc; ch++) {
      let min = 32767
      let max = -32768
      for (let i = start; i < end; i++) {
        const v = p.pcm[i * cc + ch]!
        if (v < min) min = v
        if (v > max) max = v
      }
      const laneTop = ch * laneH
      const y1 = laneTop + ((1 - max / 32768) * laneH) / 2
      const y2 = laneTop + ((1 - min / 32768) * laneH) / 2
      ctx.fillStyle = ch === 0 ? '#38bdf8' : '#c084fc'
      ctx.fillRect(col, y1, 1, Math.max(1, y2 - y1))
    }
  }

  // The opened packet's span, then the timeline playhead packet.
  const openIdx = fileStore.activeOpusPacket
    ? model.value?.container.audioPackets.findIndex((pk) => pk.index === fileStore.activeOpusPacket!.index)
    : null
  if (openIdx != null && openIdx >= 0 && p.perPacket[openIdx]) {
    const x0 = (p.perPacket[openIdx]!.sampleOffset / p.samples) * w
    const nextOff = p.perPacket[openIdx + 1]?.sampleOffset ?? p.samples
    const x1 = (nextOff / p.samples) * w
    ctx.fillStyle = 'rgba(251, 191, 36, 0.12)'
    ctx.fillRect(x0, 0, Math.max(2, x1 - x0), h)
    ctx.strokeStyle = '#f59e0b'
    ctx.lineWidth = 1.5
    ctx.strokeRect(x0 + 0.5, 0.5, Math.max(2, x1 - x0) - 1, h - 1)
  }
  const cur = currentPacket.value
  if (cur != null && cur !== openIdx && p.perPacket[cur]) {
    const x = (p.perPacket[cur]!.sampleOffset / p.samples) * w
    ctx.strokeStyle = '#f59e0b'
    ctx.beginPath()
    ctx.moveTo(x + 0.5, 0)
    ctx.lineTo(x + 0.5, h)
    ctx.stroke()
  }
}

function drawMap(): void {
  const canvas = mapRef.value
  const p = pcm.value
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
  if (p.samples === 0) return

  const cc = channels.value
  for (let pi = 0; pi < p.perPacket.length; pi++) {
    const entry = p.perPacket[pi]!
    const nextOff = p.perPacket[pi + 1]?.sampleOffset ?? p.samples
    const span = Math.max(1, nextOff - entry.sampleOffset)
    const x0 = (entry.sampleOffset / p.samples) * w
    const x1 = ((entry.sampleOffset + span) / p.samples) * w
    const colW = Math.max(1, x1 - x0)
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
  // The opened packet's column.
  const openIdx = fileStore.activeOpusPacket
    ? model.value?.container.audioPackets.findIndex((pk) => pk.index === fileStore.activeOpusPacket!.index)
    : null
  if (openIdx != null && openIdx >= 0 && p.perPacket[openIdx]) {
    const x0 = (p.perPacket[openIdx]!.sampleOffset / p.samples) * w
    const nextOff = p.perPacket[openIdx + 1]?.sampleOffset ?? p.samples
    const x1 = (nextOff / p.samples) * w
    ctx.strokeStyle = '#f59e0b'
    ctx.lineWidth = 1.5
    ctx.strokeRect(x0 + 0.5, 0.5, Math.max(2, x1 - x0) - 1, h - 1)
  }
}

function redraw(): void {
  drawWave()
  drawMap()
}

let resizeObserver: ResizeObserver | null = null

onMounted(() => {
  resizeObserver = new ResizeObserver(() => redraw())
  if (waveRef.value?.parentElement) resizeObserver.observe(waveRef.value.parentElement)
  if (mapRef.value) resizeObserver.observe(mapRef.value)
  redraw()
})
onBeforeUnmount(() => resizeObserver?.disconnect())

watch([pcm, currentPacket, () => fileStore.activeOpusPacket], redraw)

// ---- hover + click ----

function waveHover(event: PointerEvent): void {
  const p = pcm.value
  const canvas = waveRef.value
  if (!p || !canvas || p.samples === 0) return
  const rect = canvas.getBoundingClientRect()
  const x = event.clientX - rect.left
  const t = (x / rect.width) * p.samples
  const cc = channels.value
  const sample = Math.min(p.samples - 1, Math.max(0, Math.floor(t)))
  const lane = Math.min(cc - 1, Math.max(0, Math.floor(((event.clientY - rect.top) / rect.height) * cc)))
  hover.value = {
    time: t / SAMPLE_RATE,
    value: `ch${lane}: ${p.pcm[sample * cc + lane] ?? 0}`,
  }
}

function onMapHover(event: PointerEvent): void {
  const p = pcm.value
  const canvas = mapRef.value
  if (!p || !canvas || p.samples === 0) return
  const rect = canvas.getBoundingClientRect()
  const pi = packetAtX(event.clientX - rect.left, rect.width)
  const bandRow = Math.floor(((event.clientY - rect.top) / rect.height) * NB_EBANDS)
  const band = NB_EBANDS - 1 - bandRow
  if (pi < 0 || band < 0 || band >= NB_EBANDS) {
    mapHover.value = null
    return
  }
  const entry = p.perPacket[pi]!
  const frame = entry.frames[entry.frames.length - 1]
  mapHover.value = frame
    ? { packet: pi, band, energy: frame.energies[band] ?? -28 }
    : { packet: pi, band, energy: -28 }
}

function waveClick(event: MouseEvent): void {
  const p = pcm.value
  const canvas = waveRef.value
  if (!p || !canvas || p.samples === 0) return
  const rect = canvas.getBoundingClientRect()
  const pi = packetAtX(event.clientX - rect.left, rect.width)
  openPacket(pi)
}

function mapClick(event: MouseEvent): void {
  const p = pcm.value
  const canvas = mapRef.value
  if (!p || !canvas || p.samples === 0) return
  const rect = canvas.getBoundingClientRect()
  const pi = packetAtX(event.clientX - rect.left, rect.width)
  openPacket(pi)
}

/** Open a packet and jump the timeline to its first step (the TOC). */
function openPacket(pi: number): void {
  const m = model.value
  if (!m || pi < 0 || pi >= m.container.audioPackets.length) return
  fileStore.openOpusPacketAt(pi)
  timeline.goTo(m.steps.length)
}

/** The opened packet's frames, for the detail strip. */
const openFrames = computed(() => {
  const p = pcm.value
  const open = fileStore.activeOpusPacket
  if (!p || !open) return null
  const pi = p.perPacket.findIndex((e) => e.packetIndex === open.index)
  return pi >= 0 ? p.perPacket[pi]! : null
})

const openToc = computed(() => fileStore.activeOpusPacket?.toc ?? null)

/** Band-edge labels for the energy map's y axis. */
const bandLabels = [0, 4, 8, 12, 16, 19].map((b) => ({ band: b, hz: bandHz(b) }))
</script>

<template>
  <div data-testid="opus-audio-panel" class="flex h-full flex-col gap-2 overflow-y-auto p-4">
    <header class="flex flex-wrap items-baseline gap-x-6 gap-y-1">
      <h3 class="text-sm font-bold text-slate-200">
        Audio
        <span class="ml-2 text-[11px] font-normal text-slate-500">
          the decoded stream — click the waveform or the energy map to open that packet
        </span>
      </h3>
      <span v-if="pcm" class="font-mono text-[11px] text-slate-400">
        48 kHz · {{ channels }} channel{{ channels === 1 ? '' : 's' }} ·
        {{ pcm.samples.toLocaleString() }} samples ({{ duration.toFixed(2) }} s) ·
        {{ pcm.perPacket.length.toLocaleString() }} packets
      </span>
      <span v-else class="text-[11px] text-slate-500">decoding…</span>
    </header>

    <div class="relative min-h-[160px] flex-1">
      <canvas
        ref="waveRef"
        data-testid="opus-waveform"
        class="absolute inset-0 h-full w-full cursor-crosshair rounded-xl border border-slate-800"
        @pointermove="waveHover"
        @pointerleave="hover = null"
        @click="waveClick"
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
          @click="mapClick"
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
  </div>
</template>
