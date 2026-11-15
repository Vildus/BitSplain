<script setup lang="ts">
/**
 * The code-length sequence of a dynamic block, rendered as a fill-in grid
 * (zstd-FSE style): cells start blank, fill in as the code-length steps
 * decode (single lengths and repeat operators painting whole segments),
 * and the currently decoded cell/segment is highlighted.
 */
const props = defineProps<{
  litLengths: number[]
  distLengths: number[]
  hlit: number
  hdist: number
  /** How many combined positions are revealed so far (default: all). */
  revealedCount?: number
  /** Start of the highlighted segment (combined position). */
  highlightStart?: number
  /** Length of the highlighted segment (default 1). */
  highlightLength?: number
}>()

const revealed = () => props.revealedCount ?? Number.POSITIVE_INFINITY

function isRevealed(position: number): boolean {
  return position < revealed()
}

function isHighlighted(position: number): boolean {
  const start = props.highlightStart
  if (start === undefined) return false
  const length = props.highlightLength ?? 1
  return position >= start && position < start + length
}

function cellClass(position: number, length: number): string {
  if (isHighlighted(position)) {
    return 'bg-sky-500 text-white ring-1 ring-sky-300'
  }
  if (!isRevealed(position)) {
    // Not yet read: truly blank.
    return 'border border-dashed border-slate-800 bg-slate-950 text-transparent'
  }
  if (length === 0) return 'bg-slate-900 text-slate-700'
  if (length <= 3) return 'bg-sky-950 text-sky-400'
  if (length <= 7) return 'bg-violet-950 text-violet-300'
  return 'bg-amber-950 text-amber-300'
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
          :class="cellClass(i, length)"
          :data-testid="`cl-lit-${i}`"
          :title="`symbol ${i}: ${isRevealed(i) ? `${length} bits` : 'not yet read'}`"
        >
          {{ isRevealed(i) ? length : '' }}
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
          :class="cellClass(hlit + i, length)"
          :data-testid="`cl-dist-${i}`"
          :title="`distance symbol ${i}: ${isRevealed(hlit + i) ? `${length} bits` : 'not yet read'}`"
        >
          {{ isRevealed(hlit + i) ? length : '' }}
        </span>
      </div>
    </section>
    <p class="text-[11px] text-slate-500">
      The grid fills in as code-length steps decode — repeat operators 16 (copy previous), 17
      (zeros ×3–10) and 18 (zeros ×11–138) paint whole segments at once. Blank dashed cells are
      not yet read.
    </p>
  </div>
</template>
