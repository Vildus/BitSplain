<script setup lang="ts">
import { computed, ref, watch } from 'vue'

import HuffmanTableView from '@/components/HuffmanTableView.vue'
import HuffmanTree from '@/components/HuffmanTree.vue'
import { codebookTableEntries, codebookValues } from '@/lib/vorbis/codebook'
import type { HuffmanTableInfo } from '@/lib/huffman'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => {
  const scope = fileStore.scopeModel
  return scope?.kind === 'vorbis' ? scope : null
})
const setup = computed(() => model.value?.setup ?? null)
const selected = ref(0)
watch(
  () => model.value,
  () => {
    selected.value = 0
  },
)
watch(
  () => setup.value?.codebooks.length ?? 0,
  (count) => {
    if (selected.value >= count) selected.value = 0
  },
)
const codebook = computed(() => setup.value?.codebooks[selected.value] ?? null)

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

const currentCode = computed(() => {
  const step = timeline.currentStep
  const cb = codebook.value
  if (!step || !cb) return undefined
  if (step.type === 'vorbis:floor-read' && step.book === cb.index && step.codeLen > 0) {
    return step.code.toString(2).padStart(step.codeLen, '0')
  }
  if (step.type === 'vorbis:residue' && step.book === cb.index && step.codeLen) {
    return (step.code ?? 0).toString(2).padStart(step.codeLen, '0')
  }
  return undefined
})

function meaning(symbol: number): string {
  const cb = codebook.value
  if (!cb) return `entry ${symbol}`
  if (cb.lookupType === 0) return `entry ${symbol} (no VQ vector)`
  const values = codebookValues(cb, symbol)
  return `entry ${symbol} → [${values.map((v) => Number(v.toFixed(3))).join(', ')}]`
}
</script>

<template>
  <div v-if="model && setup" data-testid="vorbis-setup" class="space-y-4 p-4">
    <p v-if="model.error" class="rounded-lg border border-red-900 bg-red-950/50 p-3 text-xs text-red-300">
      {{ model.error }}
    </p>
    <section class="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
      <div class="rounded-xl border border-slate-800 bg-slate-900/50 p-3">
        <h3 class="text-xs font-bold uppercase tracking-wide text-slate-400">Identification</h3>
        <dl class="mt-2 space-y-1 text-xs text-slate-300">
          <div class="flex justify-between gap-2"><dt class="text-slate-500">channels</dt><dd>{{ model.identification.channels }}</dd></div>
          <div class="flex justify-between gap-2"><dt class="text-slate-500">sample rate</dt><dd>{{ model.identification.sampleRate.toLocaleString() }} Hz</dd></div>
          <div class="flex justify-between gap-2"><dt class="text-slate-500">blocks</dt><dd>{{ model.identification.blocksize0 }} / {{ model.identification.blocksize1 }}</dd></div>
          <div class="flex justify-between gap-2"><dt class="text-slate-500">bitrate</dt><dd>{{ model.identification.bitrateNominal.toLocaleString() }} bit/s</dd></div>
        </dl>
      </div>
      <div class="rounded-xl border border-slate-800 bg-slate-900/50 p-3">
        <h3 class="text-xs font-bold uppercase tracking-wide text-slate-400">Setup</h3>
        <dl class="mt-2 space-y-1 text-xs text-slate-300">
          <div class="flex justify-between gap-2"><dt class="text-slate-500">codebooks</dt><dd>{{ setup.codebooks.length }}</dd></div>
          <div class="flex justify-between gap-2"><dt class="text-slate-500">floors</dt><dd>{{ setup.floors.length }}</dd></div>
          <div class="flex justify-between gap-2"><dt class="text-slate-500">residues</dt><dd>{{ setup.residues.length }}</dd></div>
          <div class="flex justify-between gap-2"><dt class="text-slate-500">mappings / modes</dt><dd>{{ setup.mappings.length }} / {{ setup.modes.length }}</dd></div>
        </dl>
      </div>
      <div class="rounded-xl border border-slate-800 bg-slate-900/50 p-3 md:col-span-2">
        <h3 class="text-xs font-bold uppercase tracking-wide text-slate-400">Comments</h3>
        <p class="mt-2 text-xs text-slate-300">vendor "{{ model.comments.vendor }}"</p>
        <p v-if="model.comments.comments.length === 0" class="mt-1 text-[11px] text-slate-500">no user comments</p>
        <ul v-else class="mt-1 max-h-24 space-y-0.5 overflow-y-auto text-[11px] text-slate-400">
          <li v-for="(comment, i) in model.comments.comments" :key="i" class="truncate">{{ comment }}</li>
        </ul>
      </div>
    </section>

    <section class="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)]">
      <div class="rounded-xl border border-slate-800 bg-slate-900/50 p-3">
        <h3 class="text-sm font-bold text-slate-200">Codebooks</h3>
        <div class="mt-2 flex flex-wrap gap-1">
          <button
            v-for="cb in setup.codebooks"
            :key="cb.index"
            type="button"
            :data-testid="`vorbis-codebook-${cb.index}`"
            class="rounded border px-2 py-0.5 text-[11px]"
            :class="selected === cb.index ? 'border-sky-500 bg-sky-950/40 text-sky-200' : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
            @click="selected = cb.index"
          >
            {{ cb.index }} · {{ cb.entries }}×{{ cb.dimensions }} · L{{ cb.lookupType }}
          </button>
        </div>
        <dl v-if="codebook" class="mt-3 grid grid-cols-2 gap-x-4 gap-y-1 text-[11px] text-slate-400">
          <div class="flex justify-between gap-2"><dt>dimensions</dt><dd class="text-slate-200">{{ codebook.dimensions }}</dd></div>
          <div class="flex justify-between gap-2"><dt>entries</dt><dd class="text-slate-200">{{ codebook.usedEntries }}/{{ codebook.entries }}</dd></div>
          <div class="flex justify-between gap-2"><dt>lengths</dt><dd class="text-slate-200">{{ codebook.ordered ? 'ordered' : codebook.sparse ? 'sparse' : 'flat' }}</dd></div>
          <div class="flex justify-between gap-2"><dt>code range</dt><dd class="text-slate-200">{{ codebook.minLength }}–{{ codebook.maxLength }}</dd></div>
          <div class="flex justify-between gap-2"><dt>lookup</dt><dd class="text-slate-200">{{ codebook.lookupType }}</dd></div>
          <div class="flex justify-between gap-2"><dt>sequence</dt><dd class="text-slate-200">{{ codebook.sequenceP ? 'yes' : 'no' }}</dd></div>
        </dl>
      </div>

      <div class="space-y-3">
        <div class="h-[22rem] overflow-auto rounded-xl border border-slate-800 bg-slate-900/50 p-2">
          <HuffmanTree
            v-if="table"
            :table="table"
            :highlight-code="currentCode"
            :format-symbol="(symbol: number) => String(symbol)"
            scrollable
          />
        </div>
        <div class="max-h-72 overflow-auto rounded-xl border border-slate-800 bg-slate-900/50 p-2">
          <HuffmanTableView
            v-if="table"
            :table="table"
            alphabet="litlen"
            :symbol-meaning="meaning"
            :highlight-symbol="undefined"
          />
        </div>
      </div>
    </section>

    <section class="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
      <div v-for="(floor, i) in setup.floors" :key="`floor-${i}`" class="rounded-xl border border-slate-800 bg-slate-900/50 p-3">
        <h4 class="text-xs font-bold text-slate-300">Floor {{ i }} · type {{ floor.type }}</h4>
        <p v-if="floor.type === 1" class="mt-1 text-[11px] leading-relaxed text-slate-400">
          {{ floor.partitionCount }} partitions, {{ floor.classes.length }} classes, multiplier {{ floor.multiplier }}, X range {{ floor.xList[1] }}
        </p>
        <p v-else class="mt-1 text-[11px] leading-relaxed text-slate-400">
          order {{ floor.order }}, rate {{ floor.rate }}, bark map {{ floor.barkMapSize }} — decode rejected by name
        </p>
      </div>
      <div v-for="(residue, i) in setup.residues" :key="`residue-${i}`" class="rounded-xl border border-slate-800 bg-slate-900/50 p-3">
        <h4 class="text-xs font-bold text-slate-300">Residue {{ i }} · type {{ residue.type }}</h4>
        <p class="mt-1 text-[11px] leading-relaxed text-slate-400">
          {{ residue.begin }}–{{ residue.end }}, partition {{ residue.partitionSize }}, {{ residue.classifications }} classes, classbook {{ residue.classbook }}
        </p>
      </div>
      <div v-for="(mapping, i) in setup.mappings" :key="`mapping-${i}`" class="rounded-xl border border-slate-800 bg-slate-900/50 p-3">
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
            submap {{ s }}: time {{ submap.timeConfig }} · floor {{ submap.floorNumber }} · residue {{ submap.residueNumber }}
          </li>
        </ul>
      </div>
      <div v-for="(mode, i) in setup.modes" :key="`mode-${i}`" class="rounded-xl border border-slate-800 bg-slate-900/50 p-3">
        <h4 class="text-xs font-bold text-slate-300">Mode {{ i }}</h4>
        <p class="mt-1 text-[11px] leading-relaxed text-slate-400">
          {{ mode.blockFlag ? 'long' : 'short' }} block · mapping {{ mode.mapping }} · window {{ mode.windowType }} · transform {{ mode.transformType }}
        </p>
      </div>
    </section>
  </div>
</template>