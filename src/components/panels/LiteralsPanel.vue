<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'

import { displayChar } from '@/utils/format'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const viewStore = useViewStore()

/** The selected block's decoded literals buffer. */
const literals = computed<Uint8Array>(() => {
  const block = viewStore.selectedBlock
  if (!block || !('frameIndex' in block) || !('tables' in block)) return new Uint8Array(0)
  const model = fileStore.scopeModel
  if (model?.kind !== 'zstd') return new Uint8Array(0)
  // Huffman blocks decode symbol by symbol — the buffer is reassembled
  // from the per-literal steps (each carries its absolute buffer
  // position). Raw/RLE blocks keep their literals-section step.
  let assembled: number[] | null = null
  for (let i = block.stepStart; i < block.stepEnd && i < model.steps.length; i++) {
    const step = model.steps[i]
    if (step?.type === 'zstd:literals-section') return step.literals ?? new Uint8Array(0)
    if (step?.type === 'zstd:literal') {
      assembled ??= []
      assembled[step.position] = step.symbol
    }
  }
  return assembled ? new Uint8Array(assembled) : new Uint8Array(0)
})

/** The current step if it belongs to this block. */
const currentStep = computed(() => {
  const index = timeline.current
  const block = viewStore.selectedBlock
  if (!block || index < block.stepStart || index >= block.stepEnd) return null
  return fileStore.timelineSteps[index] ?? null
})

/** Highlighted literal-cursor range: a single position on literal steps,
 * the consumed segment on sequence steps. */
const cursor = computed<{ start: number; end: number; kind: 'literal' | 'sequence' } | null>(() => {
  const step = currentStep.value
  if (!step) return null
  if (step.type === 'zstd:literal') {
    return { start: step.position, end: step.position + 1, kind: 'literal' }
  }
  if (step.type === 'zstd:sequence') {
    return {
      start: step.literalStart,
      end: step.literalStart + step.literalsLength,
      kind: 'sequence',
    }
  }
  return null
})

/** Where the next sequence will read from (the read cursor). */
const readCursor = computed<number | null>(() => {
  const step = currentStep.value
  if (step?.type === 'zstd:sequence') {
    return step.literalStart + step.literalsLength
  }
  if (step?.type === 'zstd:literal') {
    return step.position + 1
  }
  return null
})

// --- virtualized rendering (same approach as OutputView) ---
const CHARS_PER_ROW = 64
const ROW_HEIGHT = 20
const VISIBLE_FALLBACK = 12

const container = ref<HTMLElement | null>(null)
const scrollTop = ref(0)

const totalRows = computed(() => Math.ceil(literals.value.length / CHARS_PER_ROW))

const visibleRows = computed(() => {
  const height = container.value?.clientHeight ?? 0
  return height > 0 ? Math.ceil(height / ROW_HEIGHT) + 2 : VISIBLE_FALLBACK
})

const firstRow = computed(() => {
  const row = Math.floor(scrollTop.value / ROW_HEIGHT)
  return Math.max(0, Math.min(row, Math.max(0, totalRows.value - visibleRows.value)))
})

const rows = computed(() => {
  const result: { index: number; offset: number; chars: string[] }[] = []
  for (let i = 0; i < visibleRows.value; i++) {
    const index = firstRow.value + i
    if (index >= totalRows.value) break
    const offset = index * CHARS_PER_ROW
    const slice = literals.value.subarray(offset, offset + CHARS_PER_ROW)
    result.push({ index, offset, chars: [...slice].map(displayChar) })
  }
  return result
})

function onScroll(): void {
  scrollTop.value = container.value?.scrollTop ?? 0
}

function charClass(position: number): string {
  const cur = cursor.value
  if (cur && position >= cur.start && position < cur.end) {
    return cur.kind === 'literal'
      ? 'bg-sky-600 text-white'
      : 'bg-emerald-600 text-white'
  }
  if (readCursor.value === position) {
    return 'text-sky-300'
  }
  // Consumed literals are dimmed, pending ones are bright: the buffer
  // empties from the front as sequences execute.
  if (cur?.kind === 'sequence') {
    return position < cur.start ? 'text-slate-600' : 'text-slate-300'
  }
  return 'text-slate-300'
}

// Auto-follow the cursor.
function followCursor(): void {
  const start = cursor.value?.start
  if (start === undefined) return
  const row = Math.floor(start / CHARS_PER_ROW)
  const top = row * ROW_HEIGHT
  const el = container.value
  if (!el) return
  if (top < el.scrollTop || top + ROW_HEIGHT > el.scrollTop + el.clientHeight) {
    el.scrollTop = Math.max(0, top - ROW_HEIGHT * 3)
    scrollTop.value = el.scrollTop
  }
}

onMounted(followCursor)
watch(() => cursor.value?.start, followCursor, { flush: 'post' })
</script>

<template>
  <div data-testid="literals-panel" class="flex h-full flex-col gap-2 p-4">
    <p class="shrink-0 px-1 text-[11px] text-slate-500">
      The block's literals buffer — all Huffman-decoded literals, before sequences copy them into
      the output ·
      <span class="rounded bg-sky-600 px-1 text-white">blue</span> = literal currently being
      decoded ·
      <span class="rounded bg-emerald-600 px-1 text-white">green</span> = the segment the current
      sequence consumes ·
      <span class="text-sky-300">bright char</span> = the read cursor (where the next sequence
      reads) · dimmed = already consumed
    </p>
    <p v-if="literals.length === 0" class="px-1 text-xs text-slate-500">
      No literals buffer for this block (raw or RLE literals, or a non-zstd file).
    </p>
    <div
      v-else
      ref="container"
      data-testid="literals-view"
      class="relative min-h-0 flex-1 overflow-y-auto rounded-xl border border-slate-800 bg-slate-950 p-2 font-mono text-xs leading-5"
      @scroll="onScroll"
    >
      <div :style="{ height: `${totalRows * ROW_HEIGHT}px`, position: 'relative' }">
        <div
          :style="{ position: 'absolute', top: `${firstRow * ROW_HEIGHT}px`, left: 0, right: 0 }"
        >
          <div
            v-for="row in rows"
            :key="row.index"
            class="flex whitespace-nowrap"
            :data-testid="`literals-row-${row.index}`"
          >
            <span class="w-14 shrink-0 pr-2 text-right text-slate-600">
              {{ row.offset.toString(16).padStart(6, '0') }}
            </span>
            <span
              v-for="(char, i) in row.chars"
              :key="i"
              class="w-[1ch] text-center"
              :class="charClass(row.offset + i)"
              :title="`literal ${row.offset + i}`"
            >
              {{ char }}
            </span>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
