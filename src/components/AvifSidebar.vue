<script setup lang="ts">
/** AVIF sidebar: the item graph (primary, coded tiles, auxiliary and
 *  metadata items), the avis image-sequence tracks and their sample
 *  list, plus the underlying ISO-BMFF box tree. Still items and the
 *  sequence are mutually exclusive scopes; both replace the container
 *  steps in the timeline. */
import { computed, ref, watch } from 'vue'

import Mp4BoxRow from '@/components/Mp4BoxRow.vue'
import Mp4SampleList from '@/components/Mp4SampleList.vue'
import type { Mp4BoxNode, Mp4Track } from '@/lib/mp4/decode-mp4'
import {
  avifItemDimensions,
  avifItemIsAlpha,
  avifItemTypeName,
} from '@/lib/avif/avif-model'
import { av1ChromaLabel, av1ProfileLabel } from '@/lib/av1/config'
import { av1SampleSummary } from '@/lib/av1/labels'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const viewStore = useViewStore()

const model = computed(() => {
  const m = fileStore.model
  return m?.kind === 'avif' ? m : null
})

const expanded = ref(new Set<string>())
function toggle(key: string): void {
  const next = new Set(expanded.value)
  if (next.has(key)) next.delete(key)
  else next.add(key)
  expanded.value = next
}
function goToBox(box: Mp4BoxNode): void {
  if (box.stepIndex >= 0) {
    timeline.pause()
    timeline.goTo(box.stepIndex)
  }
}

const openError = computed(
  () => fileStore.avifOpenError ?? fileStore.av1OpenError ?? model.value?.error ?? null,
)

function itemLabel(item: { id: number; itemType: string; name: string }): string {
  const type = avifItemTypeName(item.itemType)
  return `#${item.id} · ${item.name || type}`
}
function itemClickable(itemType: string): boolean {
  return itemType === 'av01' || itemType === 'grid'
}
async function openItem(index: number): Promise<void> {
  timeline.pause()
  const ok = await fileStore.openAvifItemAt(index)
  if (ok) timeline.goTo(Math.max(0, fileStore.timelineSteps.length - 1))
}

// ---- avis image sequence -------------------------------------------

/** pict = the color image sequence, auxv = an alpha auxiliary plane.
 *  Both are shown so the alpha track is never silently dropped. */
const sequenceTracks = computed(() => {
  const m = model.value
  if (!m) return []
  return m.tracks
    .map((track, index) => ({ track, index }))
    .filter(({ track }) => track.handler === 'pict' || track.handler === 'auxv')
})
const selectedSequenceTrack = ref<number | null>(null)
watch(
  sequenceTracks,
  (entries) => {
    if (entries.length === 0) {
      selectedSequenceTrack.value = null
      return
    }
    if (entries.some((entry) => entry.index === selectedSequenceTrack.value)) return
    selectedSequenceTrack.value =
      entries.find((entry) => entry.track.handler === 'pict')?.index ?? entries[0]!.index
  },
  { immediate: true },
)
const selectedTrack = computed<Mp4Track | null>(() => {
  const m = model.value
  if (!m || selectedSequenceTrack.value === null) return null
  return m.tracks[selectedSequenceTrack.value] ?? null
})
const activeSequenceEntry = computed(() => {
  const entry = fileStore.activeAv1VideoTrack
  return entry && entry.container.kind === 'avif' ? entry : null
})
const activeSampleIndex = computed(() =>
  activeSequenceEntry.value?.index === selectedSequenceTrack.value
    ? fileStore.activeAv1SampleIndex
    : -1,
)
const sequenceSummary = computed(() =>
  selectedTrack.value ? av1SampleSummary(selectedTrack.value.samples) : '',
)

function sequenceTrackLabel(t: Mp4Track): string {
  const kind = t.handler === 'pict' ? 'color sequence' : 'alpha auxiliary'
  if (!t.av1C) return `#${t.id} · ${kind}`
  return `#${t.id} · ${kind} · AV1 ${av1ProfileLabel(t.av1C.profile)} ${av1ChromaLabel(t.av1C)}`
}
function trackDurationSec(t: Mp4Track): number {
  if (t.samples.length === 0 || t.timescale <= 0) return 0
  const last = t.samples[t.samples.length - 1]!
  return (last.timeStart + last.duration) / t.timescale
}
async function selectSequenceTrack(index: number): Promise<void> {
  const entry = sequenceTracks.value.find((candidate) => candidate.index === index)
  if (!entry || entry.track.handler !== 'pict') return
  selectedSequenceTrack.value = index
  timeline.pause()
  fileStore.selectAv1Track(index)
  // Opening the first frame makes the sequence visible immediately;
  // the sample list below chooses any other frame.
  const ok = await fileStore.openAv1SampleAt(0)
  if (ok) {
    timeline.goTo(0)
    viewStore.setTab('image')
  }
}
async function openSequenceSample(index: number): Promise<void> {
  if (selectedSequenceTrack.value === null) return
  timeline.pause()
  if (activeSequenceEntry.value?.index !== selectedSequenceTrack.value) {
    fileStore.selectAv1Track(selectedSequenceTrack.value)
  }
  const ok = await fileStore.openAv1SampleAt(index)
  if (ok) {
    timeline.goTo(0)
    viewStore.setTab('image')
  }
}
</script>

<template>
  <nav v-if="model" data-testid="avif-sidebar" class="space-y-4 p-3 text-xs" aria-label="AVIF structure">
    <section v-if="openError">
      <p
        class="rounded border border-rose-900 bg-rose-950/30 p-2 text-[11px] leading-relaxed text-rose-300"
        data-testid="avif-open-error"
      >
        {{ openError }}
      </p>
    </section>

    <section>
      <h3 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">file</h3>
      <p class="text-slate-300">
        AVIF · brand {{ model.brand || '?' }}
        <span class="text-slate-500">
          · {{ model.items.length }} item{{ model.items.length === 1 ? '' : 's' }}
          <template v-if="model.sequenceBrand"> · image-sequence brand (avis)</template>
        </span>
      </p>
      <p v-if="fileStore.avifColorNote" class="mt-1 text-[11px] text-amber-300" data-testid="avif-color-note">
        {{ fileStore.avifColorNote }}
      </p>
    </section>

    <section>
      <h3 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">items</h3>
      <ul class="space-y-1">
        <li v-for="(item, index) in model.items" :key="item.id">
          <button
            type="button"
            class="w-full rounded border px-2 py-1 text-left font-mono text-[11px] transition-colors"
            :class="
              fileStore.activeAvifItemId === item.id
                ? 'border-amber-500 bg-amber-950/30 text-amber-200'
                : itemClickable(item.itemType)
                  ? 'border-slate-700 text-slate-300 hover:border-sky-600 hover:bg-slate-800/40'
                  : 'border-slate-800 text-slate-500'
            "
            :disabled="!itemClickable(item.itemType)"
            :data-testid="`avif-item-${index}`"
            :title="
              itemClickable(item.itemType)
                ? `Open ${avifItemTypeName(item.itemType)} item ${item.id}`
                : `${avifItemTypeName(item.itemType)} — metadata, not a coded image`
            "
            @click="openItem(index)"
          >
            <span>{{ itemLabel(item) }}</span>
            <span v-if="item.primary" class="ml-1 text-sky-300">· primary</span>
            <span v-if="item.hidden" class="ml-1 text-slate-500">· hidden</span>
            <span v-if="avifItemIsAlpha(item)" class="ml-1 text-violet-300">· alpha</span>
            <span class="text-slate-500">
              · {{ avifItemTypeName(item.itemType) }}
              <template v-if="avifItemDimensions(item)">
                · {{ avifItemDimensions(item)!.width }}×{{ avifItemDimensions(item)!.height }}
              </template>
            </span>
            <span
              v-for="property in item.properties"
              :key="property.index"
              class="ml-1 rounded border border-slate-700 px-1 text-[9px] text-slate-500"
              :title="property.essential ? 'essential property' : 'property'"
            >{{ property.type }}{{ property.essential ? '!' : '' }}</span>
          </button>
        </li>
      </ul>
    </section>

    <section v-if="sequenceTracks.length" data-testid="avif-sequence-section">
      <h3 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">image sequence</h3>
      <p class="mb-1 text-[11px] text-slate-500">
        The avis track plays in decode order; each row opens its real AV1 decode.
      </p>
      <ul class="space-y-1">
        <li v-for="entry in sequenceTracks" :key="entry.track.id">
          <button
            type="button"
            class="w-full rounded border px-2 py-1 text-left font-mono text-[11px] transition-colors"
            :class="
              entry.track.handler !== 'pict'
                ? 'border-slate-800 text-slate-500'
                : selectedSequenceTrack === entry.index
                  ? 'border-sky-500 bg-sky-950/40 text-sky-200'
                  : 'border-slate-700 text-slate-300 hover:border-sky-600 hover:bg-slate-800/40'
            "
            :disabled="entry.track.handler !== 'pict'"
            :data-testid="`avif-sequence-track-${entry.index}`"
            :title="
              entry.track.handler === 'pict'
                ? entry.track.hasAlpha
                  ? `Color track #${entry.track.id} has alpha auxiliary track #${entry.track.alphaTrackId}; opening it is a named rejection`
                  : `Open image-sequence track #${entry.track.id}`
                : `Alpha auxiliary track #${entry.track.id} (auxv) is not implemented`
            "
            @click="selectSequenceTrack(entry.index)"
          >
            <span>{{ sequenceTrackLabel(entry.track) }}</span>
            <span v-if="entry.track.hasAlpha" class="ml-1 text-violet-300">· alpha</span>
            <span class="text-slate-500">
              · {{ trackDurationSec(entry.track).toFixed(2) }} s
              · {{ entry.track.samples.length.toLocaleString() }} frame{{ entry.track.samples.length === 1 ? '' : 's' }}
            </span>
            <span v-if="entry.track.width"> · {{ entry.track.width }}×{{ entry.track.height }}</span>
          </button>
        </li>
      </ul>

      <div v-if="selectedTrack && selectedTrack.handler === 'pict'" class="mt-2">
        <h4 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">sequence frames</h4>
        <p class="mb-1 text-slate-500">
          {{ selectedTrack.samples.length.toLocaleString() }} samples
          <template v-if="sequenceSummary"> · {{ sequenceSummary }}</template>
          — click any frame to open its decode
        </p>
        <Mp4SampleList
          :samples="selectedTrack.samples"
          :active-index="activeSampleIndex"
          :timescale="selectedTrack.timescale"
          codec-label="AV1"
          test-id-prefix="avif-sequence"
          data-testid="avif-sequence-samples"
          @open="openSequenceSample"
        />
      </div>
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
  </nav>
</template>