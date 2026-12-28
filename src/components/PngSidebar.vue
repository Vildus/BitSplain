<script setup lang="ts">
import { computed } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const viewStore = useViewStore()

const model = computed(() => {
  const m = fileStore.model
  return m?.kind === 'png' ? m : null
})
const animation = computed(() => model.value?.animation ?? null)
const activeFrame = computed(() => fileStore.activeApngFrame)
const defaultView = computed(() => fileStore.activeApngView === 'default')

/** Scanlines of the open APNG frame (or the static image). */
const shownScanlines = computed(() => {
  if (animation.value && activeFrame.value) return activeFrame.value.scanlines
  return model.value?.scanlines ?? []
})
const shownBlocks = computed(() => {
  if (animation.value && activeFrame.value) return activeFrame.value.blocks
  return model.value?.blocks ?? []
})

/** Scanlines complete at the current timeline position. */
const completedScanlines = computed(() => {
  const scanlines = shownScanlines.value
  const current = timeline.current
  let count = 0
  for (const scanline of scanlines) {
    if (scanline.stepIndex <= current) count++
    else break
  }
  return count
})

/** The chunk containing the current timeline step (null before the first). */
const currentChunkIndex = computed<number | null>(() => {
  const chunks = model.value?.chunks ?? []
  // APNG fdAT frame steps are appended after every chunk step; the
  // container chunk highlight must not stick on IEND while they run.
  if (model.value && timeline.current >= model.value.steps.length) return null
  let current: number | null = null
  for (let i = 0; i < chunks.length; i++) {
    const chunk = chunks[i]!
    if (chunk.stepIndex === undefined) continue
    if (chunk.stepIndex <= timeline.current) current = i
    else break
  }
  return current
})

function selectChunk(stepIndex: number | undefined): void {
  if (stepIndex === undefined) return
  timeline.pause()
  timeline.goTo(stepIndex)
}

function selectBlock(memberIndex: number, blockIndex: number): void {
  viewStore.selectBlock(memberIndex, blockIndex)
  viewStore.setTab('blocks')
}

function selectFrame(index: number): void {
  timeline.pause()
  fileStore.openApngFrameAt(index)
  const frame = fileStore.activeApngFrame
  if (frame) timeline.goTo(frame.stepStart)
}

function selectDefault(): void {
  timeline.pause()
  fileStore.openApngDefaultAt()
  const frame = fileStore.activeApngFrame
  if (frame) timeline.goTo(frame.stepStart)
}

const frameCells = computed(() => {
  const m = model.value
  const a = animation.value
  if (!m || !a) return []
  return a.frames.map((entry) => ({
    index: entry.index,
    decoded: m.frames.has(entry.index),
    current: !defaultView.value && activeFrame.value?.index === entry.index,
    delayMs: (entry.delayNum * 1000) / (entry.delayDen === 0 ? 100 : entry.delayDen),
  }))
})

/** Is the current timeline step inside this block? */
function isCurrentStepInBlock(memberIndex: number, index: number): boolean {
  const block = shownBlocks.value.find(
    (b) => b.memberIndex === memberIndex && b.index === index,
  )
  if (!block) return false
  const current = timeline.current
  return current >= block.stepStart && current < block.stepEnd
}

function chunkBadge(critical: boolean): string {
  return critical ? 'bg-red-950 text-red-400 border-red-900' : 'bg-slate-800 text-slate-400 border-slate-700'
}
</script>

<template>
  <nav data-testid="png-sidebar" class="space-y-4 p-3 text-xs" aria-label="File structure">
    <section v-if="model">
      <p
        v-if="fileStore.apngOpenError"
        class="mb-2 rounded-lg border border-red-900 bg-red-950/50 p-2 text-[11px] text-red-300"
      >
        APNG frame error: {{ fileStore.apngOpenError }}
      </p>
      <header class="mb-1 flex items-center gap-2">
        <h3 class="font-bold text-slate-300">{{ animation ? 'APNG animation' : 'PNG image' }}</h3>
        <span class="text-[10px] text-slate-500">
          {{ model.info.width }}×{{ model.info.height }}
        </span>
      </header>
      <p class="mb-1 text-[11px] text-slate-500">
        {{ model.info.bitDepth }}-bit
        {{
          model.info.colorType === 0
            ? 'greyscale'
            : model.info.colorType === 2
              ? 'truecolour'
              : model.info.colorType === 3
                ? 'palette'
                : model.info.colorType === 4
                  ? 'grey+alpha'
                  : 'RGBA'
        }}
        {{ model.info.interlaced ? '· Adam7 interlaced' : '' }}
        <template v-if="animation">
          · {{ animation.frames.length }} frame{{ animation.frames.length === 1 ? '' : 's' }}
          · {{ animation.numPlays === 0 ? 'loop forever' : `${animation.numPlays} plays` }}
        </template>
      </p>
      <p class="mb-3 text-[11px] text-slate-500">
        {{ completedScanlines }}/{{ shownScanlines.length }} scanlines decoded
      </p>

      <template v-if="animation">
        <h4 class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          frames
        </h4>
        <ul class="mb-3 space-y-1">
          <li v-if="!animation.defaultImageIsFrame0">
            <button
              type="button"
              data-testid="apng-default-frame"
              class="flex w-full items-center justify-between gap-2 rounded-lg border px-2 py-1 text-left"
              :class="defaultView ? 'border-amber-400 bg-amber-950/30 text-amber-200' : 'border-slate-800 bg-slate-900/60 text-slate-300 hover:brightness-125'"
              @click="selectDefault"
            >
              <span class="font-mono">default image</span>
              <span class="text-[10px] text-slate-500">IDAT · not animated</span>
            </button>
          </li>
          <li v-for="cell in frameCells" :key="cell.index">
            <button
              type="button"
              :data-testid="`apng-sidebar-frame-${cell.index}`"
              class="flex w-full items-center justify-between gap-2 rounded-lg border px-2 py-1 text-left"
              :class="cell.current ? 'border-amber-400 bg-amber-950/30 text-amber-200' : 'border-slate-800 bg-slate-900/60 text-slate-300 hover:brightness-125'"
              @click="selectFrame(cell.index)"
            >
              <span class="font-mono">frame {{ cell.index }}</span>
              <span class="flex items-center gap-2 text-[10px] text-slate-500">
                <span>{{ (cell.delayMs / 1000).toFixed(2) }}s</span>
                <span :class="cell.decoded ? 'text-lime-400' : ''">{{ cell.decoded ? 'decoded' : 'lazy' }}</span>
              </span>
            </button>
          </li>
        </ul>
      </template>

      <h4 class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">chunks</h4>
      <ul class="space-y-1">
        <li v-for="(chunk, i) in model.chunks" :key="i">
          <button
            type="button"
            :data-testid="`png-chunk-${i}`"
            class="flex w-full items-center justify-between gap-2 rounded-lg border border-slate-800 bg-slate-900/60 px-2 py-1 text-left transition-colors hover:brightness-125"
            :class="{
              'opacity-50': !chunk.crcOk,
              'ring-1 ring-amber-400': currentChunkIndex === i,
            }"
            :title="`bytes ${chunk.byteStart}–${chunk.byteEnd}${chunk.crcOk ? ' · CRC ✓' : ' · CRC ✗'} — click to jump to this chunk's step`"
            @click="selectChunk(chunk.stepIndex)"
          >
            <span class="font-mono font-semibold text-slate-300">
              {{ chunk.type }}
              <span v-if="currentChunkIndex === i" class="text-amber-400"> ◀ </span>
            </span>
            <span class="flex items-center gap-1">
              <span
                v-if="chunk.critical"
                class="rounded border px-1 text-[9px] font-semibold"
                :class="chunkBadge(chunk.critical)"
              >
                critical
              </span>
              <span class="text-[10px] text-slate-500">{{ chunk.byteEnd - chunk.byteStart }} B</span>
              <span class="text-[10px]" :class="chunk.crcOk ? 'text-emerald-400' : 'text-red-400'">
                {{ chunk.crcOk ? '✓' : '✗' }}
              </span>
            </span>
          </button>
        </li>
      </ul>

      <h4 class="mb-1 mt-3 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
        {{ animation && activeFrame && activeFrame.index >= 0 ? `deflate blocks (frame ${activeFrame.index})` : 'deflate blocks (IDAT stream)' }}
      </h4>
      <ul class="space-y-1">
        <li v-for="block in shownBlocks" :key="`${block.memberIndex}-${block.index}`">
          <button
            type="button"
            :data-testid="`block-${block.memberIndex}-${block.index}`"
            class="w-full rounded-lg border px-2 py-1 text-left transition-colors"
            :class="[
              block.type === 'stored'
                ? 'bg-teal-950 text-teal-400 border-teal-800'
                : block.type === 'fixed'
                  ? 'bg-violet-950 text-violet-300 border-violet-800'
                  : 'bg-sky-950 text-sky-300 border-sky-800',
              viewStore.selectedBlockKey === `${block.memberIndex}:${block.index}`
                ? 'ring-1 ring-amber-400'
                : 'hover:brightness-125',
            ]"
            @click="selectBlock(block.memberIndex, block.index)"
          >
            <span class="flex items-center justify-between gap-2">
              <span class="font-semibold"> block #{{ block.index }} </span>
              <span class="text-[10px]">{{ block.type }}</span>
            </span>
            <span class="mt-0.5 flex items-center justify-between text-[10px] opacity-80">
              <span>
                {{ block.stats.literals }} lit · {{ block.stats.matches }} match ·
                {{ block.stats.outputBytes }} B
              </span>
              <span v-if="isCurrentStepInBlock(block.memberIndex, block.index)" class="text-amber-400">
                ◀ here
              </span>
            </span>
          </button>
        </li>
      </ul>
    </section>
  </nav>
</template>
