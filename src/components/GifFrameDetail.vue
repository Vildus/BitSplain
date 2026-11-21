<script setup lang="ts">
import { computed } from 'vue'

import type { GifFrameModel } from '@/lib/gif/gif-model'

const props = defineProps<{ frame: GifFrameModel }>()

const DISPOSAL_NAMES = [
  'none (keep the pixels)',
  'do not dispose (keep the pixels)',
  'restore to background',
  'restore to previous',
]

/** Palette swatches (resolved local ?? global). */
const colors = computed(() => {
  const p = props.frame.palette
  const out: { index: number; css: string }[] = []
  for (let i = 0; i + 2 < p.length; i += 3) {
    const r = p[i]!.toString(16).padStart(2, '0')
    const g = p[i + 1]!.toString(16).padStart(2, '0')
    const b = p[i + 2]!.toString(16).padStart(2, '0')
    out.push({ index: i / 3, css: `#${r}${g}${b}` })
  }
  return out
})

/** Average bits per pixel — the compression ratio readout. */
const bitsPerPixel = computed(() => {
  const f = props.frame
  const payloadBits = (f.byteEnd - f.byteStart) * 8
  const pixels = f.width * f.height
  return pixels > 0 ? (payloadBits / pixels).toFixed(2) : '—'
})
</script>

<template>
  <section data-testid="gif-frame-detail" class="space-y-3">
    <header>
      <h3 class="text-sm font-bold text-slate-200">
        Frame #{{ frame.index }}
        <span class="ml-2 text-[11px] font-normal text-slate-500">
          {{ frame.width }}×{{ frame.height }} at ({{ frame.left }},{{ frame.top }})
          {{ frame.interlaced ? '· interlaced' : '' }}
        </span>
      </h3>
    </header>

    <dl class="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-0.5 text-xs">
      <dt class="text-slate-500">pixel order</dt>
      <dd class="text-slate-300">
        {{ frame.interlaced ? 'interlaced — four passes (rows 0,8,16… / 4,12… / 2,6… / 1,3,5…)' : 'sequential' }}
      </dd>
      <dt class="text-slate-500">LZW codes</dt>
      <dd class="font-mono text-slate-300">
        {{ frame.codeCount.toLocaleString() }} (min code size {{ frame.minCodeSize }} bits,
        widths grow to 12)
      </dd>
      <dt class="text-slate-500">delay</dt>
      <dd class="text-slate-300">{{ (frame.delayCs / 100).toFixed(2) }} s</dd>
      <dt class="text-slate-500">disposal</dt>
      <dd class="text-slate-300">{{ DISPOSAL_NAMES[frame.disposal] ?? `unknown (${frame.disposal})` }}</dd>
      <dt v-if="frame.transparentIndex !== null" class="text-slate-500">transparent index</dt>
      <dd v-if="frame.transparentIndex !== null" class="text-slate-300">
        {{ frame.transparentIndex }} (skipped when drawing — except by the first frame)
      </dd>
      <dt class="text-slate-500">compression</dt>
      <dd class="font-mono text-slate-300">{{ bitsPerPixel }} bits/pixel</dd>
      <dt class="text-slate-500">file bytes</dt>
      <dd class="font-mono text-slate-300">{{ frame.byteStart.toLocaleString() }}–{{ frame.byteEnd.toLocaleString() }}</dd>
      <dt class="text-slate-500">steps</dt>
      <dd class="font-mono text-slate-300">{{ frame.stepStart.toLocaleString() }}–{{ frame.stepEnd.toLocaleString() }}</dd>
    </dl>

    <div class="rounded-lg border border-slate-800 bg-slate-900/60 p-3">
      <p class="mb-1.5 text-[10px] uppercase tracking-wider text-slate-500">
        palette ({{ colors.length }} entries)
      </p>
      <div class="flex flex-wrap gap-[1px]" data-testid="gif-frame-palette">
        <span
          v-for="color in colors"
          :key="color.index"
          class="h-4 w-4 rounded-[2px]"
          :style="{ backgroundColor: color.css }"
          :title="`index ${color.index}: ${color.css}`"
        />
      </div>
    </div>

    <p class="text-[11px] leading-relaxed text-slate-500">
      The LZW stream codes palette indices; the dictionary fills in as the codes decode — see
      the LZW tab. This frame composites onto the logical screen per its disposal method;
      the Image tab shows the result.
    </p>
  </section>
</template>
