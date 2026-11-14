<script setup lang="ts">
import { computed } from 'vue'

import { formatDosTime, methodName } from '@/lib/zip/decode-zip'
import type { ZipEntryModel } from '@/lib/zip/zip-model'
import { useFileStore } from '@/stores/file-store'

const fileStore = useFileStore()

const entries = computed<ZipEntryModel[]>(() => {
  const model = fileStore.model
  return model?.kind === 'zip' ? model.entries : []
})

const container = computed(() => {
  const model = fileStore.model
  return model?.kind === 'zip' ? model.container : null
})

const totals = computed(() => {
  const list = entries.value.filter((e) => !e.isDirectory)
  return {
    files: list.length,
    directories: entries.value.length - list.length,
    compressed: list.reduce((acc, e) => acc + e.compressedSize, 0),
    uncompressed: list.reduce((acc, e) => acc + e.uncompressedSize, 0),
  }
})

function openEntry(index: number): void {
  fileStore.openEntry(index)
}

function crcHex(crc: number): string {
  return crc.toString(16).padStart(8, '0')
}
</script>

<template>
  <div data-testid="files-panel" class="space-y-5 p-4">
    <section v-if="container" class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
      <h3 class="mb-3 text-sm font-bold text-slate-200">Central directory listing</h3>
      <p class="mb-3 text-xs leading-relaxed text-slate-500">
        The archive was listed by reading the End Of Central Directory at byte
        {{ container.eocdOffset.toLocaleString() }} and walking
        {{ container.entryCount }} central directory entries starting at byte
        {{ container.cdOffset.toLocaleString() }} — no compressed data was touched, exactly like
        <span class="font-mono">unzip -l</span>. Click an entry to decode it on demand.
      </p>
      <dl class="grid grid-cols-2 gap-x-8 gap-y-1 font-mono text-xs sm:grid-cols-4">
        <div>
          <dt class="text-slate-500">files</dt>
          <dd class="text-sky-300">{{ totals.files }}</dd>
        </div>
        <div>
          <dt class="text-slate-500">directories</dt>
          <dd class="text-slate-300">{{ totals.directories }}</dd>
        </div>
        <div>
          <dt class="text-slate-500">compressed total</dt>
          <dd class="text-amber-300">{{ totals.compressed.toLocaleString() }} B</dd>
        </div>
        <div>
          <dt class="text-slate-500">uncompressed total</dt>
          <dd class="text-emerald-300">{{ totals.uncompressed.toLocaleString() }} B</dd>
        </div>
      </dl>
    </section>

    <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
      <div class="overflow-x-auto">
        <table class="w-full min-w-3xl font-mono text-xs">
          <thead class="text-slate-500">
            <tr>
              <th class="px-3 py-1.5 text-left font-semibold">#</th>
              <th class="px-3 py-1.5 text-left font-semibold">name</th>
              <th class="px-3 py-1.5 text-left font-semibold">method</th>
              <th class="px-3 py-1.5 text-left font-semibold">modified</th>
              <th class="px-3 py-1.5 text-right font-semibold">compressed</th>
              <th class="px-3 py-1.5 text-right font-semibold">uncompressed</th>
              <th class="px-3 py-1.5 text-left font-semibold">crc-32</th>
              <th class="px-3 py-1.5 text-right font-semibold">local hdr</th>
              <th class="px-3 py-1.5" />
            </tr>
          </thead>
          <tbody>
            <tr
              v-for="entry in entries"
              :key="entry.index"
              :data-testid="`files-row-${entry.index}`"
              class="border-t border-slate-800/60 hover:bg-slate-900"
              :class="{ 'bg-sky-950/40': fileStore.activeEntry === entry.index }"
            >
              <td class="px-3 py-1 text-slate-500">{{ entry.index }}</td>
              <td class="max-w-64 truncate px-3 py-1 text-slate-300" :title="entry.name">
                {{ entry.isDirectory ? '📁' : '📄' }} {{ entry.name }}
              </td>
              <td class="px-3 py-1 text-slate-400">{{ methodName(entry.method) }}</td>
              <td class="px-3 py-1 text-slate-500">{{ formatDosTime(entry.mtimeDos) }}</td>
              <td class="px-3 py-1 text-right text-amber-300">
                {{ entry.compressedSize.toLocaleString() }}
              </td>
              <td class="px-3 py-1 text-right text-emerald-300">
                {{ entry.uncompressedSize.toLocaleString() }}
              </td>
              <td class="px-3 py-1 text-slate-500">{{ crcHex(entry.crc32) }}</td>
              <td class="px-3 py-1 text-right text-slate-500">
                {{ entry.localHeaderOffset.toLocaleString() }}
              </td>
              <td class="px-3 py-1 text-right">
                <button
                  type="button"
                  class="rounded bg-slate-800 px-2 py-0.5 text-[11px] text-slate-300 hover:bg-slate-700"
                  @click="openEntry(entry.index)"
                >
                  {{ entry.decoded ? 're-open' : 'decode →' }}
                </button>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </section>
  </div>
</template>
