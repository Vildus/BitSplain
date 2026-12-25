<script setup lang="ts">
/** The chroma half of the AVC interpolation view: Cb and Cr are
 *  4:2:0 half-resolution planes, so the selected partition's
 *  top-left chroma sample reads the 2×2 eighth-pel bilinear. The
 *  traces come from the decoder's own motion library (pinned against
 *  mcChromaBlock), never a separate approximation. */
import type { AvcChromaInterpTrace } from '@/lib/avc/motion'

defineProps<{ traces: { cb: AvcChromaInterpTrace; cr: AvcChromaInterpTrace } }>()
</script>

<template>
  <div class="grid grid-cols-2 gap-2" data-testid="avc-motion-chroma-interpolation">
    <div
      v-for="plane in (['cb', 'cr'] as const)"
      :key="plane"
      class="rounded border border-slate-800 bg-slate-900/50 p-2"
      :data-testid="`avc-motion-chroma-${plane}`"
    >
      <p class="text-slate-400">
        {{ plane === 'cb' ? 'Cb' : 'Cr' }} — phase
        {{ traces[plane].fx }}/{{ traces[plane].fy }} ⅛px, landing
        ({{ traces[plane].refX }}, {{ traces[plane].refY }})
      </p>
      <div class="mt-1 grid w-fit grid-cols-2 gap-px font-mono text-[9px]">
        <div
          v-for="(tap, ti) in traces[plane].taps"
          :key="ti"
          class="flex h-8 w-16 flex-col items-center justify-center rounded-[1px] border border-amber-900/60 bg-amber-950/20"
          :title="`sample (${tap.x}, ${tap.y}) = ${tap.sample}; weight ${tap.weight}; product ${tap.product}`"
        >
          <span class="text-amber-200">{{ tap.sample }}</span>
          <span class="text-slate-500">× {{ tap.weight }}</span>
        </div>
      </div>
      <p class="mt-1 text-slate-500">
        (Σ {{ traces[plane].sum }} + 32) &gt;&gt; 6 =
        <span class="text-sky-300">{{ traces[plane].result }}</span>
      </p>
    </div>
  </div>
</template>