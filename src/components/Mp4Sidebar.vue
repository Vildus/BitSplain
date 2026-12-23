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
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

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
function openSample(index: number): void {
  timeline.pause()
  fileStore.openAvcSampleAt(index)
  // Jump to the sample's first step — only if the open succeeded
  // (a CABAC/inter failure keeps the timeline where it is and the
  // error banner above says why).
  if (fileStore.activeAvcSampleIndex >= 0) timeline.goTo(0)
}

/** Return to the container scope. */
function backToContainer(): void {
  fileStore.closeAvcSample()
  timeline.goTo(0)
}

const videoSamples = computed(() => model.value?.videoTrack?.samples ?? [])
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
      <!-- The breadcrumb back to the container scope (an open sample
           REPLACES the container steps). -->
      <section v-if="fileStore.activeAvcSampleIndex >= 0">
        <button
          type="button"
          class="w-full rounded border border-sky-800 bg-sky-950/30 px-2 py-1 text-left text-[11px] text-sky-300 transition-colors hover:border-sky-600"
          data-testid="mp4-back-to-container"
          title="The sample's steps replaced the container's in the timeline — return to the box walk"
          @click="backToContainer"
        >
          ← back to the container (sample {{ fileStore.activeAvcSampleIndex + 1 }} is open)
        </button>
      </section>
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

      <section v-if="model.tracks.length">
        <h3 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">tracks</h3>
        <ul class="space-y-0.5">
          <li v-for="t in model.tracks" :key="t.id" class="font-mono text-[11px] text-slate-400">
            {{ t.handler }} ({{ t.sampleType || '?' }}) · {{ t.samples.length }} samples ·
            {{ t.timescale }} ticks/s
            <span v-if="t.width"> · {{ t.width }}×{{ t.height }}</span>
            <span v-if="t.avcC"> · avcC ({{ t.avcC.sps.length }} SPS, {{ t.avcC.pps.length }} PPS)</span>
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
              :title="`sample ${s.index + 1}: ${s.size} B at byte ${s.byteStart}, ${s.duration} ticks, t=${fmtTime(s.timeStart, model.videoTrack!.timescale)}s — ${s.sliceKind ? SLICE_KIND_LABELS[s.sliceKind] : 'an inter-coded sample'}${keyframeNote(s)}; click to open its AVC decode`"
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
              <span v-else-if="model.videoTrack?.avcC" class="text-slate-500">· inter</span>
              · {{ fmtTime(s.timeStart, model.videoTrack!.timescale) }}s ·
              {{ s.size.toLocaleString() }} B
              <span v-if="s.fragmented" class="text-slate-600">· frag</span>
            </button>
          </li>
        </ul>
      </section>
    </template>
  </nav>
</template>
