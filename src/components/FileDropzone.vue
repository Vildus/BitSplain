<script setup lang="ts">
const emit = defineEmits<{ file: [file: File] }>()

function onChange(event: Event): void {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (file) emit('file', file)
  input.value = ''
}

function onDrop(event: DragEvent): void {
  const file = event.dataTransfer?.files?.[0]
  if (file) emit('file', file)
}
</script>

<template>
  <div
    data-testid="dropzone"
    class="group flex flex-col items-center justify-center gap-4 rounded-xl border-2 border-dashed border-slate-700 bg-slate-900/50 px-8 py-12 transition-colors hover:border-sky-500 hover:bg-slate-900"
    @dragover.prevent
    @drop.prevent="onDrop"
  >
    <div class="text-4xl text-slate-600 transition-colors group-hover:text-sky-400"> gzip</div>
    <div class="text-center">
      <p class="text-lg text-slate-300">Drop a <span class="font-bold text-sky-400">.gz</span>, <span class="font-bold text-sky-400">.zip</span>, <span class="font-bold text-sky-400">.zst</span> or <span class="font-bold text-sky-400">.png</span> file here</p>
      <p class="mt-1 text-sm text-slate-500">
        Everything is decoded locally in your browser — the file is never uploaded.
      </p>
    </div>
    <label
      class="cursor-pointer rounded-lg bg-sky-600 px-5 py-2 font-medium text-white transition-colors hover:bg-sky-500"
    >
      Browse files…
      <input
        data-testid="file-input"
        type="file"
        accept=".gz,.gzip,.zip,.jar,.zst,.zstd,.png,application/gzip,application/zip,application/zstd,image/png"
        class="sr-only"
        @change="onChange"
      />
    </label>
  </div>
</template>
