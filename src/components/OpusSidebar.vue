<script setup lang="ts">
import { computed } from 'vue'

import { useFileStore } from '@/stores/file-store'

const fileStore = useFileStore()

const model = computed(() => {
  const m = fileStore.model
  return m?.kind === 'opus' ? m : null
})

const duration = computed(() => {
  const samples = model.value?.container.totalSamples ?? 0
  return samples / 48000
})

const activePacket = computed(() => fileStore.activeOpusPacket)

/** Duration formatting for packet durations. */
function ms(value: number): string {
  return `${value} ms`
}

/** Close the open packet — back to the container steps. */
function closePacket(): void {
  fileStore.closeOpusPacket()
}
</script>

<template>
  <nav data-testid="opus-sidebar" class="space-y-4 p-3 text-xs" aria-label="File structure">
    <template v-if="model">
      <header>
        <h3 class="font-bold text-slate-300">Ogg Opus stream</h3>
        <p class="mt-1 text-[11px] text-slate-500">
          {{ model.container.head.channels }} channel{{
            model.container.head.channels === 1 ? '' : 's'
          }} ·
          {{ duration.toFixed(2) }} s at 48 kHz ·
          {{ model.container.audioPackets.length.toLocaleString() }} audio packets
        </p>
        <p class="text-[11px] text-slate-600">
          pre-skip {{ model.container.head.preSkip.toLocaleString() }} samples ·
          gain {{ (model.container.head.outputGain / 256).toFixed(2) }} dB ·
          {{ model.container.pages.length.toLocaleString() }} pages
          <span :class="model.container.pages.every((p) => p.crcOk) ? 'text-emerald-500' : 'font-bold text-red-400'">
            {{
              model.container.pages.every((p) => p.crcOk)
                ? '· CRCs ✓'
                : `· ${model.container.pages.filter((p) => !p.crcOk).length} CRC failures`
            }}
          </span>
        </p>
        <p v-if="model.error" class="mt-1 rounded bg-red-950 px-1.5 py-0.5 text-[10px] text-red-400">
          {{ model.error }}
        </p>
      </header>

      <!-- The open packet: what the timeline shows, and the way back. -->
      <section v-if="activePacket">
        <h4 class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          Open packet
        </h4>
        <div
          class="rounded-lg border border-amber-900/60 bg-amber-950/20 px-2 py-1.5 text-[10px] leading-relaxed text-amber-200"
        >
          <p class="font-semibold">
            packet #{{ activePacket.index }} open — its decode steps are the timeline
          </p>
          <p v-if="activePacket.toc">
            {{ activePacket.toc.mode }} {{ activePacket.toc.bandwidth }},
            {{ ms(activePacket.toc.frameDurationMs) }} frames ×
            {{ activePacket.toc.frameCount }},
            {{ activePacket.toc.stereo ? 'stereo' : 'mono' }}
          </p>
          <p v-else>parse error</p>
          <button
            type="button"
            data-testid="opus-close-packet"
            class="mt-1.5 rounded bg-slate-800 px-2 py-0.5 font-semibold text-slate-200 hover:bg-slate-700"
            @click="closePacket"
          >
            ← back to container
          </button>
        </div>
      </section>

      <section v-else class="rounded-lg border border-slate-800 bg-slate-900/40 p-2 text-[10px] leading-relaxed text-slate-500">
        <p class="font-semibold text-slate-400">No packet open</p>
        <p class="mt-0.5">
          Packets decode on demand from the
          <span class="text-sky-400">Overview</span> tab (packet grid) or by clicking the
          Audio tab's waveform and energy map.
        </p>
      </section>
    </template>
  </nav>
</template>
