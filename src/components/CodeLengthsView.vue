<script setup lang="ts">
/**
 * The code-length sequence of a dynamic block, rendered as a color-coded grid:
 * one cell per symbol (HLIT literal/length lengths, then HDIST distance
 * lengths). This is the raw material the Huffman tables are built from.
 */
const props = defineProps<{
  litLengths: number[]
  distLengths: number[]
  hlit: number
  hdist: number
  /** Symbol index to highlight (e.g. the one currently being written). */
  highlightPosition?: number
}>()

function cellClass(length: number, position: number): string {
  const base =
    props.highlightPosition === position
      ? 'bg-sky-500 text-white ring-1 ring-sky-300'
      : length === 0
        ? 'bg-slate-900 text-slate-700'
        : length <= 3
          ? 'bg-sky-950 text-sky-400'
          : length <= 7
            ? 'bg-violet-950 text-violet-300'
            : 'bg-amber-950 text-amber-300'
  return base
}
</script>

<template>
  <div data-testid="code-lengths" class="space-y-3">
    <section>
      <h4 class="mb-1 text-xs font-semibold text-slate-400">
        literal/length code lengths (HLIT = {{ hlit }})
      </h4>
      <div class="flex flex-wrap gap-0.5 font-mono text-[10px]">
        <span
          v-for="(length, i) in props.litLengths"
          :key="`lit-${i}`"
          class="flex h-5 w-6 items-center justify-center rounded-sm"
          :class="cellClass(length, i)"
          :data-testid="`cl-lit-${i}`"
          :title="`symbol ${i}: ${length} bits`"
        >
          {{ length }}
        </span>
      </div>
    </section>
    <section>
      <h4 class="mb-1 text-xs font-semibold text-slate-400">
        distance code lengths (HDIST = {{ hdist }})
      </h4>
      <div class="flex flex-wrap gap-0.5 font-mono text-[10px]">
        <span
          v-for="(length, i) in props.distLengths"
          :key="`dist-${i}`"
          class="flex h-5 w-6 items-center justify-center rounded-sm"
          :class="cellClass(length, hlit + i)"
          :data-testid="`cl-dist-${i}`"
          :title="`distance symbol ${i}: ${length} bits`"
        >
          {{ length }}
        </span>
      </div>
    </section>
  </div>
</template>
