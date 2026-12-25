<script setup lang="ts">
/**
 * The MP4 sidebar: the nested box tree (expandable, the zip-folder
 * pattern) and the video track's sample list — sync samples (I-frames)
 * marked. The AVC decode of a sample comes in the later stages; for
 * now the list is the map of what the file contains.
 */
import { computed, ref } from 'vue'

import Mp4BoxRow from '@/components/Mp4BoxRow.vue'
import type { Mp4BoxNode } from '@/lib/mp4/decode-mp4'
import { SLICE_KIND_LABELS, type AvcSliceKind } from '@/lib/avc/nal'
import { mp4SampleEntryCodec } from '@/formats/media-codecs'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const viewStore = useViewStore()

const model = computed(() => {
  const m = fileStore.model
  return m?.kind === 'mp4' ? m : null
})

/** Which boxes are expanded (by "depth:path" key; top level open). */
const expanded = ref(new Set<string>())
function toggle(key: string): void {
  const next = new Set(expanded.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  expanded.value = next
}

/** Clicking a box jumps the timeline to its step. */
function goToBox(box: Mp4BoxNode): void {
  if (box.stepIndex >= 0) {
    timeline.pause()
    timeline.goTo(box.stepIndex)
  }
}

function fmtTime(ticks: number, timescale: number): string {
  if (timescale <= 0) return `${ticks}`
  return (ticks / timescale).toFixed(2)
}

/** Open a sync sample's AVC decode (the scope becomes its steps). */
/** The codec capability of a track (the registry's view). */
function trackCodec(t: { sampleType: string; audioObjectType?: number }) {
  return mp4SampleEntryCodec(t.sampleType, t.audioObjectType)
}
function codecLabel(t: { sampleType: string; audioObjectType?: number }): string {
  return trackCodec(t).label
}
function codecChipClass(t: { sampleType: string; audioObjectType?: number }): string {
  const codec = trackCodec(t)
  return codec.supported
    ? 'border-emerald-800 bg-emerald-950/40 text-emerald-300'
    : 'border-slate-700 bg-slate-900 text-slate-400'
}
function trackClickable(t: { handler: string; sampleType: string; audioObjectType?: number }): boolean {
  const codec = trackCodec(t)
  return codec.supported && (t.handler === 'vide' || t.handler === 'soun')
}
function trackRowClass(t: { handler: string; sampleType: string; audioObjectType?: number }, i: number): string {
  // The row's index is the CONTAINER's track index; the active
  // comparison is against that same space (activeAvcVideoTrack
  // carries `.index`, the entry's original track index). FLAC audio
  // tracks carry their own active index.
  const active = t.handler === 'soun'
    ? i === fileStore.activeFlacAudioTrackIndex
    : i === fileStore.activeAvcVideoTrack?.index
  if (trackClickable(t)) {
    return active
      ? 'border-sky-500 bg-sky-950/40 text-sky-200'
      : 'border-slate-700 text-slate-300 hover:border-sky-600 hover:bg-slate-800/40'
  }
  return 'border-slate-800 text-slate-500'
}
function trackTooltip(t: { handler: string; sampleType: string; id: number; samples: unknown[] }): string {
  const codec = trackCodec(t)
  if (codec.supported) {
    if (t.handler === 'soun') {
      return `track #${t.id} — ${codec.label}, decodable: click to open its decode (the Audio tab)`
    }
    return `track #${t.id} — ${codec.label}, decodable: click to select it (its samples open below, the player plays it)`
  }
  return `track #${t.id} — ${codec.label}: ${codec.note ?? 'not decodable'}`
}
function trackDurationSec(t: { samples: { timeStart: number; duration: number }[]; timescale: number }): number {
  if (t.samples.length === 0 || t.timescale <= 0) return 0
  const last = t.samples[t.samples.length - 1]!
  return (last.timeStart + last.duration) / t.timescale
}
/** Select a track (the sidebar's row click): the sample list below
 *  and the player follow. Unsupported tracks don't get here (the
 *  button is disabled). */
function selectTrack(i: number): void {
  const t = model.value?.tracks[i]
  if (!t) return
  timeline.pause()
  if (t.handler === 'soun') {
    // A supported audio track opens as its format's scope (the
    // CodecPrivate/reconstruction gold) — the Audio tab serves the
    // decode. FLAC, MP3 and Opus all present through their own model.
    fileStore.openMp4AudioTrack(i)
    if (
      fileStore.scopeKind === 'flac' ||
      fileStore.scopeKind === 'mp3' ||
      fileStore.scopeKind === 'opus' ||
      fileStore.scopeKind === 'aac'
    ) {
      viewStore.setTab('audio')
    }
  } else {
    fileStore.selectAvcTrack(i)
  }
  timeline.goTo(0)
}

function openSample(index: number): void {
  timeline.pause()
  fileStore.openAvcSampleAt(index)
  // Jump to the sample's first step — only if the open succeeded
  // (a CABAC/inter failure keeps the timeline where it is and the
  // error banner above says why).
  if (fileStore.activeAvcSampleIndex >= 0) timeline.goTo(0)
}

// The Mp4Sidebar serves MP4 files: the active track's samples are
// Mp4Samples (the mkv tracks get their own sidebar).
const videoSamples = computed(() => (fileStore.activeAvcVideoTrack?.track.samples as import('@/lib/mp4/decode-mp4').Mp4Sample[] | undefined) ?? [])
const activeTimescale = computed(() => (fileStore.activeAvcVideoTrack?.track as import('@/lib/mp4/decode-mp4').Mp4Track | undefined)?.timescale ?? 0)
const syncCount = computed(() => videoSamples.value.filter((s) => s.sync).length)

/** The keyframe commentary for a sample row's tooltip — the
 *  BITSTREAM's IDR is the truth the highlight keys on (the row's sky
 *  tint); the container's sync table is a muxer's hint that can
 *  legitimately list only a subset of the IDRs, and the disagreement
 *  is named honestly rather than hidden. */
function keyframeNote(s: { idr: boolean; sync: boolean }): string {
  if (s.idr && s.sync) return ' · a sync sample — an IDR, a clean random-access point'
  if (s.idr) return ' · an IDR — a random-access point the container\'s sync table does not list'
  if (s.sync) return ' · a sync sample that is not an IDR (the container marks it; the bitstream is not a clean random-access point)'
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
/** The open/container error: the STORE's ref carries errors set
 *  after the model loaded (a field mutated on the shallow model
 *  never re-renders — the sidebar's computed returns the same
 *  object identity, so Vue skips the update), the model's own
 *  field carries parse-time errors (present at first render). */
const openError = computed(() => fileStore.avcOpenError ?? model.value?.error ?? null)
</script>

<template>
  <nav data-testid="mp4-sidebar" class="space-y-4 p-3 text-xs" aria-label="File structure">
    <template v-if="model">
      <section v-if="openError">
        <p class="rounded border border-rose-900 bg-rose-950/30 p-2 text-[11px] leading-relaxed text-rose-300" data-testid="mp4-open-error">
          {{ openError }}
        </p>
      </section>
      <section>
        <h3 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">file</h3>
        <p class="text-slate-300">
          MP4 · brand {{ model.brand || '?' }}
          <span class="text-slate-500">· {{ model.tracks.length }} track{{ model.tracks.length === 1 ? '' : 's' }} ·
            {{ model.durationSec.toFixed(2) }} s</span>
        </p>
        <p v-if="openError" class="text-rose-400">{{ openError }}</p>
      </section>

      <section>
        <h3 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">box tree</h3>
        <ul class="space-y-0.5 font-mono text-[11px]">
          <template v-for="box in model.boxes" :key="box.type + box.byteStart">
            <Mp4BoxRow
              :box="box"
              :parent-key="''"
              :expanded="expanded"
              :depth="0"
              @toggle="toggle"
              @go-to="goToBox"
            />
          </template>
        </ul>
      </section>

      <!-- The TRACKS section (the container revolution): one row per
           track — codec chip with the supported/unsupported badge,
           duration, sample count. Clicking a SUPPORTED video track
           selects it (the sample list below and the player follow);
           an unsupported one is a badge with an honest note, never a
           silent skip. -->
      <section v-if="model.tracks.length">
        <h3 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">tracks</h3>
        <ul class="space-y-1">
          <li v-for="(t, i) in model.tracks" :key="t.id">
            <button
              type="button"
              class="w-full rounded border px-2 py-1 text-left font-mono text-[11px] transition-colors"
              :class="trackRowClass(t, i)"
              :data-testid="`mp4-track-${i}`"
              :title="trackTooltip(t)"
              :disabled="!trackClickable(t)"
              @click="selectTrack(i)"
            >
              <span class="text-slate-300">#{{ t.id }} · {{ t.handler === 'vide' ? 'video' : t.handler === 'soun' ? 'audio' : t.handler }}</span>
              <span
                class="ml-1.5 rounded px-1 py-0.5 text-[10px]"
                :class="codecChipClass(t)"
              >{{ codecLabel(t) }}</span>
              <span v-if="trackClickable(t)" class="text-slate-500"> · decodable</span>
              <span class="text-slate-500"> · {{ trackDurationSec(t).toFixed(2) }} s · {{ t.samples.length.toLocaleString() }} sample{{ t.samples.length === 1 ? '' : 's' }}</span>
              <span v-if="t.width"> · {{ t.width }}×{{ t.height }}</span>
            </button>
          </li>
        </ul>
      </section>

      <section v-if="videoSamples.length">
        <h3 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">video samples</h3>
        <p class="mb-1 text-slate-500">
          {{ videoSamples.length.toLocaleString() }} samples · {{ kindSummary || `${syncCount} sync` }}
          — click any sample to open its decode
        </p>
        <ul class="max-h-72 space-y-0.5 overflow-y-auto">
          <li v-for="s in videoSamples" :key="s.index">
            <!-- AMBER marks the sample you are looking at (the Motion
                 tab's "this picture" language); sky stays reserved for
                 keyframes — the old sky-on-sky made the active row and
                 every I row indistinguishable. -->
            <button
              type="button"
              class="block w-full rounded border px-2 py-1 text-left font-mono text-[11px] transition-colors"
              :class="[
                s.index === fileStore.activeAvcSampleIndex
                  ? 'border-amber-600 bg-amber-950/40 text-amber-200'
                  : s.idr
                    ? 'border-sky-800 bg-sky-950/30 text-sky-300 hover:border-sky-600 hover:bg-sky-950/40'
                    : 'border-slate-800 text-slate-400 hover:border-slate-600 hover:bg-slate-800/40',
              ]"
              :data-testid="`mp4-sample-${s.index}`"
              :title="`sample ${s.index + 1}: ${s.size} B at byte ${s.byteStart}, ${s.duration} ticks, t=${fmtTime(s.timeStart, activeTimescale)}s — ${s.sliceKind ? SLICE_KIND_LABELS[s.sliceKind] : 'an inter-coded sample'}${keyframeNote(s)}; click to open its AVC decode`"
              @click="openSample(s.index)"
            >
              <!-- A PERMANENT marker slot (never appears/disappears —
                   the row must not shift when selected, §4.2). -->
              <span
                class="mr-0.5 inline-block w-3 text-center text-amber-400"
                :class="s.index === fileStore.activeAvcSampleIndex ? '' : 'opacity-0'"
              >▸</span>{{ s.index + 1 }}
              <span v-if="s.sliceKind" :class="KIND_COLORS[s.sliceKind]">· {{ s.sliceKind }}</span>
              <span v-else-if="s.sync" class="text-sky-400">· I</span>
              <span v-else-if="activeTimescale > 0" class="text-slate-500">· inter</span>
              · {{ fmtTime(s.timeStart, activeTimescale) }}s ·
              {{ s.size.toLocaleString() }} B
              <span v-if="s.fragmented" class="text-slate-600">· frag</span>
            </button>
          </li>
        </ul>
      </section>
    </template>
  </nav>
</template>
