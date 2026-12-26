<script setup lang="ts">
import { computed } from 'vue'
import { useRouter } from 'vue-router'

import FileDropzone from '@/components/FileDropzone.vue'
import SamplePicker from '@/components/SamplePicker.vue'
import { registry } from '@/formats/registry'
import { useFileStore } from '@/stores/file-store'
import { useViewStore } from '@/stores/view-store'

const router = useRouter()
const fileStore = useFileStore()
const viewStore = useViewStore()

/** The registry's short display names ("gzip (RFC 1952…)" → "gzip"). */
const formatNames = computed(() => registry.map((p) => p.name.split(' (')[0]!))

async function onFile(file: File): Promise<void> {
  // A new file begins at the overview — the previous file's tab
  // selection must never resurrect (the effectiveTab fallback hides
  // an invisible tab, but the moment a matching scope appears the
  // old choice would jump back).
  viewStore.reset()
  await fileStore.loadFile(file)
  if (fileStore.status === 'ready') router.push('/decode')
}

async function onSample(id: string): Promise<void> {
  viewStore.reset()
  await fileStore.loadSample(id)
  if (fileStore.status === 'ready') router.push('/decode')
}
</script>

<template>
  <main class="mx-auto max-w-5xl px-6 py-10">
    <header class="mb-10 text-center">
      <h1 class="text-3xl font-bold tracking-tight text-slate-100">
        <span class="text-sky-400">Bit</span>Splain
      </h1>
      <p class="mt-1 text-sm font-medium uppercase tracking-widest text-slate-500">
        Decompression, step by step
      </p>
      <p class="mx-auto mt-3 max-w-2xl text-sm leading-relaxed text-slate-400">
        Load a compressed file and take it apart one decision at a time:
        Huffman tables, BWT matrices, context maps, FSE state machines, DCT
        coefficients — lossless formats bit-exact, lossy ones down to the
        last rounding — every single bit accounted for.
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
      {{ formatNames.join(' · ') }} — each with its own independent
      decoder, verified byte-exact against a reference implementation.
    </footer>
  </main>
</template>
