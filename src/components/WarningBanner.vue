<script setup lang="ts">
defineProps<{ warning: string }>()
const emit = defineEmits<{ dismiss: [] }>()
</script>

<template>
  <div
    data-testid="warning-banner"
    class="flex items-start gap-3 border-b border-amber-900/60 bg-amber-950/60 px-4 py-2 text-amber-300"
    role="alert"
  >
    <span class="shrink-0">⚠</span>
    <p class="flex-1 text-xs leading-relaxed">{{ warning }}</p>
    <button
      type="button"
      class="shrink-0 rounded px-2 py-0.5 text-xs font-semibold text-amber-300 hover:bg-amber-900/50"
      aria-label="Dismiss warning"
      data-testid="dismiss-warning"
      @click="emit('dismiss')"
    >
      Dismiss
    </button>
  </div>
</template>
