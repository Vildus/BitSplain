<script setup lang="ts">
import { computed } from 'vue'

import type { XzChunkModel } from '@/lib/xz/xz-model'

const props = defineProps<{ chunk: XzChunkModel }>()

const resetNames = ['nothing', 'state', 'state + properties', 'state + properties + dictionary']

const compressionRatio = computed(() => {
  if (props.chunk.kind !== 'lzma' || props.chunk.compressedSize === 0) return null
  return (props.chunk.compressedSize / props.chunk.stats.outputBytes).toFixed(2)
})
</script>

<template>
  <section data-testid="lzma-chunk-detail" class="space-y-3">
    <header>
      <h3 class="text-sm font-bold text-slate-200">
        Chunk #{{ chunk.index }}
        <span class="ml-2 text-[11px] font-normal text-slate-500">
          {{ chunk.kind === 'uncompressed' ? 'uncompressed data' : 'LZMA-compressed data' }}
        </span>
      </h3>
    </header>

    <dl class="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-0.5 text-xs">
      <dt class="text-slate-500">control byte</dt>
      <dd class="font-mono text-slate-300">0x{{ chunk.control.toString(16).padStart(2, '0') }}</dd>
      <template v-if="chunk.kind === 'lzma'">
        <dt class="text-slate-500">reset level</dt>
        <dd class="text-slate-300">{{ chunk.resetLevel }} ({{ resetNames[chunk.resetLevel] }})</dd>
        <dt class="text-slate-500">uncompressed size</dt>
        <dd class="text-slate-300">{{ chunk.uncompressedSize.toLocaleString() }} B</dd>
        <dt class="text-slate-500">compressed size</dt>
        <dd class="text-slate-300">{{ chunk.compressedSize.toLocaleString() }} B</dd>
        <dt v-if="compressionRatio" class="text-slate-500">ratio</dt>
        <dd v-if="compressionRatio" class="text-slate-300">{{ compressionRatio }}×</dd>
      </template>
      <template v-else>
        <dt class="text-slate-500">uncompressed size</dt>
        <dd class="text-slate-300">{{ chunk.uncompressedSize.toLocaleString() }} B</dd>
      </template>
      <dt class="text-slate-500">output range</dt>
      <dd class="text-slate-300">{{ chunk.outputStart.toLocaleString() }}–{{ chunk.outputEnd.toLocaleString() }}</dd>
      <dt class="text-slate-500">file bytes</dt>
      <dd class="text-slate-300">
        {{ Math.floor(chunk.bitStart / 8).toLocaleString() }}–{{ Math.floor(chunk.bitEnd / 8).toLocaleString() }}
      </dd>
      <dt class="text-slate-500">steps</dt>
      <dd class="text-slate-300">{{ chunk.stepStart.toLocaleString() }}–{{ chunk.stepEnd.toLocaleString() }}</dd>
    </dl>

    <div class="rounded-lg border border-slate-800 bg-slate-900/60 p-3">
      <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">statistics</p>
      <p class="font-mono text-xs text-slate-300">
        {{ chunk.stats.literals.toLocaleString() }} literals ·
        {{ chunk.stats.matches.toLocaleString() }} matches ·
        {{ chunk.stats.matchBytes.toLocaleString() }} match bytes ·
        {{ chunk.stats.outputBytes.toLocaleString() }} output bytes
      </p>
    </div>

    <p class="text-[11px] leading-relaxed text-slate-500">
      LZMA2 chunks each carry their own range coder (re-initialized from the first 5 compressed
      bytes) while the dictionary, state machine and probabilities persist across chunks until a
      reset. Scrub the timeline and watch the Model tab's probability cells adapt.
    </p>
  </section>
</template>
