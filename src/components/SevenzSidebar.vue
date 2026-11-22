<script setup lang="ts">
import { computed } from 'vue'

import { methodName } from '@/lib/7z/header'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => {
  const m = fileStore.model
  return m?.kind === '7z' ? m : null
})

const isCurrentFolder = (index: number): boolean => fileStore.activeSevenzFolder?.index === index

function selectFolder(folderIndex: number): void {
  timeline.pause()
  fileStore.openSevenzFolderAt(folderIndex)
  const folder = fileStore.activeSevenzFolder
  if (folder) timeline.goTo(folder.stepStart)
}

/** Open a file's folder (if needed) and jump to its verification step. */
function selectFile(folderIndex: number, fileIndex: number): void {
  timeline.pause()
  fileStore.openSevenzFolderAt(folderIndex)
  const folder = fileStore.activeSevenzFolder
  if (!folder) return
  const fileStep = folder.steps.find(
    (s) => s.type === '7z:file' && s.fileIndex === fileIndex,
  )
  timeline.goTo(fileStep ? folder.stepStart + folder.steps.indexOf(fileStep) : folder.stepStart)
}

function packedOf(folderIndex: number): number {
  const streams = model.value?.info.streams
  const folder = streams?.folders[folderIndex]
  return folder?.packStreamLength ?? 0
}

function crcBadge(ok: boolean | null): string {
  if (ok === null) return 'bg-slate-800 text-slate-500 border-slate-700'
  return ok
    ? 'bg-emerald-950 text-emerald-400 border-emerald-800'
    : 'bg-red-950 text-red-400 border-red-900'
}
</script>

<template>
  <nav data-testid="7z-sidebar" class="space-y-4 p-3 text-xs" aria-label="Archive structure">
    <section v-if="model">
      <header class="mb-1 flex items-center gap-2">
        <h3 class="font-bold text-slate-300">7z {{ model.info.versionMajor }}.{{ model.info.versionMinor }}</h3>
        <span class="text-[10px] text-slate-500">
          {{ model.info.streams?.folders.length ?? 0 }} folder{{ (model.info.streams?.folders.length ?? 0) === 1 ? '' : 's' }},
          {{ model.info.files.length }} entr{{ model.info.files.length === 1 ? 'y' : 'ies' }}
        </span>
      </header>
      <p class="mb-2 font-mono text-[10px] text-slate-500">
        header at byte {{ model.info.headerOffset.toLocaleString() }} ({{ model.info.nextHeaderSize.toLocaleString() }} B,
        {{ model.error ? 'broken' : 'decoded ✓' }})
      </p>

      <!-- Folders -->
      <ul class="mb-3 space-y-1">
        <li v-for="folder in model.info.streams?.folders ?? []" :key="folder.index">
          <button
            type="button"
            :data-testid="`block-0-${folder.index}`"
            class="w-full rounded-lg border px-2 py-1.5 text-left transition-colors"
            :class="[
              isCurrentFolder(folder.index)
                ? 'border-indigo-700 bg-indigo-950/50 text-indigo-200 ring-1 ring-amber-400'
                : 'border-slate-800 bg-slate-900/70 text-slate-300 hover:brightness-125',
            ]"
            :title="`folder ${folder.index}: ${folder.coders.map((c) => methodName(c.methodId)).join(' → ')} — click to decode it and jump to its steps`"
            @click="selectFolder(folder.index)"
          >
            <span class="flex items-center justify-between gap-2">
              <span class="font-semibold">
                folder #{{ folder.index }}
                <span v-if="isCurrentFolder(folder.index)" class="text-amber-400">◀</span>
              </span>
              <span class="font-mono text-[10px]">
                {{ (folder.unpackSize / Math.max(1, packedOf(folder.index))).toFixed(2) }}×
              </span>
            </span>
            <span class="mt-0.5 flex items-center justify-between text-[10px] opacity-80">
              <span>{{ folder.coders.map((c) => methodName(c.methodId)).join(' → ') }}</span>
              <span class="font-mono">
                {{ packedOf(folder.index).toLocaleString() }} → {{ folder.unpackSize.toLocaleString() }} B
              </span>
            </span>
            <span class="mt-0.5 flex items-center justify-between text-[10px] opacity-60">
              <span>pack @ {{ folder.packStreamStart.toLocaleString() }}</span>
              <span
                v-if="model.folders.has(folder.index)"
                class="rounded border px-1"
                :class="crcBadge(model.folders.get(folder.index)?.crcOk ?? null)"
              >
                CRC {{ model.folders.get(folder.index)?.crcOk ? '✓' : '✗' }}
              </span>
            </span>
          </button>
        </li>
      </ul>

      <!-- Files -->
      <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
        files (substreams of the folders)
      </p>
      <ul class="space-y-0.5">
        <li v-for="file in model.info.files" :key="file.index">
          <button
            v-if="file.folderIndex !== null"
            type="button"
            class="w-full rounded px-1.5 py-0.5 text-left font-mono text-[10px] transition-colors"
            :class="
              isCurrentFolder(file.folderIndex)
                ? 'text-indigo-200 hover:bg-slate-800'
                : 'text-slate-400 hover:bg-slate-800'
            "
            :title="`${file.name}: ${file.size?.toLocaleString()} B in folder ${file.folderIndex} — click to open it`"
            @click="selectFile(file.folderIndex, file.index)"
          >
            <span class="flex items-center justify-between gap-2">
              <span class="truncate">{{ file.isEmptyStream ? '📁' : '📄' }} {{ file.name }}</span>
              <span class="shrink-0">
                <span v-if="file.crc !== null" class="text-slate-500">crc</span>
                {{ file.size?.toLocaleString() }} B
              </span>
            </span>
          </button>
          <p v-else class="px-1.5 py-0.5 font-mono text-[10px] text-slate-500">
            <span v-if="file.isEmptyStream && !file.isEmptyFile">📁</span>
            <span v-else>📄</span> {{ file.name }}
            <span class="text-slate-600">({{ file.isEmptyFile ? 'empty' : 'no content' }})</span>
          </p>
        </li>
      </ul>

      <p v-if="model.error" class="mt-2 rounded border border-red-900 bg-red-950/50 p-2 text-red-300">
        {{ model.error }}
      </p>
    </section>
  </nav>
</template>
