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

interface Row {
  index: number
  name: string
  size: number | null
  crc: number | null
  folderIndex: number | null
  decoded: boolean
  isDirectory: boolean
  isEmptyFile: boolean
}

const rows = computed<Row[]>(() => {
  const m = model.value
  if (!m) return []
  return m.info.files.map((f) => ({
    index: f.index,
    name: f.name ?? `file #${f.index}`,
    size: f.size,
    crc: f.crc,
    folderIndex: f.folderIndex,
    decoded: f.folderIndex !== null && m.folders.has(f.folderIndex),
    isDirectory: f.isEmptyStream && !f.isEmptyFile,
    isEmptyFile: f.isEmptyStream && f.isEmptyFile,
  }))
})

function crcText(crc: number | null): string {
  return crc === null ? '—' : `0x${crc.toString(16).padStart(8, '0')}`
}

function open(row: Row): void {
  if (row.folderIndex === null) return
  timeline.pause()
  fileStore.openSevenzFolderAt(row.folderIndex)
  const folder = fileStore.activeSevenzFolder
  if (!folder) return
  const fileStep = folder.steps.find((s) => s.type === '7z:file' && s.fileIndex === row.index)
  timeline.goTo(fileStep ? folder.stepStart + folder.steps.indexOf(fileStep) : folder.stepStart)
}

const methodOf = (folderIndex: number | null): string => {
  const m = model.value
  if (!m || folderIndex === null) return ''
  const folder = m.info.streams?.folders[folderIndex]
  return folder ? folder.coders.map((c) => methodName(c.methodId)).join(' → ') : ''
}
</script>

<template>
  <div data-testid="7z-files-panel" class="space-y-3 p-4">
    <p v-if="!model" class="text-xs text-slate-500">Load a 7z archive to list its files.</p>
    <template v-else>
      <h3 class="text-sm font-bold text-slate-200">
        Archive contents
        <span class="ml-2 text-[11px] font-normal text-slate-500">
          {{ rows.length }} entr{{ rows.length === 1 ? 'y' : 'ies' }} — files are substreams of
          folders; opening one decodes its folder
        </span>
      </h3>
      <div class="overflow-x-auto rounded-lg border border-slate-800">
        <table class="w-full font-mono text-xs" data-testid="7z-file-table">
          <thead class="bg-slate-900/80 text-slate-500">
            <tr class="text-left">
              <th class="px-3 py-1.5 font-semibold">name</th>
              <th class="px-3 py-1.5 font-semibold">size</th>
              <th class="px-3 py-1.5 font-semibold">folder</th>
              <th class="px-3 py-1.5 font-semibold">method</th>
              <th class="px-3 py-1.5 font-semibold">CRC-32</th>
              <th class="px-3 py-1.5 font-semibold"></th>
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="row in rows"
              :key="row.index"
              class="border-t border-slate-800/60 hover:bg-slate-900/60"
            >
              <td class="px-3 py-1 text-slate-300">
                {{ row.isDirectory ? '📁' : row.isEmptyFile ? '📄' : '📄' }} {{ row.name }}
              </td>
              <td class="px-3 py-1 text-slate-400">
                {{ row.isDirectory ? '—' : (row.size ?? 0).toLocaleString() }}
              </td>
              <td class="px-3 py-1 text-slate-400">
                {{ row.folderIndex === null ? '—' : `#${row.folderIndex}` }}
              </td>
              <td class="px-3 py-1 text-slate-400">{{ methodOf(row.folderIndex) || '—' }}</td>
              <td class="px-3 py-1 text-slate-400">{{ row.isDirectory ? '—' : crcText(row.crc) }}</td>
              <td class="px-3 py-1">
                <button
                  v-if="row.folderIndex !== null"
                  type="button"
                  class="rounded bg-slate-800 px-2 py-0.5 text-[10px] text-sky-300 transition-colors hover:bg-slate-700"
                  @click="open(row)"
                >
                  {{ row.decoded ? 'jump' : 'decode' }}
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
  </div>
</template>
