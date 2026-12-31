<script setup lang="ts">
/** AVIF grid Image tab: the composed YUV canvas, per-tile progressive
 *  reveal, raw plane views, and a switch into the selected tile's own
 *  AV1 pipeline (the same Av1ImagePanel the video scopes use). */
import { computed, ref, watch } from 'vue'

import AutoFollowChip from '@/components/AutoFollowChip.vue'
import PixelCanvas from '@/components/PixelCanvas.vue'
import Av1ImagePanel from '@/components/panels/Av1ImagePanel.vue'
import { applyAlphaPlane, av1PlanesToRgba } from '@/lib/av1/display'
import { av1ModelForStep, type Av1VideoSampleModel } from '@/lib/av1/model'
import { avifRowRevealRecords, type AvifRowReveal } from '@/lib/avif/avif-model'
import {
  applyAvifTransforms,
  avifTransformLabel,
  avifTransformedSize,
  inverseAvifTransformPoint,
  type AvifTransformOp,
} from '@/lib/avif/avif-transform'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const composed = computed(() => fileStore.activeAvifComposed)
const sample = computed(() => fileStore.activeAvifItemModel)
const mode = ref<'composite' | 'tile'>('composite')
watch(composed, () => {
  mode.value = 'composite'
})
watch(
  () => [fileStore.avifItemOk, fileStore.avifRevealEndPending] as const,
  ([ok, pending]) => {
    if (!ok || !pending) return
    const last = fileStore.timelineSteps.length - 1
    if (last >= 0) timeline.goTo(last)
    fileStore.clearAvifRevealEnd()
  },
  { immediate: true },
)

type View = 'final' | 'y' | 'cb' | 'cr'
const view = ref<View>('final')
const VIEW_LABELS: Record<View, string> = {
  final: 'final',
  y: 'Y',
  cb: 'Cb',
  cr: 'Cr',
}
const availableViews = computed<View[]>(() =>
  composed.value?.color.monoChrome ? ['final', 'y'] : ['final', 'y', 'cb', 'cr'],
)
watch(composed, () => {
  if (composed.value?.color.monoChrome && (view.value === 'cb' || view.value === 'cr')) {
    view.value = 'final'
  }
})

const members = computed(() => sample.value?.members ?? [])
/** A single-item AVIF has no members array; its one model is the tile. */
const tileMembers = computed<Av1VideoSampleModel[]>(() => {
  const s = sample.value
  if (!s) return []
  return s.members && s.members.length > 0 ? s.members : [s]
})
const autoMember = computed(() => {
  const s = sample.value
  if (!s) return null
  return av1ModelForStep(s, timeline.current)
})
const autoIndex = computed(() => {
  const list = tileMembers.value
  const auto = autoMember.value
  const index = list.indexOf(auto as Av1VideoSampleModel)
  return index >= 0 ? index : 0
})
const selectedIndex = computed(() => fileStore.av1MemberPin ?? autoIndex.value)

const transformOps = computed<AvifTransformOp[]>(() => {
  const item = fileStore.activeAvifItem
  if (!item) return []
  const ops: AvifTransformOp[] = []
  for (const property of item.properties) {
    if (property.data.type === 'irot') ops.push({ type: 'irot', angle: property.data.angle })
    else if (property.data.type === 'imir') ops.push({ type: 'imir', axis: property.data.axis })
  }
  return ops
})
const transformedSize = computed(() => {
  const c = composed.value
  if (!c) return { width: 0, height: 0 }
  return avifTransformedSize(c.width, c.height, transformOps.value)
})

function pinTile(index: number): void {
  fileStore.av1MemberPin = index
}
function followTiles(): void {
  fileStore.av1MemberPin = null
}
function showTileDecode(): void {
  if (fileStore.av1MemberPin === null) fileStore.av1MemberPin = selectedIndex.value
  mode.value = 'tile'
}

/** One completion step per output row of each tile, in decode order. */
const rowRecords = computed(() => {
  const s = sample.value
  const c = composed.value
  if (!s || !c) return []
  return avifRowRevealRecords(s, c)
})
function planeRgba(
  plane: Uint8Array,
  width: number,
  height: number,
  ssX: number,
  ssY: number,
): Uint8Array {
  const out = new Uint8Array(width * height * 4)
  const stride = (width + (1 << ssX) - 1) >> ssX
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const value = plane[(y >> ssY) * stride + (x >> ssX)] ?? 0
      const o = (y * width + x) * 4
      out[o] = value
      out[o + 1] = value
      out[o + 2] = value
      out[o + 3] = 255
    }
  }
  return out
}

const fullPixels = computed<Uint8Array>(() => {
  const c = composed.value
  if (!c) return new Uint8Array(0)
  if (view.value === 'final') {
    const base = av1PlanesToRgba(c.y, c.u, c.v, c.width, c.height, c.color)
    if (!c.alpha) return base
    return applyAlphaPlane(base, c.alpha, c.alphaPremultiplied === true)
  }
  if (view.value === 'y') return planeRgba(c.y, c.width, c.height, 0, 0)
  return planeRgba(
    view.value === 'cb' ? c.u : c.v,
    c.width,
    c.height,
    c.color.subsamplingX,
    c.color.subsamplingY,
  )
})

/** The composite is only honest up to the timeline cursor: undecoded
 *  tile rows stay transparent so PixelCanvas shows the checkerboard. */
const pixels = computed<Uint8Array>(() => {
  const c = composed.value
  const full = fullPixels.value
  if (!c || full.length === 0) return full
  const current = timeline.current
  const out = full.slice()
  for (let i = 0; i < c.tiles.length; i++) {
    const tile = c.tiles[i]!
    const member = tileMembers.value[i]
    if (!member) continue
    for (const record of rowsByTile.value[i] ?? []) {
      if (record.step <= current) continue
      const y = record.y
      if (y < tile.y || y >= tile.y + tile.height) continue
      const start = (y * c.width + tile.x) * 4
      const end = (y * c.width + Math.min(c.width, tile.x + tile.width)) * 4
      for (let o = start + 3; o < end; o += 4) out[o] = 0
    }
  }
  if (transformOps.value.length === 0) return out
  return applyAvifTransforms(out, c.width, c.height, transformOps.value).pixels
})

const info = computed(() => ({
  width: transformedSize.value.width,
  height: transformedSize.value.height,
  bitDepth: 8,
  colorType: 6 as const,
  interlaced: false,
}))
/** With a transform, rows no longer reveal in coded order: the alpha
 *  mask in `pixels` is the truth, so copy every display row and let the
 *  mask show the checker. Without a transform the row records are exact
 *  and stay incremental. */
const rowsByTile = computed<AvifRowReveal[][]>(() => {
  const c = composed.value
  if (!c) return []
  const out: AvifRowReveal[][] = c.tiles.map(() => [])
  for (const record of rowRecords.value) out[record.tile]?.push(record)
  return out
})
const revealScanlines = computed(() =>
  rowRecords.value.map((record) => ({
    rowIndex: record.y,
    pass: 0,
    filterType: 0,
    filteredStart: 0,
    filteredEnd: 0,
    stepIndex: record.step,
  })),
)
const scanlines = computed(() => {
  if (transformOps.value.length === 0) return revealScanlines.value
  const { height } = transformedSize.value
  return Array.from({ length: height }, (_, y) => ({
    rowIndex: y,
    pass: 0,
    filterType: 0,
    filteredStart: 0,
    filteredEnd: 0,
    stepIndex: 0,
  }))
})
const revealCompleted = computed(() => {
  const current = timeline.current
  let count = 0
  for (const record of rowRecords.value) {
    if (record.step > current) break
    count++
  }
  return count
})
const completedCount = computed(() =>
  transformOps.value.length === 0 ? revealCompleted.value : transformedSize.value.height,
)

const caption = computed(() => {
  const c = composed.value
  if (!c) return ''
  if (mode.value === 'tile') {
    return `tile ${selectedIndex.value + 1} · item ${c.tiles[selectedIndex.value]?.itemId ?? '?'} — the AV1 pipeline views of this one coded tile`
  }
  const chromaNote = c.color.subsamplingX === 0 && c.color.subsamplingY === 0
    ? 'full resolution'
    : 'real half resolution'
  const base =
    view.value === 'final'
      ? 'the composed grid image'
      : view.value === 'y'
        ? 'the composed luma plane'
        : `the composed ${view.value === 'cb' ? 'Cb' : 'Cr'} plane at ${chromaNote}`
  const transform = transformOps.value.length ? ` · ${avifTransformLabel(transformOps.value)}` : ''
  return `${base} · ${c.grid.columns}×${c.grid.rows} tiles · ${c.width}×${c.height}${transform} · decoded tiles appear in timeline order`
})

const hovered = ref<{ x: number; y: number } | null>(null)
function onHover(pixel: { x: number; y: number } | null): void {
  hovered.value = pixel
}
function tileAt(x: number, y: number): number {
  const c = composed.value
  if (!c) return -1
  return c.tiles.findIndex(
    (tile) => x >= tile.x && x < tile.x + tile.width && y >= tile.y && y < tile.y + tile.height,
  )
}
function onPixelClick(pixel: { x: number; y: number }): void {
  const c = composed.value
  const s = sample.value
  if (!c || !s) return
  const coded = inverseAvifTransformPoint(
    pixel.x,
    pixel.y,
    transformedSize.value.width,
    transformedSize.value.height,
    transformOps.value,
  )
  if (coded.x < 0 || coded.y < 0 || coded.x >= c.width || coded.y >= c.height) return
  const index = tileAt(coded.x, coded.y)
  if (index < 0) return
  const tile = c.tiles[index]!
  const member = tileMembers.value[index]
  if (!member) return
  const localX = coded.x - tile.x
  const localY = coded.y - tile.y
  const block = member.blocks.find(
    (b) =>
      b.stepIndex <= timeline.current &&
      localX >= b.x && localX < b.x + b.width &&
      localY >= b.y && localY < b.y + b.height,
  )
  timeline.pause()
  timeline.goTo(block?.stepIndex ?? member.stepStart)
}
const hoverText = computed(() => {
  const c = composed.value
  const h = hovered.value
  if (!c || !h) return 'hover a pixel for its raw samples and tile'
  const coded = inverseAvifTransformPoint(
    h.x,
    h.y,
    transformedSize.value.width,
    transformedSize.value.height,
    transformOps.value,
  )
  if (coded.x < 0 || coded.y < 0 || coded.x >= c.width || coded.y >= c.height) {
    return 'hover a pixel for its raw samples and tile'
  }
  const index = tileAt(coded.x, coded.y)
  const tile = index >= 0 ? c.tiles[index] : null
  const mono = c.color.monoChrome
  const ssX = mono ? 0 : c.color.subsamplingX
  const ssY = mono ? 0 : c.color.subsamplingY
  const cw = (c.width + (1 << ssX) - 1) >> ssX
  const y = c.y[coded.y * c.width + coded.x]!
  const u = mono ? 0 : c.u[(coded.y >> ssY) * cw + (coded.x >> ssX)]!
  const v = mono ? 0 : c.v[(coded.y >> ssY) * cw + (coded.x >> ssX)]!
  const alpha = c.alpha?.[coded.y * c.width + coded.x]
  const samples = mono
    ? `Y ${y}`
    : `Y ${y} · Cb ${u} · Cr ${v}${alpha !== undefined ? ` · alpha ${alpha}` : ''}`
  return `(${coded.x}, ${coded.y}) · ${samples}${tile ? ` · tile ${index + 1} · item ${tile.itemId}` : ''}`
})
</script>

<template>
  <div v-if="composed" class="flex h-full min-h-0 flex-col" data-testid="avif-image-panel">
    <div class="flex flex-wrap items-center gap-2 border-b border-slate-800 px-3 py-2">
      <template v-if="members.length > 1">
        <span class="mr-1 text-[10px] uppercase tracking-wider text-slate-600">tile</span>
        <AutoFollowChip
          :active="fileStore.av1MemberPin === null"
          active-class="rounded-full border border-transparent bg-sky-600 px-2 py-0.5 text-[11px] text-white"
          idle-class="rounded-full border border-transparent bg-slate-800 px-2 py-0.5 text-[11px] text-slate-400 hover:bg-slate-700"
          title="Follow the tile under the timeline cursor"
          data-testid="avif-tile-auto"
          @select="followTiles"
        />
        <button
          v-for="(tile, i) in composed.tiles"
          :key="tile.itemId"
          type="button"
          class="rounded-full border px-2 py-0.5 text-[11px] transition-colors"
          :class="
            fileStore.av1MemberPin === i
              ? 'border-sky-500 bg-sky-600 text-white'
              : fileStore.av1MemberPin === null && autoIndex === i
                ? 'border-sky-400 text-sky-200'
                : 'border-slate-700 text-slate-400 hover:bg-slate-800'
          "
          :data-testid="`avif-tile-chip-${i}`"
          :title="`Tile ${i + 1} · item ${tile.itemId}; pin its AV1 decode`"
          @click="pinTile(i)"
        >
          {{ i + 1 }} · tile
        </button>
      </template>
      <div class="ml-auto flex items-center gap-1" data-testid="avif-view-switcher">
        <button
          type="button"
          class="rounded border px-2 py-0.5 text-[11px]"
          :class="mode === 'composite' ? 'border-sky-500 bg-sky-600 text-white' : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
          data-testid="avif-mode-composite"
          title="The composed grid image: every tile cropped and placed on one canvas"
          @click="mode = 'composite'"
        >
          grid image
        </button>
        <button
          type="button"
          class="rounded border px-2 py-0.5 text-[11px]"
          :class="mode === 'tile' ? 'border-sky-500 bg-sky-600 text-white' : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
          data-testid="avif-mode-tile"
          title="Open the selected tile's full AV1 pipeline views"
          @click="showTileDecode"
        >
          tile decode
        </button>
        <template v-if="mode === 'composite'">
          <button
            v-for="v in availableViews"
            :key="v"
            type="button"
            class="rounded border px-2 py-0.5 text-[11px]"
            :class="view === v ? 'border-sky-500 bg-sky-600 text-white' : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
            :data-testid="`avif-view-${v}`"
            @click="view = v"
          >
            {{ VIEW_LABELS[v] }}
          </button>
        </template>
      </div>
    </div>

    <div class="min-h-0 flex-1">
      <Av1ImagePanel v-if="mode === 'tile'" />
      <PixelCanvas
        v-else
        :pixels="pixels"
        :info="info"
        :scanlines="scanlines"
        :completed-count="completedCount"
        :byte-range="null"
        :show-current-row="false"
        hint="drag to pan · wheel to zoom · click a decoded pixel to jump to its tile"
        data-testid="avif-image-canvas"
        @hover="onHover"
        @pixel-click="onPixelClick"
      />
    </div>

    <p class="shrink-0 px-3 py-1 text-[11px] text-slate-500" data-testid="avif-caption">
      {{ caption }}
    </p>
    <div
      class="mx-3 mb-3 shrink-0 rounded-xl border border-slate-800 bg-slate-900/40 px-3 py-2 font-mono text-[11px] text-slate-300"
      data-testid="avif-hover"
    >
      {{ hoverText }}
    </div>
  </div>
</template>
