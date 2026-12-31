<script setup lang="ts">
/** AV1 Macroblocks tab: the 4×4-MI map painted by partition/mode/
 *  skip/transform/reference, with the leaf blocks' boundaries as
 *  vector strokes. Auto follows the timeline (and previews the hover);
 *  clicking a block pins it, and auto is the only way back. */
import { computed, ref, watch } from 'vue'

import AutoFollowChip from '@/components/AutoFollowChip.vue'
import Av1MemberChips from '@/components/panels/Av1MemberChips.vue'
import ZoomableCanvas from '@/components/ZoomableCanvas.vue'
import type { Av1BlockInfo } from '@/lib/av1/frame-decoder'
import { resolveAv1PanelFrame } from '@/lib/av1/model'
import {
  AV1_BLOCK_SIZE_NAMES,
  AV1_BLOCK_SIZE_ORDER,
  AV1_INTER_MODE_NAMES,
  AV1_INTRA_MODE_NAMES,
  AV1_REF_FRAME_NAMES,
  AV1_TX_SIZE_NAMES,
  AV1_TX_SIZE_ORDER,
  AV1_TX_TYPE_NAMES,
  AV1_UV_MODE_NAMES,
  av1BlockColor,
  av1Css,
  av1Legend,
  type Av1ColorMode,
} from '@/lib/av1/ui-constants'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const sample = computed(() => fileStore.av1PanelModel)
const resolved = computed(() => {
  const s = sample.value
  return s ? resolveAv1PanelFrame(s, timeline.current, fileStore.av1MemberPin) : null
})
const model = computed(() => resolved.value?.model ?? null)
const cursor = computed(() => resolved.value?.cursor ?? timeline.current)

type View = Av1ColorMode
const view = ref<View>('partition')
const allViews: { id: View; label: string }[] = [
  { id: 'partition', label: 'block sizes' },
  { id: 'ymode', label: 'luma modes' },
  { id: 'uvmode', label: 'chroma modes' },
  { id: 'skip', label: 'skip bit' },
  { id: 'tx', label: 'transform sizes' },
  { id: 'txtype', label: 'transform types' },
  { id: 'ref', label: 'references' },
  { id: 'motion', label: 'motion modes' },
  { id: 'compound', label: 'compound / inter-intra' },
  { id: 'segment', label: 'segments' },
]
const views = computed(() =>
  model.value?.color.monoChrome ? allViews.filter((v) => v.id !== 'uvmode') : allViews,
)
const legendEntries = computed(() => av1Legend(view.value))
const sizeList = computed(() =>
  AV1_BLOCK_SIZE_ORDER.map((i) => AV1_BLOCK_SIZE_NAMES[i]).join(' · '),
)
const txSizeList = computed(() =>
  AV1_TX_SIZE_ORDER.map((i) => AV1_TX_SIZE_NAMES[i]).join('/'),
)

const currentBlock = computed<Av1BlockInfo | null>(() => {
  const m = model.value
  if (!m) return null
  let lo = 0
  let hi = m.blocks.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (m.blocks[mid]!.stepIndex <= cursor.value) lo = mid + 1
    else hi = mid
  }
  return lo > 0 ? m.blocks[lo - 1]! : null
})
const pinned = ref<Av1BlockInfo | null>(null)
const hoverPos = ref<{ x: number; y: number } | null>(null)
watch(model, () => {
  pinned.value = null
  hoverPos.value = null
})
const blockGrid = computed(() => {
  const m = model.value
  if (!m) return null
  const cols = Math.max(1, Math.ceil(m.width / 4))
  const rows = Math.max(1, Math.ceil(m.height / 4))
  const cells = new Int32Array(cols * rows).fill(-1)
  for (let i = 0; i < m.blocks.length; i++) {
    const b = m.blocks[i]!
    for (let my = b.miRow; my < Math.min(rows, b.miRow + b.heightMi); my++) {
      for (let mx = b.miCol; mx < Math.min(cols, b.miCol + b.widthMi); mx++) {
        cells[my * cols + mx] = i
      }
    }
  }
  return { cells, cols, rows }
})
const hoveredBlock = computed<Av1BlockInfo | null>(() => {
  const m = model.value
  const h = hoverPos.value
  const grid = blockGrid.value
  if (!m || !h || !grid) return null
  const col = Math.floor(h.x / 4)
  const row = Math.floor(h.y / 4)
  if (row < 0 || row >= grid.rows || col < 0 || col >= grid.cols) return null
  const index = grid.cells[row * grid.cols + col]!
  const block = index >= 0 ? m.blocks[index]! : null
  return block && block.stepIndex <= cursor.value ? block : null
})
const selected = computed<Av1BlockInfo | null>(
  () => pinned.value ?? hoveredBlock.value ?? currentBlock.value,
)

const mapW = computed(() => model.value?.width ?? 0)
const mapH = computed(() => model.value?.height ?? 0)
const zoomable = ref<InstanceType<typeof ZoomableCanvas> | null>(null)
watch([cursor, view, model], () => zoomable.value?.repaint())
watch(selected, () => zoomable.value?.repaint())

function paintContent(ctx: CanvasRenderingContext2D, vp: { zoom: number }): void {
  const m = model.value
  if (!m) return
  const cur = cursor.value
  const zoom = vp.zoom || 1
  ctx.fillStyle = '#0f172a'
  ctx.fillRect(0, 0, mapW.value, mapH.value)
  for (const block of m.blocks) {
    if (block.stepIndex > cur) continue
    ctx.fillStyle = av1Css(av1BlockColor(block, view.value))
    ctx.fillRect(block.x, block.y, block.width, block.height)
  }
  ctx.strokeStyle = 'rgba(15, 23, 42, 0.55)'
  ctx.lineWidth = 0.5 / zoom
  ctx.beginPath()
  for (const block of m.blocks) {
    if (block.stepIndex > cur) continue
    ctx.rect(block.x, block.y, block.width, block.height)
  }
  ctx.stroke()
  const sel = selected.value
  if (sel) {
    ctx.strokeStyle = pinned.value ? '#fbbf24' : '#f8fafc'
    ctx.lineWidth = (pinned.value ? 2 : 1.25) / zoom
    ctx.strokeRect(
      sel.x + 0.5 / zoom,
      sel.y + 0.5 / zoom,
      sel.width - 1 / zoom,
      sel.height - 1 / zoom,
    )
  }
}
function paintMinimap(ctx: CanvasRenderingContext2D): void {
  const m = model.value
  if (!m) return
  for (const block of m.blocks) {
    ctx.fillStyle = av1Css(av1BlockColor(block, view.value))
    ctx.fillRect(block.x, block.y, block.width, block.height)
  }
}
function onImageClick({ x, y }: { x: number; y: number }): void {
  const m = model.value
  const grid = blockGrid.value
  if (!m || !grid) return
  const col = Math.floor(x / 4)
  const row = Math.floor(y / 4)
  if (row < 0 || row >= grid.rows || col < 0 || col >= grid.cols) return
  const index = grid.cells[row * grid.cols + col]!
  const block = index >= 0 ? m.blocks[index]! : null
  if (!block || block.stepIndex > cursor.value) return
  pinned.value = block
  timeline.pause()
  timeline.goTo(block.stepIndex)
}

const readout = computed(() => {
  const block = selected.value
  if (!block) return 'no blocks decoded yet'
  const mode = block.useIntrabc
    ? `intra block copy from the current frame, DV (${block.mv.row},${block.mv.col})`
    : block.paletteY || block.paletteUv
      ? `palette${block.paletteY ? ` Y ${block.paletteY}` : ''}${block.paletteUv ? ` UV ${block.paletteUv}` : ''} colors`
      : block.isInter
        ? `${AV1_INTER_MODE_NAMES[block.mode] ?? `inter ${block.mode}`} from ${AV1_REF_FRAME_NAMES[block.refFrame] ?? block.refFrame}${block.refFrame1 > 0 ? ` + ${AV1_REF_FRAME_NAMES[block.refFrame1] ?? block.refFrame1}` : ''}, MV (${block.mv.row},${block.mv.col})${block.refFrame1 > 0 ? ` / (${block.mv1.row},${block.mv1.col})` : ''}`
        : model.value?.color.monoChrome
          ? `${AV1_INTRA_MODE_NAMES[block.mode] ?? block.mode} luma`
          : `${AV1_INTRA_MODE_NAMES[block.mode] ?? block.mode} luma, ${AV1_UV_MODE_NAMES[block.uvMode] ?? block.uvMode} chroma`
  const extra = block.interIntra
    ? ', inter-intra'
    : block.refFrame1 > 0
      ? `, ${block.compoundType === 1 ? 'distance-weighted' : block.compoundType === 2 ? 'wedge' : block.compoundType === 3 ? 'difference-weighted' : 'compound'}`
      : block.motionMode === 1
        ? ', OBMC'
        : block.motionMode === 2
          ? ', warped'
          : ''
  return `block (${block.miRow},${block.miCol}) ${AV1_BLOCK_SIZE_NAMES[block.bsize] ?? block.bsize}: ${mode}, ${AV1_TX_SIZE_NAMES[block.txSize] ?? block.txSize} ${AV1_TX_TYPE_NAMES[block.txType ?? 0] ?? ''}${extra}${block.skip ? ', no coefficients' : ''}, segment ${block.segmentId}`
})
const pinnedLabel = computed(() =>
  pinned.value ? 'pinned — click auto to follow the timeline again' : '',
)
</script>

<template>
  <div data-testid="av1-modes-panel" class="flex h-full min-h-0 flex-col gap-3 p-4">
    <template v-if="model">
      <div class="flex flex-wrap items-center gap-2">
        <h3 class="text-sm font-bold text-slate-200">
          {{ Math.ceil(model.width / 4) }}×{{ Math.ceil(model.height / 4) }} MI cells
          <span class="ml-2 text-[11px] font-normal text-slate-500">4×4 mode-info cells, one color per leaf block</span>
        </h3>
        <div class="ml-auto flex flex-wrap gap-1">
          <button
            v-for="v in views"
            :key="v.id"
            type="button"
            class="rounded-lg px-2.5 py-1 text-xs font-medium transition-colors"
            :class="view === v.id ? 'bg-sky-600 text-white' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'"
            :data-testid="`av1-modes-view-${v.id}`"
            @click="view = v.id"
          >{{ v.label }}</button>
        </div>
      </div>

      <Av1MemberChips
        :sample="sample"
        :pin="fileStore.av1MemberPin"
        :noun="fileStore.model?.kind === 'avif' ? 'tile' : 'coded frame'"
        @update:pin="fileStore.av1MemberPin = $event"
      />

      <ZoomableCanvas
        ref="zoomable"
        :image-width="mapW"
        :image-height="mapH"
        :paint="paintContent"
        :paint-minimap="paintMinimap"
        @image-click="onImageClick"
        @image-hover="hoverPos = $event"
      />

      <div class="flex items-center gap-2">
        <AutoFollowChip
          :active="pinned === null"
          active-class="rounded border border-transparent bg-sky-600 px-1.5 py-0.5 text-[10px] text-white"
          idle-class="rounded border border-transparent bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400 hover:bg-slate-700"
          title="Follow the hovered block, else the one at the timeline cursor"
          @select="pinned = null"
        />
        <span class="font-mono text-[11px] text-slate-400" data-testid="av1-modes-readout">{{ readout }}</span>
        <span v-if="pinnedLabel" class="text-[10px] text-amber-300" data-testid="av1-modes-pinned">{{ pinnedLabel }}</span>
      </div>

      <div class="flex min-h-[3.5rem] flex-wrap content-start gap-x-3 gap-y-1 text-[11px] text-slate-400" data-testid="av1-modes-legend">
        <span v-for="entry in legendEntries" :key="entry.label" class="flex items-center gap-1">
          <span class="size-3 rounded-[1px] border border-black/30" :style="{ backgroundColor: av1Css(entry.color) }" />
          {{ entry.label }}
        </span>
      </div>
      <p class="text-[10px] text-slate-600">
        {{ sizeList }} — the partition tree's leaf blocks; transforms are
        {{ txSizeList }} with {{ AV1_TX_TYPE_NAMES.join('/') }}.
      </p>
    </template>
    <p v-else class="rounded-lg border border-slate-800 bg-slate-950 p-4 text-xs text-slate-500">
      Open an AV1 video sample to inspect its partition tree.
    </p>
  </div>
</template>