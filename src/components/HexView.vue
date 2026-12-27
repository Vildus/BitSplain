<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

const props = defineProps<{
  bytes: Uint8Array
  /** Byte range to highlight (e.g. the bytes of the current step). */
  highlightStart: number
  highlightEnd: number
  /** Changes on every timeline move, even when the byte offset does not
   *  (a manual scroll away must still snap back on the next step). */
  followKey?: number | string
}>()

const BYTES_PER_ROW = 16
const ROW_HEIGHT = 20
const VISIBLE_FALLBACK = 10
/**
 * Browsers clamp a scroll container's content height (Chromium ~33.5M px,
 * Firefox ~17.9M px). A large file's natural row heights exceed that, so
 * cap the spacer and map the scrollbar proportionally onto the row range.
 */
const MAX_SCROLL_HEIGHT = 15_000_000

const container = ref<HTMLElement | null>(null)
const scrollTop = ref(0)
const viewportHeight = ref(0)
let resizeObserver: ResizeObserver | null = null

const totalRows = computed(() => Math.ceil(props.bytes.length / BYTES_PER_ROW))

const clientHeight = computed(() =>
  viewportHeight.value > 0 ? viewportHeight.value : VISIBLE_FALLBACK * ROW_HEIGHT,
)

const visibleRows = computed(() => Math.ceil(clientHeight.value / ROW_HEIGHT) + 2)

const naturalHeight = computed(() => totalRows.value * ROW_HEIGHT)
const capped = computed(() => naturalHeight.value > MAX_SCROLL_HEIGHT)
const contentHeight = computed(() => Math.min(naturalHeight.value, MAX_SCROLL_HEIGHT))
const maxScrollTop = computed(() => Math.max(0, contentHeight.value - clientHeight.value))
/** The virtual top row at the bottom of the scroll range: row units,
 *  not pixels, so the last row lands inside the viewport even when the
 *  spacer is capped. */
const maxTopRow = computed(() =>
  Math.max(0, totalRows.value - clientHeight.value / ROW_HEIGHT),
)

/** Continuous row index at the viewport's top edge. */
const virtualTopRow = computed(() => {
  if (totalRows.value === 0) return 0
  if (!capped.value) {
    return Math.min(maxTopRow.value, Math.max(0, scrollTop.value / ROW_HEIGHT))
  }
  if (maxScrollTop.value <= 0) return 0
  const fraction = Math.min(1, Math.max(0, scrollTop.value / maxScrollTop.value))
  return fraction * maxTopRow.value
})

const firstRow = computed(() => Math.max(0, Math.floor(virtualTopRow.value)))

/** Fractional part of the top row, used to keep scrolling smooth when
 *  the scrollbar is compressed (px per row < ROW_HEIGHT). */
const rowFraction = computed(() => virtualTopRow.value - Math.floor(virtualTopRow.value))

/** The row block is positioned so row `firstRow` sits `rowFraction`
 *  rows above the viewport top — identical to the old row-aligned
 *  layout when the height is natural, and continuous when capped. */
const rowsTop = computed(() => scrollTop.value - rowFraction.value * ROW_HEIGHT)

const rows = computed(() => {
  const result: { index: number; bytes: number[]; offset: number }[] = []
  const start = firstRow.value
  if (start >= totalRows.value) return result
  for (let i = 0; i < visibleRows.value; i++) {
    const index = start + i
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

function measure(): void {
  viewportHeight.value = container.value?.clientHeight ?? 0
}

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

function scrollTopForTopRow(topRow: number): number {
  if (!capped.value) return Math.max(0, topRow * ROW_HEIGHT)
  if (maxTopRow.value <= 0) return 0
  return (topRow / maxTopRow.value) * maxScrollTop.value
}

// Auto-follow: keep the highlighted range in view (on mount and on change).
function followHighlight(): void {
  const el = container.value
  if (!el || totalRows.value === 0) return
  const row = Math.max(
    0,
    Math.min(totalRows.value - 1, Math.floor(Math.max(0, props.highlightStart) / BYTES_PER_ROW)),
  )
  const top = virtualTopRow.value
  const rowY = (row - top) * ROW_HEIGHT
  if (rowY >= 0 && rowY + ROW_HEIGHT <= clientHeight.value) return
  const wantedTop = Math.max(0, Math.min(maxTopRow.value, row - 3))
  const target = Math.max(0, Math.min(maxScrollTop.value, scrollTopForTopRow(wantedTop)))
  el.scrollTop = target
  scrollTop.value = el.scrollTop
}

onMounted(() => {
  measure()
  if (typeof ResizeObserver !== 'undefined' && container.value) {
    resizeObserver = new ResizeObserver(measure)
    resizeObserver.observe(container.value)
  }
  followHighlight()
})

onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  resizeObserver = null
})

watch(
  [() => props.highlightStart, () => props.highlightEnd, () => props.bytes, () => props.followKey],
  followHighlight,
  { flush: 'post' },
)

watch(
  () => viewportHeight.value,
  () => {
    const el = container.value
    if (el) {
      const clamped = Math.min(el.scrollTop, maxScrollTop.value)
      if (clamped !== el.scrollTop) {
        el.scrollTop = clamped
        scrollTop.value = el.scrollTop
      }
    }
    followHighlight()
  },
  { flush: 'post' },
)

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
    <div :style="{ height: `${contentHeight}px`, position: 'relative', overflow: 'hidden' }">
      <div :style="{ position: 'absolute', top: `${rowsTop}px`, left: 0, right: 0 }">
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
