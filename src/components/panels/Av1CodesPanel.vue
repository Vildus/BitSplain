<script setup lang="ts">
/** AV1 Blocks & Codes (keyframe stage): every leaf coding block in
 *  decode order, with its mode/transform/skip and a click-jump to the
 *  block's mode step. The list is VIRTUALIZED — a 1080p keyframe can
 *  have six-figure block counts, and the timeline must not repaint a
 *  DOM row for each of them. */
import { computed, onMounted, ref, watch } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const frame = computed(() => fileStore.activeAv1SampleModel)
const blocks = computed(() => frame.value?.blocks ?? [])

const MODE_NAMES = [
  'DC', 'vertical', 'horizontal', 'D45', 'D135', 'D113', 'D157', 'D203', 'D67',
  'smooth', 'smooth-v', 'smooth-h', 'paeth',
]
const UV_MODE_NAMES = [...MODE_NAMES, 'CfL']
const TX_NAMES = [
  '4×4', '8×8', '16×16', '32×32', '64×64', '4×8', '8×4', '8×16', '16×8',
  '16×32', '32×16', '32×64', '64×32', '4×16', '16×4', '8×32', '32×8',
  '16×64', '64×16',
]

const ROW_HEIGHT = 22
const OVERSCAN = 10
const scrollRef = ref<HTMLElement | null>(null)
const scrollTop = ref(0)
const viewportHeight = ref(384)

const range = computed(() => {
  const start = Math.max(0, Math.floor(scrollTop.value / ROW_HEIGHT) - OVERSCAN)
  const count = Math.ceil(viewportHeight.value / ROW_HEIGHT) + OVERSCAN * 2
  return { start, end: Math.min(blocks.value.length, start + count) }
})
const visible = computed(() =>
  blocks.value.slice(range.value.start, range.value.end).map((block, i) => ({
    block,
    index: range.value.start + i,
  })),
)
const totalHeight = computed(() => blocks.value.length * ROW_HEIGHT)
const offsetY = computed(() => range.value.start * ROW_HEIGHT)

function onScroll(): void {
  scrollTop.value = scrollRef.value?.scrollTop ?? 0
}

onMounted(() => {
  viewportHeight.value = scrollRef.value?.clientHeight || viewportHeight.value
})

// A new sample starts at the top of its own block list.
watch(
  () => frame.value?.sampleIndex,
  () => {
    scrollTop.value = 0
    if (scrollRef.value) scrollRef.value.scrollTop = 0
  },
)

/** The last block whose mode step is at/under the cursor (decode order
 *  is step order, so this is a binary search). */
const activeIndex = computed(() => {
  const cur = timeline.current
  let lo = 0
  let hi = blocks.value.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (blocks.value[mid]!.stepIndex <= cur) lo = mid + 1
    else hi = mid
  }
  return lo - 1
})

function openBlock(index: number): void {
  const block = blocks.value[index]
  if (!block) return
  timeline.pause()
  timeline.goTo(block.stepIndex)
}
</script>

<template>
  <div data-testid="av1-codes-panel" class="flex h-full min-h-0 flex-col gap-2 p-4">
    <p class="text-[11px] text-slate-500">
      {{ blocks.length.toLocaleString() }} coding blocks · click a row to walk its mode and coefficients
    </p>
    <div
      ref="scrollRef"
      class="min-h-0 flex-1 overflow-y-auto rounded border border-slate-800"
      data-testid="av1-codes-scroll"
      @scroll.passive="onScroll"
    >
      <table class="w-full table-fixed border-collapse font-mono text-[11px]">
        <thead class="sticky top-0 z-10 bg-slate-950 text-left text-[10px] uppercase tracking-wider text-slate-500">
          <tr>
            <th class="px-2 py-1">#</th>
            <th class="px-2 py-1">MI</th>
            <th class="px-2 py-1">block</th>
            <th class="px-2 py-1">Y mode</th>
            <th class="px-2 py-1">UV mode</th>
            <th class="px-2 py-1">tx</th>
            <th class="px-2 py-1">skip</th>
          </tr>
        </thead>
      </table>
      <div :style="{ height: `${totalHeight}px`, position: 'relative' }">
        <table
          class="w-full table-fixed border-collapse font-mono text-[11px]"
          :style="{ transform: `translateY(${offsetY}px)` }"
        >
          <tbody>
            <tr
              v-for="{ block, index } in visible"
              :key="index"
              class="cursor-pointer border-t border-slate-900"
              :class="index === activeIndex ? 'bg-sky-950/40 text-sky-200' : 'text-slate-400 hover:bg-slate-900'"
              :style="{ height: `${ROW_HEIGHT}px` }"
              :data-testid="`av1-code-row-${index}`"
              @click="openBlock(index)"
            >
              <td class="px-2 py-0.5 text-slate-600">{{ index }}</td>
              <td class="px-2 py-0.5">{{ block.miRow }},{{ block.miCol }}</td>
              <td class="px-2 py-0.5">{{ block.width }}×{{ block.height }}</td>
              <td class="px-2 py-0.5">{{ MODE_NAMES[block.mode] ?? block.mode }}</td>
              <td class="px-2 py-0.5">{{ UV_MODE_NAMES[block.uvMode] ?? block.uvMode }}</td>
              <td class="px-2 py-0.5">{{ TX_NAMES[block.txSize] ?? block.txSize }}</td>
              <td class="px-2 py-0.5">{{ block.skip ? 'yes' : 'no' }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>
