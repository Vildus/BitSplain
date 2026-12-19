<script setup lang="ts">
/**
 * The auto-follow chip (the VP8L image-switcher pattern): the leftmost
 * chip of every follow/pin selector, selected by default. Auto follows
 * whatever the timeline is currently decoding — its label always shows
 * WHAT it follows (`auto · main`, `auto · DC 0`, `auto · nC 4–7`).
 * Clicking a concrete chip pins it; clicking auto is the only way
 * back to following (concrete chips never toggle-unpin).
 */
const props = defineProps<{
  /** Auto is active (nothing pinned). */
  active: boolean
  /** What auto is following right now — shown when active. */
  label?: string
  /** The tooltip. */
  title?: string
}>()

const emit = defineEmits<{ select: [] }>()
void emit
void props
</script>

<template>
  <button
    type="button"
    class="rounded-full border px-2 py-0.5 transition-colors"
    :class="
      props.active
        ? 'border-sky-400 bg-slate-800 text-sky-200'
        : 'border-slate-700 text-slate-400 hover:bg-slate-800'
    "
    data-testid="auto-follow-chip"
    :title="props.title ?? 'Follow whichever the timeline is currently decoding'"
    @click="emit('select')"
  >
    auto<template v-if="props.active && props.label"> · {{ props.label }}</template>
  </button>
</template>
