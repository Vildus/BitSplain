<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import { replayBzBlock } from '@/lib/bzip2/replay'
import { runDigits } from '@/lib/bzip2/mtf'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'
import { displayChar } from '@/utils/format'

const timeline = useTimelineStore()
const viewStore = useViewStore()

const block = computed(() => {
  const b = viewStore.selectedBlock
  return b && 'selectors' in b ? b : null
})

const replay = computed(() => {
  const b = block.value
  if (!b) return null
  return replayBzBlock(b, timeline.steps, timeline.current)
})

const TABLE_COLORS = ['#38bdf8', '#a78bfa', '#34d399', '#fb7185', '#fbbf24', '#2dd4bf']

/** The MTF list, front first — the state at the cursor. */
const list = computed<number[]>(() => replay.value?.list ?? [])

/** Run math readout: how the digits add up. */
const runMath = computed(() => {
  const run = replay.value?.lastRun
  if (!run) return null
  const digits = runDigits(run.runCount)
  const terms = digits.map((d, k) => `${d}·2^${k}`)
  return { terms: terms.join(' + '), count: run.runCount, byte: run.byte, digits }
})

const currentMtf = computed(() => {
  const step = timeline.currentStep
  if (step?.type === 'bz:mtf' && block.value && step.blockIndex === block.value.blockIndex) {
    return { position: step.position, byte: step.byte }
  }
  return null
})

const currentRun = computed(() => {
  const step = timeline.currentStep
  if (step?.type === 'bz:run' && block.value && step.blockIndex === block.value.blockIndex) {
    return step
  }
  return null
})

// ---- position plot canvas ----
const plotRef = ref<HTMLCanvasElement | null>(null)
let plotFrame: number | null = null

function paintPlot(): void {
  plotFrame = null
  const canvas = plotRef.value
  const state = replay.value
  if (!canvas || !state) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return // jsdom: no 2D context

  const dpr = window.devicePixelRatio || 1
  const cssW = canvas.clientWidth || 640
  const cssH = 140
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr)
    canvas.height = Math.round(cssH * dpr)
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssW, cssH)
  ctx.fillStyle = '#0b1220'
  ctx.fillRect(0, 0, cssW, cssH)

  const positions = state.positions
  const total = block.value?.nMtf ?? positions.length
  if (positions.length === 0) return
  const maxValue = Math.max(8, block.value?.nInUse ?? 8)
  const xStep = cssW / Math.max(total, 1)
  const yFor = (p: number): number => cssH - 6 - (p / maxValue) * (cssH - 18)

  // Grid lines at powers of two (log-ish feel without a log scale).
  ctx.strokeStyle = '#1e293b'
  ctx.lineWidth = 1
  for (let v = 2; v <= maxValue; v *= 2) {
    const y = yFor(v)
    ctx.beginPath()
    ctx.moveTo(0, y)
    ctx.lineTo(cssW, y)
    ctx.stroke()
  }

  // Bars, aggregated into pixel columns: the x-axis spans all `total`
  // values, so a column can hold many — draw its tallest position (blue)
  // and mark it amber when it contains a run (position 0). One fillRect
  // per column instead of per value keeps big blocks (100k+ values)
  // cheap to repaint on every timeline tick.
  const cursorX = positions.length * xStep
  const columns = Math.max(1, Math.ceil(cssW))
  const colMax = new Float64Array(columns)
  const colRun = new Uint8Array(columns)
  for (let i = 0; i < positions.length; i++) {
    const p = positions[i]!
    const col = Math.min(columns - 1, Math.floor(i * xStep))
    if (p === 0) colRun[col] = 1
    else if (p > colMax[col]!) colMax[col] = p
  }
  const colWidth = cssW / columns
  for (let col = 0; col < columns; col++) {
    const x = col * colWidth
    const max = colMax[col]!
    if (max > 0) {
      const y = yFor(max)
      ctx.fillStyle = '#38bdf8'
      ctx.fillRect(x, y, Math.max(colWidth, 0.75), Math.max(cssH - 6 - y, 1.5))
    }
    if (colRun[col]) {
      const y = yFor(0.15)
      ctx.fillStyle = 'rgba(251, 191, 36, 0.65)'
      ctx.fillRect(x, y, Math.max(colWidth, 0.75), Math.max(cssH - 6 - y, 1.5))
    }
  }

  // The cursor line.
  ctx.strokeStyle = '#fbbf24'
  ctx.lineWidth = 1.5
  ctx.beginPath()
  ctx.moveTo(cursorX, 0)
  ctx.lineTo(cursorX, cssH)
  ctx.stroke()
}

function requestPlotPaint(): void {
  if (plotFrame !== null) return
  plotFrame = requestAnimationFrame(paintPlot)
}

watch([replay], requestPlotPaint)

let resizeObserver: ResizeObserver | null = null
onMounted(() => {
  requestPlotPaint()
  if (plotRef.value && typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(requestPlotPaint)
    resizeObserver.observe(plotRef.value)
  }
})
onBeforeUnmount(() => {
  resizeObserver?.disconnect()
  if (plotFrame !== null) cancelAnimationFrame(plotFrame)
})
</script>

<template>
  <div data-testid="mtf-panel" class="space-y-4 p-4">
    <template v-if="block">
      <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <h3 class="mb-2 text-sm font-bold text-slate-200">
          Move-to-front + RUNA/RUNB
          <span class="ml-2 text-[11px] font-normal text-slate-500">
            block #{{ block.blockIndex }} · {{ block.nInUse }} symbols in the list
          </span>
        </h3>
        <p class="text-xs leading-relaxed text-slate-400">
          The list holds the block's used byte values, most recently used first. Every MTF symbol
          names a position; the byte there moves to the front. Repeats of the front byte are
          never coded directly — they become RUNA/RUNB runs.
          <span v-if="replay" class="text-slate-300">
            Cursor: {{ replay.values.toLocaleString() }} values decoded,
            {{ replay.symbolReads.toLocaleString() }} symbol reads — table
            {{ replay.tableIndex }} (symbol {{ replay.groupPosition + 1 }} of 50).
          </span>
        </p>
      </section>

      <!-- The list right now. -->
      <section>
        <h3 class="mb-2 text-sm font-bold text-slate-200">
          The list right now
          <span class="ml-2 text-[11px] font-normal text-slate-500">
            front first — amber = the front byte runs repeat
          </span>
        </h3>
        <div class="flex flex-wrap gap-1 font-mono text-[11px]" data-testid="mtf-list">
          <span
            v-for="(byte, i) in list"
            :key="`${i}-${byte}`"
            class="flex h-6 items-center gap-1 rounded border px-1.5"
            :class="i === 0 ? 'border-amber-600 bg-amber-950/60 text-amber-300' : 'border-slate-800 bg-slate-900 text-slate-300'"
            :title="`position ${i}: 0x${byte.toString(16).padStart(2, '0')}${i === 0 ? ' — the front (run byte)' : ''}`"
          >
            <span class="text-[9px] text-slate-500">{{ i }}</span>
            <span>{{ displayChar(byte) }}</span>
          </span>
        </div>
        <p v-if="currentMtf" class="mt-2 font-mono text-xs text-slate-300" data-testid="mtf-readout">
          position <span class="text-amber-300">{{ currentMtf.position }}</span> → byte
          <span class="text-amber-300">0x{{ currentMtf.byte.toString(16).padStart(2, '0') }}</span>
          moves to the front
        </p>
      </section>

      <!-- The run accumulator. -->
      <section v-if="runMath || currentRun">
        <h3 class="mb-2 text-sm font-bold text-slate-200">
          The run coder
          <span class="ml-2 text-[11px] font-normal text-slate-500">
            RUNA = 1, RUNB = 2 — bijective base-2 digits, least significant first
          </span>
        </h3>
        <div v-if="currentRun || runMath" class="rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-xs" data-testid="mtf-run-readout">
          <template v-if="currentRun">
            <p class="text-slate-300">
              digits
              <span class="text-amber-300">
                {{ runDigits(currentRun.runCount).map((d) => (d === 1 ? 'RUNA' : 'RUNB')).join(' + ') }}</span
              >
              = {{ runDigits(currentRun.runCount).map((d, k) => `${d}·2^${k}`).join(' + ') }} =
              <span class="text-amber-300">{{ currentRun.runCount.toLocaleString() }}</span> ×
              0x{{ currentRun.byte.toString(16).padStart(2, '0') }} (the front byte)
            </p>
          </template>
          <template v-else-if="runMath">
            <p class="text-slate-500">
              last run: {{ runMath.terms }} =
              <span class="text-amber-300">{{ runMath.count.toLocaleString() }}</span> ×
              0x{{ runMath.byte.toString(16).padStart(2, '0') }}
            </p>
          </template>
        </div>
      </section>

      <!-- Position over time. -->
      <section>
        <h3 class="mb-2 text-sm font-bold text-slate-200">
          MTF positions over time
          <span class="ml-2 text-[11px] font-normal text-slate-500">
            blue = position moved to front, amber = run of the front byte (position 0)
          </span>
        </h3>
        <canvas
          ref="plotRef"
          data-testid="mtf-plot"
          class="w-full rounded-lg border border-slate-800"
          style="height: 140px"
        />
        <p class="mt-1 text-[11px] text-slate-500">
          This is why bzip2 works: after the BWT, most symbols address small positions (bars
          hug the floor) — and small numbers are cheap to Huffman-code. The current Huffman
          table is
          <span class="font-mono" :style="{ color: TABLE_COLORS[replay?.tableIndex ?? 0] }">
            table {{ replay?.tableIndex ?? 0 }}</span
          >.
        </p>
      </section>
    </template>

    <p v-else class="p-4 text-xs text-slate-500">
      Select a block in the sidebar (or scrub into one) to replay its move-to-front list.
    </p>
  </div>
</template>
