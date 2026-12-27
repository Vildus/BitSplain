<script setup lang="ts">
/** VP9 Macroblocks tab: the 8×8 MI grid painted by partition/mode/
 *  segment/skip/transform/reference, with the partition tree's block
 *  boundaries as vector strokes. Follow/pin mirrors the shared rule:
 *  auto follows the timeline (and previews the hover), clicking a
 *  block pins it, only auto unpins. */
import { computed, ref, watch } from 'vue'

import AutoFollowChip from '@/components/AutoFollowChip.vue'
import ZoomableCanvas from '@/components/ZoomableCanvas.vue'
import {
  BLOCK_NAMES,
  INTRA_MODE_NAMES,
  INTER_MODE_NAMES,
  PARTITION_NAMES,
  REF_FRAME_NAMES,
  TX_SIZE_NAMES,
  TX_TYPE_NAMES,
} from '@/lib/vp9/constants'
import type { Vp9DecodedBlock } from '@/lib/vp9/block-walk'
import { vp9ModelForStep } from '@/lib/vp9/model'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const model = computed(() => {
  const sample = fileStore.activeVp9SampleModel
  return sample ? vp9ModelForStep(sample, timeline.current) : null
})

type View = 'partition' | 'ymode' | 'uvmode' | 'segment' | 'skip' | 'tx' | 'ref'
const view = ref<View>('partition')
const views: { id: View; label: string }[] = [
  { id: 'partition', label: 'block sizes' },
  { id: 'ymode', label: 'luma modes' },
  { id: 'uvmode', label: 'chroma modes' },
  { id: 'segment', label: 'segments' },
  { id: 'skip', label: 'skip bit' },
  { id: 'tx', label: 'transforms' },
  { id: 'ref', label: 'references' },
]
const PALETTE: readonly (readonly [number, number, number])[] = [
  [56, 189, 248], [245, 158, 11], [167, 139, 250], [52, 211, 153],
  [251, 113, 133], [250, 204, 21], [45, 212, 191], [244, 114, 182],
  [129, 140, 248], [163, 230, 53], [251, 146, 60], [148, 163, 184], [226, 232, 240],
]
const INTRA_COLOR = [100, 116, 139] as const
function colorFor(block: Vp9DecodedBlock): readonly [number, number, number] {
  switch (view.value) {
    case 'partition':
      return PALETTE[block.bsize % PALETTE.length]!
    case 'ymode':
      return block.isInter ? [56, 189, 248] : PALETTE[block.mode % PALETTE.length]!
    case 'uvmode':
      return PALETTE[(block.uvMode ?? 0) % PALETTE.length]!
    case 'segment':
      return PALETTE[block.segmentId % PALETTE.length]!
    case 'skip':
      return block.skip ? [45, 55, 72] : [5, 150, 105]
    case 'tx':
      return PALETTE[(block.txSize + block.txType * 4) % PALETTE.length]!
    case 'ref':
      return block.isInter ? PALETTE[(block.refFrame - 1) % 3]! : INTRA_COLOR
  }
}

const mapW = computed(() => model.value?.width ?? 0)
const mapH = computed(() => model.value?.height ?? 0)

const currentBlock = computed<Vp9DecodedBlock | null>(() => {
  const m = model.value
  if (!m) return null
  const cur = timeline.current
  let found: Vp9DecodedBlock | null = null
  for (const block of m.blocks) {
    if (block.modeStepIndex <= cur) found = block
    else break
  }
  return found
})

const pinned = ref<Vp9DecodedBlock | null>(null)
const hoverPos = ref<{ x: number; y: number } | null>(null)
watch(model, () => {
  pinned.value = null
  hoverPos.value = null
})
const hoveredBlock = computed<Vp9DecodedBlock | null>(() => {
  const m = model.value
  const h = hoverPos.value
  if (!m || !h) return null
  const col = Math.floor(h.x / 8)
  const row = Math.floor(h.y / 8)
  if (row < 0 || row >= m.miRows || col < 0 || col >= m.miCols) return null
  return m.miGrid[row * m.miCols + col] ?? null
})
const selected = computed<Vp9DecodedBlock | null>(
  () => pinned.value ?? hoveredBlock.value ?? currentBlock.value,
)

const zoomable = ref<InstanceType<typeof ZoomableCanvas> | null>(null)
watch([() => timeline.current, view, model], () => zoomable.value?.repaint())
watch(selected, () => zoomable.value?.repaint())

function paintContent(ctx: CanvasRenderingContext2D, vp: { zoom: number }): void {
  const m = model.value
  if (!m) return
  const cur = timeline.current
  const zoom = vp.zoom || 1
  ctx.fillStyle = '#0f172a'
  ctx.fillRect(0, 0, mapW.value, mapH.value)
  for (let row = 0; row < m.miRows; row++) {
    for (let col = 0; col < m.miCols; col++) {
      const block = m.miGrid[row * m.miCols + col]
      if (!block || block.modeStepIndex > cur) continue
      const [r, g, b] = colorFor(block)
      ctx.fillStyle = `rgb(${r},${g},${b})`
      ctx.fillRect(col * 8, row * 8, 8, 8)
    }
  }
  // Partition boundaries: one batched vector stroke (constant screen
  // width), plus the selected block's outline.
  ctx.strokeStyle = 'rgba(15, 23, 42, 0.55)'
  ctx.lineWidth = 0.5 / zoom
  ctx.beginPath()
  for (const block of m.blocks) {
    if (block.modeStepIndex > cur) continue
    ctx.rect(block.miCol * 8, block.miRow * 8, block.bw * 8, block.bh * 8)
  }
  ctx.stroke()
  const sel = selected.value
  if (sel) {
    const isPinned = pinned.value !== null
    ctx.strokeStyle = isPinned ? '#fbbf24' : '#f8fafc'
    ctx.lineWidth = (isPinned ? 2 : 1.25) / zoom
    ctx.strokeRect(
      sel.miCol * 8 + 0.5 / zoom,
      sel.miRow * 8 + 0.5 / zoom,
      sel.bw * 8 - 1 / zoom,
      sel.bh * 8 - 1 / zoom,
    )
  }
}
function paintMinimap(ctx: CanvasRenderingContext2D): void {
  const m = model.value
  if (!m) return
  for (let row = 0; row < m.miRows; row++) {
    for (let col = 0; col < m.miCols; col++) {
      const block = m.miGrid[row * m.miCols + col]
      if (!block) continue
      const [r, g, b] = colorFor(block)
      ctx.fillStyle = `rgb(${r},${g},${b})`
      ctx.fillRect(col * 8, row * 8, 8, 8)
    }
  }
}

function onImageClick({ x, y }: { x: number; y: number }): void {
  const m = model.value
  if (!m) return
  const col = Math.floor(x / 8)
  const row = Math.floor(y / 8)
  if (row < 0 || row >= m.miRows || col < 0 || col >= m.miCols) return
  const block = m.miGrid[row * m.miCols + col]
  if (!block) return
  if (pinned.value === block) {
    pinned.value = null
    return
  }
  pinned.value = block
  timeline.pause()
  timeline.goTo(block.modeStepIndex)
}

const readout = computed(() => {
  const block = selected.value
  if (!block) return 'no blocks decoded yet'
  const mode = block.isInter
    ? `${INTER_MODE_NAMES[block.mode - 10] ?? `inter mode ${block.mode}`} from ${REF_FRAME_NAMES[block.refFrame] ?? block.refFrame}${block.refFrame2 && block.refFrame2 > 0 ? `+${REF_FRAME_NAMES[block.refFrame2] ?? block.refFrame2}` : ''}, MV (${block.mv.row},${block.mv.col})`
    : `${INTRA_MODE_NAMES[block.mode] ?? block.mode} luma, ${INTRA_MODE_NAMES[block.uvMode ?? 0] ?? block.uvMode} chroma`
  return `block (${block.miRow},${block.miCol}) ${BLOCK_NAMES[block.bsize] ?? block.bsize}: ${mode}, ${TX_SIZE_NAMES[block.txSize] ?? block.txSize} ${TX_TYPE_NAMES[block.txType] ?? block.txType}, segment ${block.segmentId}${block.skip ? ', no coefficients' : ''}`
})
const pinnedLabel = computed(() => (pinned.value ? 'pinned — click auto to follow the timeline again' : ''))
</script>

<template>
  <div data-testid="vp9-modes-panel" class="flex h-full min-h-0 flex-col gap-3 p-4">
    <template v-if="model">
      <div class="flex flex-wrap items-center gap-2">
        <h3 class="text-sm font-bold text-slate-200">
          {{ model.miCols }}×{{ model.miRows }} MI blocks
          <span class="ml-2 text-[11px] font-normal text-slate-500">8×8 mode-info cells, one color per leaf block</span>
        </h3>
        <div class="ml-auto flex flex-wrap gap-1">
          <button
            v-for="v in views"
            :key="v.id"
            type="button"
            class="rounded-lg px-2.5 py-1 text-xs font-medium transition-colors"
            :class="view === v.id ? 'bg-sky-600 text-white' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'"
            :data-testid="`vp9-modes-view-${v.id}`"
            @click="view = v.id"
          >{{ v.label }}</button>
        </div>
      </div>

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
        <span class="font-mono text-[11px] text-slate-400" data-testid="vp9-modes-readout">{{ readout }}</span>
        <span v-if="pinnedLabel" class="text-[10px] text-amber-300" data-testid="vp9-modes-pinned">{{ pinnedLabel }}</span>
      </div>

      <div class="flex flex-wrap gap-x-3 gap-y-1 text-[11px] text-slate-400">
        <span v-for="(name, i) in (view === 'partition' ? BLOCK_NAMES : view === 'tx' ? TX_SIZE_NAMES : [])" :key="name" class="flex items-center gap-1">
          <span class="size-3 rounded-[1px] border border-black/30" :style="{ backgroundColor: `rgb(${PALETTE[i % PALETTE.length]![0]},${PALETTE[i % PALETTE.length]![1]},${PALETTE[i % PALETTE.length]![2]})` }" />
          {{ name }}
        </span>
        <template v-if="view === 'skip'">
          <span class="flex items-center gap-1"><span class="size-3 rounded-[1px] bg-[rgb(45,55,72)]" />skipped (no coefficients)</span>
          <span class="flex items-center gap-1"><span class="size-3 rounded-[1px] bg-[rgb(5,150,105)]" />has coefficients</span>
        </template>
        <template v-if="view === 'ref'">
          <span class="flex items-center gap-1"><span class="size-3 rounded-[1px] bg-[rgb(56,189,248)]" />last</span>
          <span class="flex items-center gap-1"><span class="size-3 rounded-[1px] bg-[rgb(245,158,11)]" />golden</span>
          <span class="flex items-center gap-1"><span class="size-3 rounded-[1px] bg-[rgb(167,139,250)]" />alt-ref</span>
          <span class="flex items-center gap-1"><span class="size-3 rounded-[1px] bg-[rgb(100,116,139)]" />intra</span>
        </template>
      </div>
      <p class="text-[10px] text-slate-600">
        {{ PARTITION_NAMES.join(' · ') }} — the partition tree's leaf blocks; transforms are
        {{ TX_SIZE_NAMES.join('/') }} with {{ TX_TYPE_NAMES.join('/') }}.
      </p>
    </template>
    <p v-else class="rounded-lg border border-slate-800 bg-slate-950 p-4 text-xs text-slate-500">
      Open a VP9 video sample to inspect its partition tree.
    </p>
  </div>
</template>
