<script setup lang="ts">
/**
 * The MP4 video-track sample list, virtualized. A real file can carry
 * 136,868 samples; rendering one button per sample made the sidebar a
 * 136k-row DOM tree that the Image tab paid for on every repaint.
 * The full list stays here (the scrollbar covers every sample), but
 * only the visible window plus overscan exists as DOM. The component
 * has stable props, so a parent re-render (timeline, zoom, hover) does
 * not re-render it — only scrolling or a new active sample does.
 */
import { computed, onMounted, ref, watch } from 'vue'

import { SLICE_KIND_LABELS, type AvcSliceKind } from '@/lib/avc/nal'
import type { Mp4Sample } from '@/lib/mp4/decode-mp4'
import { av1SampleBadgeClass, av1SampleKind } from '@/lib/av1/labels'

const props = withDefaults(
  defineProps<{
    samples: Mp4Sample[]
    activeIndex: number
    timescale: number
    /** Fixed row height in px — the virtualizer's geometry depends on it. */
    rowHeight?: number
    /** Extra rows rendered above/below the viewport. */
    overscan?: number
    /** Which decoder the tooltip names (AVC or AV1). */
    codecLabel?: string
    /** Test-id prefix: the list is `mp4-sample-list`, rows
     *  `mp4-sample-N` by default; AVIF sequences reuse the same
     *  virtualized list with their own prefix. */
    testIdPrefix?: string
  }>(),
  { rowHeight: 28, overscan: 8, codecLabel: 'AVC', testIdPrefix: 'mp4' },
)

const emit = defineEmits<{ open: [index: number] }>()

const scrollRef = ref<HTMLElement | null>(null)
const scrollTop = ref(0)
const viewportHeight = ref(288)

const totalHeight = computed(() => props.samples.length * props.rowHeight)
const range = computed(() => {
  const start = Math.max(0, Math.floor(scrollTop.value / props.rowHeight) - props.overscan)
  const visible = Math.ceil(viewportHeight.value / props.rowHeight) + props.overscan * 2
  return { start, end: Math.min(props.samples.length, start + visible) }
})
const visibleSamples = computed(() => props.samples.slice(range.value.start, range.value.end))
const offsetY = computed(() => range.value.start * props.rowHeight)

function onScroll(): void {
  scrollTop.value = scrollRef.value?.scrollTop ?? 0
}

/** Bring a sample into view (used when an open comes from elsewhere). */
function scrollToIndex(index: number): void {
  const el = scrollRef.value
  if (!el || index < 0 || index >= props.samples.length) return
  const top = index * props.rowHeight
  const bottom = top + props.rowHeight
  if (top < el.scrollTop) el.scrollTop = top
  else if (bottom > el.scrollTop + el.clientHeight) el.scrollTop = bottom - el.clientHeight
  scrollTop.value = el.scrollTop
}

watch(
  () => props.samples,
  () => {
    scrollTop.value = 0
    if (scrollRef.value) scrollRef.value.scrollTop = 0
  },
)
watch(
  () => props.activeIndex,
  (index) => {
    if (index >= 0) scrollToIndex(index)
  },
)

onMounted(() => {
  if (scrollRef.value) viewportHeight.value = scrollRef.value.clientHeight || viewportHeight.value
  if (props.activeIndex >= 0) scrollToIndex(props.activeIndex)
})

defineExpose({ scrollToIndex })

function fmtTime(ticks: number, timescale: number): string {
  if (timescale <= 0) return `${ticks}`
  return (ticks / timescale).toFixed(2)
}

/** The keyframe commentary for a sample row's tooltip — the
 *  BITSTREAM's IDR is the truth the highlight keys on (the row's sky
 *  tint); the container's sync table is a muxer's hint that can
 *  legitimately list only a subset of the IDRs. */
function keyframeNote(s: Mp4Sample, codec: string): string {
  if (codec === 'AV1') {
    if (s.av1ShowExisting) return ''
    if (s.av1FrameType === 'key') {
      return s.sync
        ? ' · a sync sample — the muxer agrees'
        : ' · a key frame the container\'s sync table does not list'
    }
    if (s.sync) return ' · a sync sample whose AV1 frame header is not a key frame'
    return ''
  }
  if (s.idr && s.sync) return ' · a sync sample — an IDR, a clean random-access point'
  if (s.idr) return ' · an IDR — a random-access point the container\'s sync table does not list'
  if (s.sync) return ' · a sync sample that is not an IDR (the container marks it; the bitstream is not a clean random-access point)'
  return ''
}

const KIND_COLORS: Record<AvcSliceKind, string> = {
  I: 'text-sky-400',
  P: 'text-slate-300',
  B: 'text-violet-300',
  SP: 'text-slate-300',
  SI: 'text-slate-300',
}
</script>

<template>
  <div
    ref="scrollRef"
    class="max-h-72 overflow-y-auto"
    :data-testid="`${testIdPrefix}-sample-list`"
    @scroll.passive="onScroll"
  >
    <div :style="{ height: `${totalHeight}px`, position: 'relative' }">
      <div :style="{ transform: `translateY(${offsetY}px)` }">
        <button
          v-for="s in visibleSamples"
          :key="s.index"
          type="button"
          class="block w-full overflow-hidden text-ellipsis whitespace-nowrap rounded border px-2 text-left font-mono text-[11px] transition-colors"
          :class="[
            s.index === activeIndex
              ? 'border-amber-600 bg-amber-950/40 text-amber-200'
              : s.idr
                ? 'border-sky-800 bg-sky-950/30 text-sky-300 hover:border-sky-600 hover:bg-sky-950/40'
                : 'border-slate-800 text-slate-400 hover:border-slate-600 hover:bg-slate-800/40',
          ]"
          :style="{ height: `${rowHeight}px`, lineHeight: `${rowHeight - 2}px` }"
          :data-testid="`${testIdPrefix}-sample-${s.index}`"
          :data-sample-row="s.index"
          :title="`sample ${s.index + 1}: ${s.size} B at byte ${s.byteStart}, ${s.duration} ticks, t=${fmtTime(s.timeStart, timescale)}s — ${codecLabel === 'AV1' ? av1SampleKind(s).description : s.sliceKind ? SLICE_KIND_LABELS[s.sliceKind] : 'an inter-coded sample'}${keyframeNote(s, codecLabel)}; click to open its ${codecLabel} decode`"
          @click="emit('open', s.index)"
        >
          <!-- A PERMANENT marker slot (never appears/disappears —
               the row must not shift when selected, §4.2). -->
          <span
            class="mr-0.5 inline-block w-3 text-center text-amber-400"
            :class="s.index === activeIndex ? '' : 'opacity-0'"
          >▸</span>{{ s.index + 1 }}
          <span v-if="codecLabel === 'AV1'" :class="av1SampleBadgeClass(s)">· {{ av1SampleKind(s).badge }}</span>
          <span v-else-if="s.sliceKind" :class="KIND_COLORS[s.sliceKind]">· {{ s.sliceKind }}</span>
          <span v-else-if="s.sync" class="text-sky-400">· I</span>
          <span v-else-if="timescale > 0" class="text-slate-500">· inter</span>
          · {{ fmtTime(s.timeStart, timescale) }}s ·
          {{ s.size.toLocaleString() }} B
          <span v-if="s.fragmented" class="text-slate-600">· frag</span>
        </button>
      </div>
    </div>
  </div>
</template>