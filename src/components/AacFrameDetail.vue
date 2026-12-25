<script setup lang="ts">
import { computed } from 'vue'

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

/** The frame's steps (segment-local), in timeline order. */
const frameSteps = computed(() => {
  const seg = segment.value
  if (!seg) return []
  const from = Math.max(0, props.frame.stepStart - seg.stepStart)
  const to = Math.max(from, props.frame.stepEnd - seg.stepStart)
  return seg.steps.slice(from, to)
})

const sections = computed(() => frameSteps.value.filter((s) => s.type === 'aac:section'))
const scalefactors = computed(() => frameSteps.value.filter((s) => s.type === 'aac:scalefactor'))
const tns = computed(() => frameSteps.value.filter((s) => s.type === 'aac:tns'))
const stereo = computed(() => frameSteps.value.find((s) => s.type === 'aac:stereo'))
const currentSpectral = computed(() => {
  const step = timeline.currentStep
  return step?.type === 'aac:spectral' ? step : null
})

const WINDOW_NAMES = ['only long', 'long start', 'eight short', 'long stop']
function codebookName(cb: number): string {
  if (cb === 0) return 'zero'
  if (cb === 13) return 'noise (PNS)'
  if (cb === 14) return 'intensity −'
  if (cb === 15) return 'intensity +'
  return `${cb}`
}
</script>

<template>
  <div data-testid="aac-frame-detail" class="space-y-3 text-[11px]">
    <div class="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
      <p class="font-semibold text-slate-200">
        AAC frame {{ frame.index }} · {{ frame.config.frameLength }} samples ·
        {{ frame.config.sampleRateHz.toLocaleString() }} Hz · {{ frame.config.channels }} channel{{ frame.config.channels === 1 ? '' : 's' }}
      </p>
      <p class="mt-1 font-mono text-[10px] text-slate-500">
        bytes {{ frame.byteStart.toLocaleString() }}–{{ frame.byteEnd.toLocaleString() }} ·
        windows: {{ frame.windowSequences.map((s) => WINDOW_NAMES[s]).join(', ') }}
      </p>
    </div>

    <div v-if="stereo" class="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
      <p class="font-semibold text-slate-200">Stereo reconstruction</p>
      <p class="mt-1 text-slate-400">{{ stereo.description }}</p>
      <p v-if="stereo.msMaskPresent !== undefined" class="mt-1 font-mono text-[10px] text-slate-500">
        ms_mask_present = {{ stereo.msMaskPresent }} · mask {{ stereo.flags.join(' ') }}
      </p>
    </div>

    <div class="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
      <p class="font-semibold text-slate-200">Sections (scalefactor-band codebooks)</p>
      <table class="mt-2 w-full text-left font-mono text-[10px]">
        <thead class="text-slate-500">
          <tr><th class="pr-2">group</th><th class="pr-2">bands</th><th>codebook</th></tr>
        </thead>
        <tbody>
          <tr v-for="(s, i) in sections" :key="i" class="border-t border-slate-900">
            <td class="pr-2">{{ s.group }}</td>
            <td class="pr-2">{{ s.sfbStart }}–{{ s.sfbEnd - 1 }}</td>
            <td>{{ codebookName(s.codebook) }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <div class="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
      <p class="font-semibold text-slate-200">Scalefactors</p>
      <div class="mt-2 max-h-48 overflow-y-auto">
        <table class="w-full text-left font-mono text-[10px]">
          <thead class="sticky top-0 bg-slate-950 text-slate-500">
            <tr><th class="pr-2">g</th><th class="pr-2">sfb</th><th class="pr-2">cb</th><th class="pr-2">Δ</th><th>value</th></tr>
          </thead>
          <tbody>
            <tr v-for="(s, i) in scalefactors" :key="i" class="border-t border-slate-900">
              <td class="pr-2">{{ s.group }}</td>
              <td class="pr-2">{{ s.sfb }}</td>
              <td class="pr-2">{{ codebookName(s.codebook) }}</td>
              <td class="pr-2">{{ s.delta >= 0 ? '+' : '' }}{{ s.delta }}</td>
              <td>{{ s.value }}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>

    <div v-if="tns.length > 0" class="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
      <p class="font-semibold text-slate-200">Temporal noise shaping</p>
      <ul class="mt-1 space-y-1 font-mono text-[10px] text-slate-400">
        <li v-for="(f, i) in tns" :key="i">
          window {{ f.window }} · filter {{ f.filter }} · length {{ f.length }} · order {{ f.order }} ·
          {{ f.direction ? 'backward' : 'forward' }} · [{{ f.coefficients.map((c) => c.toFixed(3)).join(', ') }}]
        </li>
      </ul>
    </div>

    <div v-if="currentSpectral" class="rounded-lg border border-slate-800 bg-slate-950/60 p-3">
      <p class="font-semibold text-slate-200">Current spectral tuple</p>
      <p class="mt-1 font-mono text-[10px] text-sky-300">
        code {{ currentSpectral.codeLen ? currentSpectral.code.toString(2).padStart(currentSpectral.codeLen, '0') : '(none)' }}
        → [{{ currentSpectral.quantized.join(', ') }}]
      </p>
      <p class="mt-1 font-mono text-[10px] text-slate-500">
        group {{ currentSpectral.group }} · window {{ currentSpectral.windowInGroup }} · band {{ currentSpectral.sfb }} ·
        lines {{ currentSpectral.lineStart }}–{{ currentSpectral.lineStart + currentSpectral.lineCount - 1 }} ·
        codebook {{ currentSpectral.codebook }}<template v-if="currentSpectral.escape"> · escape</template>
      </p>
    </div>
  </div>
</template>
