<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'

const props = defineProps<{
  bytes: Uint8Array
  /** Byte range to highlight (e.g. the bytes of the current step). */
  highlightStart: number
  highlightEnd: number
}>()

const BYTES_PER_ROW = 16
const ROW_HEIGHT = 20
const VISIBLE_FALLBACK = 10

const container = ref<HTMLElement | null>(null)
const scrollTop = ref(0)

const totalRows = computed(() => Math.ceil(props.bytes.length / BYTES_PER_ROW))

const visibleRows = computed(() => {
  const height = container.value?.clientHeight ?? 0
  return height > 0 ? Math.ceil(height / ROW_HEIGHT) + 2 : VISIBLE_FALLBACK
})

const firstRow = computed(() => {
  const row = Math.floor(scrollTop.value / ROW_HEIGHT)
  return Math.max(0, Math.min(row, Math.max(0, totalRows.value - visibleRows.value)))
})

const rows = computed(() => {
  const result: { index: number; bytes: number[]; offset: number }[] = []
  for (let i = 0; i < visibleRows.value; i++) {
    const index = firstRow.value + i
    if (index >= totalRows.value) break
    const offset = index * BYTES_PER_ROW
    result.push({
      index,
      offset,
      bytes: [...props.bytes.subarray(offset, offset + BYTES_PER_ROW)],
    })
  }
  return result
})

function onScroll(): void {
  scrollTop.value = container.value?.scrollTop ?? 0
}

function byteClass(byteIndex: number): string {
  if (byteIndex >= props.highlightStart && byteIndex < props.highlightEnd) {
    return 'bg-sky-700/70 text-white'
  }
  return 'text-slate-300'
}

function asciiClass(byteIndex: number): string {
  if (byteIndex >= props.highlightStart && byteIndex < props.highlightEnd) {
    return 'bg-sky-700/70 text-white'
  }
  return 'text-slate-500'
}

// Auto-follow: keep the highlighted range in view (on mount and on change).
function followHighlight(): void {
  const row = Math.floor(props.highlightStart / BYTES_PER_ROW)
  const top = row * ROW_HEIGHT
  const el = container.value
  if (!el) return
  if (top < el.scrollTop || top + ROW_HEIGHT > el.scrollTop + el.clientHeight) {
    el.scrollTop = Math.max(0, top - ROW_HEIGHT * 3)
    scrollTop.value = el.scrollTop
  }
}

onMounted(followHighlight)
watch(() => props.highlightStart, followHighlight, { flush: 'post' })

function displayChar(byte: number): string {
  if (byte >= 0x20 && byte < 0x7f) return String.fromCharCode(byte)
  return '·'
}
</script>

<template>
  <div
    ref="container"
    data-testid="hex-view"
    class="relative h-72 overflow-y-auto bg-slate-950 font-mono text-xs"
    @scroll="onScroll"
  >
    <div :style="{ height: `${totalRows * ROW_HEIGHT}px`, position: 'relative' }">
      <div :style="{ position: 'absolute', top: `${firstRow * ROW_HEIGHT}px`, left: 0, right: 0 }">
        <div
          v-for="row in rows"
          :key="row.index"
          class="flex whitespace-nowrap"
          :style="{ height: `${ROW_HEIGHT}px`, lineHeight: `${ROW_HEIGHT}px` }"
          :data-testid="`hex-row-${row.index}`"
        >
          <span class="w-20 shrink-0 pr-4 text-right text-slate-600">
            {{ row.offset.toString(16).padStart(6, '0') }}
          </span>
          <!-- Each byte is a fixed 2ch cell with gaps only BETWEEN bytes, so
               digits pair up visually ("1e 6a 34"), never letter-spaced
               apart ("1 e6 a3 4"). A wider separator splits 8-byte words. -->
          <span class="flex shrink-0 grow">
            <template v-for="(byte, i) in row.bytes" :key="i">
              <span v-if="i === 8" class="w-[1.25ch] shrink-0" aria-hidden="true" />
              <span class="w-[2ch] shrink-0 text-center" :class="byteClass(row.offset + i)">
                {{ byte.toString(16).padStart(2, '0') }}
              </span>
              <span
                v-if="i < row.bytes.length - 1 && i !== 7"
                class="w-[0.6ch] shrink-0"
                aria-hidden="true"
              />
            </template>
          </span>
          <span class="flex shrink-0 pl-4">
            <template v-for="(byte, i) in row.bytes" :key="i">
              <span v-if="i === 8" class="w-[1.25ch] shrink-0" aria-hidden="true" />
              <span class="w-[1ch] shrink-0 text-center" :class="asciiClass(row.offset + i)">
                {{ displayChar(byte) }}
              </span>
              <span
                v-if="i < row.bytes.length - 1 && i !== 7"
                class="w-[0.6ch] shrink-0"
                aria-hidden="true"
              />
            </template>
          </span>
        </div>
      </div>
    </div>
  </div>
</template>
