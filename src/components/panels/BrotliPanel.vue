<script setup lang="ts">
import { computed } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { displayChar } from '@/utils/format'
import { BrotliRingReplay, type BrotliRingState } from '@/lib/brotli/replay'
import { CMD_LUT, CONTEXT_LOOKUP } from '@/lib/brotli/tables'
import type { BrContextMapStep, BrHeaderEndStep, BrLiteralStep } from '@/lib/steps'

/**
 * The brotli model view: the literal/distance context maps of the
 * current meta-block, the Huffman tree groups, and the distance ring
 * buffer — all replayed at the timeline cursor.
 */

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => (fileStore.model?.kind === 'brotli' ? fileStore.model : null))

/** Per-step-index snapshots, built once per step log (not per tick). */
interface Scan {
  /** Current meta-block index at each step (-1 before the first). */
  blockAt: Int32Array
  /** Nearest literal context map at-or-before each step. */
  literalMapAt: (BrContextMapStep | null)[]
  /** Nearest distance context map at-or-before each step. */
  distMapAt: (BrContextMapStep | null)[]
  /** Nearest header-end at-or-before each step. */
  headerAt: (BrHeaderEndStep | null)[]
  /** First literal map / distance map / header of each meta-block. */
  firstLiteralMap: Map<number, BrContextMapStep>
  firstDistMap: Map<number, BrContextMapStep>
  firstHeader: Map<number, BrHeaderEndStep>
}

const scan = computed<Scan | null>(() => {
  const steps = model.value?.steps
  if (!steps || steps.length === 0) return null
  const blockAt = new Int32Array(steps.length)
  const literalMapAt: (BrContextMapStep | null)[] = []
  const distMapAt: (BrContextMapStep | null)[] = []
  const headerAt: (BrHeaderEndStep | null)[] = []
  const firstLiteralMap = new Map<number, BrContextMapStep>()
  const firstDistMap = new Map<number, BrContextMapStep>()
  const firstHeader = new Map<number, BrHeaderEndStep>()
  let block = -1
  let literalMap: BrContextMapStep | null = null
  let distMap: BrContextMapStep | null = null
  let header: BrHeaderEndStep | null = null
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!
    if (step.type === 'br:metablock') {
      block = step.blockIndex
      // A new meta-block re-reads everything from scratch.
      literalMap = null
      distMap = null
      header = null
    } else if (step.type === 'br:context-map') {
      if (step.mapKind === 0) {
        literalMap = step
        if (!firstLiteralMap.has(block)) firstLiteralMap.set(block, step)
      } else {
        distMap = step
        if (!firstDistMap.has(block)) firstDistMap.set(block, step)
      }
    } else if (step.type === 'br:header-end') {
      header = step
      if (!firstHeader.has(block)) firstHeader.set(block, step)
    }
    blockAt[i] = block
    literalMapAt[i] = literalMap
    distMapAt[i] = distMap
    headerAt[i] = header
  }
  return { blockAt, literalMapAt, distMapAt, headerAt, firstLiteralMap, firstDistMap, firstHeader }
})

const cursor = computed(() => timeline.current)

const currentBlock = computed(() => {
  const s = scan.value
  if (!s) return -1
  return Math.max(0, s.blockAt[Math.min(cursor.value, s.blockAt.length - 1)] ?? -1)
})

/**
 * The map/header of the current meta-block: the one at-or-before the
 * cursor, falling forward to the meta-block's first read when the
 * cursor sits before it (the tables exist in the log either way).
 */
function pickOf<T extends { blockIndex: number }>(
  atOrBefore: (T | null)[],
  first: Map<number, T>,
): T | null {
  const index = Math.min(cursor.value, atOrBefore.length - 1)
  const entry = atOrBefore[index]
  if (entry && entry.blockIndex === currentBlock.value) return entry
  return first.get(currentBlock.value) ?? null
}

const literalMap = computed(() => {
  const s = scan.value
  return s ? pickOf(s.literalMapAt, s.firstLiteralMap) : null
})
const distMap = computed(() => {
  const s = scan.value
  return s ? pickOf(s.distMapAt, s.firstDistMap) : null
})
const header = computed(() => {
  const s = scan.value
  return s ? pickOf(s.headerAt, s.firstHeader) : null
})

/** The current literal (or the nearest one at-or-before the cursor). */
const currentLiteral = computed<BrLiteralStep | null>(() => {
  const steps = model.value?.steps
  if (!steps) return null
  for (let i = Math.min(cursor.value, steps.length - 1); i >= 0; i--) {
    const step = steps[i]
    if (step?.type === 'br:literal') {
      // Only literals of the current meta-block make sense here.
      if (currentBlock.value < 0 || step.blockIndex === currentBlock.value) return step
      return null
    }
    if (step?.type === 'br:metablock') break
  }
  return null
})

/** The p1/p2 bytes that selected the current literal's context. */
const contextBytes = computed(() => {
  const literal = currentLiteral.value
  const output = fileStore.scopeOutput
  if (!literal || literal.outputStart < 1) return null
  const p1 = output[literal.outputStart - 1] ?? 0
  const p2 = literal.outputStart >= 2 ? output[literal.outputStart - 2] : 0
  return { p1, p2 }
})

const TREE_COLORS = ['#38bdf8', '#a78bfa', '#34d399', '#fb7185', '#fbbf24', '#2dd4bf', '#f472b6', '#94a3b8']

function treeColor(index: number): string {
  return TREE_COLORS[index % TREE_COLORS.length] ?? '#94a3b8'
}

/** Literal context map cells with the current context flagged. */
const literalCells = computed(() => {
  const map = literalMap.value
  if (!map) return []
  const active = currentLiteral.value?.context ?? -1
  return Array.from({ length: map.size }, (_, context) => ({
    context,
    tree: map.map[context] ?? 0,
    active: context === active,
    isCurrentTree: currentLiteral.value !== null && (map.map[context] ?? 0) === currentLiteral.value.htreeIndex,
  }))
})

const distCells = computed(() => {
  const map = distMap.value
  if (!map) return []
  const cmd = timeline.currentStep
  const active =
    cmd?.type === 'br:command' && currentBlock.value >= 0 && cmd.blockIndex === currentBlock.value
      ? (CMD_LUT[cmd.cmdCode]?.context ?? -1)
      : -1
  return Array.from({ length: map.size }, (_, context) => ({
    context,
    tree: map.map[context] ?? 0,
    active: context === active,
  }))
})

/** Context-mode name for the current literal block type. */
const contextModeName = computed(() => {
  const h = header.value
  if (!h) return null
  const names = ['LSB6 (low 6 bits of the last byte)', 'MSB6 (high 6 bits)', 'UTF8 (text-tuned)', 'SIGN (signed-tuned)']
  return h.contextModes.map((m) => names[m] ?? '?')
})

// ---- distance ring buffer ----

const ringReplay = computed(() => {
  const steps = model.value?.steps
  return steps ? new BrotliRingReplay(steps) : null
})

const ring = computed<BrotliRingState | null>(() => ringReplay.value?.at(cursor.value) ?? null)

/** The ring in age order: [last, 2nd-last, 3rd-last, 4th-last]. */
const ringAges = computed(() => (ring.value ? BrotliRingReplay.ageOrder(ring.value) : []))

/** Which ring slot the current distance step references, if any. */
const referencedAge = computed(() => {
  const step = timeline.currentStep
  if (!step || step.type !== 'br:distance' || step.code > 3) return -1
  return step.code
})

// ---- tree groups ----

interface TreeRow {
  stepIndex: number
  group: string
  treeIndex: number
  kind: 'simple' | 'complex'
  label: string
  active: boolean
}

const treeRows = computed<TreeRow[]>(() => {
  const steps = model.value?.steps
  if (!steps || currentBlock.value < 0) return []
  const current = timeline.currentStep
  const rows: TreeRow[] = []
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]
    if (step?.type !== 'br:tree') continue
    if (step.blockIndex !== currentBlock.value) continue
    let label: string
    if (step.kind === 'simple') {
      const syms = step.simpleSymbols ?? []
      label =
        syms.length <= 4
          ? syms.map((s) => (s >= 32 && s < 127 ? displayChar(s) : s.toString())).join(' ')
          : `${syms.length} symbols`
    } else {
      let count = 0
      if (step.lengths) for (const l of step.lengths) if (l > 0) count++
      label = `${count} symbols`
    }
    rows.push({
      stepIndex: i,
      group: step.group,
      treeIndex: step.treeIndex,
      kind: step.kind,
      label,
      active: current?.type === 'br:tree' && current === step,
    })
  }
  return rows
})

const treeGroups = computed(() => {
  const groups: { group: string; trees: TreeRow[] }[] = []
  for (const row of treeRows.value) {
    let entry = groups.find((g) => g.group === row.group)
    if (!entry) {
      entry = { group: row.group, trees: [] }
      groups.push(entry)
    }
    entry.trees.push(row)
  }
  return groups
})

function goToStep(stepIndex: number): void {
  timeline.goTo(stepIndex)
}

/** Context id derivation shown next to the current literal. */
const contextDerivation = computed(() => {
  const bytes = contextBytes.value
  const literal = currentLiteral.value
  if (!bytes || !literal) return null
  const mode = header.value?.contextModes[0] ?? 2
  const lut = CONTEXT_LOOKUP.subarray((mode & 3) << 9)
  const c1 = lut[bytes.p1]!
  const c2 = lut[256 + bytes.p2]!
  return { p1: bytes.p1, p2: bytes.p2, c1, c2, context: c1 | c2, mode: mode & 3 }
})
</script>

<template>
  <div v-if="model" data-testid="brotli-panel" class="space-y-4 overflow-y-auto p-4">
    <!-- meta-block summary -->
    <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
      <div class="flex flex-wrap items-baseline justify-between gap-2">
        <h3 class="text-sm font-bold text-slate-200">
          Meta-block #{{ currentBlock >= 0 ? currentBlock : 0 }}
        </h3>
        <p v-if="header" class="font-mono text-[10px] text-slate-500">
          NPOSTFIX {{ header.npostfix }} · NDIRECT {{ header.ndirect }} ·
          {{ literalMap?.numTrees ?? 1 }} literal trees
        </p>
      </div>
      <p v-if="contextModeName" class="mt-1 text-xs text-slate-400">
        Context modes:
        <span class="font-mono text-slate-300">{{ contextModeName.join(' · ') }}</span>
      </p>
      <p class="mt-1 text-xs leading-relaxed text-slate-500">
        Every literal is decoded through a tree chosen by the previous two output bytes —
        the context map below decides which tree each context uses.
      </p>
    </section>

    <!-- literal context map -->
    <section v-if="literalMap" class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
      <div class="flex items-baseline justify-between">
        <h3 class="text-sm font-bold text-slate-200">Literal context map (64 contexts)</h3>
        <p class="font-mono text-[10px] text-slate-500">
          {{ literalMap.numTrees }} tree{{ literalMap.numTrees === 1 ? '' : 's' }}
          <template v-if="literalMap.imtf"> · inverse MTF</template>
        </p>
      </div>
      <div class="mt-3 grid w-fit grid-cols-8 gap-0.5">
        <div
          v-for="cell in literalCells"
          :key="cell.context"
          class="relative flex h-8 w-8 items-center justify-center font-mono text-[10px]"
          :class="cell.active ? 'outline outline-2 outline-white' : ''"
          :style="{ backgroundColor: treeColor(cell.tree) + (cell.isCurrentTree ? '' : '55') }"
          :title="`context ${cell.context} → tree ${cell.tree}`"
        >
          {{ cell.tree }}
        </div>
      </div>
      <div class="mt-2 flex flex-wrap items-center gap-2 text-[10px] text-slate-500">
        <span
          v-for="t in literalMap.numTrees"
          :key="t"
          class="flex items-center gap-1"
        >
          <span class="inline-block h-2.5 w-2.5 rounded-sm" :style="{ backgroundColor: treeColor(t - 1) }" />
          tree {{ t - 1 }}
        </span>
        <span>· cell shade = the current literal's tree</span>
      </div>
      <p
        v-if="contextDerivation && currentLiteral"
        class="mt-3 font-mono text-xs leading-relaxed text-slate-400"
      >
        p1=<span class="text-slate-200">{{ displayChar(contextDerivation.p1 ?? 0) }}</span> (0x{{ (contextDerivation.p1 ?? 0).toString(16) }}) ·
        p2=<span class="text-slate-200">{{ displayChar(contextDerivation.p2 ?? 0) }}</span> (0x{{ (contextDerivation.p2 ?? 0).toString(16) }}) →
        c1={{ contextDerivation.c1 }} | c2={{ contextDerivation.c2 }} =
        <span class="text-white">context {{ contextDerivation.context }}</span>
        → tree <span class="text-white">{{ currentLiteral.htreeIndex }}</span>
      </p>
    </section>

    <!-- distance context map + ring buffer -->
    <section class="grid gap-4 lg:grid-cols-2">
      <div v-if="distMap" class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <h3 class="text-sm font-bold text-slate-200">Distance context map (4)</h3>
        <p class="mt-1 text-xs text-slate-500">
          Each command's copy length class picks one of {{ distMap.numTrees }} distance trees.
        </p>
        <div class="mt-3 flex gap-1">
          <div
            v-for="cell in distCells"
            :key="cell.context"
            class="flex h-10 flex-1 items-center justify-center font-mono text-[10px]"
            :class="cell.active ? 'outline outline-2 outline-white' : ''"
            :style="{ backgroundColor: treeColor(cell.tree) }"
            :title="`distance context ${cell.context} → tree ${cell.tree}`"
          >
            {{ cell.tree }}
          </div>
        </div>
      </div>

      <div class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <h3 class="text-sm font-bold text-slate-200">Distance ring buffer</h3>
        <p class="mt-1 text-xs text-slate-500">
          The last four distances; short codes 0-3 reference them without spending bits.
        </p>
        <div class="mt-3 grid grid-cols-4 gap-1">
          <div
            v-for="(distance, age) in ringAges"
            :key="age"
            class="rounded-lg border p-2 text-center"
            :class="
              referencedAge === age
                ? 'border-white bg-sky-950'
                : 'border-slate-700 bg-slate-900'
            "
          >
            <p class="text-[9px] uppercase tracking-wide text-slate-500">
              {{ ['last', '2nd', '3rd', '4th'][age] }}
            </p>
            <p class="mt-0.5 font-mono text-sm" :class="referencedAge === age ? 'text-white' : 'text-slate-300'">
              {{ distance }}
            </p>
          </div>
        </div>
      </div>
    </section>

    <!-- tree groups -->
    <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
      <h3 class="text-sm font-bold text-slate-200">Huffman trees of this meta-block</h3>
      <p class="mt-1 text-xs text-slate-500">
        Complex codes are read through a code-length meta-code; simple codes list their symbols.
        Click a tree to jump to its read.
      </p>
      <div class="mt-3 space-y-3">
        <div v-for="group in treeGroups" :key="group.group">
          <p class="text-[10px] uppercase tracking-wider text-slate-500">{{ group.group }}</p>
          <div class="mt-1 flex flex-wrap gap-1.5">
            <button
              v-for="tree in group.trees"
              :key="tree.stepIndex"
              class="rounded-lg border px-2 py-1 text-left font-mono text-[11px] transition-colors"
              :class="
                tree.active
                  ? 'border-sky-400 bg-sky-950 text-white'
                  : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-sky-600'
              "
              :style="{ borderLeftColor: treeColor(tree.treeIndex), borderLeftWidth: '3px' }"
              :title="`${tree.group} tree ${tree.treeIndex} (${tree.kind})`"
              @click="goToStep(tree.stepIndex)"
            >
              <span class="text-slate-500">#{{ tree.treeIndex }}</span>
              {{ tree.label }}
            </button>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>
