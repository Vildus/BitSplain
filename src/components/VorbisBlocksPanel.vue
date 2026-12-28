<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'

import AutoFollowChip from '@/components/AutoFollowChip.vue'
import HuffmanTableView from '@/components/HuffmanTableView.vue'
import HuffmanTree from '@/components/HuffmanTree.vue'
import VorbisPacketDetail from '@/components/VorbisPacketDetail.vue'
import { codebookTableEntries, codebookValues } from '@/lib/vorbis/codebook'
import {
  vorbisCodebookRoleLabel,
  vorbisCodebookUseAt,
} from '@/lib/vorbis/codebook-use'
import type { VorbisPcmPacket } from '@/lib/vorbis/decode-pcm'
import type { HuffmanTableInfo } from '@/lib/huffman'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { useViewStore } from '@/stores/view-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()
const viewStore = useViewStore()

const model = computed(() => {
  const scope = fileStore.scopeModel
  return scope?.kind === 'vorbis' ? scope : null
})
const setup = computed(() => model.value?.setup ?? null)

/** The packet under the timeline. `scopeBlocks` already carries the
 *  container's step-base offset for Matroska-hosted scopes. */
const packet = computed<VorbisPcmPacket | null>(() => {
  const block = viewStore.selectedBlock
  if (block && 'kind' in block && block.kind === 'vorbisPacket') return block
  const seg = fileStore.activeVorbisScope
  if (!seg) return null
  const base =
    fileStore.model?.kind === 'mkv' || fileStore.model?.kind === 'mp4'
      ? fileStore.scopeModel?.steps.length ?? 0
      : 0
  const at = timeline.current - base
  if (at < 0) return null
  if (at === 0) return seg.packets[0] ?? null
  return (
    seg.packets.find((p) => at >= p.stepStart && at < p.stepEnd) ??
    seg.packets[seg.packets.length - 1] ??
    null
  )
})

// ---- codebook follow/pin -------------------------------------------------
const pinnedBook = ref<number | null>(null)
const lastUsedBook = ref<number | null>(null)
const currentUse = computed(() => vorbisCodebookUseAt(timeline.currentStep))
watch(
  currentUse,
  (use) => {
    if (use) lastUsedBook.value = use.book
  },
  { immediate: true },
)
watch(model, () => {
  pinnedBook.value = null
  lastUsedBook.value = currentUse.value?.book ?? null
})

const firstBookWithContent = computed(() => {
  const books = setup.value?.codebooks ?? []
  return books.find((book) => book.usedEntries > 0)?.index ?? books[0]?.index ?? 0
})
const autoBook = computed(
  () => currentUse.value?.book ?? lastUsedBook.value ?? firstBookWithContent.value,
)
const selectedBook = computed(() => {
  const books = setup.value?.codebooks ?? []
  if (books.length === 0) return 0
  const wanted = pinnedBook.value ?? autoBook.value
  return wanted >= 0 && wanted < books.length ? wanted : 0
})
const codebook = computed(() => setup.value?.codebooks[selectedBook.value] ?? null)
const following = computed(() => pinnedBook.value === null)
const currentUseIsSelected = computed(
  () => currentUse.value !== null && currentUse.value.book === selectedBook.value,
)

const currentCode = computed(() => {
  const use = currentUse.value
  if (!use || !currentUseIsSelected.value || use.codeLen <= 0) return undefined
  return use.code.toString(2).padStart(use.codeLen, '0')
})
const currentSymbol = computed(() =>
  currentUseIsSelected.value ? currentUse.value?.entry : undefined,
)

const table = computed<HuffmanTableInfo | null>(() => {
  const cb = codebook.value
  if (!cb) return null
  return {
    entries: codebookTableEntries(cb),
    symbolCount: cb.usedEntries,
    complete: true,
    empty: cb.usedEntries === 0,
    alphabet: `Vorbis codebook ${cb.index}`,
  }
})

const useLabel = computed(() => {
  const use = currentUse.value
  if (!use) {
    const step = timeline.currentStep
    if (step?.type === 'vorbis:floor-read' && step.book < 0) {
      return `raw floor post bits — no codebook (book ${selectedBook.value} held)`
    }
    return `no codebook read at this step (book ${selectedBook.value} held)`
  }
  if (!currentUseIsSelected.value) {
    return `pinned book ${selectedBook.value} — the timeline is reading book ${use.book}`
  }
  return `${vorbisCodebookRoleLabel(use.role)} · ${use.context} · code ${
    use.codeLen > 0 ? use.code.toString(2).padStart(use.codeLen, '0') : '—'
  } → entry ${use.entry}`
})

function meaning(symbol: number): string {
  const cb = codebook.value
  if (!cb) return `entry ${symbol}`
  if (cb.lookupType === 0) return `entry ${symbol} (no VQ vector)`
  const values = codebookValues(cb, symbol)
  return `entry ${symbol} → [${values.map((v) => Number(v.toFixed(3))).join(', ')}]`
}

function pinBook(book: number): void {
  pinnedBook.value = book
}
function followBooks(): void {
  pinnedBook.value = null
}

// Keep the followed codebook chip and the current table row visible. The
// chip row scrolls manually so timeline movement never scrolls the page.
const chipRow = ref<HTMLElement | null>(null)
const tableWrap = ref<HTMLElement | null>(null)
watch(
  [selectedBook, currentSymbol],
  async () => {
    await nextTick()
    const row = chipRow.value?.querySelector<HTMLElement>(
      `[data-codebook-chip="${selectedBook.value}"]`,
    )
    const scroller = chipRow.value
    if (row && scroller) {
      const left = row.offsetLeft
      const right = left + row.offsetWidth
      if (left < scroller.scrollLeft) scroller.scrollLeft = Math.max(0, left - 4)
      else if (right > scroller.scrollLeft + scroller.clientWidth) {
        scroller.scrollLeft = right - scroller.clientWidth + 4
      }
    }
    const current = tableWrap.value?.querySelector<HTMLElement>(
      '[data-current-code="true"]',
    )
    if (current && typeof current.scrollIntoView === 'function') {
      current.scrollIntoView({ block: 'nearest' })
    }
  },
  { flush: 'post' },
)
</script>

<template>
  <div v-if="model && setup" data-testid="vorbis-blocks" class="space-y-4">
    <p
      v-if="model.error"
      class="rounded-lg border border-red-900 bg-red-950/50 p-3 text-xs text-red-300"
    >
      {{ model.error }}
    </p>

    <section class="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)]">
      <div class="min-w-0">
        <VorbisPacketDetail v-if="packet" :packet="packet" />
        <div
          v-else
          class="rounded-xl border border-slate-800 bg-slate-900/50 p-4 text-xs leading-relaxed text-slate-400"
        >
          <h3 class="text-sm font-bold text-slate-200">No packet open</h3>
          <p class="mt-2">
            Open an audio packet from the sidebar or Overview to walk its floor, residue,
            coupling and synthesis steps. The codebooks below remain available as the
            stream-defined configuration.
          </p>
        </div>
      </div>

      <div class="min-w-0 space-y-3">
        <section class="rounded-xl border border-slate-800 bg-slate-900/50 p-3">
          <div class="flex flex-wrap items-baseline justify-between gap-2">
            <h3 class="text-sm font-bold text-slate-200">Codebooks</h3>
            <span class="font-mono text-[10px] text-slate-500">
              {{ setup.codebooks.length }} stream-defined · auto follows the read
            </span>
          </div>
          <div ref="chipRow" class="mt-2 flex gap-1 overflow-x-auto pb-1">
            <AutoFollowChip
              data-testid="vorbis-codebook-auto"
              :active="following"
              active-class="shrink-0 rounded border border-sky-500 bg-sky-600 px-2 py-0.5 text-[11px] text-white"
              idle-class="shrink-0 rounded border border-slate-700 px-2 py-0.5 text-[11px] text-slate-400 hover:bg-slate-800"
              title="Follow the codebook the timeline is currently reading"
              @select="followBooks"
            />
            <button
              v-for="cb in setup.codebooks"
              :key="cb.index"
              type="button"
              :data-testid="`vorbis-codebook-${cb.index}`"
              :data-codebook-chip="cb.index"
              class="shrink-0 rounded border px-2 py-0.5 text-[11px]"
              :class="selectedBook === cb.index
                ? following
                  ? 'border-sky-500 text-sky-200'
                  : 'border-sky-500 bg-sky-950/40 text-sky-200'
                : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
              @click="pinBook(cb.index)"
            >
              {{ cb.index }} · {{ cb.entries }}×{{ cb.dimensions }} · L{{ cb.lookupType }}
            </button>
          </div>
          <p class="mt-2 min-h-4 font-mono text-[10px] leading-relaxed text-sky-300">
            {{ useLabel }}
          </p>
          <dl
            v-if="codebook"
            class="mt-2 grid grid-cols-2 gap-x-4 gap-y-1 text-[11px] text-slate-400 sm:grid-cols-3"
          >
            <div class="flex justify-between gap-2"><dt>dimensions</dt><dd class="text-slate-200">{{ codebook.dimensions }}</dd></div>
            <div class="flex justify-between gap-2"><dt>entries</dt><dd class="text-slate-200">{{ codebook.usedEntries }}/{{ codebook.entries }}</dd></div>
            <div class="flex justify-between gap-2"><dt>lengths</dt><dd class="text-slate-200">{{ codebook.ordered ? 'ordered' : codebook.sparse ? 'sparse' : 'flat' }}</dd></div>
            <div class="flex justify-between gap-2"><dt>code range</dt><dd class="text-slate-200">{{ codebook.minLength }}–{{ codebook.maxLength }}</dd></div>
            <div class="flex justify-between gap-2"><dt>lookup</dt><dd class="text-slate-200">{{ codebook.lookupType }}</dd></div>
            <div class="flex justify-between gap-2"><dt>sequence</dt><dd class="text-slate-200">{{ codebook.sequenceP ? 'yes' : 'no' }}</dd></div>
          </dl>
        </section>

        <div class="h-[22rem] overflow-auto rounded-xl border border-slate-800 bg-slate-900/50 p-2">
          <HuffmanTree
            v-if="table"
            :table="table"
            :highlight-code="currentCode"
            :format-symbol="(symbol: number) => String(symbol)"
            scrollable
          />
        </div>
        <div ref="tableWrap" class="min-h-[18rem] rounded-xl border border-slate-800 bg-slate-900/50 p-2">
          <HuffmanTableView
            v-if="table"
            :table="table"
            alphabet="litlen"
            :symbol-meaning="meaning"
            :highlight-symbol="currentSymbol"
          />
        </div>
      </div>
    </section>

    <section class="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
      <div
        v-for="(floor, i) in setup.floors"
        :key="`floor-${i}`"
        class="rounded-xl border border-slate-800 bg-slate-900/50 p-3"
      >
        <h4 class="text-xs font-bold text-slate-300">Floor {{ i }} · type {{ floor.type }}</h4>
        <p v-if="floor.type === 1" class="mt-1 text-[11px] leading-relaxed text-slate-400">
          {{ floor.partitionCount }} partitions, {{ floor.classes.length }} classes,
          multiplier {{ floor.multiplier }}, X range {{ floor.xList[1] }}
        </p>
        <p v-else class="mt-1 text-[11px] leading-relaxed text-slate-400">
          order {{ floor.order }}, rate {{ floor.rate }}, bark map {{ floor.barkMapSize }} —
          decode rejected by name
        </p>
      </div>
      <div
        v-for="(residue, i) in setup.residues"
        :key="`residue-${i}`"
        class="rounded-xl border border-slate-800 bg-slate-900/50 p-3"
      >
        <h4 class="text-xs font-bold text-slate-300">Residue {{ i }} · type {{ residue.type }}</h4>
        <p class="mt-1 text-[11px] leading-relaxed text-slate-400">
          {{ residue.begin }}–{{ residue.end }}, partition {{ residue.partitionSize }},
          {{ residue.classifications }} classes, classbook {{ residue.classbook }}
        </p>
      </div>
      <div
        v-for="(mapping, i) in setup.mappings"
        :key="`mapping-${i}`"
        class="rounded-xl border border-slate-800 bg-slate-900/50 p-3"
      >
        <h4 class="text-xs font-bold text-slate-300">Mapping {{ i }} · type {{ mapping.type }}</h4>
        <p class="mt-1 text-[11px] leading-relaxed text-slate-400">
          {{ mapping.submaps }} submap{{ mapping.submaps === 1 ? '' : 's' }} ·
          {{ mapping.coupling.length }} coupling step{{ mapping.coupling.length === 1 ? '' : 's' }}
        </p>
        <p v-if="mapping.coupling.length" class="mt-1 font-mono text-[10px] text-slate-500">
          {{ mapping.coupling.map((pair) => `${pair.magnitude}↔${pair.angle}`).join(', ') }}
        </p>
        <p class="mt-1 font-mono text-[10px] text-slate-500">
          mux [{{ mapping.mux.join(', ') }}]
        </p>
        <ul class="mt-1 space-y-0.5 text-[10px] text-slate-500">
          <li v-for="(submap, s) in mapping.submapConfigs" :key="s">
            submap {{ s }}: time {{ submap.timeConfig }} · floor {{ submap.floorNumber }} ·
            residue {{ submap.residueNumber }}
          </li>
        </ul>
      </div>
      <div
        v-for="(mode, i) in setup.modes"
        :key="`mode-${i}`"
        class="rounded-xl border border-slate-800 bg-slate-900/50 p-3"
      >
        <h4 class="text-xs font-bold text-slate-300">Mode {{ i }}</h4>
        <p class="mt-1 text-[11px] leading-relaxed text-slate-400">
          {{ mode.blockFlag ? 'long' : 'short' }} block · mapping {{ mode.mapping }} ·
          window {{ mode.windowType }} · transform {{ mode.transformType }}
        </p>
      </div>
    </section>
  </div>
  <div v-else class="p-4 text-xs text-slate-500">
    No Vorbis setup is available in this scope.
  </div>
</template>
