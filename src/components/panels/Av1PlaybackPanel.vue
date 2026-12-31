<script setup lang="ts">
/** AV1 Playback tab: a manual decode window over the track's display
 *  events. A sample is a temporal unit that may hold several coded
 *  frames and a show-existing event; the range decoder walks the state
 *  once, yields between samples, and only samples that actually display
 *  a picture become thumbnails. */
import { computed, onUnmounted, ref, watch } from 'vue'

import PixelCanvas from '@/components/PixelCanvas.vue'
import RgbaThumb from '@/components/RgbaThumb.vue'
import { applyAlphaPlane, av1DisplayPixels } from '@/lib/av1/display'
import { av1SampleBadgeClass, av1SampleKind } from '@/lib/av1/labels'
import type { Av1VideoSampleModel } from '@/lib/av1/model'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const viewStore = useViewStore()

const trackEntry = computed(() => fileStore.activeAv1VideoTrack)
const track = computed(() => trackEntry.value?.track ?? null)
const trackIndex = computed(() => fileStore.activeAv1TrackIndex)
const trackNumber = computed(() => {
  const t = track.value
  if (!t) return 0
  return 'trackNumber' in t ? t.trackNumber : t.id
})
const shownIndices = computed<number[]>(() => {
  const t = track.value
  if (!t) return []
  return t.samples.filter((s) => s.av1ShowFrame !== false).map((s) => s.index)
})

const defaultLength = computed(() => {
  const t = track.value
  const count = shownIndices.value.length
  if (!t || count === 0) return 1
  const color = t.av1Sequence?.color
  const bytesPerPixel = color && color.subsamplingX === 0 && color.subsamplingY === 0 ? 3 : 1.5
  const frameBytes = Math.max(1, Math.floor((t.width ?? 96) * (t.height ?? 64) * bytesPerPixel))
  return Math.max(1, Math.min(count, Math.floor(160_000_000 / frameBytes)))
})
const rangeStartInput = ref(1)
const rangeLengthInput = ref(1)
const playRange = ref<{ start: number; length: number } | null>(null)
const playPictures = ref<Map<number, Av1VideoSampleModel>>(new Map())
const playAlphas = ref<Map<number, Av1VideoSampleModel>>(new Map())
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
    playAlphas.value = new Map()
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
  colorType: (playAlphas.value.has(currentSampleIndex.value) ? 6 : 2) as 2 | 6,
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

function displays(model: Av1VideoSampleModel): boolean {
  return model.displayStep !== undefined || model.header.showFrame
}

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
  playAlphas.value = new Map()
  playPos.value = 0
  decodeError.value = ''
  const firstSample = shownIndices.value[start]!
  const lastSample = shownIndices.value[start + length - 1]!
  decodeProgress.value = { done: 0, total: lastSample - firstSample + 1 }
  try {
    await fileStore.decodeAv1PlaybackRange(
      firstSample,
      lastSample,
      (sampleIndex, model) => {
        if (token !== playToken) return
        if (displays(model)) {
          const next = new Map(playPictures.value)
          next.set(sampleIndex, model)
          playPictures.value = next
        }
        decodeProgress.value = {
          done: sampleIndex - firstSample + 1,
          total: lastSample - firstSample + 1,
        }
      },
      () => token !== playToken,
      (sampleIndex, model) => {
        if (token !== playToken) return
        const next = new Map(playAlphas.value)
        next.set(sampleIndex, model)
        playAlphas.value = next
      },
    )
  } catch (error) {
    if (token !== playToken) return
    decodeError.value = error instanceof Error ? error.message : String(error)
    decodeProgress.value = null
    return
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
  // MP4/AVIF store timeStart/duration in TRACK TIMESCALE TICKS;
  // Matroska already normalized its timestamps to milliseconds. The
  // delta between display events is the frame's real duration, so a
  // 512-tick frame at 15360 Hz is 33.33 ms and a 1-tick frame at 2 Hz
  // is 500 ms — never a raw tick count.
  if ('timescale' in t) {
    const scale = t.timescale > 0 ? 1000 / t.timescale : 40
    const fallback = cur.duration ? cur.duration * scale : 40
    if (!next) return Math.max(20, Math.round(fallback))
    return Math.max(20, Math.round((next.timeStart - cur.timeStart) * scale))
  }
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
    if (!playing.value || !playRange.value) return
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
  const ok = await fileStore.openAv1SampleAt(sampleIndex, trackIndex.value)
  if (ok) {
    timeline.goTo(fileStore.activeAv1SampleModel?.stepStart ?? 0)
    viewStore.setTab('image')
  }
}

function picturePixels(sampleIndex: number, model: Av1VideoSampleModel): Uint8Array {
  const base = av1DisplayPixels(model)
  const alpha = playAlphas.value.get(sampleIndex)
  if (!alpha || alpha.width !== model.width || alpha.height !== model.height) return base
  return applyAlphaPlane(base, alpha.y, fileStore.activeAv1AlphaPremultiplied)
}

function badge(model: Av1VideoSampleModel): string {
  if (model.displayStep !== undefined) {
    const step = model.steps[model.displayStep]
    const slot = step?.type === 'av1:show-existing' ? step.slot : undefined
    return av1SampleKind({ av1ShowExisting: true, av1ShowExistingIndex: slot }).badge
  }
  return av1SampleKind({ av1FrameType: model.header.frameType }).badge
}
function badgeClass(model: Av1VideoSampleModel): string {
  if (model.displayStep !== undefined) {
    const step = model.steps[model.displayStep]
    const slot = step?.type === 'av1:show-existing' ? step.slot : undefined
    return av1SampleBadgeClass({ av1ShowExisting: true, av1ShowExistingIndex: slot })
  }
  return av1SampleBadgeClass({ av1FrameType: model.header.frameType })
}
</script>

<template>
  <div data-testid="av1-playback-panel" class="flex h-full min-h-0 flex-col gap-3 overflow-y-auto p-4">
    <template v-if="track">
      <div class="flex flex-wrap items-baseline justify-between gap-2">
        <h3 class="text-sm font-bold text-slate-200">
          AV1 playback
          <span class="ml-2 text-[11px] font-normal text-slate-500">
            track #{{ trackNumber }} · {{ track.width }}×{{ track.height }} ·
            {{ shownIndices.length }} shown frame{{ shownIndices.length === 1 ? '' : 's' }} ·
            {{ track.samples.length - shownIndices.length }} reference-only
          </span>
        </h3>
        <p class="text-[10px] text-slate-600">video only — the audio track is not decoded here</p>
      </div>

      <div class="flex flex-wrap items-end gap-2 text-[11px] text-slate-400">
        <label class="flex flex-col gap-0.5">
          start (shown frame)
          <input v-model.number="rangeStartInput" type="number" min="1" :max="shownIndices.length" class="w-20 rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-slate-200" data-testid="av1-play-range-start" />
        </label>
        <label class="flex flex-col gap-0.5">
          length
          <input v-model.number="rangeLengthInput" type="number" min="1" :max="shownIndices.length" class="w-20 rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-slate-200" data-testid="av1-play-range-length" />
        </label>
        <button
          type="button"
          class="rounded border border-sky-700 bg-sky-950/50 px-2 py-1 text-sky-200 transition-colors hover:bg-sky-900/60 disabled:opacity-40"
          :disabled="decodeProgress !== null"
          data-testid="av1-play-decode"
          @click="decodeRange"
        >
          {{ decodeProgress ? `decoding ${decodeProgress.done}/${decodeProgress.total}…` : 'decode window' }}
        </button>
        <span v-if="decodeProgress" class="text-[10px] text-slate-500" data-testid="av1-play-progress">
          silent decode, {{ decodeProgress.done }} of {{ decodeProgress.total }} samples
        </span>
        <span v-if="decodeError" class="text-[10px] text-rose-300" data-testid="av1-play-error">{{ decodeError }}</span>
      </div>

      <div class="flex h-[45vh] min-h-[240px]" data-testid="av1-play-canvas">
        <PixelCanvas
          v-if="currentPicture"
          :pixels="picturePixels(currentSampleIndex, currentPicture)"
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
          data-testid="av1-play-toggle"
          @click="togglePlayback"
        >{{ playing ? 'pause' : 'play' }}</button>
        <input
          v-if="rangeSampleIndices.length > 1"
          type="range"
          min="0"
          :max="rangeSampleIndices.length - 1"
          :value="playPos"
          class="min-w-0 flex-1"
          data-testid="av1-play-scrubber"
          @input="scrubTo(Number(($event.target as HTMLInputElement).value))"
        />
        <span class="shrink-0 font-mono text-[10px] text-slate-500">
          {{ rangeSampleIndices.length > 0 ? `${playPos + 1}/${rangeSampleIndices.length}` : '—' }}
        </span>
      </div>

      <div v-if="decodedFrames.length > 0" class="grid grid-cols-[repeat(auto-fill,minmax(96px,1fr))] gap-2" data-testid="av1-play-thumbs">
        <button
          v-for="(sampleIndex, pos) in decodedFrames"
          :key="sampleIndex"
          type="button"
          class="rounded-lg border p-1 text-left transition-colors"
          :class="sampleIndex === currentSampleIndex ? 'border-sky-400 bg-sky-950/40' : 'border-slate-800 bg-slate-900/40 hover:border-slate-600'"
          :data-testid="`av1-play-thumb-${sampleIndex}`"
          :title="`shown frame ${pos + 1} (sample ${sampleIndex + 1}) — open its decode`"
          @click="openFromThumbnail(sampleIndex)"
        >
          <RgbaThumb :pixels="picturePixels(sampleIndex, playPictures.get(sampleIndex)!)" :width="playPictures.get(sampleIndex)!.width" :height="playPictures.get(sampleIndex)!.height" />
          <span class="mt-1 block font-mono text-[10px] text-slate-400">
            {{ pos + 1 }} · sample {{ sampleIndex + 1 }}
            <span :class="badgeClass(playPictures.get(sampleIndex)!)"> · {{ badge(playPictures.get(sampleIndex)!) }}</span>
          </span>
        </button>
      </div>
    </template>
    <p v-else class="rounded-lg border border-slate-800 bg-slate-950 p-4 text-xs text-slate-500">
      This file has no AV1 video track.
    </p>
  </div>
</template>