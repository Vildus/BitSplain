<script setup lang="ts">
import type { Mp3FrameModel, Mp3SegmentModel } from '@/lib/mp3/mp3-model'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { computed } from 'vue'

const props = defineProps<{ frame: Mp3FrameModel }>()

const fileStore = useFileStore()
const timeline = useTimelineStore()

const segment = computed(() => {
  const seg = fileStore.activeMp3Segment
  return seg?.frames.some((f) => f.index === props.frame.index) ? seg : null
})

/** The frame's granule-channel spectra, for the mini sparklines. */
const granules = computed(() => {
  const seg = segment.value as Mp3SegmentModel | null
  if (!seg) return []
  return props.frame.spectra.map((perChannel, granule) => ({
    granule,
    channels: perChannel.map((index) => seg.spectra[index] ?? null),
  }))
})

function sparkline(values: Float32Array | null): string {
  if (!values) return ''
  let max = 0
  for (let i = 0; i < values.length; i++) max = Math.max(max, Math.abs(values[i]!))
  if (max <= 0) return ''
  // 24 columns over the 576 lines (log-ish magnitude).
  const cols = 24
  let out = ''
  for (let c = 0; c < cols; c++) {
    let m = 0
    const from = Math.floor((c * values.length) / cols)
    const to = Math.floor(((c + 1) * values.length) / cols)
    for (let i = from; i < to; i++) m = Math.max(m, Math.abs(values[i]!))
    const h = Math.round((Math.log10(1 + (m / max) * 9) / 1) * 4)
    out += '▁▂▃▄▅▆▇█'[Math.min(7, h)]!
  }
  return out
}

function jumpTo(step: number): void {
  timeline.pause()
  timeline.goTo(step)
}
</script>

<template>
  <div data-testid="mp3-frame-detail" class="space-y-2 text-xs">
    <header class="flex items-baseline justify-between">
      <h4 class="text-sm font-bold text-slate-200">frame #{{ frame.index }}</h4>
      <span class="font-mono text-[10px] text-slate-500">
        bytes {{ frame.byteStart.toLocaleString() }}–{{ frame.byteEnd.toLocaleString() }} ·
        {{ frame.stepEnd - frame.stepStart }} steps
      </span>
    </header>

    <dl class="grid grid-cols-2 gap-x-4 gap-y-1 rounded-lg border border-slate-800 bg-slate-900/60 p-3 font-mono text-[11px]">
      <dt class="text-slate-500">version</dt>
      <dd class="text-slate-300">{{ frame.header.version }} Layer III</dd>
      <dt class="text-slate-500">bitrate</dt>
      <dd class="text-slate-300">{{ frame.header.bitrateKbps }} kbps</dd>
      <dt class="text-slate-500">sample rate</dt>
      <dd class="text-slate-300">{{ frame.header.sampleRateHz.toLocaleString() }} Hz</dd>
      <dt class="text-slate-500">channel mode</dt>
      <dd class="text-slate-300">
        {{ frame.header.channelMode }}
        <template v-if="frame.header.msStereo">+ MS</template>
        <template v-if="frame.header.intensityStereo">+ intensity</template>
      </dd>
      <dt class="text-slate-500">samples</dt>
      <dd class="text-slate-300">{{ frame.header.frameSamples }} ({{ frame.granuleCount }} granules)</dd>
      <dt class="text-slate-500">main_data_begin</dt>
      <dd class="text-slate-300">{{ frame.mainDataBegin }} B</dd>
      <dt class="text-slate-500">padding</dt>
      <dd class="text-slate-300">{{ frame.header.padding ? '1 byte' : 'none' }}</dd>
    </dl>

    <p v-if="frame.error" class="rounded border border-red-900 bg-red-950/50 p-2 text-red-300">
      {{ frame.error }}
    </p>

    <!-- Granule spectra sparklines: click to jump to the granule's step. -->
    <button
      v-for="g in granules"
      :key="g.granule"
      type="button"
      class="block w-full rounded-lg border border-slate-800 bg-slate-900/60 p-2 text-left transition-colors hover:brightness-125"
      @click="jumpTo(frame.stepStart)"
    >
      <span class="flex items-center justify-between font-mono text-[10px] text-slate-400">
        <span>granule {{ g.granule }}</span>
        <span>{{ g.channels.length }} ch</span>
      </span>
      <span
        v-for="(ch, ci) in g.channels"
        :key="ci"
        class="mt-0.5 block truncate font-mono text-[10px] text-sky-400"
      >
        ch{{ ci }} {{ sparkline(ch?.values ?? null) || '(all zero)' }}
      </span>
    </button>
  </div>
</template>
