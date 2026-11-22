<script setup lang="ts">
import { computed } from 'vue'

import { methodName } from '@/lib/7z/header'
import type { SevenzFolderModel } from '@/lib/7z/7z-model'
import { useFileStore } from '@/stores/file-store'

const fileStore = useFileStore()
const props = defineProps<{ folder: SevenzFolderModel }>()

const info = computed(() => {
  const m = fileStore.model
  if (m?.kind !== '7z') return null
  return m.info.streams?.folders[props.folder.index] ?? null
})

/** The coder chain as a visual sandwich: pack stream → coders → substreams. */
const chain = computed(() => info.value?.coders ?? [])

/** Files mapped into this folder, with slices over the output. */
const files = computed(() =>
  props.folder.files.map((f) => ({
    ...f,
    share: props.folder.unpackSize > 0 ? (f.size / props.folder.unpackSize) * 100 : 0,
  })),
)
</script>

<template>
  <section data-testid="7z-folder-detail" class="space-y-4">
    <header class="flex flex-wrap items-baseline gap-x-3">
      <h3 class="text-sm font-bold text-slate-200">
        Folder #{{ folder.index }}
        <span class="ml-2 text-[11px] font-normal text-slate-500">
          {{ chain.map((c) => methodName(c.methodId)).join(' → ') }}
        </span>
      </h3>
      <span
        class="rounded border px-1.5 text-[10px] font-semibold"
        :class="folder.crcOk ? 'bg-emerald-950 text-emerald-400 border-emerald-800' : 'bg-red-950 text-red-400 border-red-900'"
      >
        CRC {{ folder.crcOk ? '✓' : '✗' }}
      </span>
    </header>

    <dl class="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-0.5 text-xs">
      <dt class="text-slate-500">pack stream</dt>
      <dd class="font-mono text-slate-300">
        {{ (info?.packStreamStart ?? 0).toLocaleString() }}–{{
          ((info?.packStreamStart ?? 0) + (info?.packStreamLength ?? 0)).toLocaleString()
        }}
        ({{ (info?.packStreamLength ?? 0).toLocaleString() }} B)
      </dd>
      <dt class="text-slate-500">unpack size</dt>
      <dd class="font-mono text-slate-300">
        {{ folder.unpackSize.toLocaleString() }} B ({{
          (folder.unpackSize / Math.max(1, info?.packStreamLength ?? 1)).toFixed(2)
        }}×)
      </dd>
      <dt class="text-slate-500">files</dt>
      <dd class="font-mono text-slate-300">{{ folder.files.length }}</dd>
      <dt class="text-slate-500">steps</dt>
      <dd class="font-mono text-slate-300">{{ folder.stepStart.toLocaleString() }}–{{ folder.stepEnd.toLocaleString() }}</dd>
    </dl>

    <!-- The coder chain sandwich. -->
    <div class="rounded-lg border border-slate-800 bg-slate-900/60 p-3">
      <p class="mb-2 text-[10px] uppercase tracking-wider text-slate-500">
        the coder chain — pack stream in, substream slices out
      </p>
      <div class="flex items-center gap-2 font-mono text-[11px]">
        <span class="rounded bg-slate-800 px-2 py-1 text-slate-300">
          pack stream
          <span class="text-slate-500">{{ (info?.packStreamLength ?? 0).toLocaleString() }} B</span>
        </span>
        <span class="text-slate-600">→</span>
        <span
          v-for="(coder, i) in chain"
          :key="i"
          class="rounded bg-indigo-950/70 px-2 py-1 text-indigo-200"
        >
          {{ methodName(coder.methodId) }}
          <span v-if="coder.properties" class="text-indigo-400/70">({{ coder.properties.length }} B props)</span>
        </span>
        <span class="text-slate-600">→</span>
        <span class="rounded bg-emerald-950/70 px-2 py-1 text-emerald-200">
          {{ folder.unpackSize.toLocaleString() }} B
        </span>
      </div>
    </div>

    <!-- Substream slices: the files cut out of this folder's output. -->
    <div class="rounded-lg border border-slate-800 bg-slate-900/60 p-3">
      <p class="mb-2 text-[10px] uppercase tracking-wider text-slate-500">
        substreams — files are slices of the folder output
      </p>
      <div class="mb-2 flex h-3 overflow-hidden rounded" data-testid="7z-substream-strip">
        <span
          v-for="(file, i) in files"
          :key="file.index"
          class="h-full"
          :class="i % 2 ? 'bg-emerald-700' : 'bg-emerald-600'"
          :style="{ width: `${Math.max(file.share, 0.5)}%` }"
          :title="`${file.name}: ${file.size.toLocaleString()} B (${file.share.toFixed(1)}%)`"
        />
      </div>
      <table class="w-full font-mono text-xs">
        <thead>
          <tr class="text-left text-slate-500">
            <th class="py-0.5 pr-3 font-semibold">file</th>
            <th class="py-0.5 pr-3 font-semibold">output</th>
            <th class="py-0.5 pr-3 font-semibold">size</th>
            <th class="py-0.5 font-semibold">CRC</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="file in files" :key="file.index" class="border-t border-slate-800/60">
            <td class="py-0.5 pr-3 text-slate-300">{{ file.name }}</td>
            <td class="py-0.5 pr-3 text-slate-400">{{ file.outputStart.toLocaleString() }}–{{ file.outputEnd.toLocaleString() }}</td>
            <td class="py-0.5 pr-3 text-slate-400">{{ file.size.toLocaleString() }} B</td>
            <td class="py-0.5">
              <span v-if="file.crcOk === null" class="text-slate-600">—</span>
              <span v-else :class="file.crcOk ? 'text-emerald-400' : 'text-red-400'">
                {{ file.crcOk ? '✓' : '✗' }}
              </span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <p class="text-[11px] leading-relaxed text-slate-500">
      7z compresses whole folders, not files: every file here was concatenated, compressed as one
      stream and is now sliced back out by size. Scrub the timeline to watch the LZMA model decode
      it — the Model tab shows the same probability grids as for .lzma/.xz streams.
    </p>
  </section>
</template>
