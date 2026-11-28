<script setup lang="ts">
import { computed } from 'vue'

import { methodName } from '@/lib/zip/decode-zip'
import { useFileStore } from '@/stores/file-store'

const fileStore = useFileStore()

const entryName = computed(() => fileStore.activeZipEntry?.name ?? '')

/** "bzip2", "LZMA", "zstd"… — the codec whose steps the timeline shows. */
const codecLabel = computed(() => {
  const entry = fileStore.activeZipEntry
  return entry ? methodName(entry.method).replace(' (no compression)', '') : ''
})
</script>

<template>
  <nav
    v-if="fileStore.isZip"
    data-testid="scope-breadcrumb"
    class="flex items-center gap-2 border-b border-slate-800 bg-slate-950 px-4 py-1.5 text-xs"
    aria-label="Timeline scope"
  >
    <template v-if="fileStore.activeEntry === null">
      <span class="text-slate-400">📦 container — listing steps</span>
      <span class="text-slate-600">(open an entry to decode it)</span>
    </template>
    <template v-else>
      <button
        type="button"
        class="rounded px-1.5 py-0.5 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
        data-testid="breadcrumb-container"
        @click="fileStore.closeEntry()"
      >
        📦 container
      </button>
      <span class="text-slate-600">›</span>
      <span class="truncate font-semibold text-amber-300">📄 {{ entryName }}</span>
      <span class="text-slate-600">— {{ codecLabel }} decode steps</span>
    </template>
  </nav>
</template>
