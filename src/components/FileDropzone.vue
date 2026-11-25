<script setup lang="ts">
import { computed, ref } from 'vue'

import { registry } from '@/formats/registry'

const emit = defineEmits<{ file: [file: File] }>()

/** Every supported extension, straight from the format registry. */
const extensions = computed(() => {
  const seen = new Set<string>()
  const out: string[] = []
  for (const plugin of registry) {
    for (const ext of plugin.extensions) {
      if (!seen.has(ext)) {
        seen.add(ext)
        out.push(`.${ext}`)
      }
    }
  }
  return out
})

/** The file-picker accept list (also used by the OS dialog). */
const accept = computed(() => extensions.value.join(','))

function onChange(event: Event): void {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  if (file) emit('file', file)
  input.value = ''
}

/** Drag state: :hover doesn't fire while a file is being dragged
 * (Firefox never fires it mid-drag), so dragenter/dragleave are
 * tracked explicitly — with a counter, since dragleave fires when
 * crossing child element boundaries. */
const dragDepth = ref(0)
const dragActive = computed(() => dragDepth.value > 0)

function onDragEnter(): void {
  dragDepth.value++
}

function onDragLeave(): void {
  dragDepth.value = Math.max(0, dragDepth.value - 1)
}

function onDrop(event: DragEvent): void {
  dragDepth.value = 0
  const file = event.dataTransfer?.files?.[0]
  if (file) emit('file', file)
}
</script>

<template>
  <div
    data-testid="dropzone"
    class="group flex flex-col items-center justify-center gap-4 rounded-xl border-2 border-dashed px-8 py-12 transition-colors"
    :class="
      dragActive
        ? 'border-sky-500 bg-slate-900'
        : 'border-slate-700 bg-slate-900/50 hover:border-sky-500 hover:bg-slate-900'
    "
    @dragover.prevent
    @dragenter.prevent="onDragEnter"
    @dragleave="onDragLeave"
    @drop.prevent="onDrop"
  >
    <!-- A zipper opening upward: the app's namesake. -->
    <svg
      :class="dragActive ? 'text-sky-400' : 'text-slate-600 group-hover:text-sky-400'"
      class="h-12 w-12 transition-colors"
      viewBox="0 0 48 48"
      fill="none"
      stroke="currentColor"
      stroke-width="2.5"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <circle cx="24" cy="40" r="4" />
      <path d="M24 36 V22" />
      <path d="M24 22 L11 6" stroke-dasharray="4.5 4.5" />
      <path d="M24 22 L37 6" stroke-dasharray="4.5 4.5" />
    </svg>
    <div class="text-center">
      <p class="text-lg text-slate-300">Drop a <span class="font-bold text-sky-400">compressed file</span> here</p>
      <p class="mt-2 flex max-w-xl flex-wrap justify-center gap-x-1.5 gap-y-1 font-mono text-xs text-slate-500">
        <span
          v-for="ext in extensions"
          :key="ext"
          class="rounded border border-slate-700/60 bg-slate-900/80 px-1.5 py-0.5"
        >
          {{ ext }}
        </span>
      </p>
      <p class="mt-3 text-sm text-slate-500">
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
        :accept="accept"
        class="sr-only"
        @change="onChange"
      />
    </label>
  </div>
</template>
