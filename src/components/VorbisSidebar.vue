<script setup lang="ts">
import { computed } from 'vue'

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
        <p v-if="model.comments.vendor" class="truncate text-[11px] text-slate-600">
          vendor "{{ model.comments.vendor }}" · {{ model.comments.comments.length }} comments
        </p>
        <p v-if="model.error || fileStore.vorbisOpenError" data-testid="vorbis-open-error" class="mt-1 rounded bg-red-950 px-1.5 py-0.5 text-[10px] text-red-400">
          {{ model.error || fileStore.vorbisOpenError }}
        </p>
      </header>

      <section>
        <div class="mb-1 flex items-center justify-between">
          <h4 class="text-[10px] font-semibold uppercase tracking-wider text-slate-500">Segment size</h4>
          <span class="flex gap-1">
            <button
              v-for="size in [5, 10, 20, 50, 100]"
              :key="size"
              type="button"
              :data-testid="`vorbis-segment-size-${size}`"
              class="rounded px-1.5 py-0.5"
              :class="fileStore.vorbisSegmentSize === size ? 'bg-sky-600 text-white' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'"
              @click="setSegmentSize(size)"
            >{{ size }}</button>
          </span>
        </div>
        <div v-if="segment" class="mb-1 flex items-baseline justify-between">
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