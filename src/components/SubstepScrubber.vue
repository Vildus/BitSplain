<script setup lang="ts">
/**
 * The substep scrubber: a main-timeline-style slider for a panel's
 * LOCAL cursor (the substeps inside one timeline step — the range
 * coder's bits, the CAVLC macroblock's code reads). Sits right of the
 * prev/next buttons, filling the row — the same [buttons · slider ·
 * counter] rhythm as the main timeline bar. Stateless: the parent owns
 * the cursor.
 */
const props = defineProps<{
  /** The number of substeps. */
  count: number
  /** The current substep index (0-based). */
  current: number
  /** The counter's noun ('decision', 'code', 'bit'…). */
  noun: string
}>()

const emit = defineEmits<{
  /** A new substep index was scrubbed or clicked. */
  select: [index: number]
}>()

function onScrub(event: Event): void {
  const value = Number((event.target as HTMLInputElement).value)
  if (Number.isFinite(value)) emit('select', value)
}
</script>

<template>
  <input
    type="range"
    class="h-1.5 min-w-32 flex-1 accent-sky-500"
    :data-testid="`substep-scrubber`"
    :aria-label="`Scrubbable ${noun}s`"
    :min="0"
    :max="Math.max(0, props.count - 1)"
    :value="Math.max(0, props.current)"
    :disabled="props.count < 2"
    @input="onScrub"
  />
  <span class="font-mono text-[11px] tabular-nums text-slate-500" :data-testid="`substep-counter`">
    {{ props.noun }} {{ Math.max(0, props.current) + 1 }} / {{ props.count.toLocaleString() }}
  </span>
</template>
