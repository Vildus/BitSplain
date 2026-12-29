<script setup lang="ts">
/** AV1 Image tab (keyframe stage): the final reconstructed picture by
 *  default, with raw Y/Cb/Cr plane views, a progressive superblock-row
 *  reveal, honest raw-sample hover and pixel-click jumps to the block's
 *  own mode step. Inter frames are a named decoder rejection for now. */
import { computed, ref } from 'vue'

import PixelCanvas from '@/components/PixelCanvas.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { av1DisplayPixels } from '@/lib/av1/display'
import type { Av1BlockInfo } from '@/lib/av1/frame-decoder'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const frame = computed(() => fileStore.activeAv1SampleModel)
type View = 'final' | 'y' | 'cb' | 'cr'
const view = ref<View>('final')
const hovered = ref<{ x: number; y: number } | null>(null)

const VIEW_LABELS: Record<View, string> = {
  final: 'final',
  y: 'Y',
  cb: 'Cb',
  cr: 'Cr',
}
const VIEW_TITLES: Record<View, string> = {
  final: 'The reconstructed AV1 picture, converted from YUV for display (the raw planes are in the Y/Cb/Cr views)',
  y: 'The raw luma plane at full resolution',
  cb: 'The raw Cb chroma plane — real half-resolution samples, nearest-upsampled for display',
  cr: 'The raw Cr chroma plane — real half-resolution samples, nearest-upsampled for display',
}

const displayLabel = computed(() => {
  const color = frame.value?.color
  const matrix = color?.matrixCoefficients === 1
    ? 'BT.709'
    : color?.matrixCoefficients === 5 || color?.matrixCoefficients === 6
      ? 'BT.601'
      : 'BT.601 default'
  const range = color?.colorRange === 1 ? 'full' : 'studio'
  return `${matrix} ${range}-range YUV → RGB`
})

const info = computed(() => ({
  width: frame.value?.width ?? 0,
  height: frame.value?.height ?? 0,
  bitDepth: 8,
  colorType: 6 as const,
  interlaced: false,
}))

function planeRgba(plane: Uint8Array, width: number, height: number, half: boolean): Uint8Array {
  const out = new Uint8Array(width * height * 4)
  const stride = half ? (width + 1) >> 1 : width
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const sx = half ? x >> 1 : x
      const sy = half ? y >> 1 : y
      const value = plane[sy * stride + sx] ?? 0
      const o = (y * width + x) * 4
      out[o] = value
      out[o + 1] = value
      out[o + 2] = value
      out[o + 3] = 255
    }
  }
  return out
}

const pixels = computed(() => {
  const f = frame.value
  if (!f) return new Uint8Array(0)
  if (view.value === 'final') return av1DisplayPixels(f)
  if (view.value === 'y') return planeRgba(f.y, f.width, f.height, false)
  return planeRgba(view.value === 'cb' ? f.u : f.v, f.width, f.height, true)
})

/** One scanline per pixel row; the row steps reveal the picture as the
 *  superblock rows complete (the AV1 decoder emits one row step per SB
 *  row, in raster order). */
const scanlines = computed(() => {
  const f = frame.value
  if (!f) return []
  const rows: { pass: number; rowIndex: number; filteredStart: number; filteredEnd: number; stepIndex: number; filterType: number }[] = []
  for (let i = 0; i < f.steps.length; i++) {
    const step = f.steps[i]!
    if (step.type !== 'av1:row') continue
    const sb = step.sbSize ?? f.sbSize
    const start = step.miRow * 4
    const end = Math.min(f.height, start + sb)
    for (let y = start; y < end; y++) {
      rows.push({ pass: 0, rowIndex: y, filteredStart: 0, filteredEnd: 0, stepIndex: i, filterType: 0 })
    }
  }
  return rows
})
const completedCount = computed(() => {
  const cur = timeline.current
  let n = 0
  for (const row of scanlines.value) {
    if (row.stepIndex <= cur) n++
    else break
  }
  return n
})

const MODE_NAMES = [
  'DC', 'vertical', 'horizontal', 'D45', 'D135', 'D113', 'D157', 'D203', 'D67',
  'smooth', 'smooth-v', 'smooth-h', 'paeth',
]
const UV_MODE_NAMES = [...MODE_NAMES, 'CfL']
const TX_NAMES = [
  '4×4', '8×8', '16×16', '32×32', '64×64', '4×8', '8×4', '8×16', '16×8',
  '16×32', '32×16', '32×64', '64×32', '4×16', '16×4', '8×32', '32×8',
  '16×64', '64×16',
]

/** A 4×4-MI lookup grid, built once per frame. Hover must be O(1):
 *  scanning every leaf block per mouse move is six figures of work on
 *  a 1080p keyframe. */
const blockGrid = computed(() => {
  const f = frame.value
  if (!f) return null
  const cols = Math.max(1, Math.ceil(f.width / 4))
  const rows = Math.max(1, Math.ceil(f.height / 4))
  const cells = new Int32Array(cols * rows).fill(-1)
  for (let i = 0; i < f.blocks.length; i++) {
    const b = f.blocks[i]!
    const x0 = Math.max(0, b.miCol)
    const y0 = Math.max(0, b.miRow)
    const x1 = Math.min(cols, b.miCol + Math.ceil(b.width / 4))
    const y1 = Math.min(rows, b.miRow + Math.ceil(b.height / 4))
    for (let my = y0; my < y1; my++) {
      for (let mx = x0; mx < x1; mx++) cells[my * cols + mx] = i
    }
  }
  return { cells, cols, rows }
})

function blockAt(x: number, y: number): Av1BlockInfo | null {
  const f = frame.value
  const grid = blockGrid.value
  if (!f || !grid) return null
  const mx = x >> 2
  const my = y >> 2
  if (mx < 0 || my < 0 || mx >= grid.cols || my >= grid.rows) return null
  const index = grid.cells[my * grid.cols + mx]!
  return index >= 0 ? f.blocks[index]! : null
}

const hover = computed(() => {
  const f = frame.value
  const h = hovered.value
  if (!f || !h || h.x < 0 || h.y < 0 || h.x >= f.width || h.y >= f.height) return null
  const cw = (f.width + 1) >> 1
  const y = f.y[h.y * f.width + h.x]!
  const cb = f.u[(h.y >> 1) * cw + (h.x >> 1)]!
  const cr = f.v[(h.y >> 1) * cw + (h.x >> 1)]!
  const block = blockAt(h.x, h.y)
  return { x: h.x, y: h.y, yv: y, cb, cr, block }
})

function onImageClick({ x, y }: { x: number; y: number }): void {
  const block = blockAt(x, y)
  if (!block) return
  timeline.pause()
  timeline.goTo(block.stepIndex)
}
</script>

<template>
  <div data-testid="av1-image-panel" class="flex h-full min-h-0 flex-col gap-2 p-4">
    <template v-if="frame">
      <div class="flex items-center gap-2">
        <div class="ml-auto flex flex-wrap items-center justify-end gap-1" data-testid="av1-view-switcher">
          <button
            v-for="v in (['final', 'y', 'cb', 'cr'] as const)"
            :key="v"
            type="button"
            class="rounded border px-2 py-0.5 text-[11px] transition-colors"
            :class="view === v ? 'border-sky-500 bg-sky-950/40 text-sky-200' : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
            :title="VIEW_TITLES[v]"
            :data-testid="`av1-view-${v}`"
            @click="view = v"
          >{{ VIEW_LABELS[v] }}</button>
        </div>
      </div>

      <div class="flex min-h-0 flex-1" data-testid="av1-image-canvas">
        <PixelCanvas
          :pixels="pixels"
          :info="info"
          :scanlines="scanlines"
          :completed-count="completedCount"
          :byte-range="null"
          hint="scroll = zoom · drag = pan · click a pixel to open its block"
          @pixel-click="onImageClick"
          @hover="hovered = $event"
        />
      </div>

      <p class="text-[11px] text-slate-500" data-testid="av1-caption">
        {{ view === 'final' ? `reconstructed YUV picture · display conversion: ${displayLabel}` : VIEW_TITLES[view] }}
      </p>

      <div
        class="min-h-[3.25rem] rounded-xl border border-slate-800 bg-slate-950/50 px-3 py-2 text-[11px] text-slate-400"
        data-testid="av1-hover"
      >
        <template v-if="hover">
          <span class="font-mono text-slate-300">({{ hover.x }}, {{ hover.y }})</span>
          <span class="ml-3">Y <span class="font-mono text-slate-200">{{ hover.yv }}</span></span>
          <span class="ml-2">Cb <span class="font-mono text-slate-200">{{ hover.cb }}</span></span>
          <span class="ml-2">Cr <span class="font-mono text-slate-200">{{ hover.cr }}</span></span>
          <span class="ml-2 text-slate-600">raw samples from the {{ view === 'final' ? 'reconstructed' : view.toUpperCase() }} view</span>
          <template v-if="hover.block">
            <span class="ml-3 text-slate-500">
              block {{ hover.block.width }}×{{ hover.block.height }} at MI ({{ hover.block.miRow }}, {{ hover.block.miCol }}) ·
              {{ MODE_NAMES[hover.block.mode] ?? `mode ${hover.block.mode}` }} ·
              UV {{ UV_MODE_NAMES[hover.block.uvMode] ?? hover.block.uvMode }} ·
              tx {{ TX_NAMES[hover.block.txSize] ?? hover.block.txSize }}
              {{ hover.block.skip ? '· skip (no residual)' : '' }}
            </span>
          </template>
        </template>
        <span v-else class="text-slate-600">hover the picture for its raw Y/Cb/Cr samples and block mode</span>
      </div>
    </template>
    <p v-else class="text-sm text-slate-500">No AV1 sample is open.</p>
  </div>
</template>