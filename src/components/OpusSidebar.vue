<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import { clampView, fitView, sampleAtPixel, zoomAt, type WaveView } from '@/lib/audio/wave-view'
import { parseOpusPacket } from '@/lib/opus/decode-packet'
import { opusScopeCursorPacket } from '@/lib/opus/decode-pcm'
import { opusPacketSampleCount } from '@/lib/opus/opus-model'
import type { OpusPacketInfo } from '@/lib/opus/decode-opus'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

// The opus model in scope: a direct opus file, or an MKV audio
// track's scope presenting as one (the container revolution).
const model = computed(() => {
  const scope = fileStore.scopeModel
  if (scope?.kind === 'opus') return scope
  const m = fileStore.model
  return m?.kind === 'opus' ? m : null
})

const duration = computed(() => {
  const samples = model.value?.container.totalSamples ?? 0
  return samples / 48000
})

const scope = computed(() => (model.value ? fileStore.activeOpusScope : null))
const segment = computed(() => scope.value?.segment ?? null)

/** The packet the timeline cursor sits in, within the scope. */
const cursorPacket = computed(() => {
  const s = scope.value
  if (!s) return null
  return opusScopeCursorPacket(s, Math.min(timeline.current, s.steps.length - 1))
})
const cursorAudioPacket = computed(() => {
  const s = scope.value
  const cursor = cursorPacket.value
  return s && cursor ? s.segment.packetStart + cursor.localIndex : -1
})

// ---- packet scrubber (the MP3/AAC/Vorbis selector) -------------------
const packetCount = computed(() => model.value?.container.audioPackets.length ?? 0)
const maxPacketBytes = computed(() => {
  let max = 1
  for (const packet of model.value?.container.audioPackets ?? []) {
    if (packet.size > max) max = packet.size
  }
  return max
})

/** A packet's duration in 48 kHz samples. Contiguous packets read the
 *  TOC bytes directly; page-spanning packets use the logical packet
 *  bytes (page headers are not audio). */
function packetSampleCount(bytes: Uint8Array, packet: OpusPacketInfo): number {
  if (packet.data || (packet.parts?.length ?? 0) > 1) {
    try {
      const gen = parseOpusPacket(bytes, packet)
      let next = gen.next()
      while (!next.done) next = gen.next()
      return next.value.toc ? next.value.toc.durationMs * 48 : 0
    } catch {
      return 0
    }
  }
  return opusPacketSampleCount(bytes, packet.start, packet.end) ?? 0
}

/** Packet start times (seconds), trimmed by OpusHead pre-skip. Built
 *  lazily from TOC durations — no audio decode. */
const packetTimes = computed<number[]>(() => {
  const m = model.value
  const bytes = fileStore.bytes
  if (!m || !bytes) return []
  const packets = m.container.audioPackets
  const times = new Array<number>(packets.length)
  const preSkip = m.container.head.preSkip
  const total = m.container.totalSamples
  let raw = 0
  for (let i = 0; i < packets.length; i++) {
    times[i] = Math.max(0, Math.min(raw - preSkip, total)) / 48000
    raw += packetSampleCount(bytes, packets[i]!)
  }
  return times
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
  if (!m || index === null || index >= m.container.audioPackets.length) return null
  const packet = m.container.audioPackets[index]!
  return {
    packet: index,
    time: packetTimes.value[index] ?? 0,
    bytes: packet.size,
    segment: Math.floor(index / Math.max(1, fileStore.opusSegmentSize)) + 1,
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
function cancelScrubOpen(): void {
  if (scrubClickTimer !== null) {
    clearTimeout(scrubClickTimer)
    scrubClickTimer = null
  }
}
function onScrubWheel(event: WheelEvent): void {
  event.preventDefault()
  cancelScrubOpen()
  const canvas = scrubberRef.value
  const count = packetCount.value
  if (!canvas || count === 0) return
  const rect = canvas.getBoundingClientRect()
  const fraction = (event.clientX - rect.left) / Math.max(1, rect.width)
  scrubView.value = zoomAt(scrubView.value, fraction, event.deltaY < 0 ? 1 : -1, count)
}
let scrubDrag: { x: number; start: number } | null = null
let scrubDidDrag = false
let scrubClickTimer: ReturnType<typeof setTimeout> | null = null
function onScrubDown(event: PointerEvent): void {
  if (event.button !== 0) return
  cancelScrubOpen()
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
  // The second click of a double-click: the dblclick handler fits.
  if (event.detail > 1) return
  const index = packetAtEvent(event)
  if (index === null) return
  // Opening an Opus segment decodes it synchronously. Defer the open so a
  // double-click can cancel it and fit the scrubber — otherwise the first
  // click's decode blocks the second click and the browser never emits
  // dblclick. A single click still opens after a short, bounded delay.
  cancelScrubOpen()
  scrubClickTimer = setTimeout(() => {
    scrubClickTimer = null
    timeline.pause()
    fileStore.openOpusPacketAt(index)
    const s = fileStore.activeOpusScope
    if (!s) return
    const local = index - s.segment.packetStart
    timeline.goTo(s.packetStepIndex[local] ?? 0)
  }, 220)
}
function onScrubDoubleClick(): void {
  cancelScrubOpen()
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
  const packets = m.container.audioPackets
  if (packets.length === 0) return
  const v = clampView(scrubView.value, packets.length)
  const seg = segment.value
  const activeFirst = seg?.packetStart ?? -1
  const activeLast = seg ? seg.packetEnd - 1 : -1
  const current = cursorAudioPacket.value
  const hovered = hoveredPacket.value
  const maxBytes = maxPacketBytes.value
  const first = Math.max(0, Math.floor(v.start))
  const last = Math.min(packets.length, Math.ceil(v.start + v.visible))
  const barWidth = cssW / Math.max(1, v.visible)
  for (let i = first; i < last; i++) {
    const packet = packets[i]!
    const x = ((i - v.start) / v.visible) * cssW
    const height = Math.max(2, (packet.size / maxBytes) * (cssH - 4))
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
  cancelScrubOpen()
})

/** Step within the scope → the neighboring segments. */
function openSegmentIndex(index: number): void {
  const m = model.value
  if (!m) return
  const size = fileStore.opusSegmentSize
  const position = Math.min(index * size, m.container.audioPackets.length - 1)
  fileStore.openOpusPacketAt(position)
  const s = fileStore.activeOpusScope
  if (s) timeline.goTo(0)
}

const segmentCount = computed(() => {
  const m = model.value
  if (!m) return 0
  return Math.ceil(m.container.audioPackets.length / Math.max(1, fileStore.opusSegmentSize))
})

function setSegmentSize(size: number): void {
  if (size === fileStore.opusSegmentSize) return
  const wasOpen = fileStore.activeOpusScope !== null
  const current = cursorAudioPacket.value
  fileStore.setOpusSegmentSize(size)
  if (!wasOpen) return
  const target = current >= 0 ? current : 0
  fileStore.openOpusPacketAt(target)
  const s = fileStore.activeOpusScope
  if (s) {
    const local = target - s.segment.packetStart
    timeline.goTo(s.packetStepIndex[local] ?? 0)
  }
}

/** Close the scope — back to the container steps. */
function closeScope(): void {
  fileStore.closeOpusPacket()
}
</script>

<template>
  <nav data-testid="opus-sidebar" class="space-y-4 p-3 text-xs" aria-label="File structure">
    <template v-if="model">
      <header>
        <h3 class="font-bold text-slate-300">Ogg Opus stream</h3>
        <p class="mt-1 text-[11px] text-slate-500">
          {{ model.container.head.channels }} channel{{
            model.container.head.channels === 1 ? '' : 's'
          }} ·
          {{ duration.toFixed(2) }} s at 48 kHz ·
          {{ model.container.audioPackets.length.toLocaleString() }} audio packets
        </p>
        <p class="text-[11px] text-slate-600">
          pre-skip {{ model.container.head.preSkip.toLocaleString() }} samples ·
          gain {{ (model.container.head.outputGain / 256).toFixed(2) }} dB
          <!-- An MKV track scope has NO Ogg pages (the packets come
               from Matroska blocks) — the page line stays absent
               rather than showing a lying "0 pages · CRCs ✓". -->
          <template v-if="model.container.pages.length > 0">
            · {{ model.container.pages.length.toLocaleString() }} pages
            <span :class="model.container.pages.every((p) => p.crcOk) ? 'text-emerald-500' : 'font-bold text-red-400'">
              {{
                model.container.pages.every((p) => p.crcOk)
                  ? '· CRCs ✓'
                  : `· ${model.container.pages.filter((p) => !p.crcOk).length} CRC failures`
              }}
            </span>
          </template>
          <template v-else> · Matroska track packets (no Ogg pages)</template>
        </p>
        <p v-if="model.error" class="mt-1 rounded bg-red-950 px-1.5 py-0.5 text-[10px] text-red-400">
          {{ model.error }}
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
          segment {{ (segment?.index ?? 0) + 1 }} of {{ Math.max(1, segmentCount) }}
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
            :data-testid="`opus-segment-size-${size}`"
            class="rounded px-1.5 py-0.5"
            :class="fileStore.opusSegmentSize === size ? 'bg-sky-600 text-white' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'"
            @click="setSegmentSize(size)"
          >{{ size }}</button>
        </div>
      </section>

      <template v-if="segment">
        <!-- The open segment: its packets ARE the timeline. -->
        <section>
          <div class="mb-1 flex items-baseline justify-between">
            <h4 class="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
              Segment {{ segment.index }} — packets {{ segment.packetStart }}–{{
                segment.packetEnd - 1
              }}
            </h4>
            <span class="flex gap-1">
              <button
                type="button"
                data-testid="opus-segment-prev"
                class="rounded bg-slate-800 px-1.5 py-0.5 text-slate-300 hover:bg-slate-700 disabled:opacity-30"
                :disabled="segment.index === 0"
                title="the previous segment (decoded from its end state — exact threading)"
                @click="openSegmentIndex(segment.index - 1)"
              >
                ←
              </button>
              <button
                type="button"
                data-testid="opus-segment-next"
                class="rounded bg-slate-800 px-1.5 py-0.5 text-slate-300 hover:bg-slate-700 disabled:opacity-30"
                :disabled="segment.index >= segmentCount - 1"
                title="the next segment (continues from this one's exit state)"
                @click="openSegmentIndex(segment.index + 1)"
              >
                →
              </button>
            </span>
          </div>
          <p
            v-if="segment.approximate"
            class="mb-1 rounded border border-amber-900/60 bg-amber-950/20 px-1.5 py-1 text-[10px] leading-relaxed text-amber-200"
            title="This segment decoded from a fresh state (a seek): its first ~1–2 frames' energies are approximate until the prediction converges — what libopus does when seeking."
          >
            ≈ seek segment — first frames' energies approximate
          </p>
          <ul class="max-h-96 space-y-1 overflow-y-auto">
            <li v-for="(entry, i) in segment.perPacket" :key="entry.packetIndex">
              <button
                type="button"
                :data-testid="`opus-scope-packet-${entry.packetIndex}`"
                class="w-full rounded-lg border px-2 py-1.5 text-left transition-colors hover:bg-slate-900"
                :class="[
                  cursorPacket?.localIndex === i
                    ? 'border-sky-600 bg-sky-950/30'
                    : 'border-slate-800 bg-slate-900/60',
                ]"
                :title="`jump to packet #${entry.packetIndex}'s decode steps`"
                @click="timeline.goTo(scope?.packetStepIndex[i] ?? 0)"
              >
                <span class="flex items-center justify-between gap-2">
                  <span class="font-semibold text-slate-300">
                    packet #{{ entry.packetIndex }}
                    <span v-if="cursorPacket?.localIndex === i" class="text-sky-400">◀ here</span>
                  </span>
                  <span class="text-[10px] text-slate-500">
                    {{ entry.frames.length }} frame{{ entry.frames.length === 1 ? '' : 's' }}
                  </span>
                </span>
              </button>
            </li>
          </ul>
          <button
            type="button"
            data-testid="opus-close-packet"
            class="mt-2 w-full rounded-lg bg-slate-800 px-2 py-1 text-[10px] font-semibold text-slate-200 hover:bg-slate-700"
            @click="closeScope"
          >
            ← back to container
          </button>
        </section>
      </template>

      <section v-else class="rounded-lg border border-slate-800 bg-slate-900/40 p-2 text-[10px] leading-relaxed text-slate-500">
        <p class="font-semibold text-slate-400">No packet open</p>
        <p class="mt-0.5">
          Use the packet scrubber above, the
          <span class="text-sky-400">Overview</span> tab's packet grid, or the Audio tab's
          waveform and energy map. Opening one puts its whole segment on the timeline.
        </p>
      </section>
    </template>
  </nav>
</template>
