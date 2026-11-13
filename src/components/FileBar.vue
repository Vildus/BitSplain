<script setup lang="ts">
import { computed } from 'vue'
import { useRouter } from 'vue-router'

import { useFileStore } from '@/stores/file-store'
import { formatBytes } from '@/utils/format'

const router = useRouter()
const fileStore = useFileStore()

const stats = computed(() => {
  const model = fileStore.model
  if (!model) return null
  return {
    compressed: model.fileSize,
    output: model.output.length,
    members: model.members.length,
    blocks: model.members.reduce((acc, m) => acc + m.blocks.length, 0),
    steps: model.steps.length,
  }
})

function loadAnother(): void {
  fileStore.reset()
  router.push('/')
}
</script>

<template>
  <header
    v-if="stats"
    data-testid="file-bar"
    class="flex flex-wrap items-center gap-x-6 gap-y-2 border-b border-slate-800 bg-slate-900/80 px-4 py-2"
  >
    <div class="flex min-w-0 items-center gap-3">
      <span class="text-xl text-sky-400"> gzip</span>
      <div class="min-w-0">
        <p class="truncate text-sm font-bold text-slate-200" data-testid="file-name">
          {{ fileStore.fileName }}
        </p>
        <p class="text-[11px] text-slate-500">
          {{ formatBytes(stats.compressed) }} compressed → {{ formatBytes(stats.output) }} output ·
          {{ stats.members }} member{{ stats.members === 1 ? '' : 's' }} ·
          {{ stats.blocks }} block{{ stats.blocks === 1 ? '' : 's' }} ·
          {{ stats.steps.toLocaleString() }} steps
        </p>
      </div>
    </div>

    <div class="ml-auto flex items-center gap-4">
      <label
        class="flex cursor-pointer items-center gap-2 text-xs text-slate-400"
        :class="{ 'opacity-40': !fileStore.canToggleFineSteps }"
        :title="
          fileStore.canToggleFineSteps
            ? 'Show one step per Huffman bit while decoding symbols'
            : 'File too large for bit-level steps'
        "
      >
        <input
          type="checkbox"
          data-testid="fine-steps-toggle"
          class="accent-sky-500"
          :disabled="!fileStore.canToggleFineSteps"
          :checked="fileStore.fineSteps"
          @change="fileStore.setFineSteps(($event.target as HTMLInputElement).checked)"
        />
        bit-level steps
      </label>
      <button
        type="button"
        class="rounded-lg bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-300 transition-colors hover:bg-slate-700"
        data-testid="load-another"
        @click="loadAnother"
      >
        Load another file
      </button>
    </div>
  </header>
</template>
