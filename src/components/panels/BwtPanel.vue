<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import { sortedRotations } from '@/lib/bzip2/bwt'
import { BWT_ROW_STEP_CAP } from '@/lib/bzip2/decode-bzip2'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'
import { displayChar } from '@/utils/format'

const timeline = useTimelineStore()
const viewStore = useViewStore()

const block = computed(() => {
  const b = viewStore.selectedBlock
  return b && 'selectors' in b ? b : null
})

const bwt = computed<Uint8Array>(() => block.value?.bwt ?? new Uint8Array(0))
const capped = computed(() => bwt.value.length > BWT_ROW_STEP_CAP)

/** Blocks up to this many bytes get the full rotation matrix. */
const MATRIX_MAX = 2048
const showMatrix = computed(() => bwt.value.length > 0 && bwt.value.length <= MATRIX_MAX)

// The sorted rotation matrix of the block's RLE1 stream (BWT input).
const matrix = computed<number[][] | null>(() => {
  if (!showMatrix.value) return null
  return sortedRotations([...bwt.value])
})

/** F column = the sorted BWT string. */
const fColumn = computed<number[]>(() => {
  const counts = new Uint32Array(256)
  for (const b of bwt.value) counts[b]!++
  const out: number[] = []
  for (let v = 0; v < 256; v++) {
    for (let i = 0; i < counts[v]!; i++) out.push(v)
  }
  return out
})

interface WalkState {
  /** Steps of this block (index into the log), in order. */
  rowSteps:
    | { stepIndex: number; rowIndex: number; fromRow: number; byte: number; rleStart: number }[]
    | null
  /** Rows visited so far (up to the cursor). */
  visited: number
  /** The bwt-row step at (or last before) the cursor. */
  current: { rowIndex: number; fromRow: number; byte: number; rleStart: number } | null
}

const walk = computed<WalkState>(() => {
  const b = block.value
  if (!b) return { rowSteps: null, visited: 0, current: null }
  const steps = timeline.steps
  const rows: NonNullable<WalkState['rowSteps']> = []
  const end = Math.min(timeline.current, b.stepEnd - 1)
  for (let i = b.stepStart; i <= end; i++) {
    const step = steps[i]
    if (step?.type === 'bz:bwt-row' && step.blockIndex === b.blockIndex) {
      rows.push({
        stepIndex: i,
        rowIndex: step.rowIndex,
        fromRow: step.fromRow,
        byte: step.byte,
        rleStart: step.rleStart,
      })
    }
  }
  // The current row step is the last one at/before the cursor — the same
  // set the forward scan just collected (no second, backward scan).
  const current = rows[rows.length - 1] ?? null
  return { rowSteps: rows.length > 0 ? rows : null, visited: rows.length, current }
})

/** The RLE1 stream recovered so far, as display characters. */
const recoveredPreview = computed(() => {
  let out = ''
  const w = walk.value
  if (!w.rowSteps) return ''
  const shown = 128
  const from = Math.max(0, w.visited - shown)
  for (let i = from; i < w.visited; i++) out += displayChar(w.rowSteps[i]!.byte)
  return out
})

/** F/L strip window: 64 cells around the current row (or the block start). */
const STRIP_CELLS = 64
const stripWindow = computed(() => {
  const n = bwt.value.length
  if (n === 0) return { start: 0, cells: [] as { index: number; f: number; l: number }[] }
  const center = walk.value.current?.fromRow ?? block.value?.origPtr ?? 0
  let start = Math.max(0, center - Math.floor(STRIP_CELLS / 2))
  start = Math.min(start, Math.max(0, n - STRIP_CELLS))
  const cells: { index: number; f: number; l: number }[] = []
  for (let i = start; i < Math.min(n, start + STRIP_CELLS); i++) {
    cells.push({ index: i, f: fColumn.value[i]!, l: bwt.value[i]! })
  }
  return { start, cells }
})

const hoveredRow = ref<number | null>(null)

// ---- rotation matrix canvas ----
const matrixRef = ref<HTMLCanvasElement | null>(null)
let matrixFrame: number | null = null

/**
 * The heat map is expensive (n² cells) but only changes when the BLOCK
 * changes — so it renders once into an offscreen canvas (one ImageData
 * pixel per matrix cell) and every frame is just a stretched drawImage
 * plus the overlay strokes. This mirrors the ImagePanel's layered
 * canvas architecture; without it each timeline tick repainted millions
 * of fillRects and stalled the UI.
 */
let heatCanvas: HTMLCanvasElement | null = null
let heatCanvasFor: unknown = null

function buildHeatCanvas(m: number[][]): HTMLCanvasElement | null {
  const n = m.length
  const canvas = document.createElement('canvas')
  canvas.width = n
  canvas.height = n
  const ctx = canvas.getContext('2d')
  if (!ctx) return null // jsdom: no 2D context
  const img = ctx.createImageData(n, n)
  const data = img.data
  for (let r = 0; r < n; r++) {
    const row = m[r]!
    let at = r * n * 4
    for (let c = 0; c < n; c++) {
      // Heat ramp: dark slate → amber (byteColor, inlined).
      const t = row[c]! / 255
      data[at] = 15 + t * 241
      data[at + 1] = 23 + t * 148
      data[at + 2] = 42 - t * 32
      data[at + 3] = 255
      at += 4
    }
  }
  ctx.putImageData(img, 0, 0)
  return canvas
}

function paintMatrix(): void {
  matrixFrame = null
  const canvas = matrixRef.value
  const m = matrix.value
  if (!canvas || !m) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return // jsdom: no 2D context

  const dpr = window.devicePixelRatio || 1
  const cssW = canvas.clientWidth || 640
  const cssH = Math.min(360, Math.max(120, m.length / 3))
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr)
    canvas.height = Math.round(cssH * dpr)
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)

  const n = m.length
  const rows = n
  const rowH = cssH / rows
  const colW = cssW / n

  // The heat map: built once per block, blitted every frame.
  if (heatCanvasFor !== block.value) {
    heatCanvas = buildHeatCanvas(m)
    heatCanvasFor = block.value
  }
  ctx.fillStyle = '#0b1220'
  ctx.fillRect(0, 0, cssW, cssH)
  if (heatCanvas) {
    ctx.imageSmoothingEnabled = false // crisp cells when stretched
    ctx.drawImage(heatCanvas, 0, 0, cssW, cssH)
  }

  // The original rotation (origPtr) outlined in sky.
  const b = block.value
  if (b) {
    ctx.strokeStyle = '#38bdf8'
    ctx.lineWidth = 1.5
    ctx.strokeRect(0.5, b.origPtr * rowH, cssW - 1, Math.max(rowH, 2))
  }
  // The current walk row in amber.
  const cur = walk.value.current
  if (cur) {
    ctx.strokeStyle = '#fbbf24'
    ctx.lineWidth = 1.5
    ctx.strokeRect(0.5, cur.fromRow * rowH, cssW - 1, Math.max(rowH, 2))
    // Mark the L byte the walk reads from this row.
    ctx.fillStyle = '#fbbf24'
    ctx.fillRect((n - 1) * colW, cur.fromRow * rowH, Math.max(colW, 2), Math.max(rowH, 2))
  }
  // Hovered row.
  if (hoveredRow.value !== null) {
    ctx.strokeStyle = '#e2e8f0'
    ctx.lineWidth = 1
    ctx.strokeRect(0.5, hoveredRow.value * rowH, cssW - 1, Math.max(rowH, 2))
  }
}

function requestMatrixPaint(): void {
  if (matrixFrame !== null) return
  matrixFrame = requestAnimationFrame(paintMatrix)
}

watch([matrix, walk, hoveredRow], requestMatrixPaint)

function onMatrixMove(event: MouseEvent): void {
  const canvas = matrixRef.value
  const m = matrix.value
  if (!canvas || !m) return
  const rect = canvas.getBoundingClientRect()
  const y = event.clientY - rect.top
  const rowH = rect.height / m.length
  const row = Math.max(0, Math.min(m.length - 1, Math.floor(y / rowH)))
  if (row !== hoveredRow.value) hoveredRow.value = row
}

/** Text preview of a matrix row: first 48 bytes + the L byte. */
const rowPreview = computed(() => {
  const m = matrix.value
  if (!m) return null
  const row = hoveredRow.value ?? walk.value.current?.fromRow ?? block.value?.origPtr ?? 0
  const bytes = m[row]!
  const head = Array.from(bytes.slice(0, 48))
    .map((b) => displayChar(b))
    .join('')
  return { row, head, last: bytes[bytes.length - 1]! }
})

let resizeObserver: ResizeObserver | null = null
onMounted(() => {
  requestMatrixPaint()
  if (matrixRef.value && typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(requestMatrixPaint)
    resizeObserver.observe(matrixRef.value)
  }
})
onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  if (matrixFrame !== null) cancelAnimationFrame(matrixFrame)
})
</script>

<template>
  <div data-testid="bwt-panel" class="space-y-4 p-4">
    <template v-if="block">
      <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <h3 class="mb-2 text-sm font-bold text-slate-200">
          The Burrows-Wheeler Transform
          <span class="ml-2 text-[11px] font-normal text-slate-500">
            block #{{ block.blockIndex }} · {{ bwt.length.toLocaleString() }} rows
          </span>
        </h3>
        <p class="text-xs leading-relaxed text-slate-400">
          Every rotation of the block's run-length-coded stream is sorted; the last column of
          that sorted matrix is the BWT string the decoder recovered from the MTF stream. The
          inverse walk starts at row
          <span class="font-mono text-sky-300">origPtr = {{ block.origPtr.toLocaleString() }}</span>
          and follows rows one byte at a time — scrub the timeline to watch it.
        </p>
      </section>

      <!-- Rotation matrix heat map. -->
      <section v-if="showMatrix">
        <h3 class="mb-2 text-sm font-bold text-slate-200">
          Sorted rotation matrix
          <span class="ml-2 text-[11px] font-normal text-slate-500">
            one pixel-row per rotation, colour = byte — blue = original (origPtr), amber = the
            current walk row
          </span>
        </h3>
        <canvas
          ref="matrixRef"
          data-testid="bwt-matrix"
          class="w-full rounded-lg border border-slate-800"
          style="height: 240px"
          @mousemove="onMatrixMove"
          @mouseleave="hoveredRow = null"
        />
        <p class="mt-1 font-mono text-[11px] text-slate-500" data-testid="bwt-row-preview">
          row {{ rowPreview!.row.toLocaleString() }}:
          <span class="text-slate-300">{{ rowPreview!.head }}</span>
          … last byte (L) =
          <span class="text-amber-300">0x{{ rowPreview!.last.toString(16).padStart(2, '0') }}</span>
        </p>
      </section>
      <section v-else-if="bwt.length > 0">
        <p class="rounded-lg border border-slate-800 bg-slate-900/40 p-3 text-[11px] text-slate-500">
          This block has {{ bwt.length.toLocaleString() }} rows — too large for the full rotation
          matrix (shown for blocks up to {{ MATRIX_MAX.toLocaleString() }} bytes). The F/L strips
          and the walk below still work.
        </p>
      </section>

      <!-- F/L strips around the current row. -->
      <section v-if="bwt.length > 0">
        <h3 class="mb-2 text-sm font-bold text-slate-200">
          F and L columns
          <span class="ml-2 text-[11px] font-normal text-slate-500">
            F = first column (sorted), L = last column (the BWT string) — window of
            {{ stripWindow.cells.length }} rows around the current row
          </span>
        </h3>
        <div class="space-y-1 overflow-x-auto font-mono text-[11px]" data-testid="bwt-fl-strips">
          <div class="flex gap-[2px]">
            <span class="w-10 shrink-0 text-right text-slate-600">F</span>
            <span
              v-for="cell in stripWindow.cells"
              :key="`f${cell.index}`"
              class="flex h-5 w-5 items-center justify-center rounded-[2px]"
              :class="walk.current && cell.index === walk.current.fromRow ? 'bg-sky-500 text-white' : 'bg-slate-800/70 text-slate-400'"
              :title="`row ${cell.index}: F = 0x${cell.f.toString(16)}`"
            >
              {{ displayChar(cell.f) }}
            </span>
          </div>
          <div class="flex gap-[2px]">
            <span class="w-10 shrink-0 text-right text-slate-600">L</span>
            <span
              v-for="cell in stripWindow.cells"
              :key="`l${cell.index}`"
              class="flex h-5 w-5 items-center justify-center rounded-[2px]"
              :class="walk.current && cell.index === walk.current.fromRow ? 'bg-amber-500 text-white' : 'bg-slate-800 text-slate-300'"
              :title="`row ${cell.index}: L = 0x${cell.l.toString(16)}`"
            >
              {{ displayChar(cell.l) }}
            </span>
          </div>
          <div class="flex gap-[2px]">
            <span class="w-10 shrink-0 text-right text-slate-600">#</span>
            <span
              v-for="cell in stripWindow.cells"
              :key="`i${cell.index}`"
              class="flex h-4 w-5 items-center justify-center text-[9px]"
              :class="walk.current && cell.index === walk.current.fromRow ? 'text-amber-400' : 'text-slate-600'"
            >
              {{ cell.index % 10 === 0 ? cell.index : '·' }}
            </span>
          </div>
        </div>
      </section>

      <!-- The walk. -->
      <section v-if="!capped">
        <h3 class="mb-2 text-sm font-bold text-slate-200">
          The inverse walk
          <span class="ml-2 text-[11px] font-normal text-slate-500">
            {{ walk.visited.toLocaleString() }} of {{ bwt.length.toLocaleString() }} rows walked
          </span>
        </h3>
        <p v-if="walk.current" class="mb-2 font-mono text-xs text-slate-300" data-testid="bwt-walk-readout">
          output row {{ walk.current.rowIndex.toLocaleString() }} ← BWT row
          <span class="text-amber-300">{{ walk.current.fromRow.toLocaleString() }}</span> → byte
          <span class="text-amber-300">0x{{ walk.current.byte.toString(16).padStart(2, '0') }}</span>
          (RLE1 position {{ walk.current.rleStart.toLocaleString() }})
        </p>
        <p v-else class="mb-2 text-xs text-slate-500">
          Advance the timeline to the block's bwt-row steps to watch the walk.
        </p>
        <p class="overflow-hidden rounded-lg border border-slate-800 bg-slate-950 p-2 font-mono text-xs break-all whitespace-pre-wrap text-slate-300">
          <span data-testid="bwt-recovered">{{ recoveredPreview || ' ' }}</span><span class="animate-pulse text-amber-400">▌</span>
        </p>
        <p class="mt-1 text-[11px] text-slate-500">
          These bytes are the RLE1-encoded stream — the final output comes from the
          RLE1 run expansion steps that follow.
        </p>
      </section>
      <section v-else>
        <p class="rounded-lg border border-slate-800 bg-slate-900/40 p-3 text-[11px] text-slate-500">
          This block is larger than the 100,000-row step cap: the walk happens in a single
          bz:bwt-inverse step carrying all rows. The Output tab shows the resulting bytes.
        </p>
      </section>
    </template>

    <p v-else class="p-4 text-xs text-slate-500">
      Select a block in the sidebar (or scrub into one) to see its Burrows-Wheeler walk.
    </p>
  </div>
</template>
