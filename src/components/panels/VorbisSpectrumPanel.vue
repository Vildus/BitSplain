<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, toRaw, watch } from 'vue'

import type { VorbisPcmPacket } from '@/lib/vorbis/decode-pcm'
import {
  vorbisSpectrumAt,
  type VorbisSpectrumMode,
  type VorbisSpectrumStage,
} from '@/lib/vorbis/spectrum'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

// The decoded segment stays available after closing the packet scope
// (direct Ogg); the spectrum still shows only timeline-decoded values.
const segment = computed(() => fileStore.activeVorbisSegment)
const scopeOpen = computed(() => fileStore.activeVorbisScope !== null)
const model = computed(() => {
  const scope = fileStore.scopeModel
  if (scope?.kind === 'vorbis') return scope
  const track = fileStore.activeMediaTrackScope
  if (track?.kind === 'vorbis') return track
  const m = fileStore.model
  return m?.kind === 'vorbis' ? m : null
})
const channels = computed(() => segment.value?.channels ?? model.value?.identification.channels ?? 1)
const channel = ref(0)
const mode = ref<VorbisSpectrumMode>('final')
const hoveredBin = ref<number | null>(null)
const canvasRef = ref<HTMLCanvasElement | null>(null)

watch(channels, (count) => {
  if (channel.value >= count) channel.value = 0
})

/** MKV scopes prefix the track's setup steps; direct Ogg segment steps
 *  already include their own intro. */
const stepBase = computed(() => {
  if (fileStore.model?.kind !== 'mkv' && fileStore.model?.kind !== 'mp4') return 0
  return fileStore.scopeModel?.kind === 'vorbis' ? fileStore.scopeModel.steps.length : 0
})

/** Packet under the timeline, or -1 while the timeline is on the
 *  container/setup steps (direct Ogg after closing the packet scope). */
const cursorPacketIndex = computed(() => {
  const seg = segment.value
  if (!seg || !scopeOpen.value) return -1
  const at = timeline.current - stepBase.value
  if (at < 0) return -1
  for (let i = 0; i < seg.packets.length; i++) {
    const p = seg.packets[i]!
    if (at >= p.stepStart && at < p.stepEnd) return i
  }
  if (at < (seg.packets[0]?.stepStart ?? 0)) return 0
  return seg.packets.length - 1
})
const packetIndex = computed(() => Math.max(0, cursorPacketIndex.value))
const packet = computed<VorbisPcmPacket | null>(
  () => segment.value?.packets[packetIndex.value] ?? null,
)
const localStep = computed(() => {
  const p = packet.value
  if (!p || cursorPacketIndex.value < 0) return -1
  return timeline.current - stepBase.value - p.stepStart
})

const spectrum = computed(() => {
  const m = model.value
  const p = packet.value
  if (!m || !p) return null
  return vorbisSpectrumAt(toRaw(m), toRaw(p), channel.value, localStep.value, mode.value)
})

const STAGE_LABELS: Record<VorbisSpectrumStage, string> = {
  idle: 'before packet',
  packet: 'packet header',
  floor: 'floor decode',
  residue: 'residue decode',
  coupling: 'inverse coupling',
  synthesis: 'synthesis · exact IMDCT input',
}

function lineHeight(value: number, max: number): number {
  const mag = Math.abs(value)
  if (mag <= 0 || max <= 0) return 0
  return Math.log10(1 + (mag / max) * 9)
}

let paintFrame: number | null = null
function paint(): void {
  paintFrame = null
  const canvas = canvasRef.value
  const spec = spectrum.value
  if (!canvas) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const dpr = window.devicePixelRatio || 1
  const cssW = canvas.clientWidth || 640
  const cssH = canvas.clientHeight || 240
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr)
    canvas.height = Math.round(cssH * dpr)
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssW, cssH)
  ctx.fillStyle = '#0b1220'
  ctx.fillRect(0, 0, cssW, cssH)
  if (!spec) return

  const values = spec.values
  const known = spec.known
  const current = spec.current
  const count = Math.max(1, spec.totalBins)
  const barWidth = cssW / count
  let max = 0
  for (let i = 0; i < values.length; i++) {
    if (known[i]) max = Math.max(max, Math.abs(values[i]!))
  }

  if (mode.value === 'floor' && !spec.floorKnown) {
    // The raw posts are real, but the curve is not: floor Y values need
    // the line-prediction pass before they mean anything. Draw only the
    // posts that have actually been read.
    ctx.fillStyle = '#a78bfa'
    for (const post of spec.floorPosts) {
      if (post.x < 0 || post.x >= count) continue
      const x = (post.x / count) * cssW
      const h = lineHeight(post.y, Math.max(1, max)) * (cssH - 12)
      ctx.fillRect(x, cssH - 2 - Math.max(2, h), Math.max(1, barWidth - 0.5), Math.max(2, h))
    }
    if (spec.floorPosts.length === 0) {
      ctx.fillStyle = '#64748b'
      ctx.font = '12px monospace'
      ctx.textAlign = 'center'
      ctx.fillText('no floor posts decoded yet at this timeline position', cssW / 2, cssH / 2)
    }
  } else if (mode.value === 'floor' && spec.floorKnown) {
    const curve = spec.floorCurve ?? values
    let curveMax = 0
    for (let i = 0; i < curve.length; i++) curveMax = Math.max(curveMax, Math.abs(curve[i]!))
    if (curveMax <= 0) {
      ctx.fillStyle = '#64748b'
      ctx.font = '12px monospace'
      ctx.textAlign = 'center'
      ctx.fillText('the floor is silent in this packet/channel', cssW / 2, cssH / 2)
    } else {
      ctx.strokeStyle = '#a78bfa'
      ctx.lineWidth = 1.5
      ctx.beginPath()
      for (let i = 0; i < curve.length; i++) {
        const x = (i / Math.max(1, curve.length - 1)) * cssW
        const y = cssH - 2 - lineHeight(curve[i]!, curveMax) * (cssH - 12)
        if (i === 0) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      }
      ctx.stroke()
    }
  } else {
    if (spec.decodedBins === 0 || max <= 0) {
      ctx.fillStyle = '#64748b'
      ctx.font = '12px monospace'
      ctx.textAlign = 'center'
      ctx.fillText(
        spec.decodedBins === 0
          ? mode.value === 'residue'
            ? 'no residue vectors decoded yet at this timeline position'
            : 'no final spectral lines decoded yet — floor and residue steps come first'
          : `all decoded ${mode.value} values are zero at this timeline position`,
        cssW / 2,
        cssH / 2,
      )
    }
    for (let i = 0; i < count; i++) {
      const x = i * barWidth
      if (!known[i]) {
        ctx.fillStyle = 'rgba(51, 65, 85, 0.35)'
        ctx.fillRect(x, cssH - 1, Math.max(barWidth - 0.5, 0.75), 1)
        continue
      }
      const value = values[i]!
      if (value === 0) {
        ctx.fillStyle = 'rgba(51, 65, 85, 0.65)'
        ctx.fillRect(x, cssH - 1.5, Math.max(barWidth - 0.5, 0.75), 1.5)
        continue
      }
      const h = lineHeight(value, max) * (cssH - 12)
      ctx.fillStyle = current[i] ? '#fbbf24' : value > 0 ? '#38bdf8' : '#f472b6'
      ctx.fillRect(x, cssH - 2 - Math.max(1, h), Math.max(barWidth - 0.5, 0.75), Math.max(1, h))
    }

    // The floor curve is a real, separately decoded quantity. Overlay it
    // only after the channel's floor step has actually been reached.
    if (mode.value === 'final' && spec.floorKnown && spec.floorCurve) {
      const curve = spec.floorCurve
      let curveMax = 0
      for (let i = 0; i < curve.length; i++) curveMax = Math.max(curveMax, Math.abs(curve[i]!))
      const norm = Math.max(max, curveMax)
      if (norm > 0) {
        ctx.strokeStyle = 'rgba(167,139,250,0.9)'
        ctx.lineWidth = 1.5
        ctx.beginPath()
        for (let i = 0; i < curve.length; i++) {
          const x = (i / Math.max(1, curve.length - 1)) * cssW
          const y = cssH - 2 - lineHeight(curve[i]!, norm) * (cssH - 12)
          if (i === 0) ctx.moveTo(x, y)
          else ctx.lineTo(x, y)
        }
        ctx.stroke()
      }
    }
  }

  const hovered = hoveredBin.value
  if (hovered !== null && hovered < count) {
    ctx.strokeStyle = 'rgba(251,191,36,0.5)'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(hovered * barWidth + barWidth / 2, 0)
    ctx.lineTo(hovered * barWidth + barWidth / 2, cssH)
    ctx.stroke()
  }
}

function requestPaint(): void {
  if (paintFrame !== null) return
  paintFrame = requestAnimationFrame(paint)
}
watch([spectrum, mode, channel, hoveredBin], requestPaint)
watch(packetIndex, () => {
  hoveredBin.value = null
})
watch(segment, () => {
  hoveredBin.value = null
  channel.value = 0
})
onMounted(requestPaint)
onBeforeUnmount(() => {
  if (paintFrame !== null) cancelAnimationFrame(paintFrame)
})

function onPointerMove(event: PointerEvent): void {
  const canvas = canvasRef.value
  const spec = spectrum.value
  if (!canvas || !spec || spec.totalBins === 0) return
  const rect = canvas.getBoundingClientRect()
  hoveredBin.value = Math.max(
    0,
    Math.min(
      spec.totalBins - 1,
      Math.floor(((event.clientX - rect.left) / Math.max(1, rect.width)) * spec.totalBins),
    ),
  )
}

const hoveredInfo = computed(() => {
  const spec = spectrum.value
  const bin = hoveredBin.value
  if (!spec || bin === null || bin >= spec.totalBins) return null
  const rate = segment.value?.sampleRateHz ?? model.value?.sampleRateHz ?? 44100
  return {
    bin,
    hz: Math.round((bin / Math.max(1, spec.totalBins)) * (rate / 2)),
    known: spec.known[bin] === 1,
    value: spec.values[bin]!,
  }
})

function selectPacket(index: number): void {
  const seg = segment.value
  if (!seg) return
  const target = seg.packets[index]
  if (!target) return
  timeline.pause()
  if (!scopeOpen.value) fileStore.openVorbisPacketAt(target.audioIndex)
  const open = fileStore.activeVorbisScope
  if (!open) return
  const opened = open.packets.find((p) => p.audioIndex === target.audioIndex)
  if (!opened) return
  const base =
    fileStore.model?.kind === 'mkv' || fileStore.model?.kind === 'mp4'
      ? fileStore.scopeModel?.kind === 'vorbis'
        ? fileStore.scopeModel.steps.length
        : 0
      : 0
  timeline.goTo(base + opened.stepStart)
}
</script>

<template>
  <div v-if="segment && packet" data-testid="spectrum-panel" class="flex h-full flex-col gap-2 p-4">
    <div class="flex flex-wrap items-center justify-between gap-2 text-xs">
      <span class="font-mono text-slate-400">
        packet #{{ packet.audioIndex }} · {{ packet.blockSize }}-sample
        {{ packet.longBlock ? 'long' : 'short' }} block ·
        {{ spectrum ? STAGE_LABELS[spectrum.stage] : 'no packet open' }}
        <template v-if="spectrum && mode !== 'floor'">
          · {{ spectrum.decodedBins.toLocaleString() }}/{{ spectrum.totalBins.toLocaleString() }} bins
        </template>
      </span>
      <span class="flex gap-1">
        <button
          v-for="m in (['floor', 'residue', 'final'] as const)"
          :key="m"
          type="button"
          :data-testid="`vorbis-spectrum-${m}`"
          class="rounded border px-2 py-0.5 text-[11px]"
          :class="mode === m
            ? 'border-sky-500 bg-sky-950/40 text-sky-200'
            : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
          @click="mode = m"
        >{{ m }}</button>
      </span>
    </div>

    <div v-if="channels > 1" class="flex items-center gap-2 text-[10px] text-slate-500">
      <span>channel:</span>
      <button
        v-for="c in channels"
        :key="c"
        type="button"
        class="rounded px-2 py-0.5"
        :class="channel === c - 1 ? 'bg-sky-600 text-white' : 'bg-slate-800 text-slate-300'"
        :data-testid="`vorbis-spectrum-channel-${c - 1}`"
        @click="channel = c - 1"
      >{{ c - 1 }}</button>
      <span class="ml-2 font-mono">
        {{ packet.samplesPerChannel }} samples/channel · {{ segment.sampleRateHz.toLocaleString() }} Hz
      </span>
    </div>

    <p
      v-if="!scopeOpen"
      class="rounded border border-slate-800 bg-slate-900/40 px-2 py-1 text-[10px] text-slate-500"
    >
      The timeline is on the container/setup steps. Click a packet below to open its
      step-by-step decode; the spectrum stays empty until then.
    </p>

    <canvas
      ref="canvasRef"
      data-testid="vorbis-spectrum-canvas"
      class="h-56 w-full shrink-0 cursor-crosshair rounded-lg border border-slate-800 bg-slate-950 lg:h-64"
      @pointermove="onPointerMove"
      @pointerleave="hoveredBin = null"
    />

    <p class="min-h-4 text-[11px] text-slate-500">
      <template v-if="hoveredInfo">
        bin {{ hoveredInfo.bin }} · {{ hoveredInfo.hz.toLocaleString() }} Hz ·
        <template v-if="hoveredInfo.known">
          {{ mode }} {{ hoveredInfo.value.toExponential(3) }}
        </template>
        <template v-else>not decoded yet</template>
      </template>
      <template v-else-if="spectrum">
        {{ spectrum.currentLabel }} ·
        <template v-if="mode === 'floor' && !spectrum.floorKnown">
          violet marks are raw floor posts; the curve appears at the floor step
        </template>
        <template v-else-if="mode === 'floor'">
          violet line = the decoded floor curve
        </template>
        <template v-else-if="mode === 'residue'">
          bars = residue vectors decoded so far; amber = this step's writes
        </template>
        <template v-else>
          bars = decoded residue × floor; violet line = decoded floor curve
        </template>
      </template>
    </p>

    <div data-testid="vorbis-spectrum-packets" class="min-h-0 flex-1 overflow-y-auto">
      <div class="grid grid-cols-4 gap-1 text-[10px] lg:grid-cols-8">
        <button
          v-for="(p, i) in segment.packets"
          :key="p.index"
          type="button"
          class="rounded border px-2 py-1 text-left font-mono transition-colors"
          :class="i === cursorPacketIndex
            ? 'border-amber-400 bg-sky-950 text-sky-200'
            : 'border-slate-800 bg-slate-900/60 text-slate-400 hover:brightness-125'"
          :data-testid="`vorbis-spectrum-packet-${p.audioIndex}`"
          :title="`packet #${p.audioIndex} — ${p.blockSize}-sample ${p.longBlock ? 'long' : 'short'} block; click to jump to its decode`"
          @click="selectPacket(i)"
        >
          #{{ p.audioIndex }}
          <span class="block text-[9px] opacity-70">{{ p.blockSize }}</span>
        </button>
      </div>
    </div>
  </div>
  <div v-else-if="segment" class="p-4 text-xs text-slate-500">
    The timeline is on the container/setup steps. Open a packet from the sidebar to inspect
    its spectrum.
  </div>
  <div v-else class="p-4 text-xs text-slate-500">
    No decodable Vorbis segment is open.
  </div>
</template>
