<script setup lang="ts">
import { computed } from 'vue'

import AacBandMap from '@/components/AacBandMap.vue'
import AacMiniSpectrum from '@/components/AacMiniSpectrum.vue'
import AacScalefactorHuffmanView from '@/components/AacScalefactorHuffmanView.vue'
import AacSpectralHuffmanView from '@/components/AacSpectralHuffmanView.vue'
import {
  aacBandLayout,
  aacChannelLabel,
  aacGroupWindows,
  aacWindowGroupLabel,
  type AacIcsStep,
} from '@/lib/aac/aac-bands'
import type { AacFrameModel, AacSegmentModel } from '@/lib/aac/aac-model'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const props = defineProps<{ frame: AacFrameModel }>()
const fileStore = useFileStore()
const timeline = useTimelineStore()

const segment = computed<AacSegmentModel | null>(() => {
  const seg = fileStore.activeAacSegment
  return seg?.frames.some((f) => f.index === props.frame.index) ? seg : null
})

/** The frame's steps in timeline order (segment-local slice). */
const frameSteps = computed(() => {
  const seg = segment.value
  if (!seg) return []
  const from = Math.max(0, props.frame.stepStart - seg.stepStart)
  const to = Math.max(from, props.frame.stepEnd - seg.stepStart)
  return seg.steps.slice(from, to)
})

const inFrame = computed(
  () => timeline.current >= props.frame.stepStart && timeline.current < props.frame.stepEnd,
)
const currentStep = computed(() => (inFrame.value ? timeline.currentStep : null))

type Stage =
  | 'idle'
  | 'element'
  | 'ics'
  | 'section'
  | 'scalefactor'
  | 'spectral'
  | 'pulse'
  | 'tns'
  | 'stereo'
  | 'synthesis'

const stage = computed<Stage>(() => {
  switch (currentStep.value?.type) {
    case 'aac:element': return 'element'
    case 'aac:ics': return 'ics'
    case 'aac:section': return 'section'
    case 'aac:scalefactor': return 'scalefactor'
    case 'aac:spectral': return 'spectral'
    case 'aac:pulse': return 'pulse'
    case 'aac:tns': return 'tns'
    case 'aac:stereo': return 'stereo'
    case 'aac:synthesis': return 'synthesis'
    default: return 'idle'
  }
})

const STAGE_LABELS: Record<Stage, string> = {
  idle: 'frame summary',
  element: 'syntactic element',
  ics: 'individual channel stream',
  section: 'section data (band codebooks)',
  scalefactor: 'scalefactor Huffman decode',
  spectral: 'spectral Huffman decode',
  pulse: 'pulse escape',
  tns: 'temporal noise shaping',
  stereo: 'stereo reconstruction',
  synthesis: 'IMDCT + window/overlap-add',
}

const elements = computed(() =>
  frameSteps.value
    .map((step, i) => ({ step, index: props.frame.stepStart + i }))
    .filter((entry) => entry.step.type === 'aac:element'),
)
const icsSteps = computed(() => frameSteps.value.filter((s) => s.type === 'aac:ics'))

const currentIcs = computed<AacIcsStep | null>(() => {
  const step = currentStep.value
  if (!step || !('channel' in step)) return icsSteps.value[0] ?? null
  return (
    icsSteps.value.find((s) => s.channel === step.channel) ??
    icsSteps.value[0] ??
    null
  )
})

const currentLayout = computed(() => {
  const ics = currentStep.value?.type === 'aac:ics' ? currentStep.value : currentIcs.value
  return ics
    ? aacBandLayout(ics, props.frame.config.frameLength, props.frame.config.sampleRateIndex)
    : null
})

const WINDOW_NAMES = ['only long', 'long start', 'eight short', 'long stop']
const ELEMENT_NAMES = ['SCE', 'CPE', 'CCE', 'LFE', 'DSE', 'PCE', 'FIL', 'END']
function codebookName(cb: number): string {
  if (cb === 0) return 'zero'
  if (cb === 13) return 'noise (PNS)'
  if (cb === 14) return 'intensity −'
  if (cb === 15) return 'intensity +'
  return `${cb}`
}
function jumpTo(step: number): void {
  timeline.pause()
  timeline.goTo(step)
}
</script>

<template>
  <div data-testid="aac-frame-detail" class="space-y-3 text-[11px]">
    <header class="flex flex-wrap items-baseline justify-between gap-2">
      <h4 class="text-sm font-bold text-slate-200">frame #{{ frame.index }}</h4>
      <span class="font-mono text-[10px] text-slate-500">
        bytes {{ frame.byteStart.toLocaleString() }}–{{ frame.byteEnd.toLocaleString() }} ·
        {{ frame.stepEnd - frame.stepStart }} steps
      </span>
    </header>

    <dl class="grid grid-cols-2 gap-x-4 gap-y-1 rounded-lg border border-slate-800 bg-slate-900/60 p-2 font-mono text-[10px] sm:grid-cols-4">
      <dt class="text-slate-500">AAC-LC</dt>
      <dd class="text-slate-300">{{ frame.config.sampleRateHz.toLocaleString() }} Hz</dd>
      <dt class="text-slate-500">channels</dt>
      <dd class="text-slate-300">{{ frame.config.channels }} ({{ frame.config.channelConfiguration }})</dd>
      <dt class="text-slate-500">frame length</dt>
      <dd class="text-slate-300">{{ frame.config.frameLength }} samples</dd>
      <dt class="text-slate-500">transport</dt>
      <dd class="text-slate-300">{{ frame.config.source === 'adts' ? 'ADTS' : 'AudioSpecificConfig' }}</dd>
    </dl>
    <p class="font-mono text-[10px] text-slate-500">
      windows:
      {{ frame.windowSequences.map((s, i) => `${aacChannelLabel(i, frame.config)}: ${WINDOW_NAMES[s]}`).join(' · ') }}
    </p>

    <p class="rounded-lg border border-slate-800 bg-slate-900/40 p-2 text-[10px] leading-relaxed text-slate-400">
      AAC decodes in stages: the <span class="text-slate-300">raw_data_block</span> carries
      SCE/CPE/LFE elements; each channel's ICS names its window sequence, scalefactor-band count
      and global gain; section data assigns a Huffman codebook to runs of bands; scalefactor
      codes set per-band gains; spectral Huffman tuples fill the MDCT lines; then PNS, M/S or
      intensity, pulse, TNS and the IMDCT/window-overlap turn them into PCM. Scrub the timeline
      and this panel follows the stage — the trees, bands and spectra below are the live decode.
    </p>

    <div class="min-h-[22rem] space-y-3">
      <p class="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
        decoding now — <span class="text-sky-400">{{ STAGE_LABELS[stage] }}</span>
      </p>

      <!-- Element -->
      <template v-if="stage === 'element' && currentStep?.type === 'aac:element'">
        <div class="rounded-lg border border-sky-900 bg-sky-950/30 p-3">
          <p class="font-mono text-[12px] text-sky-200">
            {{ ELEMENT_NAMES[currentStep.elementType] ?? currentStep.elementType }} #{{ currentStep.elementId }}
          </p>
          <p class="mt-1 text-[10px] text-slate-400">
            {{ currentStep.channels }} channel{{ currentStep.channels === 1 ? '' : 's' }}
            <template v-if="currentStep.elementType === 1">
              · {{ currentStep.commonWindow ? 'common window (one ICS, two channels)' : 'independently configured channels' }}
            </template>
          </p>
        </div>
        <p class="text-[10px] leading-relaxed text-slate-500">
          SCE is a single channel, CPE a channel pair, LFE the low-frequency effects channel.
          A CPE with a common window shares its ICS — and therefore its window groups and
          scalefactor-band layout — between left and right.
        </p>
      </template>

      <!-- ICS -->
      <template v-else-if="stage === 'ics' && currentStep?.type === 'aac:ics'">
        <dl class="grid grid-cols-2 gap-x-4 gap-y-1 rounded-lg border border-sky-900 bg-sky-950/40 p-2 font-mono text-[10px] sm:grid-cols-3">
          <dt class="text-slate-500">window sequence</dt>
          <dd class="text-slate-300">{{ WINDOW_NAMES[currentStep.windowSequence] }}</dd>
          <dt class="text-slate-500">window shape</dt>
          <dd class="text-slate-300">{{ currentStep.windowShape ? 'KBD' : 'sine' }}</dd>
          <dt class="text-slate-500">max_sfb</dt>
          <dd class="text-slate-300">{{ currentStep.maxSfb }}</dd>
          <dt class="text-slate-500">global gain</dt>
          <dd class="text-slate-300">{{ currentStep.globalGain }}</dd>
          <dt class="text-slate-500">channel</dt>
          <dd class="text-slate-300">{{ aacChannelLabel(currentStep.channel, frame.config) }}</dd>
          <dt class="text-slate-500">window groups</dt>
          <dd class="text-slate-300">{{ currentStep.numWindowGroups }}</dd>
        </dl>
        <div class="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
          <p class="mb-2 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
            window groups — the “group” the tables refer to
          </p>
          <div v-if="currentStep.windowSequence === 2" class="space-y-1">
            <div
              v-for="(length, g) in currentStep.groupLengths"
              :key="g"
              class="flex items-center gap-2"
            >
              <span class="w-28 shrink-0 font-mono text-[10px] text-slate-400">
                {{ aacWindowGroupLabel(currentLayout, g) }}
              </span>
              <span class="flex gap-1">
                <span
                  v-for="w in currentLayout ? aacGroupWindows(currentLayout, g) : []"
                  :key="w"
                  class="flex h-7 w-7 items-center justify-center rounded border border-sky-800 bg-sky-950/50 font-mono text-[10px] text-sky-200"
                >
                  w{{ w }}
                </span>
              </span>
              <span class="font-mono text-[10px] text-slate-600">{{ length }} window{{ length === 1 ? '' : 's' }}</span>
            </div>
          </div>
          <div v-else class="flex items-center gap-2">
            <span class="flex h-8 w-20 items-center justify-center rounded border border-sky-800 bg-sky-950/50 font-mono text-[10px] text-sky-200">
              long window
            </span>
            <span class="text-[10px] text-slate-500">
              one window group (index 0) — there is no group choice for long windows
            </span>
          </div>
        </div>
        <p class="text-[10px] leading-relaxed text-slate-500">
          A window group is a run of short windows that share scalefactor values. Long windows
          always have exactly one group, so a “group 0” column carries no information for them —
          the panel labels it “long window” instead.
        </p>
      </template>

      <!-- Section data -->
      <template v-else-if="stage === 'section' && currentStep?.type === 'aac:section'">
        <div class="rounded-lg border border-sky-900 bg-sky-950/30 p-2 font-mono text-[10px] text-slate-300">
          {{ aacChannelLabel(currentStep.channel, frame.config) }} ·
          {{ aacWindowGroupLabel(currentLayout, currentStep.group) }} ·
          bands {{ currentStep.sfbStart }}–{{ currentStep.sfbEnd - 1 }} →
          {{ codebookName(currentStep.codebook) }}
        </div>
        <AacBandMap
          v-if="segment"
          :segment="segment"
          :frame="frame"
          :channel="currentStep.channel"
          :timeline-index="timeline.current"
          mode="codebooks"
          :height="96"
          test-id="aac-section-band-map"
        />
        <p class="text-[10px] leading-relaxed text-slate-500">
          Section data is run-length coded: a 4-bit codebook followed by a run of scalefactor
          bands. Codebook 0 is silence, 13 is perceptual noise substitution, and 14/15 are
          intensity stereo; every other codebook is a spectral Huffman table. The amber outline
          is the section the timeline is on.
        </p>
      </template>

      <!-- Scalefactors -->
      <template v-else-if="stage === 'scalefactor' && currentStep?.type === 'aac:scalefactor'">
        <div class="rounded-lg border border-amber-900 bg-amber-950/20 p-2 font-mono text-[10px] text-slate-300">
          {{ aacChannelLabel(currentStep.channel, frame.config) }} ·
          {{ aacWindowGroupLabel(currentLayout, currentStep.group) }} ·
          sfb {{ currentStep.sfb }} · {{ codebookName(currentStep.codebook) }} ·
          Δ {{ currentStep.delta >= 0 ? '+' : '' }}{{ currentStep.delta }} →
          value {{ currentStep.value }}
          <template v-if="currentStep.noisePreamble"> · 9-bit noise preamble</template>
        </div>
        <div data-testid="aac-scalefactor-huffman" class="grid gap-3 xl:grid-cols-2">
          <AacScalefactorHuffmanView :step="currentStep" part="table" />
          <div class="space-y-2">
            <AacBandMap
              v-if="segment"
              :segment="segment"
              :frame="frame"
              :channel="currentStep.channel"
              :timeline-index="timeline.current"
              mode="scalefactors"
              :height="120"
              test-id="aac-scalefactor-band-map"
            />
            <p class="text-[10px] leading-relaxed text-slate-500">
              A scalefactor is the band's volume knob. The Huffman symbol is a delta from the
              previous band; the accumulated value sets the multiplier applied to every spectral
              line in the band (ordinary bands: about 1.505 dB per unit). Noise bands use a
              separate noise-gain accumulator, and intensity bands store a position rather than a
              gain.
            </p>
          </div>
          <div class="xl:col-span-2">
            <AacScalefactorHuffmanView :step="currentStep" part="tree" />
          </div>
        </div>
      </template>

      <!-- Spectral tuple -->
      <template v-else-if="stage === 'spectral' && currentStep?.type === 'aac:spectral'">
        <div data-testid="aac-spectral-huffman" class="grid gap-3 xl:grid-cols-2">
          <AacSpectralHuffmanView :step="currentStep" part="table" />
          <div class="space-y-2">
            <div class="rounded-lg border border-slate-800 bg-slate-950/60 p-2 font-mono text-[10px] text-slate-300">
              {{ aacChannelLabel(currentStep.channel, frame.config) }} ·
              {{ aacWindowGroupLabel(currentLayout, currentStep.group) }} ·
              window {{ currentStep.windowInGroup }} · sfb {{ currentStep.sfb }} ·
              lines {{ currentStep.lineStart }}–{{ currentStep.lineStart + currentStep.lineCount - 1 }} ·
              codebook {{ currentStep.codebook }}
              <template v-if="currentStep.escape"> · escape</template>
            </div>
            <AacMiniSpectrum
              v-if="segment"
              :segment="segment"
              :frame="frame"
              :channel="currentStep.channel"
              :height="96"
            />
          </div>
          <div class="xl:col-span-2">
            <AacSpectralHuffmanView :step="currentStep" part="tree" />
          </div>
        </div>
      </template>

      <!-- Pulse -->
      <template v-else-if="stage === 'pulse' && currentStep?.type === 'aac:pulse'">
        <div class="rounded-lg border border-amber-900 bg-amber-950/20 p-3 font-mono text-[10px] text-slate-300">
          {{ aacChannelLabel(currentStep.channel, frame.config) }} ·
          from sfb {{ currentStep.pulseStartSfb }} · positions
          {{ currentStep.positions.join(', ') }} · amplitudes
          {{ currentStep.amplitudes.join(', ') }}
        </div>
        <AacBandMap
          v-if="segment"
          :segment="segment"
          :frame="frame"
          :channel="currentStep.channel"
          :timeline-index="timeline.current"
          mode="codebooks"
          :height="80"
          test-id="aac-pulse-band-map"
        />
        <p class="text-[10px] leading-relaxed text-slate-500">
          Pulse escape nudges a few spectral lines before inverse quantization. The first position
          counts from the first line of pulse_start_sfb; subsequent offsets are relative to the
          previous pulse.
        </p>
      </template>

      <!-- TNS -->
      <template v-else-if="stage === 'tns' && currentStep?.type === 'aac:tns'">
        <div class="rounded-lg border border-violet-900 bg-violet-950/20 p-3">
          <p class="font-mono text-[10px] text-slate-300">
            {{ aacChannelLabel(currentStep.channel, frame.config) }} · window {{ currentStep.window }} ·
            filter {{ currentStep.filter }} · length {{ currentStep.length }} bands · order
            {{ currentStep.order }} · {{ currentStep.direction ? 'backward' : 'forward' }}
          </p>
          <p class="mt-1 font-mono text-[10px] text-violet-300">
            [{{ currentStep.coefficients.map((c) => c.toFixed(4)).join(', ') }}]
          </p>
        </div>
        <p class="text-[10px] leading-relaxed text-slate-500">
          Temporal noise shaping filters the spectrum over frequency before the IMDCT, shaping
          quantization noise in time. The filter's coefficients are reflection coefficients; the
          decoder converts them to LPC and runs the filter across the band's lines.
        </p>
      </template>

      <!-- Stereo -->
      <template v-else-if="stage === 'stereo' && currentStep?.type === 'aac:stereo'">
        <div class="rounded-lg border border-fuchsia-900 bg-fuchsia-950/20 p-3">
          <p class="text-[10px] text-slate-300">{{ currentStep.description }}</p>
          <p class="mt-1 font-mono text-[10px] text-slate-500">
            ms_mask_present = {{ currentStep.msMaskPresent ?? 0 }}
          </p>
          <div class="mt-2 flex flex-wrap gap-1">
            <span
              v-for="(flag, i) in currentStep.flags"
              :key="i"
              class="rounded border px-1.5 py-0.5 font-mono text-[9px]"
              :class="flag ? 'border-fuchsia-700 bg-fuchsia-950/50 text-fuchsia-200' : 'border-slate-800 text-slate-600'"
              :title="`mask bit ${i} = ${flag}`"
            >
              {{ flag ? 'M/S' : '·' }}
            </span>
          </div>
        </div>
        <p class="text-[10px] leading-relaxed text-slate-500">
          With a common window, a CPE can code mid/side instead of left/right: where the mask bit
          is set, L = M + S and R = M − S. Intensity bands instead rebuild one channel from the
          other with a per-band direction and scale.
        </p>
      </template>

      <!-- Synthesis -->
      <template v-else-if="stage === 'synthesis' && currentStep?.type === 'aac:synthesis'">
        <div class="rounded-lg border border-emerald-900 bg-emerald-950/20 p-3 font-mono text-[10px] text-slate-300">
          {{ currentStep.samplesPerChannel.toLocaleString() }} samples/channel ·
          {{ currentStep.channels }} channels · PCM bytes
          {{ currentStep.outputStart.toLocaleString() }}–{{ (currentStep.outputStart + currentStep.pcm.byteLength).toLocaleString() }} ·
          {{ currentStep.spectra.length }} spectrum snapshots
        </div>
        <p class="text-[10px] leading-relaxed text-slate-500">
          The dequantized, stereo-reconstructed, TNS-filtered coefficients ran the inverse MDCT
          and window/overlap-add. The Spectrum tab now shows this exact filterbank input; the
          Audio tab shows the PCM just written.
        </p>
      </template>

      <!-- Idle: frame summary + element jumps -->
      <template v-else>
        <p class="text-[10px] text-slate-500">
          Scrub the timeline into this frame to watch its decode, or open an element:
        </p>
        <div class="grid gap-2 sm:grid-cols-2">
          <button
            v-for="entry in elements"
            :key="entry.index"
            type="button"
            class="rounded-lg border border-slate-800 bg-slate-900/60 p-2 text-left transition-colors hover:brightness-125"
            @click="jumpTo(entry.index)"
          >
            <span class="font-mono text-[10px] text-slate-300">
              {{ entry.step.type === 'aac:element' ? ELEMENT_NAMES[entry.step.elementType] ?? entry.step.elementType : '' }}
              #{{ entry.step.type === 'aac:element' ? entry.step.elementId : '' }}
            </span>
            <span class="mt-0.5 block font-mono text-[10px] text-slate-500">
              {{ entry.step.type === 'aac:element' ? entry.step.description : '' }}
            </span>
          </button>
        </div>
      </template>
    </div>
  </div>
</template>
