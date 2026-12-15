<script setup lang="ts">
/**
 * The Blocks & Codes view for a WebP prefix code group: the five codes
 * (green + length + cache, red, blue, alpha, distance) with their real
 * codes and meanings, live-highlighted by the symbol the timeline is
 * currently decoding (tables + SVG trees), the code-length construction
 * grid that fills in as the reading steps decode, and the interactive
 * prefix-coding math for the current backward reference.
 */
import { computed } from 'vue'

import HuffmanTableView from '@/components/HuffmanTableView.vue'
import HuffmanTree from '@/components/HuffmanTree.vue'
import { HuffmanTable, type HuffmanTableInfo } from '@/lib/huffman'
import type { DecodeStep, WebpCodeWhich } from '@/lib/steps'
import { CODE_LENGTH_CODE_ORDER, CODE_WHICH_NAMES, planeOffsetOf } from '@/lib/webp/constants'
import type { WebpGroupModel } from '@/lib/webp/webp-model'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const props = defineProps<{ block: WebpGroupModel }>()

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => {
  const m = fileStore.model
  return m?.kind === 'webp' ? m : null
})

const WHICH_ORDER: readonly WebpCodeWhich[] = ['green', 'red', 'blue', 'alpha', 'dist']

/** Which image a group decodes pixels of. */
const IMAGE_LABELS: Record<string, string> = {
  main: 'the main image',
  predictor: 'the predictor map',
  color: 'the color map',
  entropy: 'the entropy image',
  palette: 'the palette',
}

const currentStep = computed(() => timeline.currentStep)

/** The current step belongs to THIS group (a pixel it decodes, or a code
 *  it is still reading) — only then do the tables highlight. */
const stepInGroup = computed(() => {
  const step = currentStep.value
  if (!step) return null
  if (
    step.type === 'webp:pixel:literal' ||
    step.type === 'webp:pixel:cache' ||
    step.type === 'webp:pixel:copy'
  ) {
    return step.image === props.block.image && step.groupIndex === props.block.index ? step : null
  }
  if (
    step.type === 'webp:simple-code' ||
    step.type === 'webp:cl-length' ||
    step.type === 'webp:code-length' ||
    step.type === 'webp:code-length-repeat' ||
    step.type === 'webp:code-table'
  ) {
    return step.image === props.block.image && step.groupIndex === props.block.index ? step : null
  }
  return null
})

/** The alphabet size of one of the five codes (this group's image's
 *  color cache sizes the green alphabet). */
function alphabetSize(which: WebpCodeWhich): number {
  if (which === 'green') {
    return 256 + 24 + (props.block.cacheBits ? 1 << props.block.cacheBits : 0)
  }
  return which === 'dist' ? 40 : 256
}

interface CodeView {
  which: WebpCodeWhich
  table: HuffmanTableInfo | null
  /** Symbol the current step is decoding through this code. */
  highlightSymbol?: number
  highlightCode?: string
}

const codes = computed<CodeView[]>(() => {
  const m = model.value
  if (!m) return []
  return WHICH_ORDER.map((which) => {
    const stepIndex = props.block.tableSteps[which]
    const step = stepIndex !== undefined ? m.steps[stepIndex] : undefined
    const table = step?.type === 'webp:code-table' ? step.table : null
    return { which, table, highlightSymbol: undefined, highlightCode: undefined }
  }).map((view) => {
    const step = stepInGroup.value
    if (!step || !view.table) return view
    // Which symbol does the current step read through this code?
    let symbol: number | undefined
    if (step.type === 'webp:pixel:literal') {
      if (view.which === 'green') symbol = step.green
      else if (view.which === 'red') symbol = step.red
      else if (view.which === 'blue') symbol = step.blue
      else if (view.which === 'alpha') symbol = step.alpha
    } else if (step.type === 'webp:pixel:cache') {
      if (view.which === 'green') symbol = 256 + 24 + step.cacheIndex
    } else if (step.type === 'webp:pixel:copy') {
      if (view.which === 'green') symbol = 256 + step.lengthSymbol
      else if (view.which === 'dist') symbol = step.distSymbol
    }
    if (symbol === undefined) return view
    const entry = view.table.entries.find((e) => e.symbol === symbol)
    return { ...view, highlightSymbol: symbol, highlightCode: entry?.codeBinary }
  })
})

// ---------------------------------------------------------------------------
// Code-length construction: replay this group's code reading up to the
// timeline position, showing the lengths grid filling in.
// ---------------------------------------------------------------------------

const construction = computed(() => {
  const step = stepInGroup.value
  if (!step) return null
  if (
    step.type !== 'webp:cl-length' &&
    step.type !== 'webp:code-length' &&
    step.type !== 'webp:code-length-repeat' &&
    step.type !== 'webp:simple-code'
  ) {
    return null
  }
  const which = step.which
  const size = alphabetSize(which)
  const lengths = new Array<number>(size).fill(0)
  let written = 0
  let highlightStart = -1
  let highlightLength = 1
  let prevCodeLen = 8
  for (let i = props.block.stepStart; i <= timeline.current && i < props.block.stepEnd; i++) {
    const s = model.value?.steps[i]
    if (!s) break
    if (
      s.type !== 'webp:code-length' &&
      s.type !== 'webp:code-length-repeat' &&
      s.type !== 'webp:simple-code'
    ) {
      continue
    }
    if (s.image !== props.block.image || s.groupIndex !== props.block.index || s.which !== which) continue
    if (s.type === 'webp:simple-code') {
      lengths.fill(0)
      lengths[s.symbol0] = 1
      if (s.symbol1 !== undefined) lengths[s.symbol1] = 1
      written = size
      highlightStart = -1
      continue
    }
    if (s.type === 'webp:code-length') {
      lengths[s.position] = s.symbol
      written = Math.max(written, s.position + 1)
      if (i === timeline.current) {
        highlightStart = s.position
        highlightLength = 1
      }
      if (s.symbol !== 0) prevCodeLen = s.symbol
    } else {
      lengths.fill(s.value, s.position, s.position + s.repeat)
      written = Math.max(written, s.position + s.repeat)
      if (i === timeline.current) {
        highlightStart = s.position
        highlightLength = s.repeat
      }
      void prevCodeLen
    }
  }
  return { which, lengths, written, highlightStart, highlightLength }
})

// ---------------------------------------------------------------------------
// Stage 1 of the construction: the CODE-LENGTH CODE — the 19-symbol
// meta-tree read first (numCodes × 3-bit lengths in the permuted order
// 17, 18, 0, 1, 2, …), exactly DEFLATE's HCLEN stage. Everything derives
// from the webp:cl-length steps already in the log; the finished table
// builds canonically from them once the reads complete.
// ---------------------------------------------------------------------------

const clStage = computed(() => {
  const step = stepInGroup.value
  if (!step) return null
  if (step.type === 'webp:simple-code') return null // simple codes skip the meta-tree
  if (
    step.type !== 'webp:cl-length' &&
    step.type !== 'webp:code-length' &&
    step.type !== 'webp:code-length-repeat'
  ) {
    return null
  }
  const which = step.which
  const m = model.value
  if (!m) return null

  const matches = (s: DecodeStep): s is Extract<DecodeStep, { type: 'webp:cl-length' }> =>
    s.type === 'webp:cl-length' &&
    s.image === props.block.image &&
    s.groupIndex === props.block.index &&
    s.which === which

  // The read count is known up front (a 4-bit value precedes the reads),
  // so the grid can show every cell from the start — dark until read.
  let total = 0
  let lastReadStep = -1
  for (let i = props.block.stepStart; i < props.block.stepEnd; i++) {
    const s = m.steps[i]
    if (s && matches(s)) {
      total++
      lastReadStep = i
    }
  }
  if (total === 0) return null

  const clLengths = new Array<number>(19).fill(0)
  let read = 0
  for (let i = props.block.stepStart; i <= timeline.current && i < props.block.stepEnd; i++) {
    const s = m.steps[i]
    if (!s || !matches(s)) continue
    clLengths[s.symbol] = s.value
    read++
  }
  const complete = timeline.current >= lastReadStep

  // The finished meta-table, once its reads are done — it decodes every
  // length read below (and its rows highlight the symbol being read).
  let table: HuffmanTableInfo | null = null
  let highlightSymbol: number | undefined
  let highlightCode: string | undefined
  if (complete) {
    try {
      const built = HuffmanTable.fromLengths(clLengths)
      table = built.toInfo('code-length code (19)')
      // The current step, read THROUGH this table: a code-length read's
      // symbol (0..15) or a repeat's op (16..18).
      if (step.type === 'webp:code-length') highlightSymbol = step.symbol
      else if (step.type === 'webp:code-length-repeat') highlightSymbol = step.op
      if (highlightSymbol !== undefined) {
        highlightCode = table.entries.find((e) => e.symbol === highlightSymbol)?.codeBinary
      }
    } catch {
      table = null // incomplete mid-state — grid only
    }
  }

  return {
    which,
    total,
    read,
    complete,
    cells: Array.from({ length: total }, (_, i) => {
      const symbol = CODE_LENGTH_CODE_ORDER[i]!
      return { symbol, value: clLengths[symbol]! }
    }),
    currentReadIndex: step.type === 'webp:cl-length' ? step.readIndex : -1,
    table,
    highlightSymbol,
    highlightCode,
  }
})

/** The max_symbol truncation of the code being built, when the encoder
 *  set one (read off the finished code-table step). */
const constructionMaxSymbol = computed(() => {
  const step = stepInGroup.value
  if (
    !step ||
    (step.type !== 'webp:cl-length' &&
      step.type !== 'webp:code-length' &&
      step.type !== 'webp:code-length-repeat')
  ) {
    return undefined
  }
  const tableStepIndex = props.block.tableSteps[step.which]
  if (tableStepIndex === undefined) return undefined
  const s = model.value?.steps[tableStepIndex]
  return s?.type === 'webp:code-table' ? s.maxSymbol : undefined
})

// ---------------------------------------------------------------------------
// The current backward reference's prefix-coding math.
// ---------------------------------------------------------------------------

/** The VP8L prefix-coding split of a value: base + extra bits. */
function prefixBase(code: number): { base: number; extra: number } {
  if (code < 4) return { base: code + 1, extra: 0 }
  const extra = (code - 2) >> 1
  const offset = (2 + (code & 1)) << extra
  return { base: offset + 1, extra }
}

const currentCopy = computed(() => {
  const step = stepInGroup.value
  if (!step || step.type !== 'webp:pixel:copy') return null
  const len = prefixBase(step.lengthSymbol)
  const dist = prefixBase(step.distSymbol)
  return { step, len, dist }
})

const stepCount = computed(() => {
  // The group's own reading steps (its stepEnd may span the pixel data).
  const m = model.value
  if (!m) return props.block.stepEnd - props.block.stepStart
  let last = props.block.stepStart
  for (const which of WHICH_ORDER) {
    const idx = props.block.tableSteps[which]
    if (idx !== undefined) last = Math.max(last, idx)
  }
  return last + 1 - props.block.stepStart
})

void currentStep
</script>

<template>
  <div data-testid="webp-block-detail" class="flex flex-col gap-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <p class="text-sm text-slate-300">
        Prefix code group
        <span class="font-bold text-sky-300">#{{ block.index }}</span>
        of {{ IMAGE_LABELS[block.image] ?? block.image }}
        <span class="text-slate-500"> · {{ stepCount }} steps building its five codes</span>
      </p>
      <button
        type="button"
        class="rounded border border-slate-700 px-2 py-1 text-xs text-slate-400 transition-colors hover:bg-slate-800"
        @click="timeline.pause(); timeline.goTo(block.stepStart)"
      >
        jump to the code reading
      </button>
    </div>

    <p class="text-xs text-slate-500">
      Every pixel decodes through five prefix codes, in bitstream order: green
      (doubling as the length/cache selector), then red, blue and alpha for
      literals — the distance code only for backward references. A group with
      a single-leaf code reads those symbols with <em>zero</em> bits. The
      sub-images the decoder walks before the main image (the transform
      maps, the entropy image, the palette) each bring their own group,
      shown here too. The tables below highlight the symbol the current step
      decodes; scrub the timeline over pixels to watch the selection follow
      the spatially variant groups.
    </p>

    <!-- The current backward reference, prefix-decoded step by step. -->
    <section
      v-if="currentCopy"
      class="rounded-xl border border-amber-900/50 bg-amber-950/20 p-3 font-mono text-[11px] leading-relaxed text-amber-200"
      data-testid="webp-copy-math"
    >
      <p class="mb-1 font-sans text-[10px] uppercase tracking-wider text-amber-500">
        the current backward reference, code by code
      </p>
      <p>
        length: green code {{ currentCopy.step.lengthSymbol }}
        <template v-if="currentCopy.len.extra > 0">
          (values {{ currentCopy.len.base.toLocaleString() }}–{{ (currentCopy.len.base + (1 << currentCopy.len.extra) - 1).toLocaleString() }})
          + {{ currentCopy.len.extra }} extra bits (raw {{ currentCopy.step.lengthExtraRaw }})
        </template>
        → length {{ currentCopy.step.length }}
      </p>
      <p>
        distance: code {{ currentCopy.step.distSymbol }}
        <template v-if="currentCopy.dist.extra > 0">
          (codes {{ currentCopy.dist.base.toLocaleString() }}–{{ (currentCopy.dist.base + (1 << currentCopy.dist.extra) - 1).toLocaleString() }})
          + {{ currentCopy.dist.extra }} extra bits (raw {{ currentCopy.step.distExtraRaw }})
        </template>
        → distance code {{ currentCopy.step.distCode }}
        <template v-if="currentCopy.step.distCode <= 120">
          = 2D offset ({{ planeOffsetOf(currentCopy.step.distCode)?.[0] }}, {{ planeOffsetOf(currentCopy.step.distCode)?.[1] }})
        </template>
        → {{ currentCopy.step.distance }} pixels back
        <template v-if="currentCopy.step.distance < currentCopy.step.length">(overlapping — repeats every {{ currentCopy.step.distance }})</template>
      </p>
    </section>

    <!-- Code construction: stage 1 (the code-length code), then the
         lengths grid filling in as the steps decode. -->
    <section
      v-if="construction && (construction.highlightStart >= 0 || clStage)"
      class="rounded-xl border border-violet-900/50 bg-violet-950/20 p-3"
      data-testid="webp-code-construction"
    >
      <p class="mb-2 text-[10px] uppercase tracking-wider text-violet-400">
        building the {{ CODE_WHICH_NAMES[construction.which] }} code
        <template v-if="clStage">
          — first its code-length code, then {{ construction.written }} of
          {{ construction.lengths.length }} lengths read<template v-if="constructionMaxSymbol">
            (max_symbol {{ constructionMaxSymbol }} — the length list is truncated)</template
          >
        </template>
        <template v-else-if="construction.highlightStart >= 0">
          — {{ construction.written }} of {{ construction.lengths.length }} lengths read<template v-if="constructionMaxSymbol">
            (max_symbol {{ constructionMaxSymbol }} — the length list is truncated)</template
          >
        </template>
      </p>

      <!-- Stage 1: the 19-symbol code-length code (DEFLATE's HCLEN stage):
           numCodes × 3-bit lengths in the permuted order, then the built
           meta-table that decodes every length read below. -->
      <div v-if="clStage" class="mb-3" data-testid="webp-cl-stage">
        <div class="flex flex-wrap gap-1" data-testid="webp-cl-grid">
          <span
            v-for="(cell, i) in clStage.cells"
            :key="i"
            class="flex h-6 min-w-8 flex-col items-center justify-center rounded-[2px] px-1 font-mono text-[10px] leading-none"
            :class="[
              i === clStage.currentReadIndex
                ? 'bg-sky-500 font-bold text-slate-950'
                : i < clStage.read
                  ? 'bg-violet-900/70 text-violet-200'
                  : 'bg-slate-800/60 text-slate-600',
            ]"
            :title="`read ${i + 1}: symbol ${cell.symbol} gets a ${cell.value}-bit code`"
          >
            <span class="text-[8px] opacity-70">{{ cell.symbol }}</span>
            <span>{{ cell.value }}</span>
          </span>
        </div>
        <p class="mt-1 text-[10px] leading-relaxed text-violet-300/80">
          {{ clStage.read }} of {{ clStage.total }} reads of 3 bits each, in the permuted order
          17, 18, 0, 1, 2, … — the small number is the symbol, the large one its code length.
        </p>
        <div v-if="clStage.table" class="mt-2 space-y-1">
          <p class="text-[10px] text-violet-300/80">
            the 19-symbol code-length code those lengths build — every length read below goes
            through it:
          </p>
          <HuffmanTableView
            :table="clStage.table"
            alphabet="cl"
            :highlight-symbol="clStage.highlightSymbol"
          />
          <HuffmanTree :table="clStage.table" :highlight-code="clStage.highlightCode" />
        </div>
      </div>

      <!-- Stage 2: the code's own lengths. -->
      <div class="flex flex-wrap gap-px">
        <span
          v-for="(len, i) in construction.lengths.slice(0, Math.max(construction.written, 0))"
          :key="i"
          class="flex h-5 min-w-5 items-center justify-center rounded-[1px] px-0.5 font-mono text-[10px]"
          :class="[
            i >= construction.highlightStart && i < construction.highlightStart + construction.highlightLength
              ? 'bg-sky-500 font-bold text-slate-950'
              : len === 0
                ? 'bg-slate-800/60 text-slate-600'
                : 'bg-violet-900/70 text-violet-200',
          ]"
          :title="`symbol ${i}: code length ${len}${len === 0 ? ' (unused)' : ''}`"
        >
          {{ len }}
        </span>
      </div>
      <p class="mt-2 text-[10px] leading-relaxed text-violet-300/80">
        Purple cells carry a code length, dark cells are still unread (or zero). The sky cell is
        the code-length step the timeline is on — scrub through them to watch the table assemble;
        the finished tables below update from the same replay.
      </p>
    </section>

    <div class="grid gap-4 xl:grid-cols-2">
      <div v-for="code in codes" :key="code.which" class="flex flex-col gap-1">
        <h4 class="text-[11px] uppercase tracking-wider text-slate-500">
          {{ CODE_WHICH_NAMES[code.which] }}
        </h4>
        <HuffmanTableView
          v-if="code.table"
          :table="code.table"
          :alphabet="code.which === 'green' ? 'webp-green' : code.which === 'dist' ? 'webp-dist' : 'webp-literal'"
          :highlight-symbol="code.highlightSymbol"
        />
        <p v-else class="rounded-lg border border-red-900/40 bg-red-950/20 p-3 text-xs text-red-300">
          No code-table step found (internal error).
        </p>
        <HuffmanTree v-if="code.table" :table="code.table" :highlight-code="code.highlightCode" />
      </div>
    </div>
  </div>
</template>
