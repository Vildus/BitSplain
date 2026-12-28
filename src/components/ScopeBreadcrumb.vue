<script setup lang="ts">
import { computed } from 'vue'

import { methodName } from '@/lib/zip/decode-zip'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const entryName = computed(() => fileStore.activeZipEntry?.name ?? '')

/** "bzip2", "LZMA", "zstd"… — the codec whose steps the timeline shows. */
const codecLabel = computed(() => {
  const entry = fileStore.activeZipEntry
  return entry ? methodName(entry.method).replace(' (no compression)', '') : ''
})

/** Opus only: the open segment scope, if any. */
const opusScope = computed(() => fileStore.activeOpusScope)

/** Direct Ogg Vorbis only: an open packet segment (MKV scopes use the
 *  global ScopeTrail instead). */
const vorbisScope = computed(() =>
  fileStore.model?.kind === 'vorbis' ? fileStore.activeVorbisScope : null,
)

/** Back to the container steps (zip: entry listing, opus: the packet list). */
function returnToContainer(): void {
  if (fileStore.isZip) fileStore.closeEntry()
  else if (fileStore.model?.kind === 'vorbis') fileStore.closeVorbisScope()
  else fileStore.closeOpusPacket()
  timeline.goTo(0)
}
</script>

<template>
  <nav
    v-if="fileStore.isZip || opusScope !== null || vorbisScope !== null"
    data-testid="scope-breadcrumb"
    class="flex items-center gap-2 border-b border-slate-800 bg-slate-950 px-4 py-1.5 text-xs"
    aria-label="Timeline scope"
  >
    <template v-if="fileStore.isZip && fileStore.activeEntry === null">
      <span class="text-slate-400">📦 container — listing steps</span>
      <span class="text-slate-600">(open an entry to decode it)</span>
    </template>
    <template v-else-if="fileStore.isZip">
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
    <template v-else-if="opusScope">
      <button
        type="button"
        class="rounded px-1.5 py-0.5 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
        data-testid="breadcrumb-container"
        @click="returnToContainer"
      >
        📦 container
      </button>
      <span class="text-slate-600">›</span>
      <span class="truncate font-semibold text-amber-300">
        🎵 segment {{ opusScope.segment.index }} — packets
        {{ opusScope.segment.packetStart }}–{{ opusScope.segment.packetEnd - 1 }}
      </span>
      <span class="text-slate-600">— walk the decode, packet by packet</span>
    </template>
    <template v-else-if="vorbisScope">
      <button
        type="button"
        class="rounded px-1.5 py-0.5 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
        data-testid="breadcrumb-container"
        @click="returnToContainer"
      >
        📦 container / setup
      </button>
      <span class="text-slate-600">›</span>
      <span class="truncate font-semibold text-amber-300">
        🎵 segment {{ vorbisScope.index }} — packets
        {{ vorbisScope.packetStart }}–{{ vorbisScope.packetStart + vorbisScope.packetCount - 1 }}
      </span>
      <span class="text-slate-600">— walk the decode, packet by packet</span>
    </template>
  </nav>
</template>
