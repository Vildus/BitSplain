<script setup lang="ts">
/** VP9 Playback tab: a manual decode window over the track's shown
 *  samples. A sample may carry a superframe (hidden alt-ref + visible
 *  frame) or a show_existing_frame; both decode through the VP9 state
 *  walk, and only frames the sample actually displays become
 *  thumbnails. Playback uses the container timestamps (VP9 does not
 *  reorder), and the timer lives here. */
import { computed, onUnmounted, ref, watch } from 'vue'

import PixelCanvas from '@/components/PixelCanvas.vue'
import RgbaThumb from '@/components/RgbaThumb.vue'
import type { Vp9VideoSampleModel } from '@/lib/vp9/model'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const viewStore = useViewStore()

const trackEntry = computed(() => fileStore.activeVp9VideoTrack)
const track = computed(() => trackEntry.value?.track ?? null)
const trackIndex = computed(() => fileStore.activeVp9TrackIndex)
const shownIndices = computed<number[]>(() => track.value?.presentationOrder ?? [])

const defaultLength = computed(() => {
  const t = track.value
  const count = shownIndices.value.length
  if (!t || count === 0) return 1
  const frameBytes = Math.max(1, Math.floor((t.width ?? 96) * (t.height ?? 64) * 1.5))
  return Math.max(1, Math.min(count, Math.floor(160_000_000 / frameBytes)))
})
const rangeStartInput = ref(1)
const rangeLengthInput = ref(1)
const playRange = ref<{ start: number; length: number } | null>(null)
const playPictures = ref<Map<number, Vp9VideoSampleModel>>(new Map())
const playPos = ref(0)
const playing = ref(false)
const decodeProgress = ref<{ done: number; total: number } | null>(null)
const decodeError = ref('')
let playTimer: ReturnType<typeof setTimeout> | null = null
let playToken = 0

watch(
  [trackIndex, shownIndices],
  () => {
    stopPlayback()
    playToken++
    playPictures.value = new Map()
    playRange.value = null
    playPos.value = 0
    decodeProgress.value = null
    decodeError.value = ''
    rangeStartInput.value = 1
    rangeLengthInput.value = defaultLength.value
  },
  { immediate: true },
)

const rangeSampleIndices = computed<number[]>(() => {
  const r = playRange.value
  if (!r) return []
  return shownIndices.value.slice(r.start, r.start + r.length)
})
const currentSampleIndex = computed(() => rangeSampleIndices.value[playPos.value] ?? -1)
const currentPicture = computed(() => {
  const idx = currentSampleIndex.value
  return idx >= 0 ? (playPictures.value.get(idx) ?? null) : null
})
const canvasInfo = computed(() => ({
  width: currentPicture.value?.width ?? track.value?.width ?? 0,
  height: currentPicture.value?.height ?? track.value?.height ?? 0,
  bitDepth: 8,
  colorType: 2 as const,
  interlaced: false,
}))
const canvasScanlines = computed(() => {
  const w = canvasInfo.value.width
  const h = canvasInfo.value.height
  if (!currentPicture.value || w <= 0 || h <= 0) return []
  return Array.from({ length: h }, (_, rowIndex) => ({
    pass: 0,
    rowIndex,
    filteredStart: rowIndex * w * 4 - 1,
    filteredEnd: (rowIndex + 1) * w * 4,
    stepIndex: 0,
    filterType: 0,
  }))
})

async function decodeRange(): Promise<void> {
  const total = shownIndices.value.length
  if (total === 0) return
  const start = Math.max(0, Math.min((rangeStartInput.value || 1) - 1, total - 1))
  const length = Math.max(1, Math.min(rangeLengthInput.value || 1, total - start))
  rangeStartInput.value = start + 1
  rangeLengthInput.value = length
  stopPlayback()
  const token = ++playToken
  playRange.value = { start, length }
  playPictures.value = new Map()
  playPos.value = 0
  decodeError.value = ''
  const firstSample = shownIndices.value[start]!
  const lastSample = shownIndices.value[start + length - 1]!
  decodeProgress.value = { done: 0, total: lastSample - firstSample + 1 }
  for (let sampleIndex = firstSample; sampleIndex <= lastSample; sampleIndex++) {
    if (token !== playToken) return
    try {
      const decoded = await fileStore.decodeVp9FrameAt(sampleIndex, trackIndex.value)
      if (!decoded) throw new Error('no VP9 video track')
      const sample = decoded.sample
      if (sample.header.showFrame) {
        const next = new Map(playPictures.value)
        next.set(sampleIndex, sample)
        playPictures.value = next
      }
    } catch (error) {
      if (token !== playToken) return
      decodeError.value = error instanceof Error ? error.message : String(error)
      decodeProgress.value = null
      return
    }
    decodeProgress.value = { done: sampleIndex - firstSample + 1, total: lastSample - firstSample + 1 }
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
  if (token === playToken) decodeProgress.value = null
}

const decodedFrames = computed<number[]>(() =>
  rangeSampleIndices.value.filter((sampleIndex) => playPictures.value.has(sampleIndex)),
)
const canPlay = computed(
  () =>
    playRange.value !== null &&
    rangeSampleIndices.value.length > 0 &&
    rangeSampleIndices.value.every((sampleIndex) => playPictures.value.has(sampleIndex)),
)

function stopPlayback(): void {
  if (playTimer !== null) clearTimeout(playTimer)
  playTimer = null
  playing.value = false
}
function displayDurationMs(pos: number): number {
  const t = track.value
  const list = rangeSampleIndices.value
  const idx = list[pos]
  if (!t || idx === undefined) return 40
  const cur = t.samples[idx]
  if (!cur) return 40
  const nextIdx = list[pos + 1]
  const next = nextIdx !== undefined ? t.samples[nextIdx] : undefined
  const fallback = cur.duration || (t.defaultDurationNs ? t.defaultDurationNs / 1e6 : 40)
  if (!next) return Math.max(20, Math.round(fallback))
  return Math.max(20, Math.round(next.timeStart - cur.timeStart))
}
function togglePlayback(): void {
  if (playing.value) {
    stopPlayback()
    return
  }
  if (rangeSampleIndices.value.length === 0 || !canPlay.value) return
  playing.value = true
  const step = (): void => {
    if (!playing.value) return
    if (!playRange.value) return
    playPos.value = (playPos.value + 1) % rangeSampleIndices.value.length
    playTimer = setTimeout(step, displayDurationMs(playPos.value))
  }
  playTimer = setTimeout(step, displayDurationMs(playPos.value))
}
onUnmounted(stopPlayback)
function scrubTo(pos: number): void {
  stopPlayback()
  playPos.value = pos
}
async function openFromThumbnail(sampleIndex: number): Promise<void> {
  stopPlayback()
  timeline.pause()
  const ok = await fileStore.openVp9SampleAtAsync(sampleIndex, trackIndex.value)
  if (ok) {
    timeline.goTo(fileStore.activeVp9SampleModel?.stepStart ?? 0)
    viewStore.setTab('image')
  }
}
</script>

<template>
  <div data-testid="vp9-playback-panel" class="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-4">
    <template v-if="track">
      <div class="flex flex-wrap items-baseline justify-between gap-2">
        <h3 class="text-sm font-bold text-slate-200">
          VP9 playback
          <span class="ml-2 text-[11px] font-normal text-slate-500">
            track #{{ track.trackNumber }} · {{ track.width }}×{{ track.height }} ·
            {{ shownIndices.length }} shown frame{{ shownIndices.length === 1 ? '' : 's' }} ·
            {{ track.samples.length - shownIndices.length }} reference-only
          </span>
        </h3>
        <p class="text-[10px] text-slate-600">video only — the audio track is not decoded here</p>
      </div>

      <div class="flex flex-wrap items-end gap-2 text-[11px] text-slate-400">
        <label class="flex flex-col gap-0.5">
          start (shown frame)
          <input v-model.number="rangeStartInput" type="number" min="1" :max="shownIndices.length" class="w-20 rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-slate-200" data-testid="vp9-play-range-start" />
        </label>
        <label class="flex flex-col gap-0.5">
          length
          <input v-model.number="rangeLengthInput" type="number" min="1" :max="shownIndices.length" class="w-20 rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-slate-200" data-testid="vp9-play-range-length" />
        </label>
        <button
          type="button"
          class="rounded border border-sky-700 bg-sky-950/50 px-2 py-1 text-sky-200 transition-colors hover:bg-sky-900/60 disabled:opacity-40"
          :disabled="decodeProgress !== null"
          data-testid="vp9-play-decode"
          @click="decodeRange"
        >
          {{ decodeProgress ? `decoding ${decodeProgress.done}/${decodeProgress.total}…` : 'decode window' }}
        </button>
        <span v-if="decodeProgress" class="text-[10px] text-slate-500" data-testid="vp9-play-progress">
          silent decode, {{ decodeProgress.done }} of {{ decodeProgress.total }} samples
        </span>
        <span v-if="decodeError" class="text-[10px] text-rose-300" data-testid="vp9-play-error">{{ decodeError }}</span>
      </div>

      <div class="flex h-[45vh] min-h-[240px]" data-testid="vp9-play-canvas">
        <PixelCanvas
          v-if="currentPicture"
          :pixels="currentPicture.pixels"
          :info="canvasInfo"
          :scanlines="canvasScanlines"
          :completed-count="canvasScanlines.length"
          :byte-range="null"
          hint="scroll = zoom · drag = pan"
        />
        <div v-else class="flex flex-1 items-center justify-center rounded-lg border border-slate-800 bg-slate-950 text-xs text-slate-500">
          {{ playRange ? 'the window is decoded — press play' : 'choose a window and decode it (nothing decodes eagerly)' }}
        </div>
      </div>

      <div class="flex items-center gap-2">
        <button
          type="button"
          class="rounded border px-3 py-1 text-[11px] transition-colors"
          :class="playing ? 'border-sky-500 bg-sky-600 text-white' : 'border-slate-700 text-slate-300 hover:bg-slate-800 disabled:opacity-40'"
          :disabled="!canPlay"
          data-testid="vp9-play-toggle"
          @click="togglePlayback"
        >{{ playing ? 'pause' : 'play' }}</button>
        <input
          v-if="rangeSampleIndices.length > 1"
          type="range"
          min="0"
          :max="rangeSampleIndices.length - 1"
          :value="playPos"
          class="min-w-0 flex-1"
          data-testid="vp9-play-scrubber"
          @input="scrubTo(Number(($event.target as HTMLInputElement).value))"
        />
        <span class="shrink-0 font-mono text-[10px] text-slate-500">
          {{ rangeSampleIndices.length > 0 ? `${playPos + 1}/${rangeSampleIndices.length}` : '—' }}
        </span>
      </div>

      <div v-if="decodedFrames.length > 0" class="grid grid-cols-[repeat(auto-fill,minmax(96px,1fr))] gap-2" data-testid="vp9-play-thumbs">
        <button
          v-for="(sampleIndex, pos) in decodedFrames"
          :key="sampleIndex"
          type="button"
          class="rounded-lg border p-1 text-left transition-colors"
          :class="sampleIndex === currentSampleIndex ? 'border-sky-400 bg-sky-950/40' : 'border-slate-800 bg-slate-900/40 hover:border-slate-600'"
          :data-testid="`vp9-play-thumb-${sampleIndex}`"
          :title="`shown frame ${pos + 1} (sample ${sampleIndex + 1}) — open its decode`"
          @click="openFromThumbnail(sampleIndex)"
        >
          <RgbaThumb :pixels="playPictures.get(sampleIndex)!.pixels" :width="playPictures.get(sampleIndex)!.width" :height="playPictures.get(sampleIndex)!.height" />
          <span class="mt-1 block font-mono text-[10px] text-slate-400">
            {{ pos + 1 }} · sample {{ sampleIndex + 1 }}
            <template v-if="playPictures.get(sampleIndex)!.header.showExistingFrame"> · show {{ playPictures.get(sampleIndex)!.header.showExistingIndex }}</template>
          </span>
        </button>
      </div>
    </template>
    <p v-else class="rounded-lg border border-slate-800 bg-slate-950 p-4 text-xs text-slate-500">
      This file has no VP9 video track.
    </p>
  </div>
</template>
