<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import { clampView, fitView, sampleAtPixel, zoomAt, type WaveView } from '@/lib/audio/wave-view'
import { vorbisPacketTiming } from '@/lib/vorbis/decode-pcm'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => {
  const scope = fileStore.scopeModel
  return scope?.kind === 'vorbis' ? scope : null
})
const segment = computed(() => fileStore.activeVorbisScope)
const channels = computed(() => model.value?.identification.channels ?? 0)
const sampleRate = computed(() => model.value?.sampleRateHz ?? 0)
const duration = computed(() => {
  const total = model.value?.totalSamples ?? 0
  return sampleRate.value > 0 ? total / sampleRate.value : 0
})
const segmentCount = computed(() => {
  const packets = model.value?.audioPackets.length ?? 0
  return Math.ceil(packets / Math.max(1, fileStore.vorbisSegmentSize))
})
/** MKV scopes prefix the track's setup steps; direct Ogg segment steps
 *  already include their own intro at index 0. */
const stepBase = computed(() => {
  if (fileStore.model?.kind !== 'mkv' && fileStore.model?.kind !== 'mp4') return 0
  return fileStore.scopeModel?.steps.length ?? 0
})
const cursorPacket = computed(() => {
  const seg = segment.value
  if (!seg) return -1
  const at = timeline.current - stepBase.value
  for (let i = 0; i < seg.packets.length; i++) {
    const p = seg.packets[i]!
    if (at >= p.stepStart && at < p.stepEnd) return i
  }
  return -1
})
const cursorAudioPacket = computed(() => {
  const seg = segment.value
  return seg && cursorPacket.value >= 0 ? seg.packetStart + cursorPacket.value : -1
})

// ---- packet scrubber (the MP3/AAC selector) ------------------------------
const packetCount = computed(() => model.value?.audioPackets.length ?? 0)
const timing = computed(() => (model.value ? vorbisPacketTiming(model.value) : null))
const maxPacketBytes = computed(() => {
  let max = 1
  for (const packet of model.value?.audioPackets ?? []) {
    if (packet.source.size > max) max = packet.source.size
  }
  return max
})
const scrubberRef = ref<HTMLCanvasElement | null>(null)
const hoveredPacket = ref<number | null>(null)
const scrubView = ref<WaveView>({ start: 0, visible: 1 })
let scrubInitialized = false
watch(
  packetCount,
  (count) => {
    if (!scrubInitialized || count === 0) {
      scrubView.value = fitView(Math.max(1, count))
      scrubInitialized = count > 0
    }
  },
  { immediate: true },
)
const scrubZoomed = computed(() => scrubView.value.visible < packetCount.value - 1)
const hoveredInfo = computed(() => {
  const m = model.value
  const index = hoveredPacket.value
  if (!m || index === null || index >= m.audioPackets.length) return null
  const packet = m.audioPackets[index]!
  const offset = timing.value?.offsets[index] ?? 0
  return {
    packet: index,
    time: offset / Math.max(1, m.sampleRateHz),
    bytes: packet.source.size,
    segment: Math.floor(index / Math.max(1, fileStore.vorbisSegmentSize)) + 1,
  }
})
function packetAtEvent(event: MouseEvent): number | null {
  const canvas = scrubberRef.value
  const count = packetCount.value
  if (!canvas || count === 0) return null
  const rect = canvas.getBoundingClientRect()
  const at = Math.floor(
    sampleAtPixel(scrubView.value, event.clientX - rect.left, Math.max(1, rect.width)),
  )
  return Math.max(0, Math.min(count - 1, at))
}
function onScrubWheel(event: WheelEvent): void {
  event.preventDefault()
  const canvas = scrubberRef.value
  const count = packetCount.value
  if (!canvas || count === 0) return
  const rect = canvas.getBoundingClientRect()
  const fraction = (event.clientX - rect.left) / Math.max(1, rect.width)
  scrubView.value = zoomAt(scrubView.value, fraction, event.deltaY < 0 ? 1 : -1, count)
}
let scrubDrag: { x: number; start: number } | null = null
let scrubDidDrag = false
function onScrubDown(event: PointerEvent): void {
  if (event.button !== 0) return
  scrubDrag = { x: event.clientX, start: scrubView.value.start }
  scrubDidDrag = false
  ;(event.target as HTMLElement).setPointerCapture?.(event.pointerId)
}
function onScrubMove(event: PointerEvent): void {
  if (scrubDrag) {
    const canvas = scrubberRef.value
    if (!canvas) return
    const rect = canvas.getBoundingClientRect()
    const delta = (-(event.clientX - scrubDrag.x) / Math.max(1, rect.width)) * scrubView.value.visible
    if (Math.abs(delta) > 0.25) scrubDidDrag = true
    scrubView.value = clampView(
      { start: scrubDrag.start + delta, visible: scrubView.value.visible },
      packetCount.value,
    )
    return
  }
  hoveredPacket.value = packetAtEvent(event)
}
function onScrubUp(): void {
  scrubDrag = null
}
function onScrubClick(event: MouseEvent): void {
  if (scrubDidDrag) {
    scrubDidDrag = false
    return
  }
  const index = packetAtEvent(event)
  const m = model.value
  if (index === null || !m) return
  timeline.pause()
  fileStore.openVorbisSegmentAt(index)
  const seg = fileStore.activeVorbisScope
  if (!seg) return
  const local = index - seg.packetStart
  timeline.goTo(stepBase.value + (seg.packetStepIndex[local] ?? 0))
}
function onScrubDoubleClick(): void {
  scrubView.value = fitView(Math.max(1, packetCount.value))
}

let scrubPaintFrame: number | null = null
function requestScrubPaint(): void {
  if (scrubPaintFrame !== null) return
  scrubPaintFrame = requestAnimationFrame(paintScrubber)
}
function paintScrubber(): void {
  scrubPaintFrame = null
  const canvas = scrubberRef.value
  const m = model.value
  if (!canvas || !m) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const dpr = window.devicePixelRatio || 1
  const cssW = canvas.clientWidth || 264
  const cssH = canvas.clientHeight || 64
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr)
    canvas.height = Math.round(cssH * dpr)
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssW, cssH)
  ctx.fillStyle = '#0b1220'
  ctx.fillRect(0, 0, cssW, cssH)
  const packets = m.audioPackets
  if (packets.length === 0) return
  const v = clampView(scrubView.value, packets.length)
  const seg = segment.value
  const activeFirst = seg?.packetStart ?? -1
  const activeLast = seg ? seg.packetStart + seg.packetCount - 1 : -1
  const current = cursorAudioPacket.value
  const hovered = hoveredPacket.value
  const maxBytes = maxPacketBytes.value
  const first = Math.max(0, Math.floor(v.start))
  const last = Math.min(packets.length, Math.ceil(v.start + v.visible))
  const barWidth = cssW / Math.max(1, v.visible)
  for (let i = first; i < last; i++) {
    const packet = packets[i]!
    const x = ((i - v.start) / v.visible) * cssW
    const height = Math.max(2, (packet.source.size / maxBytes) * (cssH - 4))
    ctx.fillStyle =
      i === current
        ? '#fbbf24'
        : i >= activeFirst && i <= activeLast
          ? i === hovered
            ? '#7dd3fc'
            : '#0ea5e9'
          : i === hovered
            ? '#64748b'
            : '#334155'
    ctx.fillRect(x, cssH - 2 - height, Math.max(barWidth - 0.5, 0.75), height)
    if (i === hovered) {
      ctx.strokeStyle = '#e2e8f0'
      ctx.lineWidth = 1
      ctx.strokeRect(x + 0.5, 1.5, Math.max(barWidth - 1, 2), cssH - 3)
    }
  }
  if (v.visible < packets.length) {
    ctx.fillStyle = 'rgba(148, 163, 184, 0.25)'
    ctx.fillRect(0, cssH - 2, cssW, 2)
    ctx.fillStyle = '#38bdf8'
    const x0 = (v.start / packets.length) * cssW
    const x1 = ((v.start + v.visible) / packets.length) * cssW
    ctx.fillRect(x0, cssH - 2, Math.max(2, x1 - x0), 2)
  }
}
watch(
  [segment, cursorAudioPacket, hoveredPacket, scrubView, packetCount, maxPacketBytes],
  requestScrubPaint,
)
onMounted(requestScrubPaint)
onBeforeUnmount(() => {
  if (scrubPaintFrame !== null) cancelAnimationFrame(scrubPaintFrame)
})

function openSegment(index: number): void {
  const m = model.value
  if (!m) return
  fileStore.openVorbisSegmentAt(index * fileStore.vorbisSegmentSize)
  const seg = fileStore.activeVorbisScope
  if (seg) timeline.goTo(stepBase.value + (seg.packetStepIndex[0] ?? 0))
}
function setSegmentSize(size: number): void {
  fileStore.setVorbisSegmentSize(size)
  const seg = fileStore.activeVorbisScope
  if (seg) timeline.goTo(stepBase.value + (seg.packetStepIndex[0] ?? 0))
}
function closeScope(): void {
  if (fileStore.model?.kind === 'mkv') fileStore.closeMkvAudioTrack()
  else fileStore.closeVorbisScope()
  timeline.goTo(0)
}
</script>

<template>
  <nav data-testid="vorbis-sidebar" class="space-y-4 p-3 text-xs" aria-label="File structure">
    <template v-if="model">
      <header>
        <h3 class="font-bold text-slate-300">
          {{ model.transport === 'ogg' ? 'Ogg Vorbis stream' : 'Matroska Vorbis track' }}
        </h3>
        <p class="mt-1 text-[11px] text-slate-500">
          {{ channels }} channel{{ channels === 1 ? '' : 's' }} ·
          {{ sampleRate.toLocaleString() }} Hz ·
          {{ duration.toFixed(2) }} s ·
          {{ model.audioPackets.length.toLocaleString() }} audio packets
        </p>
        <p class="text-[11px] text-slate-600">
          blocks {{ model.identification.blocksize0 }}/{{ model.identification.blocksize1 }} ·
          {{ model.setup.codebooks.length }} codebooks ·
          {{ model.setup.modes.length }} modes
          <template v-if="model.transport === 'ogg'">
            · {{ model.pages.length.toLocaleString() }} pages
            <span
              v-if="model.pages.length > 0"
              :class="model.pages.every((p) => p.crcOk) ? 'text-emerald-500' : 'font-bold text-red-400'"
            >
              {{ model.pages.every((p) => p.crcOk) ? '· CRCs ✓' : `· ${model.pages.filter((p) => !p.crcOk).length} CRC failures` }}
            </span>
          </template>
        </p>
        <p v-if="model.error || fileStore.vorbisOpenError" data-testid="vorbis-open-error" class="mt-1 rounded bg-red-950 px-1.5 py-0.5 text-[10px] text-red-400">
          {{ model.error || fileStore.vorbisOpenError }}
        </p>
      </header>

      <section>
        <h4 class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          packets — click to decode · scroll = zoom · drag = pan
        </h4>
        <canvas
          ref="scrubberRef"
          data-testid="segment-scrubber"
          class="mb-1 h-16 w-full cursor-pointer rounded-lg border border-slate-800 bg-slate-950"
          :data-view-start="scrubView.start.toFixed(0)"
          :data-view-visible="Math.max(1, scrubView.visible).toFixed(0)"
          :title="`${packetCount.toLocaleString()} audio packets, bar height = packet size`"
          @wheel="onScrubWheel"
          @pointerdown="onScrubDown"
          @pointermove="onScrubMove"
          @pointerup="onScrubUp"
          @pointerleave="onScrubUp"
          @click="onScrubClick"
          @dblclick="onScrubDoubleClick"
        />
        <p
          v-if="hoveredInfo"
          class="mt-0.5 font-mono text-[10px] text-sky-300"
          data-testid="scrubber-hover-info"
        >
          packet #{{ hoveredInfo.packet }} · t={{ hoveredInfo.time.toFixed(2) }} s ·
          {{ hoveredInfo.bytes }} B · segment {{ hoveredInfo.segment }}
        </p>
        <p v-else class="mt-0.5 text-[10px] text-slate-500">
          segment {{ (segment?.index ?? 0) + 1 }} of {{ segmentCount }} · packets
          {{ segment?.packetStart ?? 0 }}–{{ (segment?.packetStart ?? 0) + (segment?.packetCount ?? Math.min(fileStore.vorbisSegmentSize, packetCount)) - 1 }}
          <span v-if="scrubZoomed" class="text-slate-600">
            (zoomed: {{ Math.max(1, scrubView.visible).toFixed(0) }} packets visible — double-click to fit)
          </span>
        </p>

        <div class="mt-2 flex items-center gap-1 text-[10px] text-slate-500">
          <span>packets/segment:</span>
          <button
            v-for="size in [5, 10, 20, 50, 100]"
            :key="size"
            type="button"
            :data-testid="`vorbis-segment-size-${size}`"
            class="rounded px-1.5 py-0.5"
            :class="fileStore.vorbisSegmentSize === size ? 'bg-sky-600 text-white' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'"
            @click="setSegmentSize(size)"
          >{{ size }}</button>
        </div>

        <div v-if="segment" class="mb-1 mt-2 flex items-baseline justify-between">
          <h4 class="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
            Segment {{ segment.index }} — packets {{ segment.packetStart }}–{{ segment.packetStart + segment.packetCount - 1 }}
          </h4>
          <span class="flex gap-1">
            <button
              type="button"
              data-testid="vorbis-segment-prev"
              class="rounded bg-slate-800 px-1.5 py-0.5 text-slate-300 hover:bg-slate-700 disabled:opacity-30"
              :disabled="segment.index === 0"
              @click="openSegment(segment.index - 1)"
            >←</button>
            <button
              type="button"
              data-testid="vorbis-segment-next"
              class="rounded bg-slate-800 px-1.5 py-0.5 text-slate-300 hover:bg-slate-700 disabled:opacity-30"
              :disabled="segment.index >= segmentCount - 1"
              @click="openSegment(segment.index + 1)"
            >→</button>
          </span>
        </div>
      </section>

      <section v-if="segment">
        <ul class="max-h-96 space-y-1 overflow-y-auto">
          <li v-for="(packet, i) in segment.packets" :key="packet.index">
            <button
              type="button"
              :data-testid="`vorbis-scope-packet-${packet.audioIndex}`"
              class="w-full rounded-lg border px-2 py-1.5 text-left transition-colors hover:bg-slate-900"
              :class="cursorPacket === i ? 'border-sky-600 bg-sky-950/30' : 'border-slate-800 bg-slate-900/60'"
              :title="`jump to packet #${packet.audioIndex}'s decode steps`"
              @click="timeline.goTo(stepBase + (segment.packetStepIndex[i] ?? 0))"
            >
              <span class="flex items-center justify-between gap-2">
                <span class="font-semibold text-slate-300">
                  packet #{{ packet.audioIndex }}
                  <span v-if="cursorPacket === i" class="text-sky-400">◀ here</span>
                </span>
                <span class="text-[10px] text-slate-500">
                  {{ packet.blockSize }} · {{ packet.samplesPerChannel }} samples
                </span>
              </span>
            </button>
          </li>
        </ul>
        <button
          type="button"
          data-testid="vorbis-close-packet"
          class="mt-2 w-full rounded-lg bg-slate-800 px-2 py-1 text-[10px] font-semibold text-slate-200 hover:bg-slate-700"
          @click="closeScope"
        >
          ← back to {{ model.pages.length > 0 ? 'container' : 'track' }}
        </button>
      </section>
    </template>
  </nav>
</template>