<script setup lang="ts">
/**
 * The auto-follow chip (the follow/pin selectors' auto option): says
 * just "auto" — NEVER an appended label (the width would shift), the
 * highlight on the followed chip shows what auto picked. The button
 * looks exactly like its siblings in the row: the parent supplies
 * the row's own chip classes (activeClass while following, idleClass
 * when something is pinned). Clicking a concrete chip pins it;
 * clicking auto is the only way back to following.
 */
const props = defineProps<{
  /** Auto is active (nothing pinned). */
  active: boolean
  /** The row's chip classes for the active state. */
  activeClass: string
  /** The row's chip classes for the idle state. */
  idleClass: string
  /** The tooltip. */
  title?: string
}>()

const emit = defineEmits<{ select: [] }>()
void props
void emit
</script>

<template>
  <button
    type="button"
    :class="props.active ? props.activeClass : props.idleClass"
    data-testid="auto-follow-chip"
    :title="props.title ?? 'Follow whichever the timeline is currently decoding'"
    @click="emit('select')"
  >
    auto
  </button>
</template>
