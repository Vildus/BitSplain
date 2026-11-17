<script setup lang="ts">
import { computed } from 'vue'

import type { FlacFrameModel } from '@/lib/flac/decode-segment'

const props = defineProps<{ frame: FlacFrameModel }>()

const modeNames: Record<number, string> = {
  0b1000: 'left/side (side = L − R)',
  0b1001: 'right/side (side = L − R)',
  0b1010: 'mid/side (mid = (L+R)/2, side = L − R)',
}

const channelModeName = computed(() =>
  props.frame.channelAssignment <= 7
    ? `${props.frame.channelAssignment + 1} independent channels`
    : modeNames[props.frame.channelAssignment]!,
)

/** Max |coefficient| for scaling the coefficient bar chart. */
const coeffScale = computed(() => {
  let max = 1
  for (const sub of props.frame.subframes) {
    for (const c of sub.coefficients ?? []) max = Math.max(max, Math.abs(c))
  }
  return max
})
</script>

<template>
  <section data-testid="flac-frame-detail" class="space-y-3">
    <header>
      <h3 class="text-sm font-bold text-slate-200">
        Frame #{{ frame.index }}
        <span class="ml-2 text-[11px] font-normal text-slate-500">
          {{ frame.blockSize.toLocaleString() }} samples ·
          {{ frame.byteEnd - frame.byteOffset }} bytes
        </span>
      </h3>
    </header>

    <dl class="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-0.5 text-xs">
      <dt class="text-slate-500">channel mode</dt>
      <dd class="text-slate-300">{{ channelModeName }}</dd>
      <dt class="text-slate-500">sample rate</dt>
      <dd class="text-slate-300">{{ frame.sampleRate.toLocaleString() }} Hz</dd>
      <dt class="text-slate-500">bit depth</dt>
      <dd class="text-slate-300">{{ frame.bitDepth }} bits</dd>
      <dt class="text-slate-500">coded number</dt>
      <dd class="text-slate-300">
        {{ frame.codedNumber.toLocaleString() }}
        ({{ frame.blockingStrategy === 0 ? 'frame number' : 'first sample number' }})
      </dd>
      <dt class="text-slate-500">output range</dt>
      <dd class="text-slate-300">
        {{ frame.outputStart.toLocaleString() }}–{{ frame.outputEnd.toLocaleString() }} bytes
      </dd>
    </dl>

    <div
      v-for="(sub, channel) in frame.subframes"
      :key="channel"
      class="rounded-lg border border-slate-800 bg-slate-900/60 p-3"
    >
      <p class="mb-1 font-mono text-xs text-sky-300">
        subframe {{ channel }}: {{ sub.type }}{{ sub.order ? ` (order ${sub.order})` : '' }}{{
          sub.wastedBits ? `, ${sub.wastedBits} wasted bits` : ''
        }}
      </p>

      <!-- LPC coefficients as a bar chart. -->
      <div v-if="sub.coefficients?.length" class="mb-2">
        <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
          LPC coefficients ({{ sub.precision }} bits, shift {{ sub.shift }})
        </p>
        <div class="flex h-16 items-center gap-[2px]">
          <div
            v-for="(coefficient, i) in sub.coefficients"
            :key="i"
            class="relative flex h-full w-2 flex-col justify-center"
            :title="`coefficient ${i} = ${coefficient}`"
          >
            <div
              class="w-full rounded-[1px]"
              :class="coefficient >= 0 ? 'bg-emerald-500' : 'bg-rose-500'"
              :style="{ height: `${(Math.abs(coefficient) / coeffScale) * 100}%` }"
            />
          </div>
        </div>
      </div>

      <!-- Rice partitions: color-coded parameters. -->
      <div v-if="sub.partitions.length">
        <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
          Rice partitions (parameter per partition)
        </p>
        <div class="flex flex-wrap gap-px" data-testid="rice-partition-grid">
          <div
            v-for="(partition, i) in sub.partitions"
            :key="i"
            class="flex h-5 items-center justify-center rounded-[1px] px-1 font-mono text-[9px] text-black/70"
            :style="{
              backgroundColor:
                partition.parameter === null
                  ? '#f472b6'
                  : `rgb(${Math.min(255, partition.parameter * 28 + 40)}, ${Math.max(
                      40,
                      220 - partition.parameter * 16,
                    )}, 80)`,
            }"
            :title="
              partition.parameter === null
                ? `partition ${i}: ESCAPED, raw ${partition.escapedBits}-bit residuals`
                : `partition ${i}: k=${partition.parameter}, ${partition.sampleCount} samples`
            "
          >
            {{ partition.parameter === null ? 'esc' : partition.parameter }}
          </div>
        </div>
      </div>
    </div>

    <p class="text-[11px] leading-relaxed text-slate-500">
      Each subframe predicts its channel's samples and Rice-codes the residuals. Scrub the timeline
      to watch samples appear one by one in the Audio tab; hover a sample there for the exact
      prediction math.
    </p>
  </section>
</template>
