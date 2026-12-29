<script setup lang="ts">
/**
 * The MKV/WebM sidebar: the EBML element tree (expandable, the
 * MP4-box-tree pattern), a TRACK-FIRST section with codec capability
 * chips (the container revolution), and the active video track's
 * sample list. Clicking a supported video track selects it; clicking
 * a supported AUDIO track (Opus) opens it as its format's scope (the
 * zip-inner pattern) — the Audio tab serves the track's packets.
 */
import { computed, ref } from 'vue'

import MkvElementRow from '@/components/MkvElementRow.vue'
import { mkvVorbisDurationSec, type MkvElement, type MkvSample, type MkvTrack } from '@/lib/mkv/mkv-model'
import { SLICE_KIND_LABELS, type AvcSliceKind } from '@/lib/avc/nal'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const viewStore = useViewStore()

const model = computed(() => {
  const m = fileStore.model
  return m?.kind === 'mkv' ? m : null
})

/** Which elements are expanded (by "depth:path" key; top level open). */
const expanded = ref(new Set<string>())
function toggle(key: string): void {
  const next = new Set(expanded.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  expanded.value = next
}

/** Clicking an element jumps the timeline to its step. */
function goToElement(el: MkvElement): void {
  if (el.stepIndex >= 0) {
    timeline.pause()
    timeline.goTo(el.stepIndex)
  }
}

const durationSec = computed(() => {
  const m = model.value
  if (!m) return 0
  if (m.durationMs !== undefined) return m.durationMs / 1000
  // No Duration element: the last sample's timestamp + duration.
  let last = 0
  for (const t of m.tracks) {
    const s = t.samples[t.samples.length - 1]
    if (s) last = Math.max(last, s.timeStart + s.duration)
  }
  return last / 1000
})

/** The codec chip's classes (the registry's capability view). */
function codecChipClass(t: MkvTrack): string {
  return t.codec.supported
    ? 'border-emerald-800 bg-emerald-950/40 text-emerald-300'
    : 'border-slate-700 bg-slate-900 text-slate-400'
}
/** Video rows: is this the ACTIVE video track? The sample section
 *  reads ONE kind (the sidebar's clicks move it) — a mixed container
 *  has both an AVC and a VP8 list, and only the active kind's track
 *  can be the active one. */
function isVideoActive(i: number, t: MkvTrack): boolean {
  if (t.codecId === 'V_VP8') {
    return fileStore.activeVideoKind === 'vp8' && fileStore.activeVp8VideoTrack?.index === i
  }
  if (t.codecId === 'V_VP9') {
    return fileStore.activeVideoKind === 'vp9' && fileStore.activeVp9VideoTrack?.index === i
  }
  if (t.codecId === 'V_AV1') {
    return fileStore.activeVideoKind === 'av1' && fileStore.activeAv1VideoTrack?.index === i
  }
  return fileStore.activeVideoKind === 'avc' && fileStore.activeAvcVideoTrack?.index === i
}
/** Click behavior per track kind: a supported VIDEO track selects
 *  (the samples list + player follow); a supported AUDIO track opens
 *  its format's scope; unsupported tracks don't get here. */
function trackClickable(t: MkvTrack): boolean {
  if (!t.codec.supported) return false
  return t.trackType === 'video' || t.trackType === 'audio'
}
function trackRowClass(t: MkvTrack, i: number): string {
  const active = t.trackType === 'audio' ? fileStore.activeMkvAudioTrackIndex === i : isVideoActive(i, t)
  if (trackClickable(t)) {
    return active
      ? 'border-sky-500 bg-sky-950/40 text-sky-200'
      : 'border-slate-700 text-slate-300 hover:border-sky-600 hover:bg-slate-800/40'
  }
  return 'border-slate-800 text-slate-500'
}
function trackTooltip(t: MkvTrack): string {
  if (t.av1C) {
    const c = t.av1C
    const depth = c.highBitDepth ? (c.twelveBit ? 12 : 10) : 8
    const chroma = c.monochrome
      ? 'monochrome'
      : c.chromaSubsamplingX && c.chromaSubsamplingY
        ? '4:2:0'
        : !c.chromaSubsamplingX && !c.chromaSubsamplingY
          ? '4:4:4'
          : '4:2:2'
    return `track #${t.trackNumber} — AV1 ${c.profile === 0 ? 'Main' : c.profile === 1 ? 'High' : 'Professional'} profile, level ${c.level}, ${depth}-bit ${chroma}${t.width ? `, ${t.width}×${t.height}` : ''}: ${t.codec.note ?? 'not decoded yet'}`
  }
  if (t.codec.supported) {
    if (t.trackType === 'video') {
      return `track #${t.trackNumber} — ${t.codec.label}, decodable: click to select it (its samples open below, the player plays it)`
    }
    return `track #${t.trackNumber} — ${t.codec.label}, decodable: click to open its decode (the Audio tab walks its packets)`
  }
  return `track #${t.trackNumber} — ${t.codec.label}: ${t.codec.note ?? 'not decodable'}`
}
function trackDurationSec(t: MkvTrack, index: number): number {
  // The open Vorbis scope knows its exact presented sample count
  // (Matroska's per-block DefaultDuration is not a packet duration).
  if (index === fileStore.activeMkvAudioTrackIndex && fileStore.vorbisScopeModel) {
    const model = fileStore.vorbisScopeModel
    return model.totalSamples / Math.max(1, model.sampleRateHz)
  }
  if (t.codecId === 'A_VORBIS' && model.value && fileStore.bytes) {
    const exact = mkvVorbisDurationSec(model.value, t, fileStore.bytes)
    if (exact > 0) return exact
  }
  if (t.samples.length === 0) return 0
  const last = t.samples[t.samples.length - 1]!
  return (last.timeStart + last.duration) / 1000
}

async function selectTrack(i: number): Promise<void> {
  const t = model.value?.tracks[i]
  if (!t) return
  timeline.pause()
  if (t.trackType === 'audio') {
    // Opus fetches its decoder chunk on first open; the scope (and
    // therefore the Audio tab's format) exists only after the await.
    await fileStore.openMkvAudioTrack(i)
    viewStore.setTab('audio')
  } else if (t.codecId === 'V_VP8') {
    // The VP8 video scope: keyframes and inter frames.
    fileStore.selectVp8Track(i)
  } else if (t.codecId === 'V_VP9') {
    // The VP9 video scope (profile 0).
    fileStore.selectVp9Track(i)
  } else if (t.codecId === 'V_AV1') {
    // The AV1 keyframe scope (inter frames are named rejections).
    fileStore.selectAv1Track(i)
  } else {
    fileStore.selectAvcTrack(i)
  }
  timeline.goTo(0)
}

async function openSample(index: number): Promise<void> {
  timeline.pause()
  // The open dispatches on the active kind (the AVC machinery vs the
  // VP8 one — different decoders, the same scope shape). VP8's far
  // frames walk the state chain asynchronously; the banner names the
  // progress, then the frame's first step lands.
  if (fileStore.activeVideoKind === 'vp8') {
    const ok = await fileStore.openVp8SampleAtAsync(index)
    if (ok) timeline.goTo(0)
    return
  }
  if (fileStore.activeVideoKind === 'vp9') {
    const ok = await fileStore.openVp9SampleAtAsync(index)
    if (ok) timeline.goTo(fileStore.activeVp9SampleModel?.stepStart ?? 0)
    return
  }
  if (fileStore.activeVideoKind === 'av1') {
    const ok = await fileStore.openAv1SampleAt(index)
    if (ok) timeline.goTo(0)
    return
  }
  fileStore.openAvcSampleAt(index)
  // Jump to the sample's first step — only if the open succeeded
  // (a failure keeps the timeline where it is; the error banner says why).
  if (fileStore.activeAvcSampleIndex >= 0) timeline.goTo(0)
}

// The active video track's samples, of the ACTIVE kind (the AVC list
// or the VP8 one; an MKV's timestamps are milliseconds already).
const videoSamples = computed<MkvSample[]>(() => {
  if (fileStore.activeVideoKind === 'vp8') {
    return (fileStore.activeVp8VideoTrack?.track.samples as MkvSample[] | undefined) ?? []
  }
  if (fileStore.activeVideoKind === 'vp9') {
    return (fileStore.activeVp9VideoTrack?.track.samples as MkvSample[] | undefined) ?? []
  }
  if (fileStore.activeVideoKind === 'av1') {
    return (fileStore.activeAv1VideoTrack?.track.samples as MkvSample[] | undefined) ?? []
  }
  return (fileStore.activeAvcVideoTrack?.track.samples as MkvSample[] | undefined) ?? []
})
/** The active sample's index, of the active kind. */
const activeSampleIndex = computed(() => {
  if (fileStore.activeVideoKind === 'vp8') return fileStore.activeVp8SampleIndex
  if (fileStore.activeVideoKind === 'vp9') return fileStore.activeVp9SampleIndex
  if (fileStore.activeVideoKind === 'av1') return fileStore.activeAv1SampleIndex
  return fileStore.activeAvcSampleIndex
})
const syncCount = computed(() => videoSamples.value.filter((s) => s.sync).length)
const referenceOnlyCount = computed(
  () =>
    videoSamples.value.filter(
      (s) => s.vp8ShowFrame === false || s.vp9ShowFrame === false || s.av1ShowFrame === false,
    ).length,
)

function fmtTime(ms: number): string {
  return (ms / 1000).toFixed(2)
}

/** The row's full tooltip: the codec name follows the active kind
 *  (the old text always said AVC), and a hidden alt-ref is named as
 *  reference-only. */
function sampleTitle(s: MkvSample): string {
  const kind = fileStore.activeVideoKind
  const codec = kind === 'vp8' ? 'VP8' : kind === 'vp9' ? 'VP9' : kind === 'av1' ? 'AV1' : 'AVC'
  const hidden =
    s.vp8ShowFrame === false || s.vp9ShowFrame === false || s.av1ShowFrame === false
      ? ' · reference-only (never displayed)'
      : s.vp9ShowExisting
        ? ` · shows reference slot ${s.vp9ShowExistingIndex} (show_existing_frame)`
        : s.av1ShowExisting
          ? ` · shows reference slot ${s.av1ShowExistingIndex} (show_existing_frame)`
          : ''
  const kindLabel = s.av1ShowExisting
    ? `AV1 show_existing_frame (reference slot ${s.av1ShowExistingIndex})`
    : s.av1FrameType
      ? `AV1 ${s.av1FrameType === 'key' ? 'key frame' : s.av1FrameType === 'intra-only' ? 'intra-only frame' : s.av1FrameType === 'switch' ? 'switch frame' : 'inter frame'}`
      : s.sliceKind
        ? SLICE_KIND_LABELS[s.sliceKind]
        : 'an inter-coded sample'
  return `sample ${s.index + 1}: ${s.size} B at byte ${s.byteStart}, t=${fmtTime(s.timeStart)}s — ${kindLabel}${keyframeNote(s)}${hidden}; click to open its ${codec} decode`
}

/** The keyframe commentary for a sample row's tooltip. */
function keyframeNote(s: MkvSample): string {
  if (s.av1FrameType) {
    if (s.av1FrameType === 'key') {
      return s.sync
        ? ' · a keyframe SimpleBlock — an AV1 key frame, a clean random-access point'
        : ' · an AV1 key frame not marked keyframe by the muxer'
    }
    if (s.sync) return ' · marked keyframe by the muxer, but the AV1 frame header is not a key frame'
    return ''
  }
  if (s.idr && s.sync) return ' · a keyframe SimpleBlock — an IDR, a clean random-access point'
  if (s.idr) return ' · an IDR not marked keyframe by the muxer'
  if (s.sync) return ' · marked keyframe by the muxer, but the bitstream slice is not an IDR'
  return ''
}

/** The picture kinds (I/P/B — the sidebar's letters). */
const KIND_COLORS: Record<AvcSliceKind, string> = {
  I: 'text-sky-400',
  P: 'text-slate-300',
  B: 'text-violet-300',
  SP: 'text-slate-300',
  SI: 'text-slate-300',
}
/** "5 I · 1471 P · 595 B" for the header line. */
const kindSummary = computed(() => {
  if (fileStore.activeVideoKind === 'av1') {
    const counts = new Map<string, number>()
    for (const s of videoSamples.value) {
      const k = s.av1ShowExisting
        ? 'show existing'
        : s.av1FrameType === 'key'
          ? 'key'
          : s.av1FrameType === 'intra-only'
            ? 'intra'
            : 'inter'
      counts.set(k, (counts.get(k) ?? 0) + 1)
    }
    return [...counts].map(([k, n]) => `${n.toLocaleString()} ${k}`).join(' · ')
  }
  const counts = new Map<AvcSliceKind, number>()
  let unknown = 0
  for (const s of videoSamples.value) {
    if (s.sliceKind) counts.set(s.sliceKind, (counts.get(s.sliceKind) ?? 0) + 1)
    else unknown++
  }
  const parts: string[] = []
  for (const kind of ['I', 'P', 'B', 'SP', 'SI'] as const) {
    const n = counts.get(kind)
    if (n) parts.push(`${n.toLocaleString()} ${kind}`)
  }
  if (unknown) parts.push(`${unknown.toLocaleString()} ?`)
  return parts.join(' · ')
})

/** The open/container error: the STORE's ref carries errors set after
 *  the model loaded; the model's own field carries parse-time errors. */
const openError = computed(() => fileStore.av1OpenError ?? fileStore.avcOpenError ?? model.value?.error ?? null)
</script>

<template>
  <nav data-testid="mkv-sidebar" class="space-y-4 p-3 text-xs" aria-label="File structure">
    <template v-if="model">
      <section v-if="openError">
        <p class="rounded border border-rose-900 bg-rose-950/30 p-2 text-[11px] leading-relaxed text-rose-300" data-testid="mkv-open-error">
          {{ openError }}
        </p>
      </section>
      <section>
        <h3 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">file</h3>
        <p class="text-slate-300">
          {{ model.docType === 'webm' ? 'WebM' : 'MKV' }} · DocType {{ model.docType }} v{{ model.docTypeVersion }}
          <span class="text-slate-500">· {{ model.tracks.length }} track{{ model.tracks.length === 1 ? '' : 's' }} ·
            {{ durationSec.toFixed(2) }} s</span>
        </p>
      </section>

      <section>
        <h3 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">element tree</h3>
        <ul class="space-y-0.5 font-mono text-[11px]">
          <template v-for="el in model.elementTree" :key="el.id + ':' + el.headerStart">
            <MkvElementRow
              :element="el"
              :parent-key="''"
              :expanded="expanded"
              :depth="0"
              @toggle="toggle"
              @go-to="goToElement"
            />
          </template>
        </ul>
      </section>

      <!-- The TRACKS section (the container revolution): one row per
           track — codec chip with the supported/unsupported badge,
           duration, sample count. A supported video track selects;
           a supported audio track opens its format's scope; an
           unsupported one is a badge with an honest note, never a
           silent skip. -->
      <section v-if="model.tracks.length">
        <h3 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">tracks</h3>
        <ul class="space-y-1">
          <li v-for="(t, i) in model.tracks" :key="t.trackNumber">
            <button
              type="button"
              class="w-full rounded border px-2 py-1 text-left font-mono text-[11px] transition-colors"
              :class="trackRowClass(t, i)"
              :data-testid="`mkv-track-${i}`"
              :title="trackTooltip(t)"
              :disabled="!trackClickable(t)"
              @click="selectTrack(i)"
            >
              <span class="text-slate-300">#{{ t.trackNumber }} · {{ t.trackType }}</span>
              <span
                class="ml-1.5 rounded px-1 py-0.5 text-[10px]"
                :class="codecChipClass(t)"
              >{{ t.codec.label }}</span>
              <span v-if="trackClickable(t)" class="text-slate-500"> · decodable</span>
              <span class="text-slate-500"> · {{ trackDurationSec(t, i).toFixed(2) }} s · {{ t.samples.length.toLocaleString() }} sample{{ t.samples.length === 1 ? '' : 's' }}</span>
              <span v-if="t.width"> · {{ t.width }}×{{ t.height }}</span>
              <span v-else-if="t.sampleRate"> · {{ t.sampleRate.toLocaleString() }} Hz · {{ t.channels }} ch</span>
            </button>
          </li>
        </ul>
      </section>

      <section v-if="videoSamples.length">
        <h3 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">video samples</h3>
        <p class="mb-1 text-slate-500">
          {{ videoSamples.length.toLocaleString() }} samples · {{ kindSummary || `${syncCount} keyframes` }}
          <template v-if="referenceOnlyCount > 0">
            · {{ referenceOnlyCount }} reference-only
          </template>
          — click any sample to open its decode
        </p>
        <ul class="max-h-72 space-y-0.5 overflow-y-auto">
          <li v-for="s in videoSamples" :key="s.index">
            <!-- AMBER marks the sample you are looking at (the Motion
                 tab's "this picture" language); sky stays reserved for
                 keyframes. -->
            <button
              type="button"
              class="block w-full rounded border px-2 py-1 text-left font-mono text-[11px] transition-colors"
              :class="[
                s.index === activeSampleIndex
                  ? 'border-amber-600 bg-amber-950/40 text-amber-200'
                  : s.idr
                    ? 'border-sky-800 bg-sky-950/30 text-sky-300 hover:border-sky-600 hover:bg-sky-950/40'
                    : 'border-slate-800 text-slate-400 hover:border-slate-600 hover:bg-slate-800/40',
              ]"
              :data-testid="`mkv-sample-${s.index}`"
              :title="sampleTitle(s)"
              @click="openSample(s.index)"
            >
              <!-- A PERMANENT marker slot (never appears/disappears —
                   the row must not shift when selected, §4.2). -->
              <span
                class="mr-0.5 inline-block w-3 text-center text-amber-400"
                :class="s.index === activeSampleIndex ? '' : 'opacity-0'"
              >▸</span>{{ s.index + 1 }}
              <span v-if="s.av1ShowExisting" class="text-slate-300">· shows ref {{ s.av1ShowExistingIndex }}</span>
              <span v-else-if="s.av1FrameType" class="text-slate-300">· {{ s.av1FrameType === 'key' ? 'key' : s.av1FrameType === 'intra-only' ? 'intra' : 'inter' }}</span>
              <span v-else-if="s.sliceKind" :class="KIND_COLORS[s.sliceKind]">· {{ s.sliceKind }}</span>
              <span v-else-if="s.sync" class="text-sky-400">· I</span>
              <span v-else class="text-slate-500">· inter</span>
              · {{ fmtTime(s.timeStart) }}s ·
              {{ s.size.toLocaleString() }} B
            </button>
          </li>
        </ul>
      </section>
    </template>
  </nav>
</template>
