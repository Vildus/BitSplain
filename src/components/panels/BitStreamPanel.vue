<script setup lang="ts">
import { computed } from 'vue'

import BitLegend from '@/components/BitLegend.vue'
import BitStream from '@/components/BitStream.vue'
import HexView from '@/components/HexView.vue'
import { fieldsOfStep } from '@/lib/bit-fields'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const bytes = computed(() => fileStore.timelineBytes ?? new Uint8Array(0))

const currentStep = computed(() => timeline.currentStep)

/** The scope's format — a bzip2/LZMA/xz zip entry presents as such. */
const scopeKind = computed(() => fileStore.scopeKind)

/**
 * zstd mixes two bit conventions: headers and FSE table descriptions are
 * read FORWARD, LSB-first within each byte (like DEFLATE); the Huffman
 * literal streams, the Huffman weight stream and the sequence bitstream
 * are read BACKWARDS from their end, MSB-first within each byte. The bit
 * display must match the convention of the CURRENT step or its highlight
 * would mirror within each byte.
 */
const REVERSE_STREAM_STEPS = new Set([
  'zstd:literal',
  'zstd:huffman-weight',
  'zstd:fse-init',
  'zstd:sequence',
])

/** zstd's Huffman streams read BACKWARDS from their end; everything
 *  else MSB-first (FLAC, JPEG, MP3, MP4/AVC) reads forward. */
const isReverseStream = computed(() => {
  const kind = fileStore.scopeKind
  if (kind !== 'zstd') return false
  const step = currentStep.value
  return step ? REVERSE_STREAM_STEPS.has(step.type) : false
})

/** A lossy-webp step decoded through the bool decoder (everything
 *  but the container steps and the uncompressed keyframe header,
 *  which is a real bit layout). */
const isEcStep = computed(() => {
  if (!fileStore.isLossyWebp) return false
  const t = currentStep.value?.type
  return t === 'vp8:field' || t === 'vp8:mb' || t === 'vp8:token' || t === 'vp8:row'
})

const msbFirst = computed(() => {
  const kind = fileStore.scopeKind
  if (kind === 'zstd') {
    const step = currentStep.value
    return step ? REVERSE_STREAM_STEPS.has(step.type) : false
  }
  if (kind === 'flac' || kind === 'bzip2' || kind === 'jpeg' || kind === 'mp3' || kind === 'aac') return true
  return kind === 'lzma' || kind === 'xz' || kind === 'mp4'
})

/** FLAC, bzip2, JPEG & MP3 number bits by display cell (forward
 *  MSB-first bitstream — MP3's reader.fileBit() numbers bits in read
 *  order, first-read bit of a byte = index 0, so the panel must match
 *  or every highlight mirrors within its byte). */
const numbering = computed<'lsb' | 'msb'>(() => {
  const kind = fileStore.scopeKind
  return kind === 'flac' || kind === 'bzip2' || kind === 'jpeg' || kind === 'mp3' || kind === 'aac' || kind === 'mp4'
    ? 'msb'
    : 'lsb'
})

/** Opus raw-bit steps read from the frame's end — badge it. */
const readsFromFrameEnd = computed(() => {
  const step = currentStep.value
  return (step?.type === 'celt:ec' || step?.type === 'silk:ec') && step.method === 'raw-bits'
})

/** Opus range steps that consumed nothing — say so. */
const noRenormalization = computed(() => {
  const step = currentStep.value
  if (!step) return false
  if (step.type === 'celt:ec' || step.type === 'silk:ec') {
    return step.method !== 'raw-bits' && (step.renormBytes ?? 0) === 0
  }
  // A VP8 bool-decoded step whose span is empty: its decisions
  // renormalized nothing, so the coder consumed no bytes.
  return (
    (step.type === 'vp8:field' || step.type === 'vp8:mb' || step.type === 'vp8:token') &&
    step.bitEnd === step.bitStart
  )
})

/** MP3 scalefactor groups that consumed no bits: scfsi reuse (the
 *  values come from granule 0) or slen 0 (all values implicit zeros).
 *  Used to show a badge — the bit highlight is correctly empty. */
const scfNoBits = computed(() => {
  const step = currentStep.value
  if (step?.type !== 'mp3:scf' || step.bitEnd !== step.bitStart) return null
  return step.reused
    ? 'no bits read — reused from granule 0 (scfsi)'
    : 'no bits read — slen 0, every value is an implicit zero'
})

const highlight = computed<[number, number]>(() => {
  const step = currentStep.value
  if (!step || !bytes.value.length) return [0, 0]
  const start = Math.max(0, Math.min(bytes.value.length, Math.floor(step.bitStart / 8)))
  const end = Math.max(start, Math.min(bytes.value.length, Math.ceil(step.bitEnd / 8)))
  return [start, end]
})

/**
 * The current step's per-field annotations: derived on demand for hot
 * per-symbol steps (JPEG photos carry millions), materialized for the
 * cold structural ones.
 */
const bitFields = computed(() => (currentStep.value ? fieldsOfStep(currentStep.value) : []))

/** The step colors its fields locally (distinct within the step). */
const localColors = computed(
  () =>
    currentStep.value?.localFieldColors ??
    // Types whose fields are locally colored without a per-step flag
    // (the flag was dropped from the hot steps to save memory).
    (currentStep.value !== null &&
      currentStep.value.type.startsWith('webp:pixel:')),
)
</script>

<template>
  <div data-testid="bitstream-panel" class="space-y-4 p-4">
    <section>
      <h3 class="mb-2 flex flex-wrap items-baseline gap-x-3 text-sm font-bold text-slate-200">
        Bit-level view
        <span class="ml-1 text-[11px] font-normal text-slate-500">
          <template v-if="isEcStep">
            the bytes the current step's renormalization pulled — the VP8 bool decoder is not bit-aligned
          </template>
          <template v-else>
            the exact bits the current step consumes, in
            {{ scopeKind === 'bzip2' || scopeKind === 'jpeg' ? 'the entropy stream, MSB first' : scopeKind === 'vorbis' ? 'the Vorbis bitstream, LSB first' : scopeKind === 'flac' ? 'the FLAC bitstream, MSB first' : scopeKind === 'mp3' ? 'the MPEG bitstream, MSB first' : scopeKind === 'aac' ? 'the AAC bitstream, MSB first' : scopeKind === 'mp4' ? 'the box stream, big-endian and byte-aligned' : "DEFLATE's read order" }}
          </template>
        </span>
        <span
          v-if="readsFromFrameEnd"
          data-testid="ec-raw-bits-badge"
          class="rounded bg-purple-950/70 px-2 py-0.5 text-[10px] font-semibold normal-case text-purple-300"
          title="Opus packs raw bits (fine energy, the low bits of large PVQ codewords) from the frame's END, backwards — the range coder reads from the front. The anchor jumping between the two is by design."
        >
          ⇄ read from the frame's end, LSB-first
        </span>
        <span
          v-else-if="noRenormalization"
          class="rounded bg-slate-800 px-2 py-0.5 text-[10px] font-semibold normal-case text-slate-400"
          title="This read triggered no renormalization — the range coder consumed nothing from the byte stream."
        >
          no renormalization — nothing consumed
        </span>
        <span
          v-else-if="scfNoBits"
          data-testid="scf-no-bits-badge"
          class="rounded bg-amber-950/70 px-2 py-0.5 text-[10px] font-semibold normal-case text-amber-300"
          title="Scalefactors are grouped; granule 1 may reuse granule 0's values for a group (scfsi bits in the side info), and a group whose slen is 0 reads nothing — every value is an implicit zero. No bits are consumed."
        >
          {{ scfNoBits }}
        </span>
      </h3>
      <div class="flex items-start gap-3">
        <BitStream
          class="min-w-0 flex-1"
          :bytes="bytes"
          :bit-start="currentStep?.bitStart ?? 0"
          :bit-end="currentStep?.bitEnd ?? 0"
          :msb-first="msbFirst"
          :range-coder="scopeKind === 'lzma' || scopeKind === 'xz' || isEcStep"
          :reverse="isReverseStream"
          :numbering="numbering"
          :fields="bitFields"
          :local-colors="localColors"
        />
        <BitLegend :fields="bitFields" :local-colors="localColors" />
      </div>
    </section>
    <section>
      <h3 class="mb-2 text-sm font-bold text-slate-200">
        Hex dump
        <span class="ml-2 text-[11px] font-normal text-slate-500">
          highlighted bytes = current step (scroll follows the timeline)
        </span>
      </h3>
      <HexView
        :bytes="bytes"
        :highlight-start="highlight[0]"
        :highlight-end="highlight[1]"
        :follow-key="timeline.current"
      />
    </section>
  </div>
</template>
