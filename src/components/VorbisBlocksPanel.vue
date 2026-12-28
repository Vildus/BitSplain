<script setup lang="ts">
import { computed, ref, watch } from 'vue'

import VorbisCodebookView from '@/components/VorbisCodebookView.vue'
import { codebookValues } from '@/lib/vorbis/codebook'
import { vorbisCodebookUseAt } from '@/lib/vorbis/codebook-use'
import type { VorbisPcmPacket } from '@/lib/vorbis/decode-pcm'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => {
  const scope = fileStore.scopeModel
  return scope?.kind === 'vorbis' ? scope : null
})
const setup = computed(() => model.value?.setup ?? null)
const segment = computed(() => fileStore.activeVorbisScope)
const packetScopeOpen = computed(() => segment.value !== null)

/** Container-hosted Vorbis prepends its scope steps to the packet timeline. */
const scopeBase = computed(() => {
  const m = fileStore.model
  if (m?.kind !== 'mkv' && m?.kind !== 'mp4') return 0
  return fileStore.scopeModel?.kind === 'vorbis' ? fileStore.scopeModel.steps.length : 0
})

/** The packet whose own step range contains the cursor. The segment intro
 *  is not packet 0 — the old fallback made the first packet appear on a
 *  step that had not read it yet. */
const packet = computed<VorbisPcmPacket | null>(() => {
  const seg = segment.value
  if (!seg) return null
  const at = timeline.current - scopeBase.value
  return seg.packets.find((p) => at >= p.stepStart && at < p.stepEnd) ?? null
})

/** Setup cards belong to the no-packet state only. In a Matroska scope the
 *  steps before the segment are still the Vorbis setup headers. */
const setupVisible = computed(() => {
  if (!packetScopeOpen.value) return true
  return scopeBase.value > 0 && timeline.current < scopeBase.value
})
const segmentVisible = computed(
  () => packetScopeOpen.value && !setupVisible.value && packet.value === null,
)

type Stage =
  | 'setup'
  | 'segment'
  | 'packet'
  | 'floor'
  | 'residue'
  | 'coupling'
  | 'synthesis'
  | 'idle'

const stage = computed<Stage>(() => {
  if (setupVisible.value) return 'setup'
  if (segmentVisible.value) return 'segment'
  switch (timeline.currentStep?.type) {
    case 'vorbis:packet': return 'packet'
    case 'vorbis:floor-read':
    case 'vorbis:floor': return 'floor'
    case 'vorbis:residue': return 'residue'
    case 'vorbis:coupling': return 'coupling'
    case 'vorbis:synthesis': return 'synthesis'
    default: return 'idle'
  }
})

const STAGE_LABELS: Record<Stage, string> = {
  setup: 'stream setup',
  segment: 'segment summary',
  packet: 'mode/window header',
  floor: 'floor decode',
  residue: 'residue decode',
  coupling: 'inverse channel coupling',
  synthesis: 'IMDCT + window/overlap-add',
  idle: 'packet summary',
}

const packetUse = computed(() =>
  packet.value ? vorbisCodebookUseAt(timeline.currentStep) : null,
)
const setupBookIndex = computed(() => {
  if (!setupVisible.value) return null
  const step = timeline.currentStep
  return step?.type === 'vorbis:codebook' ? step.codebookIndex : null
})

// No manual selection: the step chooses the book. A step with no codeword
// holds the last book visibly, dimmed, so the code view never unmounts and
// the page cannot jump when a codebook read starts or ends.
const lastPacketBook = ref<number | null>(null)
const lastSetupBook = ref<number | null>(null)
const activeBook = computed(() => packetUse.value?.book ?? setupBookIndex.value ?? null)
watch(
  activeBook,
  (book) => {
    if (book === null) return
    if (packet.value) lastPacketBook.value = book
    else lastSetupBook.value = book
  },
  { immediate: true },
)
watch(model, () => {
  lastPacketBook.value = null
  lastSetupBook.value = null
})

const heldBook = computed(() =>
  packet.value || segmentVisible.value ? lastPacketBook.value : lastSetupBook.value,
)
const shownBookIndex = computed(() => activeBook.value ?? heldBook.value)
const codebook = computed(() => {
  const books = setup.value?.codebooks ?? []
  const index = shownBookIndex.value
  return index !== null && index >= 0 && index < books.length ? books[index]! : null
})
const codeActive = computed(() =>
  packet.value ? packetUse.value !== null : setupBookIndex.value !== null,
)
const setupCodebook = computed(() => setupBookIndex.value !== null)

const inactiveNote = computed(() => {
  if (codeActive.value) return ''
  if (setupVisible.value) return 'setup step — no codebook selected by this step'
  if (segmentVisible.value) return 'segment intro — no codebook read yet'
  switch (timeline.currentStep?.type) {
    case 'vorbis:packet':
      return 'mode/window header bits — no codebook'
    case 'vorbis:floor-read':
      return 'raw floor post bits — no codebook'
    case 'vorbis:floor':
      return 'floor curve assembly — no codebook read on this step'
    case 'vorbis:coupling':
      return 'inverse coupling consumes no bits — no codebook'
    case 'vorbis:synthesis':
      return 'IMDCT/window/overlap — no codebook'
    default:
      return 'no codebook read at this step'
  }
})

const currentFloor = computed(() => {
  const step = timeline.currentStep
  const p = packet.value
  if (!p || step?.type !== 'vorbis:floor-read') return null
  return p.floors[step.channel] ?? null
})
const currentResidueConfig = computed(() => {
  const step = timeline.currentStep
  const p = packet.value
  const s = setup.value
  if (!p || !s || step?.type !== 'vorbis:residue') return null
  const mapping = s.mappings[p.mapping]
  const submap = mapping?.submapConfigs[step.submap]
  return submap ? s.residues[submap.residueNumber] ?? null : null
})
const currentResidueValues = computed(() => {
  const step = timeline.currentStep
  const s = setup.value
  if (!s || step?.type !== 'vorbis:residue' || step.stage !== 'vector') return null
  if (step.book === undefined || step.entry === undefined) return null
  const book = s.codebooks[step.book]
  if (!book || book.lookupType === 0) return null
  return codebookValues(book, step.entry)
})

function codeText(code: number, len: number): string {
  return len > 0 ? code.toString(2).padStart(len, '0') : '—'
}
function channelText(channel: number | undefined): string {
  if (channel === undefined) return '—'
  return channel < 0 ? 'interleaved' : String(channel)
}
</script>

<template>
  <div v-if="model && setup" data-testid="vorbis-blocks" class="space-y-3 text-[11px]">
    <p
      v-if="model.error"
      class="rounded-lg border border-red-900 bg-red-950/50 p-3 text-xs text-red-300"
    >
      {{ model.error }}
    </p>

    <!-- Setup state: the stream-defined configuration, AAC-style summary
         cards. It is not shown while walking a packet. -->
    <template v-if="setupVisible">
      <header class="flex flex-wrap items-baseline justify-between gap-2">
        <h3 class="text-sm font-bold text-slate-200">Vorbis setup</h3>
        <span class="font-mono text-[10px] text-slate-500">
          {{ setup.codebooks.length }} codebooks · {{ setup.floors.length }} floors ·
          {{ setup.residues.length }} residues · {{ setup.mappings.length }} mappings ·
          {{ setup.modes.length }} modes
        </span>
      </header>
      <section data-testid="vorbis-setup-cards" class="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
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
    </template>

    <!-- Packet state: the AAC frame-detail treatment. -->
    <template v-else-if="packet">
      <header
        data-testid="vorbis-packet-detail"
        class="flex flex-wrap items-baseline justify-between gap-2"
      >
        <h3 class="text-sm font-bold text-slate-200">
          packet #{{ packet.audioIndex }} · mode {{ packet.mode }} ·
          {{ packet.longBlock ? 'long' : 'short' }} block
        </h3>
        <span class="font-mono text-[10px] text-slate-500">
          {{ packet.blockSize }}-sample block · {{ packet.steps.length.toLocaleString() }} steps
        </span>
      </header>

      <dl
        class="grid grid-cols-2 gap-x-4 gap-y-1 rounded-lg border border-slate-800 bg-slate-900/60 p-2 font-mono text-[10px] sm:grid-cols-4"
      >
        <dt class="text-slate-500">mode</dt>
        <dd class="text-slate-300">{{ packet.mode }} (mapping {{ packet.mapping }})</dd>
        <dt class="text-slate-500">block size</dt>
        <dd class="text-slate-300">{{ packet.blockSize }} samples</dd>
        <dt class="text-slate-500">presented</dt>
        <dd class="text-slate-300">{{ packet.samplesPerChannel.toLocaleString() }} samples/ch</dd>
        <dt class="text-slate-500">sample offset</dt>
        <dd class="text-slate-300">{{ packet.sampleOffset.toLocaleString() }}</dd>
        <dt class="text-slate-500">window flags</dt>
        <dd class="text-slate-300">
          <template v-if="packet.longBlock">
            prev {{ packet.previousWindowFlag ? 'long' : 'short' }} ·
            next {{ packet.nextWindowFlag ? 'long' : 'short' }}
          </template>
          <template v-else>symmetric short</template>
        </dd>
        <dt class="text-slate-500">channels</dt>
        <dd class="text-slate-300">{{ segment?.channels ?? model.identification.channels }}</dd>
        <dt class="text-slate-500">sample rate</dt>
        <dd class="text-slate-300">{{ model.identification.sampleRate.toLocaleString() }} Hz</dd>
        <dt class="text-slate-500">step range</dt>
        <dd class="text-slate-300">{{ packet.stepStart }}–{{ packet.stepEnd - 1 }}</dd>
      </dl>

      <p
        class="rounded-lg border border-slate-800 bg-slate-900/40 p-2 text-[10px] leading-relaxed text-slate-400"
      >
        Vorbis decodes in stages: the mode/window header chooses the block and mapping; floor
        codebooks build each channel's curve; residue codebooks fill the spectral vectors;
        inverse coupling rebuilds channel pairs; then the inverse MDCT, window and overlap-add
        produce PCM. Scrub the timeline and this panel follows the stage — the code table and
        tree below are the live read, not a static catalog.
      </p>
    </template>

    <!-- Segment intro: no packet is selected yet. -->
    <template v-else-if="segmentVisible">
      <header
        data-testid="vorbis-segment-detail"
        class="flex flex-wrap items-baseline justify-between gap-2"
      >
        <h3 class="text-sm font-bold text-slate-200">
          segment #{{ segment?.index }} · packets
          {{ segment?.packetStart }}–{{ (segment?.packetStart ?? 0) + (segment?.packetCount ?? 0) - 1 }}
        </h3>
        <span class="font-mono text-[10px] text-slate-500">
          {{ segment?.packetCount }} packets · {{ segment?.sampleRateHz.toLocaleString() }} Hz ·
          {{ segment?.channels }} channels
        </span>
      </header>
      <p
        class="rounded-lg border border-slate-800 bg-slate-900/40 p-2 text-[10px] leading-relaxed text-slate-400"
      >
        This segment's packets are decoded lazily into one PCM range. Move the timeline into a
        packet to walk its mode/window header, floor and residue reads, coupling and synthesis.
      </p>
    </template>

    <section data-testid="vorbis-stage" class="space-y-3">
      <p class="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
        decoding now —
        <span data-testid="vorbis-stage-label" class="text-sky-400">{{ STAGE_LABELS[stage] }}</span>
      </p>

      <div class="grid gap-3 xl:grid-cols-2">
        <!-- AAC's row 1: code table | stage context. Fixed-height slots keep
             the tree below at the same y for every step and codebook. -->
        <div
          data-testid="vorbis-codebook-table-slot"
          class="h-[30rem] min-w-0 overflow-y-auto"
        >
          <VorbisCodebookView
            v-if="codebook"
            part="table"
            :codebook="codebook"
            :use="packetUse"
            :active="codeActive"
            :note="inactiveNote"
            :setup="setupCodebook"
          />
          <div
            v-else
            data-testid="vorbis-codebook-table-placeholder"
            class="flex h-full items-center justify-center rounded-xl border border-slate-800 bg-slate-900/50 p-4 text-center text-[11px] leading-relaxed text-slate-500"
          >
            No codebook has been read yet. The first floor or residue codeword will bring its
            stream-defined table here.
          </div>
        </div>

        <div
          data-testid="vorbis-stage-context"
          class="h-[30rem] overflow-y-auto rounded-xl border border-slate-800 bg-slate-900/50 p-3"
        >
          <p
            data-testid="vorbis-codebook-status"
            class="font-mono text-[10px] leading-relaxed"
            :class="codeActive ? 'text-sky-300' : 'text-slate-500'"
          >
            <template v-if="codebook && codeActive && packetUse">
              {{ packetUse.context }} · code {{ codeText(packetUse.code, packetUse.codeLen) }}
              → entry {{ packetUse.entry }}
            </template>
            <template v-else-if="codebook && setupCodebook">
              setup codebook {{ codebook.index }} — stream-defined table
            </template>
            <template v-else-if="codebook">
              book {{ codebook.index }} held — {{ inactiveNote }}
            </template>
            <template v-else>
              {{ inactiveNote || 'no codebook read yet' }}
            </template>
          </p>

          <!-- Setup step details -->
          <div v-if="stage === 'setup'" class="mt-3 space-y-2 text-slate-400">
            <p v-if="timeline.currentStep?.type === 'vorbis:codebook'" class="font-mono text-[10px]">
              codebook {{ timeline.currentStep.codebookIndex }} ·
              {{ timeline.currentStep.usedEntries }}/{{ timeline.currentStep.entries }} entries ·
              {{ timeline.currentStep.dimensions }}D ·
              {{ timeline.currentStep.ordered ? 'ordered' : timeline.currentStep.sparse ? 'sparse' : 'flat' }}
              lengths {{ timeline.currentStep.minLength }}–{{ timeline.currentStep.maxLength }} ·
              lookup {{ timeline.currentStep.lookupType }}
            </p>
            <p v-else-if="timeline.currentStep?.type === 'vorbis:setup'" class="font-mono text-[10px]">
              {{ timeline.currentStep.codebooks }} codebooks ·
              {{ timeline.currentStep.floors }} floors ·
              {{ timeline.currentStep.residues }} residues ·
              {{ timeline.currentStep.mappings }} mappings ·
              {{ timeline.currentStep.modes }} modes
            </p>
            <p class="text-[10px] leading-relaxed text-slate-500">
              {{ timeline.currentStep?.description || 'The setup header defines every codebook, floor, residue, mapping and mode the packets use.' }}
            </p>
          </div>

          <!-- Segment intro -->
          <div v-else-if="stage === 'segment'" class="mt-3 space-y-2 text-slate-400">
            <p class="font-mono text-[10px]">
              packets {{ segment?.packetStart }}–{{ (segment?.packetStart ?? 0) + (segment?.packetCount ?? 0) - 1 }} ·
              {{ segment?.packets.length }} decoded packet records
            </p>
            <p class="text-[10px] leading-relaxed text-slate-500">
              The intro is a segment marker, not an audio packet. Step forward to packet
              {{ segment?.packetStart }} to begin its mode/window header.
            </p>
          </div>

          <!-- Packet/mode header -->
          <div v-else-if="stage === 'packet' && packet" class="mt-3 space-y-2 text-slate-400">
            <p class="font-mono text-[10px]">
              mode {{ packet.mode }} · {{ packet.longBlock ? 'long' : 'short' }} block ·
              mapping {{ packet.mapping }}
            </p>
            <p v-if="packet.longBlock" class="text-[10px] leading-relaxed text-slate-500">
              Window flags: previous {{ packet.previousWindowFlag ? 'long' : 'short' }}, next
              {{ packet.nextWindowFlag ? 'long' : 'short' }}. A flagged long-window edge is
              narrowed to lap with a short neighbor.
            </p>
            <p v-else class="text-[10px] leading-relaxed text-slate-500">
              Short blocks use the symmetric short window. The mode bits select the mapping;
              floor reads begin at the next step.
            </p>
          </div>

          <!-- Floor reads -->
          <div v-else-if="stage === 'floor'" class="mt-3 space-y-2">
            <template v-if="timeline.currentStep?.type === 'vorbis:floor-read'">
              <p class="font-mono text-[10px] text-slate-300">
                <template v-if="timeline.currentStep.book < 0">
                  raw floor post · channel {{ timeline.currentStep.channel }} ·
                  X {{ timeline.currentStep.x }} · Y {{ timeline.currentStep.y }} ·
                  {{ timeline.currentStep.codeLen }} bits
                </template>
                <template v-else-if="timeline.currentStep.master">
                  floor {{ timeline.currentStep.floorNumber }} · channel
                  {{ timeline.currentStep.channel }} · partition
                  {{ timeline.currentStep.partition }} · master class
                </template>
                <template v-else>
                  floor {{ timeline.currentStep.floorNumber }} · channel
                  {{ timeline.currentStep.channel }} · partition
                  {{ timeline.currentStep.partition }} · X {{ timeline.currentStep.x }} ·
                  Y {{ timeline.currentStep.y }}
                </template>
              </p>
              <p class="text-[10px] leading-relaxed text-slate-500">
                The first two posts are raw Y values. Partition master classes choose a
                sub-book for each post; unused sub-books consume no bits. The final Y values
                are wrapped line predictions, not PCM samples.
              </p>
            </template>
            <template v-else-if="timeline.currentStep?.type === 'vorbis:floor'">
              <p class="font-mono text-[10px] text-slate-300">
                channel {{ timeline.currentStep.channel }} · floor
                {{ timeline.currentStep.floorNumber }} ·
                {{ timeline.currentStep.nonzero ? 'nonzero' : 'silent' }} ·
                multiplier {{ timeline.currentStep.multiplier }} ·
                {{ timeline.currentStep.yValues.length }} Y values
              </p>
              <p class="text-[10px] leading-relaxed text-slate-500">
                The floor curve is now assembled from the posts and the inverse-dB table.
                A silent floor has the zero flag and no post reads.
              </p>
            </template>
            <div v-if="packet" class="max-h-36 space-y-1 overflow-y-auto">
              <p
                v-for="(floor, c) in packet.floors"
                :key="c"
                class="rounded border border-slate-800/70 px-2 py-1 font-mono text-[10px]"
                :class="currentFloor === floor ? 'text-sky-300' : 'text-slate-500'"
              >
                ch {{ c }} · {{ floor.nonzero ? 'nonzero' : 'silent' }} ·
                floor {{ floor.floorNumber }} · multiplier
                {{ floor.nonzero ? floor.multiplier : '—' }} ·
                {{ floor.yValues.length }} posts
              </p>
            </div>
          </div>

          <!-- Residue class/vector reads -->
          <div v-else-if="stage === 'residue'" class="mt-3 space-y-2">
            <template v-if="timeline.currentStep?.type === 'vorbis:residue'">
              <p class="font-mono text-[10px] text-slate-300">
                <template v-if="timeline.currentStep.stage === 'class'">
                  residue class · submap {{ timeline.currentStep.submap }} · partition
                  {{ timeline.currentStep.partition ?? 0 }} · channel
                  {{ channelText(timeline.currentStep.channel) }} · class
                  {{ timeline.currentStep.classification ?? '—' }}
                </template>
                <template v-else>
                  residue vector · submap {{ timeline.currentStep.submap }} · partition
                  {{ timeline.currentStep.partition ?? 0 }} · pass
                  {{ timeline.currentStep.pass ?? 0 }} · channel
                  {{ channelText(timeline.currentStep.channel) }} · offset
                  {{ timeline.currentStep.offset ?? 0 }} ·
                  {{ timeline.currentStep.valueCount ?? 0 }} values
                </template>
              </p>
              <p v-if="currentResidueConfig" class="font-mono text-[10px] text-slate-500">
                type {{ currentResidueConfig.type }} · begin {{ currentResidueConfig.begin }} ·
                end {{ currentResidueConfig.end }} · partition
                {{ currentResidueConfig.partitionSize }} · classbook
                {{ currentResidueConfig.classbook }}
              </p>
              <p
                v-if="currentResidueValues"
                data-testid="vorbis-residue-vector"
                class="break-words font-mono text-[10px] leading-relaxed text-sky-300"
              >
                [{{ currentResidueValues.map((v) => Number(v.toFixed(3))).join(', ') }}]
              </p>
              <p class="text-[10px] leading-relaxed text-slate-500">
                Pass 0 first reads class words. Each set cascade bit then selects a VQ book;
                residue type 0/1 places vectors per channel, while type 2 interleaves them
                across channels. The current codebook entry is the vector shown here.
              </p>
            </template>
          </div>

          <!-- Coupling -->
          <div v-else-if="stage === 'coupling'" class="mt-3 space-y-2">
            <template v-if="timeline.currentStep?.type === 'vorbis:coupling'">
              <p class="font-mono text-[10px] text-slate-300">
                pair {{ timeline.currentStep.pairIndex }} · magnitude ch
                {{ timeline.currentStep.magnitudeChannel }} ↔ angle ch
                {{ timeline.currentStep.angleChannel }} · bins
                {{ timeline.currentStep.binStart }}–{{ timeline.currentStep.binEnd }}
              </p>
              <p class="text-[10px] leading-relaxed text-slate-500">
                Inverse coupling is square-polar reconstruction in reverse coupling order. It
                consumes no bits, so the codebook view is deliberately inactive on this step.
              </p>
            </template>
          </div>

          <!-- Synthesis -->
          <div v-else-if="stage === 'synthesis'" class="mt-3 space-y-2">
            <template v-if="timeline.currentStep?.type === 'vorbis:synthesis'">
              <p class="font-mono text-[10px] text-slate-300">
                {{ timeline.currentStep.samplesPerChannel.toLocaleString() }} samples/channel ·
                {{ timeline.currentStep.channels }} channels ·
                {{ timeline.currentStep.sampleRate.toLocaleString() }} Hz
              </p>
              <p class="font-mono text-[10px] text-slate-500">
                PCM bytes {{ timeline.currentStep.outputStart.toLocaleString() }}–{{ (timeline.currentStep.outputStart + timeline.currentStep.pcm.byteLength).toLocaleString() }} ·
                {{ timeline.currentStep.spectra.length }} final spectra
              </p>
              <p class="text-[10px] leading-relaxed text-slate-500">
                The residue multiplied by the floor curve ran the inverse MDCT. The windowed
                tail laps with the adjacent packet; this step carries the exact final spectrum
                and the PCM just written.
              </p>
            </template>
          </div>

          <div v-else class="mt-3 text-[10px] leading-relaxed text-slate-500">
            {{ timeline.currentStep?.description || 'Scrub the timeline into this packet to watch its decode.' }}
          </div>
        </div>

        <!-- AAC's row 2: the tree spans both columns. -->
        <div
          data-testid="vorbis-codebook-tree-slot"
          class="h-[24rem] min-w-0 overflow-y-auto xl:col-span-2"
        >
          <VorbisCodebookView
            v-if="codebook"
            part="tree"
            :codebook="codebook"
            :use="packetUse"
            :active="codeActive"
            :note="inactiveNote"
            :setup="setupCodebook"
          />
          <div
            v-else
            data-testid="vorbis-codebook-tree-placeholder"
            class="flex h-full items-center justify-center rounded-xl border border-slate-800 bg-slate-950 p-4 text-center text-[11px] leading-relaxed text-slate-500"
          >
            The Huffman tree appears with the first codebook read.
          </div>
        </div>
      </div>
    </section>
  </div>
  <div v-else class="p-4 text-xs text-slate-500">
    No Vorbis setup is available in this scope.
  </div>
</template>