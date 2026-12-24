<script setup lang="ts">
/**
 * The AVC Playback tab (S5, its own tab per the user's decision): the
 * video plays here in DISPLAY order — the ctts composition order —
 * from pictures decoded SILENTLY on request (never eagerly). The tab
 * exists as soon as the file has an AVC video track (no sample needs
 * to be open). The big canvas shows the current playback picture; the
 * thumbnail grid below shows every DECODED display frame — clicking a
 * thumbnail opens that frame's decode (the jump: the sidebar's
 * video-samples behavior) and switches to the Image tab, where the
 * row-by-row decode walks. Video only — audio is not decoded (and the
 * tab says so).
 */
import { computed, onUnmounted, ref, watch } from 'vue'

import PixelCanvas from '@/components/PixelCanvas.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const viewStore = useViewStore()

/** The container model — the tab needs no open sample. */
const track = computed(() => fileStore.activeAvcVideoTrack?.track ?? null)

/** The SPS's display dimensions (the conformance-cropped size — what
 * a decoder outputs; the planes are the coded size, the compose below
 * reads the display window out of them). */
const displaySize = computed(() => {
  const sps = track.value?.avcC?.parsedSps[0] as unknown as { width?: number; height?: number } | undefined
  return { width: sps?.width ?? 0, height: sps?.height ?? 0 }
})

const presentationOrder = computed(() => track.value?.presentationOrder ?? [])

function ycbcrToRgb(y: number, cb: number, cr: number): [number, number, number] {
  const yy = y - 16
  const ccb = cb - 128
  const ccr = cr - 128
  return [
    Math.round(Math.max(0, Math.min(255, 1.164 * yy + 1.596 * ccr))),
    Math.round(Math.max(0, Math.min(255, 1.164 * yy - 0.391 * ccb - 0.813 * ccr))),
    Math.round(Math.max(0, Math.min(255, 1.164 * yy + 2.018 * ccb))),
  ]
}

// ---- The current playback picture (the big canvas) ----

/** The picture currently shown (null = nothing decoded/shown yet). */
const currentPicture = computed(() => {
  const d = fileStore.avcPlayFrame
  if (d < 0) return null
  const sampleIndex = presentationOrder.value[d]
  if (sampleIndex === undefined) return null
  return fileStore.avcPlayPictures.get(sampleIndex) ?? null
})

/** The full-resolution RGBA of the shown picture — composed once per
 *  PICTURE (the WeakMap is keyed on the raw frame object, so showing
 *  a frame again never re-composes; only SHOWN frames ever compose,
 *  and the planes are read raw, never through Vue's reactive
 *  proxies — §7). */
const playImageCache = new WeakMap<object, Uint8Array>()
const playbackPixels = computed(() => {
  const frame = currentPicture.value
  const { width: w, height: h } = displaySize.value
  if (!frame || w <= 0 || h <= 0) return new Uint8Array(0)
  const cached = playImageCache.get(frame)
  if (cached) return cached
  const stride = frame.mbW * 16
  const cw = frame.mbW * 8
  const out = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      const [r, g, b] = ycbcrToRgb(
        frame.y[y * stride + x]!,
        frame.cb[(y >> 1) * cw + (x >> 1)]!,
        frame.cr[(y >> 1) * cw + (x >> 1)]!,
      )
      out[i] = r
      out[i + 1] = g
      out[i + 2] = b
      out[i + 3] = 255
    }
  }
  playImageCache.set(frame, out)
  return out
})

const canvasInfo = computed(() => ({
  width: displaySize.value.width,
  height: displaySize.value.height,
  bitDepth: 8,
  colorType: 2 as const,
  interlaced: false,
}))

/** A playback picture is finished from step 0 — every row present
 * (the row-reveal walk belongs to an open sample's decode). */
const canvasScanlines = computed(() => {
  const { height: h, width: w } = displaySize.value
  if (!currentPicture.value || h <= 0) return []
  return Array.from({ length: h }, (_, rowIndex) => ({
    pass: 0,
    rowIndex,
    filteredStart: rowIndex * w * 4 - 1,
    filteredEnd: (rowIndex + 1) * w * 4,
    stepIndex: 0,
    filterType: 0,
  }))
})

// ---- The decode window (the range selector + the manual request) ----

/** The selected window's inputs (1-based start, display frames). */
const rangeStartInput = ref(1)
const rangeLengthInput = ref(1)
watch(
  () => fileStore.avcDefaultPlayLength,
  (len) => {
    rangeLengthInput.value = Math.max(1, len)
    rangeStartInput.value = 1
  },
  { immediate: true },
)

/** Decode the selected window (manual — never eager). */
function decodePlayRange(): void {
  const total = presentationOrder.value.length
  if (total === 0) return
  const start = Math.max(1, Math.min(rangeStartInput.value || 1, total)) - 1
  const length = Math.max(1, Math.min(rangeLengthInput.value || 1, total - start))
  rangeStartInput.value = start + 1
  rangeLengthInput.value = length
  void fileStore.decodeAvcPlayRange(start, length)
}

/** One display frame's duration in ms — the REAL gap to the next
 *  display frame's composition timestamp (variable frame rates play
 *  honestly); the sample's own duration stands in for the last. */
function displayDurationMs(d: number): number {
  const t = track.value
  if (!t) return 40
  const cur = t.samples[t.presentationOrder[d]!]
  if (!cur) return 40
  const nextIdx = t.presentationOrder[d + 1]
  const nxt = nextIdx !== undefined ? t.samples[nextIdx] : undefined
  // The containers differ in clock units: the mp4 model's timeStart
  // is ticks scaled by `timescale`, the mkv model's is already ms.
  const nextC = nxt && 'compositionOffset' in nxt ? nxt.compositionOffset : 0
  if (!('timescale' in t) || !('compositionOffset' in cur)) {
    // The mkv model's timestamps are milliseconds already.
    const ms = nxt ? nxt.timeStart - cur.timeStart : cur.duration
    return Math.max(20, Math.round(ms))
  }
  const ticks = nxt
    ? nxt.timeStart + nextC - (cur.timeStart + cur.compositionOffset)
    : cur.duration
  const ts = t.timescale || 1
  return Math.max(20, Math.round((ticks / ts) * 1000))
}

// ---- The play timer (the WebP/GIF precedent — the component owns
//      it, so leaving the tab stops playback) ----

let playTimer: ReturnType<typeof setTimeout> | null = null
function stopPlayback(): void {
  if (playTimer !== null) clearTimeout(playTimer)
  playTimer = null
  fileStore.avcPlaySetPlaying(false)
}
function togglePlayback(): void {
  if (fileStore.avcPlayPlaying) {
    stopPlayback()
    return
  }
  const range = fileStore.avcPlayRange
  if (!range) return
  fileStore.avcPlaySetPlaying(true)
  const step = (): void => {
    if (!fileStore.avcPlayPlaying) return
    const r = fileStore.avcPlayRange
    if (!r) return
    const current = fileStore.avcPlayFrame < r.start ? r.start : fileStore.avcPlayFrame
    const next = current + 1 >= r.start + r.length ? r.start : current + 1
    const sampleIndex = presentationOrder.value[next]
    if (sampleIndex === undefined || !fileStore.avcPlayPictures.has(sampleIndex)) {
      stopPlayback()
      return
    }
    fileStore.avcPlayGo(next)
    playTimer = setTimeout(step, displayDurationMs(next))
  }
  // The frame on the canvas shows for ITS OWN duration first —
  // playing never jumps (the scrubbed frame is what you see).
  const first = fileStore.avcPlayFrame < range.start ? range.start : fileStore.avcPlayFrame
  const firstSample = presentationOrder.value[first]
  if (firstSample === undefined || !fileStore.avcPlayPictures.has(firstSample)) {
    stopPlayback()
    return
  }
  playTimer = setTimeout(step, displayDurationMs(first))
}
onUnmounted(stopPlayback)

/** The scrubber's click: pause + show that frame (opening a frame's
 *  decode is the THUMBNAILS' job — click = open). */
function scrubTo(d: number): void {
  stopPlayback()
  fileStore.avcPlayGo(d)
}

/** A thumbnail's click: open that frame's decode — the sidebar's
 *  video-samples behavior — and JUMP to the Image tab where the
 *  row-by-row decode walks. */
function openFromThumbnail(d: number): void {
  stopPlayback()
  const sampleIndex = presentationOrder.value[d]
  if (sampleIndex === undefined) return
  timeline.pause()
  fileStore.openAvcSampleAt(sampleIndex)
  if (fileStore.activeAvcSampleIndex >= 0) {
    timeline.goTo(0)
    viewStore.setTab('image')
  }
}

// ---- The thumbnails (one per decoded display frame) ----

/** The decoded display frames of the window, in display order. */
const decodedFrames = computed(() => {
  const range = fileStore.avcPlayRange
  if (!range) return []
  const out: number[] = []
  for (let d = range.start; d < range.start + range.length; d++) {
    const sampleIndex = presentationOrder.value[d]
    if (sampleIndex !== undefined && fileStore.avcPlayPictures.has(sampleIndex)) out.push(d)
  }
  return out
})

/** A small downsampled RGBA for one picture — the thumbnail grid's
 *  cells (WeakMap-cached per picture object; nearest-neighbor
 *  sampling straight off the planes, ~20 KB each — a whole 300-frame
 *  window costs a few MB). */
const thumbCache = new WeakMap<object, Uint8Array>()
const THUMB_HEIGHT = 72
function thumbnailOf(d: number): Uint8Array {
  const sampleIndex = presentationOrder.value[d]
  const frame = sampleIndex !== undefined ? fileStore.avcPlayPictures.get(sampleIndex) : undefined
  const { width: w, height: h } = displaySize.value
  if (!frame || w <= 0 || h <= 0) return new Uint8Array(0)
  const cached = thumbCache.get(frame)
  if (cached) return cached
  const th = THUMB_HEIGHT
  const tw = Math.max(1, Math.round((w / h) * th))
  const stride = frame.mbW * 16
  const cw = frame.mbW * 8
  const out = new Uint8Array(tw * th * 4)
  for (let y = 0; y < th; y++) {
    const sy = Math.min(h - 1, Math.floor((y / th) * h))
    for (let x = 0; x < tw; x++) {
      const sx = Math.min(w - 1, Math.floor((x / tw) * w))
      const i = (y * tw + x) * 4
      const [r, g, b] = ycbcrToRgb(
        frame.y[sy * stride + sx]!,
        frame.cb[(sy >> 1) * cw + (sx >> 1)]!,
        frame.cr[(sy >> 1) * cw + (sx >> 1)]!,
      )
      out[i] = r
      out[i + 1] = g
      out[i + 2] = b
      out[i + 3] = 255
    }
  }
  thumbCache.set(frame, out)
  return out
}

/** One picture's thumbnail as a data URL (the img src — cached on
 * the picture object beside the raw pixels). */
const thumbUrlCache = new WeakMap<object, string>()
function thumbnailDataUrl(d: number): string {
  const sampleIndex = presentationOrder.value[d]
  const frame = sampleIndex !== undefined ? fileStore.avcPlayPictures.get(sampleIndex) : undefined
  if (!frame) return ''
  const cached = thumbUrlCache.get(frame)
  if (cached !== undefined) return cached
  const pixels = thumbnailOf(d)
  const tw = Math.max(1, Math.round((displaySize.value.width / displaySize.value.height) * THUMB_HEIGHT))
  const canvas = document.createElement('canvas')
  canvas.width = tw
  canvas.height = THUMB_HEIGHT
  const ctx = canvas.getContext('2d')
  if (!ctx) return ''
  const imageData = new ImageData(new Uint8ClampedArray(pixels), tw, THUMB_HEIGHT)
  ctx.putImageData(imageData, 0, 0)
  const url = canvas.toDataURL()
  thumbUrlCache.set(frame, url)
  return url
}

/** The picture-kind letter's color (the strip's convention: I sky,
 * B violet, P slate). */
function thumbLetterClass(kind: string | undefined): string {
  if (kind === 'I') return 'text-sky-400'
  if (kind === 'B') return 'text-violet-300'
  return 'text-slate-300'
}

const thumbStyle = computed(() => {
  const w = displaySize.value.width
  const h = displaySize.value.height
  if (h <= 0 || w <= 0) return {}
  return { width: `${Math.round((w / h) * THUMB_HEIGHT)}px` }
})

/** The current display frame's caption line. */
const caption = computed(() => {
  const d = fileStore.avcPlayFrame
  if (d < 0 || !currentPicture.value) {
    return 'no frame shown yet — decode a range and scrub or play'
  }
  const sampleIndex = presentationOrder.value[d] ?? -1
  const sample = sampleIndex >= 0 ? track.value?.samples[sampleIndex] : undefined
  return `display frame ${d + 1} of ${presentationOrder.value.length} — video sample ${sampleIndex + 1}${sample?.sliceKind ? `, ${sample.sliceKind} frame` : ''}, the deblocked final; click a thumbnail below to open that frame's own decode`
})
</script>

<template>
  <div v-if="track" data-testid="avc-playback-panel" class="flex h-full flex-col gap-3 overflow-y-auto p-4">
    <!-- The decode window: the range selector and the MANUAL decode
         button (never eager). Always rendered — its rows never
         appear/disappear (§4.2), only their content changes. -->
    <div class="flex flex-col gap-2 rounded-xl border border-slate-800 bg-slate-900/40 p-2" data-testid="avc-player">
      <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
        <span class="font-bold text-slate-200">Playback</span>
        <span class="text-slate-500">
          {{ presentationOrder.length.toLocaleString() }} display frames (ctts order) · video only — audio is not decoded
        </span>
        <!-- The range selector + the manual decode button: appearing
             controls grow LEFT of the stable text (ml-auto). -->
        <span class="ml-auto flex flex-wrap items-center gap-1">
          <label class="flex items-center gap-1 text-slate-500" title="The first display frame to decode (1-based, display order)">
            start
            <input
              v-model.number="rangeStartInput"
              type="number"
              min="1"
              :max="presentationOrder.length"
              class="w-14 rounded border border-slate-700 bg-slate-900 px-1 py-0.5 font-mono text-slate-300"
              data-testid="avc-play-range-start"
            />
          </label>
          <label class="flex items-center gap-1 text-slate-500" title="How many display frames to decode — the default fits a ~160 MiB picture budget; more is your call (the planes are held in memory)">
            frames
            <input
              v-model.number="rangeLengthInput"
              type="number"
              min="1"
              :max="presentationOrder.length"
              class="w-14 rounded border border-slate-700 bg-slate-900 px-1 py-0.5 font-mono text-slate-300"
              data-testid="avc-play-range-length"
            />
          </label>
          <button
            type="button"
            data-testid="avc-play-decode"
            class="rounded border border-slate-700 px-2 py-0.5 text-slate-300 transition-colors hover:bg-slate-800"
            title="Decode the selected display-frame range SILENTLY (no steps, no scope change — only cached pictures). Never automatic: nothing decodes until you ask."
            @click="decodePlayRange"
          >decode {{ rangeLengthInput.toLocaleString() }} frames</button>
        </span>
      </div>
      <!-- The progress / status line: always rendered (an empty span
           keeps the layout stable, §4.2). -->
      <p class="min-h-[16px] text-[11px]" data-testid="avc-play-status">
        <span v-if="fileStore.avcPlayProgress" class="text-sky-300">
          decoding {{ fileStore.avcPlayProgress.done }} of {{ fileStore.avcPlayProgress.total }} display frames…
        </span>
        <span v-else-if="fileStore.avcPlayError" class="text-rose-400">
          {{ fileStore.avcPlayError }}
        </span>
        <span v-else-if="fileStore.avcPlayRange" class="text-slate-500">
          {{ fileStore.avcPlayPictures.size }} picture{{ fileStore.avcPlayPictures.size === 1 ? '' : 's' }} decoded
        </span>
        <span v-else class="text-slate-600">
          no frames decoded yet — pick a range and decode to play (decoding is silent and manual)
        </span>
      </p>
      <!-- The controls + scrubber: always rendered, dimmed with a note
           until a window exists (never disappears — §4.2). -->
      <div
        class="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] transition-opacity"
        :class="fileStore.avcPlayRange ? '' : 'pointer-events-none opacity-30'"
        :title="fileStore.avcPlayRange ? undefined : 'no decode window yet — decode a range first'"
      >
        <span class="font-mono text-slate-400" data-testid="avc-play-position">
          <template v-if="fileStore.avcPlayFrame >= 0">display frame {{ fileStore.avcPlayFrame + 1 }}</template>
          <template v-else>—</template>
        </span>
        <span class="ml-auto flex items-center gap-1">
          <button
            type="button"
            class="rounded border border-slate-700 px-2 py-0.5 text-slate-400 transition-colors hover:bg-slate-800"
            title="Previous display frame"
            @click="scrubTo(Math.max((fileStore.avcPlayFrame < 0 ? fileStore.avcPlayRange!.start : fileStore.avcPlayFrame) - 1, fileStore.avcPlayRange!.start))"
          >◀</button>
          <button
            type="button"
            data-testid="avc-play-toggle"
            class="rounded border border-slate-700 px-3 py-0.5 transition-colors"
            :class="fileStore.avcPlayPlaying ? 'bg-sky-600 text-white' : 'text-slate-300 hover:bg-slate-800'"
            :title="fileStore.avcPlayPlaying ? 'Pause' : 'Play the window in display order, each frame for its real duration'"
            @click="togglePlayback"
          >{{ fileStore.avcPlayPlaying ? '❚❚' : '▶' }}</button>
          <button
            type="button"
            class="rounded border border-slate-700 px-2 py-0.5 text-slate-400 transition-colors hover:bg-slate-800"
            title="Next display frame"
            @click="scrubTo(Math.min((fileStore.avcPlayFrame < 0 ? fileStore.avcPlayRange!.start : fileStore.avcPlayFrame) + 1, fileStore.avcPlayRange!.start + fileStore.avcPlayRange!.length - 1))"
          >▶|</button>
        </span>
        <!-- The scrubber: one cell per display frame of the decoded
             window — decoded frames filled, undecoded (a gap from a
             partial decode) hollow, the shown frame ringed. -->
        <div class="flex w-full flex-wrap gap-[2px]" data-testid="avc-play-scrubber">
          <button
            v-for="d in fileStore.avcPlayRange ? fileStore.avcPlayRange.length : 0"
            :key="fileStore.avcPlayRange ? fileStore.avcPlayRange.start + (d - 1) : d"
            type="button"
            class="relative h-5 min-w-[14px] flex-1 rounded-[3px] border transition-colors"
            :class="
              fileStore.avcPlayFrame === (fileStore.avcPlayRange!.start + d - 1)
                ? 'border-sky-400 bg-sky-950/60'
                : fileStore.avcPlayPictures.has(presentationOrder[fileStore.avcPlayRange!.start + d - 1] ?? -1)
                  ? 'border-slate-700 bg-slate-800 hover:bg-slate-700'
                  : 'border-slate-800 bg-slate-900'
            "
            :data-testid="`avc-play-frame-${(fileStore.avcPlayRange?.start ?? 0) + d - 1}`"
            :title="`display frame ${(fileStore.avcPlayRange?.start ?? 0) + d}: video sample ${(presentationOrder[(fileStore.avcPlayRange?.start ?? 0) + d - 1] ?? 0) + 1}, shows for ${displayDurationMs((fileStore.avcPlayRange?.start ?? 0) + d - 1)} ms; click to show it (the thumbnails open a frame's decode)`"
            @click="scrubTo((fileStore.avcPlayRange?.start ?? 0) + d - 1)"
          >
            <span
              class="absolute inset-x-0 bottom-0 rounded-b-[2px] bg-sky-700/70"
              :style="{ height: `${Math.min(100, (displayDurationMs((fileStore.avcPlayRange?.start ?? 0) + d - 1) / 500) * 100)}%` }"
            />
          </button>
        </div>
      </div>
    </div>

    <!-- The canvas: the current playback picture (a finished picture
         — no row reveal, no pipeline views; those belong to an open
         sample's decode on the Image tab). Fixed height — the panel
         scrolls below it (the Motion tab rule: a tall section below
         must never squeeze the flex-1 canvas away). -->
    <div class="flex h-[45vh] min-h-[240px] shrink-0 items-center justify-center rounded-xl border border-slate-800 bg-slate-900/40 p-1">
      <div v-if="currentPicture" class="flex h-full w-full flex-col" data-testid="avc-playback-canvas">
        <PixelCanvas
          :pixels="playbackPixels"
          :info="canvasInfo"
          :scanlines="canvasScanlines"
          :completed-count="canvasScanlines.length"
          :byte-range="null"
          hint="scroll = zoom · drag = pan"
        />
      </div>
      <p v-else class="text-[11px] text-slate-600" data-testid="avc-playback-empty">
        no frame shown yet — decode a range, then scrub or play
      </p>
    </div>
    <p class="shrink-0 text-[11px] text-slate-500" data-testid="avc-playback-caption">{{ caption }}</p>

    <!-- The thumbnails: one per DECODED display frame, display order.
         Clicking one opens that frame's decode (the jump) and lands
         on the Image tab. Always rendered as a region (empty until
         frames decode); variable-height content sits at the BOTTOM
         (§4.2 — its growth never shoves anything above). -->
    <div class="flex flex-col gap-2" data-testid="avc-playback-thumbs">
      <p class="text-[10px] uppercase tracking-wider text-slate-600">decoded frames — click one to open its decode</p>
      <div v-if="decodedFrames.length" class="flex flex-wrap gap-2">
        <button
          v-for="d in decodedFrames"
          :key="d"
          type="button"
          class="group relative overflow-hidden rounded border transition-colors"
          :class="
            fileStore.avcPlayFrame === d
              ? 'border-sky-400'
              : 'border-slate-700 hover:border-sky-600'
          "
          :style="thumbStyle"
          :data-testid="`avc-thumb-${d}`"
          :title="`display frame ${d + 1} — video sample ${(presentationOrder[d] ?? 0) + 1}${track!.samples[presentationOrder[d] ?? 0]?.sliceKind ? ` (${track!.samples[presentationOrder[d] ?? 0]!.sliceKind} frame)` : ''}, shows for ${displayDurationMs(d)} ms; click to open its decode (the timeline walks that sample's own steps)`"
          @click="openFromThumbnail(d)"
        >
          <img
            class="block h-[72px] w-full object-fill"
            :src="thumbnailDataUrl(d)"
            alt=""
          >
          <span class="absolute bottom-0 left-0 right-0 flex items-center justify-between bg-slate-950/70 px-1 font-mono text-[9px] leading-4">
            <span class="text-slate-300">{{ d + 1 }}</span>
            <span :class="thumbLetterClass(track!.samples[presentationOrder[d] ?? 0]?.sliceKind)">{{ track!.samples[presentationOrder[d] ?? 0]?.sliceKind ?? '' }}</span>
          </span>
        </button>
      </div>
      <p v-else class="text-[11px] text-slate-600">no decoded frames yet — the thumbnails appear here as the window decodes</p>
    </div>
  </div>
</template>
