<script setup lang="ts">
import { computed } from 'vue'

import CodeLengthsView from '@/components/CodeLengthsView.vue'
import HuffmanTableView from '@/components/HuffmanTableView.vue'
import HuffmanTree from '@/components/HuffmanTree.vue'
import { fixedDistLengths, fixedLitLenLengths } from '@/lib/deflate/constants'
import { HuffmanTable } from '@/lib/huffman'
import type { BlockModel } from '@/lib/model'
import { useTimelineStore } from '@/stores/timeline-store'

const props = defineProps<{ block: BlockModel | null }>()

const timeline = useTimelineStore()

/** Fixed-block tables are not stored in the model — derive them on demand. */
const fixedLitLen = HuffmanTable.fromLengths(fixedLitLenLengths()).toInfo('fixed literal/length')
const fixedDist = HuffmanTable.fromLengths(fixedDistLengths()).toInfo('fixed distance')

/** The raw code lengths (from the lengths-complete step) of a dynamic block. */
const codeLengths = computed<{ litLengths: number[]; distLengths: number[] }>(() => {
  const block = props.block
  if (!block || block.type !== 'dynamic') return { litLengths: [], distLengths: [] }
  for (let i = block.stepStart; i < block.stepEnd && i < timeline.steps.length; i++) {
    const step = timeline.steps[i]
    if (step?.type === 'deflate:dynamic:lengths-complete') {
      return { litLengths: step.litLengths, distLengths: step.distLengths }
    }
  }
  return { litLengths: [], distLengths: [] }
})

/** How many combined code-length positions the timeline has revealed. */
const lengthsRevealed = computed<number | undefined>(() => {
  const steps = timeline.steps
  const current = timeline.current
  const block = props.block
  if (!block) return undefined
  let revealed = 0
  for (let i = block.stepStart; i < block.stepEnd && i <= current; i++) {
    const step = steps[i]
    if (!step) continue
    if (step.type === 'deflate:dynamic:code-length') {
      revealed = Math.max(revealed, step.position + 1)
    } else if (step.type === 'deflate:dynamic:code-length-repeat') {
      revealed = Math.max(revealed, step.position + step.repeat)
    }
  }
  return revealed
})

/** The highlighted segment in the lengths grid, if stepping through it. */
const lengthsHighlight = computed<{ start: number; length: number } | null>(() => {
  const step = timeline.steps[timeline.current]
  if (!step) return null
  if (step.type === 'deflate:dynamic:code-length') {
    return { start: step.position, length: 1 }
  }
  if (step.type === 'deflate:dynamic:code-length-repeat') {
    return { start: step.position, length: step.repeat }
  }
  return null
})

/** A code value + length → the display binary, MSB first. */
function binary(code: number, len: number): string {
  return len === 0 ? '' : (code >>> 0).toString(2).padStart(len, '0')
}

/** Look up a symbol's canonical code in a table (for steps that don't carry it). */
function codeForSymbol(
  table: BlockModel['tables']['cl'],
  symbol: number,
): string | undefined {
  return table?.entries.find((e) => e.symbol === symbol)?.codeBinary
}

const blockHighlight = computed(() => {
  const step = timeline.currentStep
  const block = props.block
  if (!step || !block) return {}
  if (!('blockIndex' in step) || step.blockIndex !== block.index) return {}
  switch (step.type) {
    case 'deflate:token:literal':
      return { litlenSymbol: step.symbol, litlenCode: binary(step.code, step.codeLen) }
    case 'deflate:token:match':
      return {
        litlenSymbol: step.lengthSymbol,
        litlenCode: binary(step.lengthCode, step.lengthCodeLen),
        distSymbol: step.distSymbol,
        distCode: binary(step.distCode, step.distCodeLen),
      }
    case 'deflate:eob':
      return { litlenSymbol: 256, litlenCode: step.codeBinary }
    case 'deflate:dynamic:cl-length':
      // Reading a 3-bit code length for a code-length symbol: highlight
      // that symbol's row in the CL table.
      return { clSymbol: step.symbol }
    case 'deflate:dynamic:code-length':
      // The symbol just decoded from the code-length alphabet.
      return { clSymbol: step.symbol, clCode: step.codeBinary }
    case 'deflate:dynamic:code-length-repeat':
      // A repeat operator (16/17/18) is itself a code-length symbol: its
      // op number is the symbol that was decoded, so highlight that.
      return {
        clSymbol: step.op,
        clCode: codeForSymbol(props.block?.tables.cl, step.op),
      }
    default:
      return {}
  }
})

const typeBadgeClass = computed(() => {
  switch (props.block?.type) {
    case 'stored':
      return 'bg-teal-950 text-teal-300 border-teal-800'
    case 'fixed':
      return 'bg-violet-950 text-violet-300 border-violet-800'
    case 'dynamic':
      return 'bg-sky-950 text-sky-300 border-sky-800'
    default:
      return 'bg-slate-800 text-slate-300 border-slate-700'
  }
})
</script>

<template>
  <div v-if="block" data-testid="block-detail" class="space-y-4">
    <!-- Block header card -->
    <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
      <header class="mb-3 flex flex-wrap items-center gap-3">
        <h3 class="text-sm font-bold text-slate-200">Block #{{ block.index }}</h3>
        <span class="rounded border px-2 py-0.5 text-[11px] font-semibold" :class="typeBadgeClass">
          BTYPE = {{ block.type === 'stored' ? '00' : block.type === 'fixed' ? '01' : '10' }}
          ({{ block.type }})
        </span>
        <span
          class="rounded border border-slate-700 bg-slate-800 px-2 py-0.5 text-[11px] font-semibold text-slate-300"
        >
          BFINAL = {{ block.final ? '1 (last in member)' : '0' }}
        </span>
      </header>

      <dl class="grid grid-cols-2 gap-x-8 gap-y-1 font-mono text-xs sm:grid-cols-4">
        <div>
          <dt class="text-slate-500">bit range</dt>
          <dd class="text-slate-300">{{ block.bitStart.toLocaleString() }}–{{ block.bitEnd.toLocaleString() }}</dd>
        </div>
        <div>
          <dt class="text-slate-500">byte range</dt>
          <dd class="text-slate-300">{{ Math.floor(block.bitStart / 8) }}–{{ Math.ceil(block.bitEnd / 8) }}</dd>
        </div>
        <div>
          <dt class="text-slate-500">output range</dt>
          <dd class="text-slate-300">{{ block.outputStart }}–{{ block.outputEnd }}</dd>
        </div>
        <div>
          <dt class="text-slate-500">step range</dt>
          <dd class="text-slate-300">#{{ block.stepStart }}–#{{ block.stepEnd - 1 }}</dd>
        </div>
      </dl>

      <dl class="mt-3 grid grid-cols-2 gap-x-8 gap-y-1 font-mono text-xs sm:grid-cols-4">
        <div>
          <dt class="text-slate-500">literals</dt>
          <dd class="text-emerald-400">{{ block.stats.literals.toLocaleString() }}</dd>
        </div>
        <div>
          <dt class="text-slate-500">matches</dt>
          <dd class="text-amber-400">{{ block.stats.matches.toLocaleString() }}</dd>
        </div>
        <div>
          <dt class="text-slate-500">match bytes</dt>
          <dd class="text-amber-400">{{ block.stats.matchBytes.toLocaleString() }}</dd>
        </div>
        <div>
          <dt class="text-slate-500">output bytes</dt>
          <dd class="text-sky-300">{{ block.stats.outputBytes.toLocaleString() }}</dd>
        </div>
      </dl>
    </section>

    <!-- Stored block specifics -->
    <section v-if="block.type === 'stored'" class="rounded-xl border border-teal-900/50 bg-teal-950/20 p-4 text-xs text-teal-200">
      <p class="mb-2 font-semibold">Stored block (BTYPE = 00)</p>
      <p class="leading-relaxed text-teal-300/80">
        No compression at all: after the 3 header bits the stream is padded to a byte boundary,
        then LEN and NLEN (the one's complement of LEN) are stored, followed by LEN raw bytes
        copied verbatim into the output. Use it to see the exact bytes on disk.
      </p>
    </section>

    <!-- Fixed Huffman -->
    <section v-else-if="block.type === 'fixed'" class="space-y-4">
      <p class="rounded-xl border border-violet-900/50 bg-violet-950/20 p-4 text-xs leading-relaxed text-violet-200/80">
        Fixed Huffman codes (RFC 1951 §3.2.6): the literal/length and distance code tables are
        hard-coded in the spec, so the block header is only 3 bits. Symbols 0–143 and 280–287 use
        8-bit codes, 144–255 use 9-bit codes, 256–279 use 7-bit codes; all 32 distance slots use
        5-bit codes.
      </p>
      <div class="grid gap-4 xl:grid-cols-2">
        <div class="space-y-2">
          <HuffmanTableView :table="fixedLitLen" alphabet="litlen" :highlight-symbol="blockHighlight.litlenSymbol" />
          <HuffmanTree :table="fixedLitLen" :highlight-code="blockHighlight.litlenCode" />
        </div>
        <div class="space-y-2">
          <HuffmanTableView :table="fixedDist" alphabet="dist" :highlight-symbol="blockHighlight.distSymbol" />
          <HuffmanTree :table="fixedDist" :highlight-code="blockHighlight.distCode" />
        </div>
      </div>
    </section>

    <!-- Dynamic Huffman -->
    <section v-else-if="block.type === 'dynamic' && block.tables.litlen" class="space-y-5">
      <p class="rounded-xl border border-sky-900/50 bg-sky-950/20 p-4 text-xs leading-relaxed text-sky-200/80">
        Dynamic Huffman codes (RFC 1951 §3.2.7): the block first states how many codes to expect
        (HLIT = {{ block.tables.hlit }}, HDIST = {{ block.tables.hdist }}) and how many code-length
        codes follow (HCLEN = {{ block.tables.hclen }}). Those HCLEN 3-bit lengths build a Huffman
        table over the 19-symbol code-length alphabet, which is then used to decode the HLIT+HDIST
        code lengths below — the tables that describe themselves.
      </p>

      <div class="space-y-2">
        <h4 class="text-xs font-semibold uppercase tracking-wider text-slate-500">
          step 1 — code-length alphabet (HCLEN = {{ block.tables.hclen }} × 3 bits)
        </h4>
        <div class="grid gap-4 xl:grid-cols-2">
          <div class="space-y-2">
            <HuffmanTableView
              v-if="block.tables.cl"
              :table="block.tables.cl"
              alphabet="cl"
              :highlight-symbol="blockHighlight.clSymbol"
            />
          </div>
          <HuffmanTree v-if="block.tables.cl" :table="block.tables.cl" :highlight-code="blockHighlight.clCode" />
        </div>
      </div>

      <div v-if="block.tables.litlen" class="space-y-2">
        <h4 class="text-xs font-semibold uppercase tracking-wider text-slate-500">
          step 2 — the code lengths written with that alphabet
        </h4>
        <p class="text-[11px] leading-relaxed text-slate-500">
          Operators 16 (copy previous ×3–6), 17 (zeros ×3–10) and 18 (zeros ×11–138) run-length
          encode the sequences; walk the timeline's "Huffman tables" steps to watch them being read.
        </p>
        <CodeLengthsView
          :lit-lengths="codeLengths.litLengths"
          :dist-lengths="codeLengths.distLengths"
          :hlit="block.tables.hlit ?? 0"
          :hdist="block.tables.hdist ?? 0"
          :revealed-count="lengthsRevealed"
          :highlight-start="lengthsHighlight?.start"
          :highlight-length="lengthsHighlight?.length"
        />
      </div>

      <div class="space-y-2">
        <h4 class="text-xs font-semibold uppercase tracking-wider text-slate-500">
          step 3 — the final canonical tables
        </h4>
        <div class="grid gap-4 xl:grid-cols-2">
          <div class="space-y-2">
            <HuffmanTableView
              :table="block.tables.litlen"
              alphabet="litlen"
              :highlight-symbol="blockHighlight.litlenSymbol"
            />
            <HuffmanTree :table="block.tables.litlen" :highlight-code="blockHighlight.litlenCode" />
          </div>
          <div v-if="block.tables.dist" class="space-y-2">
            <HuffmanTableView
              :table="block.tables.dist"
              alphabet="dist"
              :highlight-symbol="blockHighlight.distSymbol"
            />
            <HuffmanTree :table="block.tables.dist" :highlight-code="blockHighlight.distCode" />
          </div>
        </div>
      </div>
    </section>
  </div>

  <div v-else data-testid="block-detail-empty" class="p-8 text-sm text-slate-500">
    No block selected — pick one in the sidebar.
  </div>
</template>
