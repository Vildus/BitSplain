<script setup lang="ts">
import { computed, ref, watch } from 'vue'

import { displayChar } from '@/utils/format'

const props = defineProps<{
  output: Uint8Array
  byteIsMatch: Uint8Array | null
  highlightStart: number
  highlightEnd: number
  byteStepIndex: Uint32Array | null
}>()

const emit = defineEmits<{ jump: [stepIndex: number] }>()

const CHARS_PER_ROW = 64
const ROW_HEIGHT = 20
const VISIBLE_FALLBACK = 12

const container = ref<HTMLElement | null>(null)
const scrollTop = ref(0)

const totalRows = computed(() => Math.ceil(props.output.length / CHARS_PER_ROW))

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
    const slice = props.output.subarray(offset, offset + CHARS_PER_ROW)
    result.push({ index, offset, chars: [...slice].map(displayChar) })
  }
  return result
})

function onScroll(): void {
  scrollTop.value = container.value?.scrollTop ?? 0
}

function charClass(byteIndex: number): string {
  const highlighted = byteIndex >= props.highlightStart && byteIndex < props.highlightEnd
  const isMatch = props.byteIsMatch?.[byteIndex] === 1
  if (highlighted) return 'bg-sky-600 text-white'
  if (isMatch) return 'text-amber-300/80'
  return 'text-slate-300'
}

function onCharClick(byteIndex: number): void {
  const stepIndex = props.byteStepIndex?.[byteIndex]
  if (stepIndex !== undefined && stepIndex > 0) emit('jump', stepIndex)
}

// Auto-follow the highlighted range.
watch(
  () => props.highlightStart,
  (start) => {
    const row = Math.floor(start / CHARS_PER_ROW)
    const top = row * ROW_HEIGHT
    const el = container.value
    if (!el) return
    if (top < el.scrollTop || top + ROW_HEIGHT > el.scrollTop + el.clientHeight) {
      el.scrollTop = Math.max(0, top - ROW_HEIGHT * 3)
      scrollTop.value = el.scrollTop
    }
  },
)
</script>

<template>
  <div class="flex flex-col gap-2">
    <p class="px-1 text-[11px] text-slate-500">
      <span class="text-slate-300">plain</span> = literal ·
      <span class="text-amber-300">amber</span> = bytes written by an LZ77 match ·
      <span class="rounded bg-sky-600 px-1 text-white">highlighted</span> = current step ·
      click any byte to jump to the step that produced it
    </p>
    <div
      ref="container"
      data-testid="output-view"
      class="relative h-72 overflow-y-auto rounded-xl border border-slate-800 bg-slate-950 p-2 font-mono text-xs leading-5"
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
            :data-testid="`output-row-${row.index}`"
          >
            <span class="w-14 shrink-0 pr-2 text-right text-slate-600">
              {{ row.offset.toString(16).padStart(6, '0') }}
            </span>
            <span
              v-for="(char, i) in row.chars"
              :key="i"
              class="w-[1ch] cursor-pointer text-center hover:outline hover:outline-1 hover:outline-slate-500"
              :class="charClass(row.offset + i)"
              :title="`byte ${row.offset + i}`"
              @click="onCharClick(row.offset + i)"
            >
              {{ char }}
            </span>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
