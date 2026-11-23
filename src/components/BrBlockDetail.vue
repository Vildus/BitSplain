<script setup lang="ts">
import { computed, ref } from 'vue'

import type { BrMetablockModel } from '@/lib/brotli/brotli-model'
import { distanceLut } from '@/lib/brotli/decode-brotli'
import { buildCanonicalCode } from '@/lib/brotli/huffman'
import { CMD_LUT } from '@/lib/brotli/tables'
import { useTimelineStore } from '@/stores/timeline-store'
import { displayChar } from '@/utils/format'
import type { BrSimpleSymbolStep, BrTreeStep, DecodeStep } from '@/lib/steps'

/**
 * Blocks & Codes for brotli: the meta-block's Huffman trees as real
 * tables — the code-length meta-code, the symbol code-length sequence
 * (filling in as you scrub its read steps), and the final canonical
 * codes per symbol with live highlighting of the symbol being decoded.
 */

const props = defineProps<{ block: BrMetablockModel }>()
const timeline = useTimelineStore()

interface TreeEntry {
  code: string
  symbol: number
  length: number
  meaning: string
}

interface TreeRow {
  stepIndex: number
  step: BrTreeStep
  group: string
  treeIndex: number
  kind: 'simple' | 'complex'
  entries: TreeEntry[]
  metaEntries: { symbol: number; length: number; code: string }[]
}

// ---- helpers -------------------------------------------------------------

function describeByte(byte: number): string {
  return `0x${byte.toString(16).padStart(2, '0')} ${displayChar(byte)}`
}

function distanceShortMeaning(code: number): string {
  const names = ['last distance', '2nd-last distance', '3rd-last distance', '4th-last distance']
  if (code <= 3) return names[code]!
  return `ring distance + delta (code ${code})`
}

/** Symbol semantics depend on the tree's group. */
function symbolMeaning(symbol: number, group: string): string {
  if (group === 'literal') return `literal ${describeByte(symbol)}`
  if (group === 'insert-copy') {
    const v = CMD_LUT[symbol]
    if (!v) return '?'
    return `insert ${v.insertLenOffset}+${v.insertLenExtraBits}b · copy ${v.copyLenOffset}+${v.copyLenExtraBits}b${
      v.distanceCode >= 0 ? ' · implicit distance' : ''
    }`
  }
  if (group === 'distance') {
    if (symbol < 16) return distanceShortMeaning(symbol)
    const lut = distanceLut(header.value?.npostfix ?? 0, header.value?.ndirect ?? 0, 16 + 16)
    const extra = lut.extraBits[symbol] ?? 0
    const offset = lut.offsets[symbol] ?? 0
    return `distance ${offset}${extra ? ` +${extra}b` : ''}`
  }
  if (group.includes('block-type')) return `block type code ${symbol}`
  if (group.includes('block-length')) return `block length prefix ${symbol}`
  if (group.includes('context map')) return `context map symbol ${symbol}`
  return `symbol ${symbol}`
}

function entry(symbol: number, length: number, code: string, group: string): TreeEntry {
  return { symbol, length, code, meaning: symbolMeaning(symbol, group) }
}

/**
 * Canonical code strings from lengths (symbols sorted by value within
 * each length — the meta-code's assignment rule).
 */
function canonicalCodeStrings(lengths: Uint8Array): string[] {
  const code = buildCanonicalCode(lengths)
  const out: string[] = new Array(lengths.length).fill('')
  let k = 0
  for (let length = 1; length <= 15; length++) {
    const count = code.firstIndex[length + 1]! - code.firstIndex[length]!
    for (let i = 0; i < count; i++) {
      const symbol = code.sorted[k]!
      out[symbol] = (code.firstCode[length]! + i).toString(2).padStart(length, '0')
      k++
    }
  }
  return out
}

// ---- data ----------------------------------------------------------------

const header = computed(() => {
  const steps = timeline.steps
  for (let i = props.block.stepStart; i < props.block.stepEnd && i < steps.length; i++) {
    const step = steps[i]
    if (step?.type === 'br:header-end') return step
  }
  return null
})

function buildTreeRow(step: BrTreeStep, stepIndex: number): TreeRow {
  const metaEntries: { symbol: number; length: number; code: string }[] = []
  if (step.kind === 'complex' && step.metaLengths) {
    const codes = canonicalCodeStrings(step.metaLengths)
    for (let symbol = 0; symbol < step.metaLengths.length; symbol++) {
      metaEntries.push({ symbol, length: step.metaLengths[symbol]!, code: codes[symbol] ?? '' })
    }
  }

  const entries: TreeEntry[] = []
  const group = step.group
  if (step.kind === 'simple' && step.simpleSymbols) {
    // Reconstruct the assignment from the read-order rules.
    const syms = step.simpleSymbols
    if (syms.length === 1) {
      entries.push(entry(syms[0]!, 0, '— (0 bits)', group))
    } else if (syms.length === 2) {
      const [a, b] = syms[0]! < syms[1]! ? [syms[0]!, syms[1]!] : [syms[1]!, syms[0]!]
      entries.push(entry(a, 1, '0', group), entry(b, 1, '1', group))
    } else if (syms.length === 3) {
      const [b, c] = syms[1]! < syms[2]! ? [syms[1]!, syms[2]!] : [syms[2]!, syms[1]!]
      entries.push(entry(syms[0]!, 1, '0', group), entry(b, 2, '10', group), entry(c, 2, '11', group))
    } else if (step.treeSelect === 0) {
      const sorted = [...syms].sort((x, y) => x - y)
      for (let k = 0; k < 4; k++) entries.push(entry(sorted[k]!, 2, k.toString(2).padStart(2, '0'), group))
    } else {
      const [c, d] = syms[2]! < syms[3]! ? [syms[2]!, syms[3]!] : [syms[3]!, syms[2]!]
      entries.push(
        entry(syms[0]!, 1, '0', group),
        entry(syms[1]!, 2, '10', group),
        entry(c, 3, '110', group),
        entry(d, 3, '111', group),
      )
    }
  } else if (step.lengths && step.order) {
    // Codes within a length are assigned in appearance order.
    const byLength: number[][] = Array.from({ length: 16 }, () => [])
    for (const sym of step.order) byLength[step.lengths[sym]!]!.push(sym)
    for (let length = 1; length <= 15; length++) {
      const symbolsOfLength = byLength[length]!
      if (symbolsOfLength.length === 0) continue
      const base = firstCodeOf(step.lengths, step.order, length)
      for (let k = 0; k < symbolsOfLength.length; k++) {
        const sym = symbolsOfLength[k]!
        entries.push(entry(sym, length, (base + k).toString(2).padStart(length, '0'), group))
      }
    }
    entries.sort((a, b) => a.symbol - b.symbol)
  }
  return { stepIndex, step, group, treeIndex: step.treeIndex, kind: step.kind, entries, metaEntries }
}

/** First canonical code of a given length under appearance-order assignment. */
function firstCodeOf(lengths: Uint8Array, _order: number[], targetLength: number): number {
  const counts = new Int32Array(17)
  for (let i = 0; i < lengths.length; i++) counts[lengths[i]!]!++
  let code = 0
  for (let length = 1; length < targetLength; length++) {
    code = (code + counts[length - 1]!) << 1
  }
  code = (code + counts[targetLength - 1]!) << 1
  return code
}

/** All br:tree steps of this meta-block, with their tables built. */
const trees = computed<TreeRow[]>(() => {
  const rows: TreeRow[] = []
  const steps = timeline.steps
  for (let i = props.block.stepStart; i < props.block.stepEnd && i < steps.length; i++) {
    const step = steps[i]
    if (step?.type !== 'br:tree') continue
    rows.push(buildTreeRow(step, i))
  }
  return rows
})

// ---- tree selection ------------------------------------------------------

const pickedStepIndex = ref<number | null>(null)

/** Which (group, treeIndex) the current step decodes through. */
function treeOfStep(step: DecodeStep | null): TreeRow | null {
  if (!step) return null
  let group: string | null = null
  let treeIndex = -1
  if (step.type === 'br:literal') {
    group = 'literal'
    treeIndex = step.htreeIndex
  } else if (step.type === 'br:command') {
    group = 'insert-copy'
    treeIndex = step.htreeIndex
  } else if (step.type === 'br:distance') {
    group = 'distance'
    treeIndex = step.htreeIndex
  } else if (
    step.type === 'br:tree' ||
    step.type === 'br:meta-length' ||
    step.type === 'br:code-length' ||
    step.type === 'br:code-length-repeat' ||
    step.type === 'br:simple-symbol'
  ) {
    group = step.group
    treeIndex = step.treeIndex
  }
  if (group === null) return null
  return trees.value.find((t) => t.group === group && t.treeIndex === treeIndex) ?? null
}

const selectedTree = computed<TreeRow | null>(() => {
  const match = treeOfStep(timeline.currentStep)
  if (match) return match
  if (pickedStepIndex.value !== null) {
    const picked = trees.value.find((t) => t.stepIndex === pickedStepIndex.value)
    if (picked) return picked
  }
  return trees.value[0] ?? null
})

function pickTree(stepIndex: number): void {
  pickedStepIndex.value = stepIndex
  timeline.goTo(stepIndex)
}

// ---- live highlight ------------------------------------------------------

/** The symbol the current step decoded / is defining, if any. */
const highlightedSymbol = computed<number | null>(() => {
  const step = timeline.currentStep
  if (!step) return null
  if (step.type === 'br:literal') return step.byte
  if (step.type === 'br:command') return step.cmdCode
  if (step.type === 'br:distance') return step.code
  if (step.type === 'br:code-length') return step.symbolIndex
  if (step.type === 'br:code-length-repeat') return step.firstSymbol
  return null
})

const highlightedMetaSymbol = computed<number | null>(() => {
  const step = timeline.currentStep
  return step?.type === 'br:meta-length' ? step.symbol : null
})

// ---- code-length fill-in replay -----------------------------------------

interface LengthCell {
  symbol: number
  length: number
  /** Step index that assigned this length (-1 = not yet at the cursor). */
  stepIndex: number
}

/**
 * The symbol code lengths of the selected tree AS OF the cursor —
 * replaying the tree's br:code-length / repeat steps shows the table
 * filling in while scrubbing.
 */
const fillIn = computed<{ cells: LengthCell[]; alphabetSize: number } | null>(() => {
  const tree = selectedTree.value
  if (!tree || tree.kind !== 'complex' || !tree.step.lengths) return null
  const alphabetSize = tree.step.lengths.length
  const cells: LengthCell[] = Array.from({ length: alphabetSize }, (_, symbol) => ({
    symbol,
    length: 0,
    stepIndex: -1,
  }))
  const cursor = timeline.current
  for (const { step, index } of orderedSubSteps.value) {
    if (index > cursor) continue
    if (step.type === 'br:code-length') {
      cells[step.symbolIndex] = { symbol: step.symbolIndex, length: step.length, stepIndex: index }
    } else if (step.type === 'br:code-length-repeat') {
      for (let s = step.firstSymbol; s < step.lastSymbol && s < alphabetSize; s++) {
        cells[s] = { symbol: s, length: step.length, stepIndex: index }
      }
    }
  }
  return { cells, alphabetSize }
})

/** Sub-steps in step-index order with their indices attached. */
const orderedSubSteps = computed<{ step: DecodeStep; index: number }[]>(() => {
  const tree = selectedTree.value
  if (!tree) return []
  const out: { step: DecodeStep; index: number }[] = []
  const steps = timeline.steps
  for (let i = props.block.stepStart; i < props.block.stepEnd && i < steps.length; i++) {
    const step = steps[i]
    if (!step) continue
    if (
      (step.type === 'br:code-length' ||
        step.type === 'br:code-length-repeat' ||
        step.type === 'br:meta-length' ||
        step.type === 'br:simple-symbol') &&
      step.group === tree.group &&
      step.treeIndex === tree.treeIndex
    ) {
      out.push({ step, index: i })
    }
  }
  return out
})

/** The meta-code lengths as of the cursor (18 cells, read order). */
const metaFillIn = computed<
    { symbol: number; length: number; orderIndex: number; stepIndex: number }[]
  >(() => {
  const tree = selectedTree.value
  if (!tree || tree.kind !== 'complex' || !tree.step.metaLengths) return []
  const cells = Array.from({ length: 18 }, (_, i) => ({
    symbol: 0,
    length: 0,
    orderIndex: i,
    stepIndex: -1,
  }))
  const cursor = timeline.current
  for (const { step, index } of orderedSubSteps.value) {
    if (index > cursor) continue
    if (step.type === 'br:meta-length') {
      cells[step.orderIndex] = {
        symbol: step.symbol,
        length: step.value,
        orderIndex: step.orderIndex,
        stepIndex: index,
      }
    }
  }
  return cells
})

/** Simple-code symbol reads of the selected tree, as of the cursor. */
const simpleReads = computed<BrSimpleSymbolStep[]>(() => {
  const cursor = timeline.current
  const reads: BrSimpleSymbolStep[] = []
  for (const { step, index } of orderedSubSteps.value) {
    if (index > cursor) continue
    if (step.type === 'br:simple-symbol') reads.push(step)
  }
  return reads
})

function goToStep(stepIndex: number): void {
  if (stepIndex >= 0) timeline.goTo(stepIndex)
}

function lengthColor(length: number): string {
  if (length === 0) return 'bg-slate-900 text-slate-700'
  const palette = [
    'bg-sky-950 text-sky-300',
    'bg-emerald-950 text-emerald-300',
    'bg-amber-950 text-amber-300',
    'bg-violet-950 text-violet-300',
    'bg-pink-950 text-pink-300',
  ]
  return palette[(length - 1) % palette.length] ?? 'bg-slate-900'
}

const kindBadge = computed(() => {
  const mb = props.block
  if (mb.isEmpty) return 'empty last'
  if (mb.isMetadata) return 'metadata'
  if (mb.isUncompressed) return 'uncompressed'
  return 'compressed'
})
</script>

<template>
  <section data-testid="br-block-detail" class="space-y-4">
    <!-- meta-block summary -->
    <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
      <div class="flex flex-wrap items-baseline justify-between gap-2">
        <h3 class="text-sm font-bold text-slate-200">
          Meta-block #{{ block.index }}
          <span
            class="ml-2 rounded border border-sky-800 bg-sky-950 px-1.5 py-0.5 text-[10px] font-semibold text-sky-300"
          >
            {{ kindBadge }}
          </span>
          <span
            v-if="block.isLast"
            class="ml-1 rounded border border-amber-800 bg-amber-950 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300"
          >
            ISLAST
          </span>
        </h3>
        <p class="font-mono text-[10px] text-slate-500">
          {{ (block.isMetadata || block.isEmpty ? 0 : block.dataLength).toLocaleString() }} B ·
          steps {{ block.stepStart }}–{{ block.stepEnd }}
          <template v-if="header"> · NPOSTFIX {{ header.npostfix }} · NDIRECT {{ header.ndirect }}</template>
        </p>
      </div>
      <p v-if="header" class="mt-1 text-xs text-slate-400">
        Context modes:
        <span class="font-mono text-slate-300">
          {{ header.contextModes.map((m) => ['LSB6', 'MSB6', 'UTF8', 'SIGN'][m] ?? m).join(' · ') }}
        </span>
      </p>
      <p v-if="block.isUncompressed" class="mt-2 text-xs text-slate-500">
        Uncompressed meta-block — the {{ block.dataLength.toLocaleString() }} bytes are stored raw,
        no Huffman codes. Watch the Output tab instead.
      </p>
      <p v-else-if="block.isMetadata" class="mt-2 text-xs text-slate-500">
        Metadata meta-block — a {{ block.dataLength.toLocaleString() }}-byte comment-like payload,
        skipped by the decoder.
      </p>
    </div>

    <template v-if="trees.length > 0">
      <!-- tree chips -->
      <div class="flex flex-wrap gap-1.5">
        <button
          v-for="tree in trees"
          :key="tree.stepIndex"
          :data-testid="`br-tree-chip-${tree.group}-${tree.treeIndex}`"
          class="rounded-lg border px-2 py-1 text-left font-mono text-[11px] transition-colors"
          :class="
            selectedTree?.stepIndex === tree.stepIndex
              ? 'border-sky-400 bg-sky-950 text-white'
              : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-sky-600'
          "
          @click="pickTree(tree.stepIndex)"
        >
          <span class="text-slate-500">{{ tree.group }} #{{ tree.treeIndex }}</span>
          {{ tree.entries.length }} sym
        </button>
      </div>

      <div v-if="selectedTree" class="grid items-start gap-4 xl:grid-cols-2">
        <div class="min-w-0 space-y-4">
          <!-- the code-length meta-code -->
          <div
            v-if="selectedTree.kind === 'complex' && metaFillIn.length > 0"
            class="rounded-xl border border-slate-800 bg-slate-900/40 p-4"
          >
            <h4 class="text-xs font-bold text-slate-300">
              Code-length meta-code
              <span class="ml-1 font-normal text-slate-500">— the code that describes the code</span>
            </h4>
            <div class="mt-2 grid w-fit grid-cols-9 gap-0.5" data-testid="br-meta-grid">
              <div
                v-for="cell in metaFillIn"
                :key="cell.orderIndex"
                class="flex h-9 w-11 cursor-pointer flex-col items-center justify-center rounded font-mono text-[10px] leading-none"
                :class="[
                  lengthColor(cell.length),
                  highlightedMetaSymbol === cell.symbol ? 'outline outline-2 outline-white' : '',
                ]"
                :title="`symbol ${cell.symbol}: ${cell.length === 0 ? 'absent' : cell.length + ' bits'} — click to jump to its read`"
                @click="goToStep(cell.stepIndex)"
              >
                <span class="text-slate-400">{{ cell.symbol }}</span>
                <span>{{ cell.length || '·' }}</span>
              </div>
            </div>
            <p class="mt-2 text-[10px] text-slate-500">
              In permuted read order (1, 2, 3, 4, 0, 5, 17, …); each value is read through the static
              prefix code. Click a cell to jump to its read.
            </p>
          </div>

          <!-- symbol code lengths filling in -->
          <div v-if="fillIn" class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
            <h4 class="text-xs font-bold text-slate-300">
              Symbol code lengths
              <span class="ml-1 font-normal text-slate-500">— replayed at the cursor</span>
            </h4>
            <div
              class="mt-2 grid w-fit grid-cols-[repeat(16,minmax(0,1fr))] gap-0.5"
              data-testid="br-length-grid"
            >
              <div
                v-for="cell in fillIn.cells"
                :key="cell.symbol"
                class="flex h-7 w-7 cursor-pointer items-center justify-center rounded font-mono text-[10px]"
                :class="[
                  lengthColor(cell.length),
                  highlightedSymbol === cell.symbol ? 'outline outline-2 outline-white' : '',
                ]"
                :title="`symbol ${cell.symbol}: ${cell.length === 0 ? 'not assigned yet' : cell.length + ' bits'} — click to jump to its read`"
                @click="goToStep(cell.stepIndex)"
              >
                {{ cell.length || '·' }}
              </div>
            </div>
            <p class="mt-2 text-[10px] text-slate-500">
              {{ fillIn.alphabetSize }} symbols; repeat operators 16/17 fill whole spans at once.
              Scrub the code-length steps to watch the table build.
            </p>
          </div>

          <!-- simple-code symbol reads -->
          <div
            v-if="selectedTree.kind === 'simple'"
            class="rounded-xl border border-slate-800 bg-slate-900/40 p-4"
          >
            <h4 class="text-xs font-bold text-slate-300">Simple code — symbols read verbatim</h4>
            <ul class="mt-2 space-y-1 font-mono text-xs">
              <li
                v-for="(read, i) in simpleReads"
                :key="i"
                class="flex items-center gap-3 rounded px-2 py-1 text-slate-300"
              >
                <span class="text-slate-500">read {{ read.readIndex + 1 }}</span>
                <span>{{ read.symbol }}</span>
                <span class="text-slate-500">{{ read.maxBits }} bits</span>
              </li>
            </ul>
            <p v-if="selectedTree.step.treeSelect !== undefined" class="mt-2 text-[10px] text-slate-500">
              Tree select = {{ selectedTree.step.treeSelect }} → code lengths
              {{ selectedTree.step.treeSelect === 0 ? '2,2,2,2' : '1,2,3,3' }}
            </p>
          </div>
        </div>

        <!-- the final table -->
        <div class="min-w-0 rounded-xl border border-slate-800 bg-slate-900/40 p-4" data-testid="br-tree-table">
          <h4 class="text-xs font-bold text-slate-300">
            {{ selectedTree.group }} tree #{{ selectedTree.treeIndex }}
            <span class="ml-1 font-normal text-slate-500">
              — {{ selectedTree.entries.length }} symbols with codes
            </span>
          </h4>
          <div class="mt-2 max-h-[60vh] overflow-y-auto rounded-lg border border-slate-800">
            <table class="w-full table-fixed text-left font-mono text-[11px]">
              <thead class="sticky top-0 bg-slate-900 text-[10px] uppercase tracking-wide text-slate-500">
                <tr>
                  <th class="w-16 px-2 py-1">symbol</th>
                  <th class="px-2 py-1">meaning</th>
                  <th class="w-14 px-2 py-1">bits</th>
                  <th class="w-24 px-2 py-1">code</th>
                </tr>
              </thead>
              <tbody>
                <tr
                  v-for="e in selectedTree.entries"
                  :key="e.symbol"
                  :class="
                    highlightedSymbol === e.symbol
                      ? 'bg-sky-950 text-white'
                      : 'text-slate-300 odd:bg-slate-900/40'
                  "
                >
                  <td class="px-2 py-0.5">{{ e.symbol }}</td>
                  <td class="truncate px-2 py-0.5 text-slate-400" :title="e.meaning">{{ e.meaning }}</td>
                  <td class="px-2 py-0.5">{{ e.length || '·' }}</td>
                  <td class="px-2 py-0.5 text-sky-300">{{ e.code }}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </template>
  </section>
</template>
