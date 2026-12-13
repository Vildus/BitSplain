<script setup lang="ts">
import { computed } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => {
  const m = fileStore.model
  return m?.kind === 'opus' ? m : null
})

const duration = computed(() => {
  const samples = model.value?.container.totalSamples ?? 0
  return samples / 48000
})

/**
 * The page containing the current step: every step carries absolute bit
 * positions, so map the step's byte into the page ranges — always in
 * sync, in the container scope and the packet scope alike.
 */
const currentPage = computed<number | null>(() => {
  const m = model.value
  if (!m) return null
  const steps = fileStore.timelineSteps
  const step = steps[Math.min(timeline.current, steps.length - 1)]
  if (!step) return null
  const byte = step.bitStart / 8
  for (const page of m.container.pages) {
    if (byte >= page.offset && byte < page.end) return page.index
  }
  return null
})

function goToPage(pageIndex: number): void {
  const m = model.value
  if (!m) return
  const page = m.container.pages[pageIndex]
  if (!page) return
  const stepIndex = m.steps.findIndex((s) => s.type === 'ogg:page' && s.pageIndex === pageIndex)
  if (stepIndex >= 0) timeline.goTo(stepIndex)
}

const activePacket = computed(() => fileStore.activeOpusPacket)

/** Container step count — the packet's steps start right after it. */
const containerStepCount = computed(() => model.value?.steps.length ?? 0)

/** True when the timeline currently sits inside the open packet's steps. */
const inPacketSteps = computed(
  () => activePacket.value !== null && timeline.current >= containerStepCount.value,
)

function selectPacket(position: number): void {
  timeline.pause()
  fileStore.openOpusPacketAt(position)
  // Jump the timeline to the packet's first step — the TOC byte, whose
  // bit fields are right there in the Bit Stream view.
  if (fileStore.activeOpusPacket) timeline.goTo(containerStepCount.value)
}

/** Duration formatting for packet durations. */
function ms(value: number): string {
  return value % 1 === 0 ? `${value} ms` : `${value} ms`
}
</script>

<template>
  <nav data-testid="opus-sidebar" class="space-y-4 p-3 text-xs" aria-label="File structure">
    <template v-if="model">
      <header>
        <h3 class="font-bold text-slate-300">Ogg Opus stream</h3>
        <p class="mt-1 text-[11px] text-slate-500">
          {{ model.container.head.channels }} channel{{ model.container.head.channels === 1 ? '' : 's' }} ·
          {{ duration.toFixed(2) }} s at 48 kHz ·
          {{ model.container.audioPackets.length.toLocaleString() }} audio packets
        </p>
        <p class="text-[11px] text-slate-600">
          pre-skip {{ model.container.head.preSkip.toLocaleString() }} samples ·
          gain {{ (model.container.head.outputGain / 256).toFixed(2) }} dB
        </p>
        <p v-if="model.error" class="mt-1 rounded bg-red-950 px-1.5 py-0.5 text-[10px] text-red-400">
          {{ model.error }}
        </p>
      </header>

      <section>
        <h4 class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          Ogg pages ({{ model.container.pages.length.toLocaleString() }})
        </h4>
        <ul class="space-y-1">
          <li v-for="page in model.container.pages.slice(0, 200)" :key="page.index">
            <button
              type="button"
              :data-testid="`opus-page-${page.index}`"
              class="w-full rounded-lg border px-2 py-1.5 text-left transition-colors"
              :class="[
                page.crcOk
                  ? 'border-slate-800 bg-slate-900/60 hover:bg-slate-900'
                  : 'border-red-900 bg-red-950/40',
                currentPage === page.index ? 'ring-1 ring-amber-400' : '',
              ]"
              :title="`bytes ${page.offset.toLocaleString()}–${page.end.toLocaleString()} · ${page.segmentCount} segments · ${page.payloadSize.toLocaleString()} payload bytes`"
              @click="goToPage(page.index)"
            >
              <span class="flex items-center justify-between gap-2">
                <span class="font-semibold text-slate-300">page #{{ page.index }}</span>
                <span class="text-[10px]" :class="page.crcOk ? 'text-emerald-500' : 'font-bold text-red-400'">
                  {{ page.crcOk ? 'CRC ✓' : 'CRC ✗' }}
                </span>
              </span>
              <span class="mt-0.5 block text-[10px] text-slate-500">
                {{ page.bos ? 'BOS ' : '' }}{{ page.eos ? 'EOS ' : '' }}{{ page.continued ? 'continued ' : '' }}
                {{ page.granulepos >= 0 ? `t=${(page.granulepos / 48000).toFixed(2)}s` : 'no granulepos' }} ·
                {{ page.payloadSize.toLocaleString() }} B
              </span>
            </button>
          </li>
        </ul>
        <p v-if="model.container.pages.length > 200" class="mt-1 text-[10px] text-slate-600">
          + {{ (model.container.pages.length - 200).toLocaleString() }} more pages…
        </p>
      </section>

      <section>
        <h4 class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
          Audio packets — decode on demand
        </h4>
        <p v-if="activePacket" class="mb-2 rounded-lg border border-amber-900/60 bg-amber-950/20 px-2 py-1.5 text-[10px] leading-relaxed text-amber-200">
          packet #{{ activePacket.index }} open —
          <template v-if="activePacket.toc">
            {{ activePacket.toc.mode }} {{ activePacket.toc.bandwidth }},
            {{ ms(activePacket.toc.frameDurationMs) }} frames ×
            {{ activePacket.toc.frameCount }},
            {{ activePacket.toc.stereo ? 'stereo' : 'mono' }}
          </template>
          <template v-else>parse error</template>
        </p>
        <ul class="space-y-1">
          <li
            v-for="(packet, position) in model.container.audioPackets.slice(0, 100)"
            :key="packet.index"
          >
            <button
              type="button"
              :data-testid="`opus-packet-${position}`"
              class="w-full rounded-lg border border-slate-800 bg-slate-900/60 px-2 py-1.5 text-left transition-colors hover:bg-slate-900"
              :class="{ 'ring-1 ring-amber-400': activePacket?.index === position }"
              :title="`audio packet #${position}: ${packet.size.toLocaleString()} bytes, bytes ${packet.start.toLocaleString()}–${packet.end.toLocaleString()} (Ogg packet ${packet.index})`"
              @click="selectPacket(position)"
            >
              <span class="flex items-center justify-between gap-2">
                <span class="font-semibold text-slate-300">
                  packet #{{ position }}
                  <span v-if="inPacketSteps && activePacket?.index === position" class="text-amber-400">◀ here</span>
                </span>
                <span class="text-[10px] text-slate-500">{{ packet.size.toLocaleString() }} B</span>
              </span>
            </button>
          </li>
        </ul>
        <p v-if="model.container.audioPackets.length > 100" class="mt-1 text-[10px] text-slate-600">
          + {{ (model.container.audioPackets.length - 100).toLocaleString() }} more packets…
        </p>
      </section>
    </template>
  </nav>
</template>
