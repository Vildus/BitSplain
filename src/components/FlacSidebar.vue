<script setup lang="ts">
import { computed, ref } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'
import { flacDuration } from '@/lib/flac/flac-model'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const viewStore = useViewStore()

const model = computed(() => {
  const m = fileStore.model
  return m?.kind === 'flac' ? m : null
})

const duration = computed(() => (model.value ? flacDuration(model.value) : 0))
const segment = computed(() => fileStore.activeFlacSegment)
const segmentCount = computed(() =>
  model.value && fileStore.flacSegmentSize > 0
    ? Math.ceil(model.value.container.frames.length / fileStore.flacSegmentSize)
    : 0,
)

const SEGMENT_SIZES = [1, 4, 8, 32, 128]

const scrubberRef = ref<HTMLCanvasElement | null>(null)

/** One bar per frame, height = compressed size; click to decode a segment. */
const bars = computed(() => {
  const frames = model.value?.container.frames ?? []
  const max = frames.reduce((m, f) => Math.max(m, f.byteLength), 1)
  return frames.map((f) => ({ ...f, height: Math.max(2, (f.byteLength / max) * 100) }))
})

function scrubberClick(event: MouseEvent): void {
  const canvas = scrubberRef.value
  if (!canvas || bars.value.length === 0) return
  const rect = canvas.getBoundingClientRect()
  const fraction = (event.clientX - rect.left) / rect.width
  const frame = Math.floor(fraction * bars.value.length)
  fileStore.openFlacSegmentAt(frame)
}

function setSegmentSize(size: number): void {
  fileStore.setFlacSegmentSize(size)
}

/** Is the current timeline step inside this frame? */
function isCurrentFrame(frameIndex: number): boolean {
  const seg = segment.value
  if (!seg) return false
  const frame = seg.frames.find((f) => f.index === frameIndex)
  return !!frame && timeline.current >= frame.stepStart && timeline.current < frame.stepEnd
}

function selectBlock(frameIndex: number): void {
  const seg = segment.value
  if (!seg) return
  const local = seg.frames.findIndex((f) => f.index === frameIndex)
  if (local >= 0) viewStore.selectBlock(0, local)
}
</script>

<template>
  <nav data-testid="flac-sidebar" class="space-y-4 p-3 text-xs" aria-label="File structure">
    <section v-if="model">
      <header class="mb-1 flex items-center gap-2">
        <h3 class="font-bold text-slate-300">FLAC stream</h3>
        <span class="text-[10px] text-slate-500">{{ model.fileSize.toLocaleString() }} B file</span>
      </header>
      <p class="mb-1 font-mono text-[11px] text-slate-400">
        {{ model.container.streamInfo.sampleRate.toLocaleString() }} Hz ·
        {{ model.container.streamInfo.channels }} ch ·
        {{ model.container.streamInfo.bitDepth }}-bit ·
        {{ duration.toFixed(1) }} s
      </p>

      <!-- Segment scrubber: the whole file, one bar per frame. -->
      <h4 class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
        segments — click to decode
      </h4>
      <canvas
        ref="scrubberRef"
        data-testid="segment-scrubber"
        class="mb-1 h-16 w-full cursor-pointer rounded-lg border border-slate-800 bg-slate-950"
        :title="`${bars.length.toLocaleString()} frames — click anywhere to decode that segment`"
        @click="scrubberClick"
      />
      <div
        class="pointer-events-none overflow-hidden rounded-lg border border-slate-800"
        :style="{ height: bars.length ? '48px' : '0' }"
      >
        <div class="flex h-full w-full items-end">
          <div
            v-for="bar in bars"
            :key="bar.byteOffset"
            class="min-w-[1px] flex-1"
            :class="[
              segment && bar.byteOffset >= (model?.container.frames[segment.frameStart]?.byteOffset ?? 0) && bar.byteOffset <= (model?.container.frames[Math.min(segment.frameStart + segment.frameCount - 1, (model?.container.frames.length ?? 1) - 1)]?.byteOffset ?? 0)
                ? 'bg-sky-500'
                : isCurrentFrame(model.container.frames.indexOf(bar))
                  ? 'bg-amber-400'
                  : 'bg-slate-700',
            ]"
            :style="{ height: `${bar.height}%` }"
            :title="`frame ${model.container.frames.indexOf(bar)}: ${bar.blockSize} samples, ${bar.byteLength} B`"
          />
        </div>
      </div>
      <p class="mt-0.5 text-[10px] text-slate-500">
        segment {{ (segment?.index ?? 0) + 1 }} of {{ segmentCount }} · frames
        {{ segment?.frameStart ?? 0 }}–{{ (segment?.frameStart ?? 0) + (segment?.frameCount ?? 0) - 1 }}
      </p>

      <!-- Segment size selector. -->
      <div class="mt-2 flex items-center gap-1 text-[10px] text-slate-500">
        <span>frames/segment:</span>
        <button
          v-for="size in SEGMENT_SIZES"
          :key="size"
          type="button"
          class="rounded px-1.5 py-0.5"
          :class="fileStore.flacSegmentSize === size ? 'bg-sky-600 text-white' : 'bg-slate-800 text-slate-300'"
          :data-testid="`segment-size-${size}`"
          @click="setSegmentSize(size)"
        >
          {{ size }}
        </button>
      </div>

      <!-- Frames in the active segment. -->
      <h4 class="mb-1 mt-3 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
        frames in this segment
      </h4>
      <ul class="space-y-1">
        <li v-for="frame in segment?.frames ?? []" :key="frame.index">
          <button
            type="button"
            :data-testid="`block-0-${frame.index - (segment?.frameStart ?? 0)}`"
            class="w-full rounded-lg border bg-sky-950 px-2 py-1 text-left text-sky-300 transition-colors hover:brightness-125"
            :class="{ 'ring-1 ring-amber-400': isCurrentFrame(frame.index) }"
            @click="selectBlock(frame.index)"
          >
            <span class="flex items-center justify-between gap-2">
              <span class="font-semibold">
                frame #{{ frame.index }}
                <span v-if="isCurrentFrame(frame.index)" class="text-amber-400">◀ </span>
              </span>
              <span class="text-[9px]">{{ frame.blockSize.toLocaleString() }} samples</span>
            </span>
            <span class="mt-0.5 block text-[10px] opacity-80">
              {{ frame.subframes.map((s) => s.type + (s.order ? `:${s.order}` : '')).join(' · ') }}
            </span>
          </button>
        </li>
      </ul>

      <!-- Metadata blocks. -->
      <h4 class="mb-1 mt-3 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
        metadata blocks
      </h4>
      <ul class="space-y-1">
        <li v-for="(block, i) in model.container.metadataBlocks" :key="i">
          <button
            type="button"
            class="flex w-full items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-900/60 px-2 py-1 text-left transition-colors hover:brightness-125"
            :title="`bytes ${block.byteStart}–${block.byteEnd} — click to jump to its step`"
            @click="timeline.goTo(i + 1); timeline.pause()"
          >
            <span class="font-mono font-semibold text-slate-300">{{ block.name }}</span>
            <span class="text-[10px] text-slate-500">{{ block.byteEnd - block.byteStart }} B</span>
          </button>
        </li>
      </ul>

      <!-- Tags. -->
      <div v-if="model.container.vorbisComments.fields.length" class="mt-3">
        <h4 class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">tags</h4>
        <ul class="space-y-0.5 font-mono text-[10px] text-slate-400">
          <li v-for="[name, value] in model.container.vorbisComments.fields" :key="name">
            {{ name }} = {{ value }}
          </li>
        </ul>
      </div>

      <p v-if="model.error" class="mt-3 rounded border border-red-900 bg-red-950/50 p-2 text-red-300">
        {{ model.error }}
      </p>
    </section>
  </nav>
</template>
