<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'

import HuffmanTableView from '@/components/HuffmanTableView.vue'
import HuffmanTree from '@/components/HuffmanTree.vue'
import { codebookTableEntries, codebookValues, type VorbisCodebook } from '@/lib/vorbis/codebook'
import {
  vorbisCodebookRoleLabel,
  type VorbisCodebookUse,
} from '@/lib/vorbis/codebook-use'
import type { HuffmanTableInfo } from '@/lib/huffman'

const props = withDefaults(
  defineProps<{
    codebook: VorbisCodebook
    /** The codebook read under the timeline, if this book is the one read. */
    use?: VorbisCodebookUse | null
    /** AAC's table/tree split: the parent places each part in its own slot. */
    part?: 'all' | 'table' | 'tree'
    /** False while the view is held on a step that reads no codeword. */
    active?: boolean
    /** Why the view is deactivated (raw floor posts, coupling, …). */
    note?: string
    /** A setup-header codebook step has a book but no code path. */
    setup?: boolean
  }>(),
  { part: 'all', active: false, note: '', setup: false, use: null },
)

const root = ref<HTMLElement | null>(null)

const table = computed<HuffmanTableInfo>(() => ({
  entries: codebookTableEntries(props.codebook),
  symbolCount: props.codebook.usedEntries,
  complete: true,
  empty: props.codebook.usedEntries === 0,
  alphabet: `Vorbis codebook ${props.codebook.index}`,
}))

const currentCode = computed(() => {
  const use = props.use
  if (!props.active || !use || use.book !== props.codebook.index || use.codeLen <= 0) return ''
  return use.code.toString(2).padStart(use.codeLen, '0')
})
const currentSymbol = computed(() => {
  const use = props.use
  if (!props.active || !use || use.book !== props.codebook.index) return undefined
  return use.entry
})

const heading = computed(() => {
  const cb = props.codebook
  if (props.setup) return `setup codebook ${cb.index}`
  const use = props.use
  if (props.active && use && use.book === cb.index) {
    return `${vorbisCodebookRoleLabel(use.role)} · book ${cb.index}`
  }
  return `codebook ${cb.index} · held`
})

const readout = computed(() => {
  const use = props.use
  if (props.setup) {
    return `${props.codebook.entries} entries · ${props.codebook.dimensions}D · lookup ${props.codebook.lookupType}`
  }
  if (props.active && use && use.book === props.codebook.index) {
    const code = use.codeLen > 0 ? use.code.toString(2).padStart(use.codeLen, '0') : '—'
    return `code ${code} → entry ${use.entry}`
  }
  return props.note || 'no codebook read at this step'
})

function meaning(symbol: number): string {
  const cb = props.codebook
  if (cb.lookupType === 0) return `entry ${symbol} (no VQ vector)`
  const values = codebookValues(cb, symbol)
  return `entry ${symbol} → [${values.map((v) => Number(v.toFixed(3))).join(', ')}]`
}

// Keep the highlighted row visible without ever scrolling the page: only
// the Huffman table's own overflow container moves. AAC uses
// scrollIntoView here, but for a timeline-driven panel that can yank the
// whole workbench down on a step change.
watch(
  () => [props.codebook.index, props.use?.entry, props.use?.code, props.active],
  async () => {
    if (!props.active || !props.use) return
    await nextTick()
    const scroller = root.value?.querySelector<HTMLElement>('.max-h-72')
    const row = root.value?.querySelector<HTMLElement>('[data-current-code="true"]')
    if (!scroller || !row) return
    const scrollerBox = scroller.getBoundingClientRect()
    const rowBox = row.getBoundingClientRect()
    if (rowBox.top < scrollerBox.top) {
      scroller.scrollTop -= scrollerBox.top - rowBox.top
    } else if (rowBox.bottom > scrollerBox.bottom) {
      scroller.scrollTop += rowBox.bottom - scrollerBox.bottom
    }
  },
  { flush: 'post' },
)
</script>

<template>
  <div
    ref="root"
    :data-testid="part === 'all' ? 'vorbis-codebook-view' : `vorbis-codebook-${part}`"
    :data-active="active ? 'true' : 'false'"
    class="space-y-2 transition-opacity"
    :class="active ? 'opacity-100' : 'opacity-45'"
  >
    <template v-if="part !== 'tree'">
      <div class="flex flex-wrap items-baseline justify-between gap-2">
        <p class="text-[11px] font-semibold text-slate-300">
          {{ heading }} · {{ codebook.usedEntries }}/{{ codebook.entries }} entries ·
          {{ codebook.dimensions }}D · L{{ codebook.lookupType }}
        </p>
        <p class="font-mono text-[10px] text-sky-300">{{ readout }}</p>
      </div>
      <p class="text-[10px] leading-relaxed text-slate-500">
        0 = left, 1 = right; the leaf is the entry. The sky-blue path and table row are the
        same read.
        <template v-if="codebook.lookupType !== 0">
          The entry indexes the VQ vector in the meaning column.
        </template>
      </p>
    </template>

    <div v-if="part === 'tree'" class="flex flex-wrap items-baseline justify-between gap-2">
      <p class="text-[11px] font-semibold text-slate-300">
        Huffman tree · codebook {{ codebook.index }}
      </p>
      <p class="font-mono text-[10px] text-slate-500">
        path <span class="text-sky-300">{{ currentCode || '(none)' }}</span>
        <template v-if="currentSymbol !== undefined"> → entry {{ currentSymbol }}</template>
      </p>
    </div>

    <HuffmanTree
      v-if="part !== 'table'"
      :table="table"
      :highlight-code="currentCode"
      scrollable
      :format-symbol="(symbol: number) => String(symbol)"
    />
    <HuffmanTableView
      v-if="part !== 'tree'"
      :table="table"
      alphabet="litlen"
      :symbol-meaning="meaning"
      :highlight-symbol="currentSymbol"
    />
  </div>
</template>