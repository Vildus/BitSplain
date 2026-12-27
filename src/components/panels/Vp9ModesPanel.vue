<script setup lang="ts">
/** VP9 Macroblocks tab: the 8×8 MI grid painted by partition/mode/
 *  segment/skip/transform/reference, with the partition tree's block
 *  boundaries as vector strokes. Follow/pin mirrors the shared rule:
 *  auto follows the timeline (and previews the hover), clicking a
 *  block pins it, only auto unpins. */
import { computed, ref, watch } from 'vue'

import AutoFollowChip from '@/components/AutoFollowChip.vue'
import Vp9MemberChips from '@/components/panels/Vp9MemberChips.vue'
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
import { vp9BlockColor, vp9Css, vp9Legend, type Vp9ColorMode } from '@/lib/vp9/colors'
import { resolveVp9PanelFrame } from '@/lib/vp9/model'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const sample = computed(() => fileStore.activeVp9SampleModel)
const resolved = computed(() => {
  const s = sample.value
  return s ? resolveVp9PanelFrame(s, timeline.current, fileStore.vp9MemberPin) : null
})
const model = computed(() => resolved.value?.model ?? null)
const cursor = computed(() => resolved.value?.cursor ?? timeline.current)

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
const legendEntries = computed(() => vp9Legend(view.value as Vp9ColorMode))

const mapW = computed(() => model.value?.width ?? 0)
const mapH = computed(() => model.value?.height ?? 0)

const currentBlock = computed<Vp9DecodedBlock | null>(() => {
  const m = model.value
  if (!m) return null
  const cur = cursor.value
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
watch([cursor, view, model], () => zoomable.value?.repaint())
watch(selected, () => zoomable.value?.repaint())

function paintContent(ctx: CanvasRenderingContext2D, vp: { zoom: number }): void {
  const m = model.value
  if (!m) return
  const cur = cursor.value
  const zoom = vp.zoom || 1
  ctx.fillStyle = '#0f172a'
  ctx.fillRect(0, 0, mapW.value, mapH.value)
  for (let row = 0; row < m.miRows; row++) {
    for (let col = 0; col < m.miCols; col++) {
      const block = m.miGrid[row * m.miCols + col]
      if (!block || block.modeStepIndex > cur) continue
      if (view.value === 'ymode' && block.bsize < 3 && !block.isInter) {
        // Sub-8×8 leaves carry four 4×4 luma modes; paint each one
        // (the VP8 B_PRED treatment) instead of flattening the cell.
        for (let q = 0; q < 4; q++) {
          const mode = block.bmiModes[q] ?? block.mode
          const color = vp9BlockColor({ ...block, mode, isInter: false }, 'ymode')
          ctx.fillStyle = vp9Css(color)
          ctx.fillRect(col * 8 + (q % 2) * 4, row * 8 + Math.floor(q / 2) * 4, 4, 4)
        }
      } else {
        ctx.fillStyle = vp9Css(vp9BlockColor(block, view.value))
        ctx.fillRect(col * 8, row * 8, 8, 8)
      }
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
      ctx.fillStyle = vp9Css(vp9BlockColor(block, view.value))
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

      <Vp9MemberChips :sample="sample" :pin="fileStore.vp9MemberPin" @update:pin="fileStore.vp9MemberPin = $event" />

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

      <div class="flex min-h-[3.5rem] flex-wrap content-start gap-x-3 gap-y-1 text-[11px] text-slate-400" data-testid="vp9-modes-legend">
        <span v-for="entry in legendEntries" :key="entry.label" class="flex items-center gap-1">
          <span class="size-3 rounded-[1px] border border-black/30" :style="{ backgroundColor: vp9Css(entry.color) }" />
          {{ entry.label }}
        </span>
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
