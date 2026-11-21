<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import type { GifFrameModel } from '@/lib/gif/gif-model'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const frame = computed<GifFrameModel | null>(() => fileStore.activeGifFrame)

/** The frame's LZW steps (codes, clears, code-size changes), in log order. */
const lzwSteps = computed(() =>
  frame.value
    ? frame.value.steps.filter(
        (s) => s.type === 'gif:code' || s.type === 'gif:clear' || s.type === 'gif:eod',
      )
    : [],
)

/** Steps decoded at/before the cursor. */
const revealedCount = computed(() => {
  const f = frame.value
  if (!f) return 0
  const end = Math.min(timeline.current, f.stepEnd - 1)
  let n = 0
  for (let i = f.stepStart; i <= end; i++) {
    const step = timeline.steps[i]
    if (step?.type === 'gif:code' || step?.type === 'gif:clear' || step?.type === 'gif:eod') n++
  }
  return n
})

const visibleSteps = computed(() => lzwSteps.value.slice(0, revealedCount.value))

const currentStep = computed(() => {
  const step = timeline.currentStep
  if (step && frame.value && 'frameIndex' in step && step.frameIndex === frame.value.index) {
    if (step.type === 'gif:code' || step.type === 'gif:clear' || step.type === 'gif:eod') {
      return step
    }
  }
  return null
})

/** Dictionary state at the cursor: entries + their string previews. */
interface DictEntry {
  code: number
  prefix: number
  suffix: number
  /** First bytes of the entry's string (from the replay). */
  preview: string
}

const dictionary = computed<{ entries: DictEntry[]; nextCode: number }>(() => {
  const f = frame.value
  if (!f) return { entries: [], nextCode: 0 }
  const clearCode = 1 << f.minCodeSize
  const eodCode = clearCode + 1
  const firstEntry = eodCode + 1
  let nextCode = firstEntry
  const entries: DictEntry[] = []
  let prev: Extract<(typeof visibleSteps.value)[number], { type: 'gif:code' }> | null = null
  for (const step of visibleSteps.value) {
    if (step.type === 'gif:code') {
      if (step.entry) {
        const preview =
          (prev ? previewOf(prev.pixels) : '') + previewByte(step.pixels[0] ?? 0)
        entries.push({ code: step.entry.code, prefix: step.entry.prefix, suffix: step.entry.suffix, preview })
        nextCode = step.entry.code + 1
      }
      prev = step
    } else if (step.type === 'gif:clear') {
      // The dictionary resets: entries are gone and codes get redefined
      // from firstEntry — the display must start over too.
      nextCode = firstEntry
      prev = null
      entries.length = 0
    }
  }
  return { entries, nextCode }
})

function previewByte(b: number): string {
  return b >= 32 && b < 127 ? String.fromCharCode(b) : '·'
}

function previewOf(pixels: Uint8Array): string {
  let out = ''
  for (let i = 0; i < Math.min(pixels.length, 12); i++) out += previewByte(pixels[i]!)
  return out.length < pixels.length ? out + '…' : out
}

/** The current code's expansion preview + binary form. */
const currentReadout = computed(() => {
  const step = currentStep.value
  if (!step) return null
  if (step.type === 'gif:code') {
    return {
      kind: 'code' as const,
      code: step.code,
      binary: step.code.toString(2).padStart(step.width, '0'),
      width: step.width,
      expansion: previewOf(step.pixels),
      pixels: step.pixels.length,
      entry: step.entry,
    }
  }
  if (step.type === 'gif:clear') return { kind: 'clear' as const }
  return { kind: 'eod' as const, codeCount: step.codeCount, pixelCount: step.pixelCount }
})

// ---- code-width timeline (canvas, bucketed per pixel column) ----
const plotRef = ref<HTMLCanvasElement | null>(null)
let plotFrame: number | null = null

function paintPlot(): void {
  plotFrame = null
  const canvas = plotRef.value
  const f = frame.value
  if (!canvas || !f) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return // jsdom

  const dpr = window.devicePixelRatio || 1
  const cssW = canvas.clientWidth || 640
  const cssH = 110
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr)
    canvas.height = Math.round(cssH * dpr)
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.fillStyle = '#0b1220'
  ctx.fillRect(0, 0, cssW, cssH)

  const steps = visibleSteps.value
  if (steps.length === 0) return
  const total = lzwSteps.value.length
  const minW = f.minCodeSize + 1
  // Height per bit of width (widths minW..12).
  const yFor = (width: number): number => cssH - 6 - ((width - minW + 1) / (13 - minW)) * (cssH - 18)

  // Width grid lines.
  ctx.strokeStyle = '#1e293b'
  for (let w = minW; w <= 12; w++) {
    const y = yFor(w)
    ctx.beginPath()
    ctx.moveTo(0, y)
    ctx.lineTo(cssW, y)
    ctx.stroke()
  }

  // One bucket per pixel column: the tallest width + clears marked.
  const columns = Math.max(1, Math.ceil(cssW))
  const colWidth = cssW / columns
  const colMax = new Float64Array(columns)
  const colClear = new Uint8Array(columns)
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!
    const col = Math.min(columns - 1, Math.floor((i / total) * columns))
    if (step.type === 'gif:clear') colClear[col] = 1
    else if (step.type === 'gif:code') colMax[col] = Math.max(colMax[col]!, step.width)
    else colMax[col] = Math.max(colMax[col]!, f.minCodeSize + 1)
  }
  for (let col = 0; col < columns; col++) {
    const x = col * colWidth
    if (colMax[col]! > 0) {
      const y = yFor(colMax[col]!)
      ctx.fillStyle = '#38bdf8'
      ctx.fillRect(x, y, Math.max(colWidth, 0.75), Math.max(cssH - 6 - y, 1.5))
    }
    if (colClear[col]) {
      const y = yFor(f.minCodeSize + 1)
      ctx.fillStyle = '#fb7185'
      ctx.fillRect(x, y, Math.max(colWidth, 0.75), 4)
    }
  }

  // Cursor line.
  const cursorX = (revealedCount.value / total) * cssW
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

watch([visibleSteps, frame], requestPlotPaint)
onMounted(requestPlotPaint)
onBeforeUnmount(() => {
  if (plotFrame !== null) cancelAnimationFrame(plotFrame)
})
</script>

<template>
  <div data-testid="lzw-panel" class="space-y-4 p-4">
    <template v-if="frame">
      <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <h3 class="mb-2 text-sm font-bold text-slate-200">
          LZW — frame #{{ frame.index }}
          <span class="ml-2 text-[11px] font-normal text-slate-500">
            codes start at {{ frame.minCodeSize + 1 }} bits, grow to 12
          </span>
        </h3>
        <p class="text-xs leading-relaxed text-slate-400">
          GIF's LZW builds a dictionary of pixel strings as it runs: every code (after the
          first) defines a new entry — the previous string plus the current string's first
          byte. Codes are LSB-first integers of variable width; the width grows each time
          the dictionary fills past a power of two, and a Clear resets it entirely.
          <span v-if="dictionary.nextCode > 0" class="text-slate-300">
            Cursor: {{ revealedCount.toLocaleString() }} steps, dictionary holds
            {{ (dictionary.nextCode - ((1 << frame.minCodeSize) + 2)).toLocaleString() }} entries.
          </span>
        </p>
      </section>

      <!-- Current code readout. -->
      <section v-if="currentReadout">
        <h3 class="mb-2 text-sm font-bold text-slate-200">The code under the cursor</h3>
        <div
          v-if="currentReadout.kind === 'code'"
          class="rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-xs"
          data-testid="lzw-code-readout"
        >
          <p class="text-slate-300">
            code <span class="text-amber-300">{{ currentReadout.code }}</span>
            = <span class="text-amber-300">{{ currentReadout.binary }}</span>
            ({{ currentReadout.width }} bits) → {{ currentReadout.pixels.toLocaleString() }} pixel{{
              currentReadout.pixels === 1 ? '' : 's'
            }}:
            <span class="text-sky-300">{{ currentReadout.expansion || '·' }}</span>
          </p>
          <p v-if="currentReadout.entry" class="text-slate-500">
            adds entry {{ currentReadout.entry.code }} = ({{ currentReadout.entry.prefix }}) +
            0x{{ currentReadout.entry.suffix.toString(16).padStart(2, '0') }}
          </p>
        </div>
        <div v-else-if="currentReadout.kind === 'clear'" class="rounded-lg border border-rose-900 bg-rose-950/40 p-3 font-mono text-xs text-rose-300">
          Clear code: the dictionary resets (entries gone, width back to {{ frame.minCodeSize + 1 }} bits)
        </div>
        <div v-else class="rounded-lg border border-slate-800 bg-slate-950 p-3 font-mono text-xs text-slate-400">
          End of data: {{ currentReadout.codeCount.toLocaleString() }} codes,
          {{ currentReadout.pixelCount.toLocaleString() }} pixels
        </div>
      </section>

      <!-- Code-width timeline. -->
      <section>
        <h3 class="mb-2 text-sm font-bold text-slate-200">
          Code width over time
          <span class="ml-2 text-[11px] font-normal text-slate-500">
            blue bars = the width of each code (bucketed), red marks = dictionary resets
          </span>
        </h3>
        <canvas
          ref="plotRef"
          data-testid="lzw-width-plot"
          class="w-full rounded-lg border border-slate-800"
          style="height: 110px"
        />
      </section>

      <!-- Dictionary. -->
      <section>
        <h3 class="mb-2 text-sm font-bold text-slate-200">
          The dictionary, filling in
          <span class="ml-2 text-[11px] font-normal text-slate-500">
            literals are green, Clear/EOI rose, dictionary entries sky — hover for the string
          </span>
        </h3>
        <div class="flex flex-wrap gap-[2px]" data-testid="lzw-dictionary">
          <div
            v-for="code in 1 << frame.minCodeSize"
            :key="`l${code}`"
            class="h-4 w-6 rounded-[2px] bg-emerald-900/70 text-center font-mono text-[9px] text-emerald-300"
            :title="`literal ${code - 1} — the palette index itself`"
          >
            {{ code - 1 }}
          </div>
          <div
            class="h-4 w-6 rounded-[2px] bg-rose-950 text-center font-mono text-[9px] text-rose-300"
            title="Clear — resets the dictionary"
          >
            CLR
          </div>
          <div
            class="h-4 w-6 rounded-[2px] bg-rose-950 text-center font-mono text-[9px] text-rose-300"
            title="End of information — the LZW stream ends"
          >
            EOI
          </div>
          <div
            v-for="entry in dictionary.entries"
            :key="`e${entry.code}`"
            class="h-4 w-10 rounded-[2px] bg-sky-900/70 px-1 text-center font-mono text-[9px] text-sky-200"
            :title="`entry ${entry.code} = entry/literal ${entry.prefix} + 0x${entry.suffix.toString(16).padStart(2, '0')} — string '${entry.preview}'`"
          >
            {{ entry.code }}
          </div>
        </div>
        <p v-if="dictionary.entries.length === 0" class="mt-1 text-[11px] text-slate-500">
          Advance the timeline past the first codes to watch entries appear.
        </p>
      </section>
    </template>

    <p v-else class="p-4 text-xs text-slate-500">
      Open a frame (sidebar or Image tab) to walk its LZW dictionary.
    </p>
  </div>
</template>
