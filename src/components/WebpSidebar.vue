<script setup lang="ts">
/**
 * The WebP sidebar: RIFF chunks, the transform chain, the color cache /
 * meta-prefix configuration, the palette, and the prefix code groups.
 */
import { computed } from 'vue'

import type { WebpTransformModel } from '@/lib/webp/webp-model'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const viewStore = useViewStore()

const model = computed(() => {
  const m = fileStore.model
  return m?.kind === 'webp' ? m : null
})

const transformLabel = (t: WebpTransformModel): string => {
  switch (t.type) {
    case 'predictor':
      return `predictor · ${1 << (t.sizeBits ?? 2)}×${1 << (t.sizeBits ?? 2)} blocks`
    case 'cross-color':
      return `cross-color · ${1 << (t.sizeBits ?? 2)}×${1 << (t.sizeBits ?? 2)} blocks`
    case 'subtract-green':
      return 'subtract-green'
    case 'color-indexing':
      return `color-indexing · ${t.colorTableSize} colors${t.widthBits ? ` · bundled ${1 << t.widthBits}/byte` : ''}`
  }
}

const SUB_IMAGE_LABELS: Record<string, string> = {
  predictor: 'predictor map codes',
  color: 'color map codes',
  entropy: 'entropy image codes',
  palette: 'palette codes',
}

const palette = computed(() => {
  const t = model.value?.transforms.find((tr) => tr.type === 'color-indexing')
  return t?.palette ?? null
})

function argbCss(px: number): string {
  return `rgb(${(px >>> 16) & 0xff}, ${(px >>> 8) & 0xff}, ${px & 0xff})`
}

const pixelStats = computed(() => {
  const steps = model.value?.steps ?? []
  let literals = 0
  let copies = 0
  let cacheHits = 0
  for (const s of steps) {
    if (s.type === 'webp:pixel:literal') literals++
    else if (s.type === 'webp:pixel:copy') copies++
    else if (s.type === 'webp:pixel:cache') cacheHits++
  }
  return { literals, copies, cacheHits }
})
</script>

<template>
  <div v-if="model" class="flex flex-col gap-4 p-3 text-xs" data-testid="webp-sidebar">
    <section>
      <h3 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">image</h3>
      <p class="text-slate-300">
        {{ model.width }}×{{ model.height }}
        <span class="text-slate-500">· {{ model.width * model.height }} pixels</span>
      </p>
      <p class="text-slate-500">
        alpha {{ model.alphaIsUsed ? 'used' : 'unused' }} ·
        {{ model.groups.length }} prefix code group{{ model.groups.length === 1 ? '' : 's' }}
      </p>
      <p v-if="model.colorCacheBits" class="text-slate-500">
        color cache {{ 1 << model.colorCacheBits }} entries
      </p>
      <p v-if="model.metaPrefix.present" class="text-slate-500">
        entropy image {{ model.metaPrefix.mapWidth }}×{{ model.metaPrefix.mapHeight }} ({{ 1 << model.metaPrefix.prefixBits }}-pixel blocks)
      </p>
    </section>

    <section v-if="model.transforms.length">
      <h3 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
        transforms (applied inversely, last first)
      </h3>
      <ul class="space-y-1">
        <li v-for="t in [...model.transforms].reverse()" :key="t.index">
          <button
            type="button"
            class="w-full rounded border px-2 py-1 text-left transition-colors hover:border-sky-700 hover:bg-sky-950/40"
            :class="timeline.current >= t.stepIndex ? 'border-sky-800 bg-sky-950/30' : 'border-slate-800'"
            :title="`transform #${t.index} — click to jump to its read`"
            @click="timeline.pause(); timeline.goTo(t.stepIndex)"
          >
            {{ transformLabel(t) }}
          </button>
        </li>
      </ul>
    </section>

    <section v-if="palette">
      <h3 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
        palette ({{ palette.length }})
      </h3>
      <div class="flex flex-wrap gap-px">
        <span
          v-for="(px, i) in palette"
          :key="i"
          class="size-3 rounded-[1px] border border-black/30"
          :style="{ backgroundColor: argbCss(px) }"
          :title="`index ${i}: #${px.toString(16).padStart(8, '0')}`"
        />
      </div>
    </section>

    <section>
      <h3 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">chunks</h3>
      <ul class="space-y-0.5 font-mono text-[11px]">
        <li v-for="(c, i) in model.chunks" :key="i">
          <button
            type="button"
            class="w-full rounded px-1 py-0.5 text-left transition-colors hover:bg-slate-800"
            :data-testid="`webp-chunk-${i}`"
            :title="`payload at byte ${c.byteStart}`"
            @click="timeline.pause(); timeline.goTo(c.stepIndex)"
          >
            <span :class="c.fourCC === 'VP8L' ? 'text-sky-300' : 'text-slate-400'">{{ c.fourCC }}</span>
            <span class="text-slate-600"> {{ c.size }} B</span>
          </button>
        </li>
      </ul>
    </section>

    <section v-if="model.groups.length">
      <h3 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">prefix code groups</h3>
      <ul class="space-y-0.5">
        <li v-for="g in model.groups.filter((g) => g.image === 'main')" :key="`g-${g.index}`">
          <button
            type="button"
            class="w-full rounded border px-2 py-1 text-left font-mono text-[11px] transition-colors hover:border-sky-700 hover:bg-sky-950/40"
            :class="viewStore.selectedBlockKey === `0:${g.index}` ? 'border-sky-600 bg-sky-950/40' : 'border-slate-800'"
            :data-testid="`block-0-${g.index}`"
            @click="viewStore.selectBlock(0, g.index); viewStore.setTab('blocks')"
          >
            group {{ g.index }}
          </button>
        </li>
      </ul>
    </section>

    <section v-if="model.groups.some((g) => g.image !== 'main')">
      <h3 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
        sub-image codes
      </h3>
      <ul class="space-y-0.5">
        <li v-for="g in model.groups.filter((g) => g.image !== 'main')" :key="`s-${g.image}`">
          <button
            type="button"
            class="w-full rounded border px-2 py-1 text-left font-mono text-[11px] transition-colors hover:border-sky-700 hover:bg-sky-950/40"
            :class="viewStore.selectedBlockKey === `${g.memberIndex}:${g.index}` ? 'border-sky-600 bg-sky-950/40' : 'border-slate-800'"
            :data-testid="`sub-block-${g.image}`"
            :title="`the five codes the ${g.image} image decodes through — read before the main image's`"
            @click="viewStore.selectBlock(g.memberIndex, g.index); viewStore.setTab('blocks')"
          >
            {{ SUB_IMAGE_LABELS[g.image] ?? g.image }}
          </button>
        </li>
      </ul>
    </section>

    <section>
      <h3 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">pixel decode</h3>
      <p class="text-slate-500">
        {{ pixelStats.literals.toLocaleString() }} literals ·
        {{ pixelStats.copies.toLocaleString() }} copies ·
        {{ pixelStats.cacheHits.toLocaleString() }} cache hits
      </p>
    </section>
  </div>
</template>
