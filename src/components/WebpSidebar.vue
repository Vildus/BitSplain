<script setup lang="ts">
/**
 * The WebP sidebar: RIFF chunks, the transform chain, the color cache /
 * meta-prefix configuration, the palette, and the prefix code groups.
 */
import { computed, ref } from 'vue'

import type { WebpTransformModel } from '@/lib/webp/webp-model'
import { UV_MODE_NAMES, YMODE_NAMES } from '@/lib/webp/vp8/tables'
import { mbColor, rgbCss } from '@/lib/webp/vp8/colors'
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
  alpha: 'alpha (ALPH) codes',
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

// ---- lossy (VP8) ----

const vp8 = computed(() => model.value?.vp8 ?? null)

/** Per-row aggregates for the macroblock-row list. */
const vp8Rows = computed(() => {
  const v = vp8.value
  if (!v) return []
  const rows: { mbRow: number; nzTotal: number; segmentBits: number }[] = []
  for (let mbRow = 0; mbRow < v.mbH; mbRow++) {
    let nzTotal = 0
    let segmentBits = 0
    for (let col = 0; col < v.mbW; col++) {
      const i = mbRow * v.mbW + col
      const res = v.residuals[i]
      nzTotal += res ? res.nzTotal : 0
      segmentBits |= 1 << v.mbs[i]!.segmentId
    }
    rows.push({ mbRow, nzTotal, segmentBits })
  }
  return rows
})

/** Expanded macroblock rows (a Set of row indices). */
const expandedRows = ref(new Set<number>())

function toggleRow(mbRow: number): void {
  const next = new Set(expandedRows.value)
  if (next.has(mbRow)) next.delete(mbRow)
  else next.add(mbRow)
  expandedRows.value = next
}

/** The row an MB belongs to, for the nz detail under an expanded row. */
function rowMbs(mbRow: number) {
  const v = vp8.value
  if (!v) return []
  return v.mbs.slice(mbRow * v.mbW, (mbRow + 1) * v.mbW)
}

const vp8Totals = computed(() => {
  const v = vp8.value
  if (!v) return null
  let nz = 0
  let skipped = 0
  let segments = new Set<number>()
  for (let i = 0; i < v.mbs.length; i++) {
    const mb = v.mbs[i]!
    nz += v.residuals[i]?.nzTotal ?? 0
    if (mb.skip) skipped++
    segments.add(mb.segmentId)
  }
  return { nz, skipped, segments: segments.size }
})
</script>

<template>
  <div v-if="model" class="flex flex-col gap-4 p-3 text-xs" data-testid="webp-sidebar">
    <!-- Animated files: the frame list (open on click — the model
         becomes that frame, GIF-style). -->
    <section v-if="model.animated && model.animFrames && model.frameContext">
      <h3 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
        animation
      </h3>
      <p class="mb-1 text-slate-500">
        {{ model.animFrames.length }} frame{{ model.animFrames.length === 1 ? '' : 's' }} ·
        {{ model.animFrames.reduce((n, f) => n + f.durationMs, 0) / 1000 }} s total ·
        loop {{ model.anim!.loopCount === 0 ? 'forever' : `${model.anim!.loopCount}×` }}
      </p>
      <ul class="max-h-64 space-y-0.5 overflow-y-auto">
        <li v-for="f in model.animFrames" :key="f.index">
          <button
            type="button"
            class="w-full rounded border px-2 py-1 text-left font-mono text-[11px] transition-colors hover:border-sky-700 hover:bg-sky-950/40"
            :class="f.index === model.frameContext.frameIndex ? 'border-sky-600 bg-sky-950/40' : 'border-slate-800'"
            :data-testid="`webp-anim-frame-${f.index}`"
            :title="`${f.width}×${f.height} at (${f.x},${f.y}), ${f.durationMs} ms — ${f.format}${f.hasAlpha ? ' + alpha' : ''}, ${f.noBlend ? 'no blend' : 'blend'}, ${f.disposeBackground ? 'dispose' : 'keep'}`"
            @click="fileStore.openWebpFrameAt(f.index); timeline.goTo(model.frameContext!.stepStart)"
          >
            frame {{ f.index }} · {{ f.durationMs }} ms · {{ f.format }}
          </button>
        </li>
      </ul>
    </section>

    <section>
      <h3 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">image</h3>
      <p class="text-slate-300">
        {{ model.width }}×{{ model.height }}
        <span class="text-slate-500">· {{ model.width * model.height }} pixels</span>
      </p>
      <p v-if="vp8" class="text-slate-500">
        {{ vp8.mbW * vp8.mbH }} macroblocks ({{ vp8.mbW }}×{{ vp8.mbH }}) ·
        {{ vp8Totals?.segments }} segment{{ vp8Totals?.segments === 1 ? '' : 's' }} ·
        loop filter
        {{
          vp8.header.filter.level === 0
            ? 'off'
            : `${vp8.header.filter.type === 1 ? 'simple' : 'normal'} (level ${vp8.header.filter.level})`
        }}
      </p>
      <p v-else class="text-slate-500">
        alpha {{ model.alphaIsUsed ? 'used' : 'unused' }} ·
        {{ model.groups.length }} prefix code group{{ model.groups.length === 1 ? '' : 's' }}
      </p>
      <p v-if="!vp8 && model.colorCacheBits" class="text-slate-500">
        color cache {{ 1 << model.colorCacheBits }} entries
      </p>
      <p v-if="!vp8 && model.metaPrefix.present" class="text-slate-500">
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

    <section v-if="vp8">
      <h3 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">macroblock rows</h3>
      <p class="mb-1 text-[10px] text-slate-600">
        one entry per reconstructed row — expand for its macroblocks
      </p>
      <ul class="space-y-0.5 font-mono text-[11px]">
        <li v-for="row in vp8Rows" :key="row.mbRow">
          <div class="flex items-center">
            <button
              type="button"
              class="rounded px-1 py-0.5 text-slate-500 transition-colors hover:bg-slate-800 hover:text-slate-300"
              :data-testid="`vp8-row-toggle-${row.mbRow}`"
              :title="expandedRows.has(row.mbRow) ? 'hide this row\'s macroblocks' : 'show this row\'s macroblocks'"
              @click="toggleRow(row.mbRow)"
            >
              {{ expandedRows.has(row.mbRow) ? '▾' : '▸' }}
            </button>
            <button
              type="button"
              class="flex-1 rounded px-1 py-0.5 text-left transition-colors hover:bg-slate-800"
              :data-testid="`vp8-row-${row.mbRow}`"
              :title="`row ${row.mbRow}: ${vp8.mbW} macroblocks, ${row.nzTotal} non-zero coefficients — click to jump to its reconstruction`"
              @click="timeline.pause(); timeline.goTo(vp8.mbs[row.mbRow * vp8.mbW]!.rowStepIndex)"
            >
              <span
                :class="
                  timeline.current >= vp8.mbs[row.mbRow * vp8.mbW]!.rowStepIndex
                    ? 'text-emerald-300'
                    : 'text-slate-400'
                "
              >row {{ row.mbRow }}</span>
              <span class="text-slate-600"> {{ row.nzTotal }} nz</span>
            </button>
          </div>
          <div v-if="expandedRows.has(row.mbRow)" class="flex flex-wrap gap-px py-0.5 pl-3">
            <button
              v-for="mb in rowMbs(row.mbRow)"
              :key="`${mb.mbRow}-${mb.mbCol}`"
              type="button"
              class="size-4 rounded-[1px] border border-black/30 transition-transform hover:scale-125"
              :style="{ backgroundColor: rgbCss(mbColor(mb, 'ymode')) }"
              :data-testid="`vp8-mb-${mb.mbRow}-${mb.mbCol}`"
              :title="`MB (${mb.mbRow},${mb.mbCol}): ${mb.ymode === 4 ? '4×4 B_PRED' : YMODE_NAMES[mb.ymode]} luma, ${UV_MODE_NAMES[mb.uvmode]} chroma${mb.segmentId ? `, segment ${mb.segmentId}` : ''} — click to jump to its mode read`"
              @click="timeline.pause(); timeline.goTo(mb.modeStepIndex)"
            />
          </div>
        </li>
      </ul>
      <button
        v-if="expandedRows.size"
        type="button"
        class="mt-1 rounded px-1 py-0.5 text-[10px] text-slate-500 hover:text-slate-300"
        @click="expandedRows = new Set()"
      >
        collapse expanded rows
      </button>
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

    <section v-if="model.groups.some((g) => g.image === 'main')">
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
        <li v-for="g in model.groups.filter((g) => g.image !== 'main')" :key="`s-${g.image}-${g.index}`">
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
      <h3 class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
        {{ vp8 ? 'coefficient decode' : 'pixel decode' }}
      </h3>
      <p v-if="vp8 && vp8Totals" class="text-slate-500">
        {{ vp8Totals.nz.toLocaleString() }} non-zero coefficients ·
        {{ vp8Totals.skipped.toLocaleString() }} skipped macroblocks ·
        {{ vp8.header.tokenUpdates.toLocaleString() }} token-probability updates
      </p>
      <p v-else class="text-slate-500">
        {{ pixelStats.literals.toLocaleString() }} literals ·
        {{ pixelStats.copies.toLocaleString() }} copies ·
        {{ pixelStats.cacheHits.toLocaleString() }} cache hits
      </p>
    </section>
  </div>
</template>
