<script setup lang="ts">
import { useRouter } from 'vue-router'

import FileDropzone from '@/components/FileDropzone.vue'
import SamplePicker from '@/components/SamplePicker.vue'
import { useFileStore } from '@/stores/file-store'

const router = useRouter()
const fileStore = useFileStore()

async function onFile(file: File): Promise<void> {
  await fileStore.loadFile(file)
  if (fileStore.status === 'ready') router.push('/decode')
}

async function onSample(id: string): Promise<void> {
  fileStore.loadSample(id)
  if (fileStore.status === 'ready') router.push('/decode')
}
</script>

<template>
  <main class="mx-auto max-w-5xl px-6 py-10">
    <header class="mb-10 text-center">
      <h1 class="text-3xl font-bold tracking-tight text-slate-100">
        Lossless decompression, <span class="text-sky-400">step by step</span>
      </h1>
      <p class="mx-auto mt-3 max-w-2xl text-sm leading-relaxed text-slate-400">
        Load a compressed file and watch it decode one decision at a time: gzip
        headers and Huffman tables, zip central directories and lazy per-file
        decoding, zstd FSE state machines and repeat offsets — every single
        bit accounted for.
      </p>
    </header>

    <div v-if="fileStore.status === 'error'" data-testid="load-error" class="mb-6 rounded-xl border border-red-900 bg-red-950/60 p-4 text-sm text-red-300" role="alert">
      {{ fileStore.error }}
    </div>
    <div v-if="fileStore.status === 'loading'" data-testid="load-loading" class="mb-6 text-sm text-slate-400">
      Decoding…
    </div>

    <FileDropzone class="mb-10" @file="onFile" />

    <section>
      <h2 class="mb-3 text-center text-sm font-semibold uppercase tracking-wider text-slate-500">
        or explore a built-in sample
      </h2>
      <SamplePicker @sample="onSample" />
    </section>

    <footer class="mt-12 text-center text-[11px] leading-relaxed text-slate-600">
      Everything runs locally in your browser — no uploads.<br />
      Currently supported: gzip / DEFLATE, ZIP (stored + DEFLATE entries) and
      Zstandard (FSE + Huffman). More formats (lzma…) are on the roadmap.
    </footer>
  </main>
</template>
