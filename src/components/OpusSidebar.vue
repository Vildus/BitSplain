<script setup lang="ts">
import { computed } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { opusScopeCursorPacket } from '@/lib/opus/decode-pcm'

const fileStore = useFileStore()
const timeline = useTimelineStore()

// The opus model in scope: a direct opus file, or an MKV audio
// track's scope presenting as one (the container revolution).
const model = computed(() => {
  const scope = fileStore.scopeModel
  if (scope?.kind === 'opus') return scope
  const m = fileStore.model
  return m?.kind === 'opus' ? m : null
})

const duration = computed(() => {
  const samples = model.value?.container.totalSamples ?? 0
  return samples / 48000
})

const scope = computed(() => (model.value ? fileStore.activeOpusScope : null))
const segment = computed(() => scope.value?.segment ?? null)

/** The packet the timeline cursor sits in, within the scope. */
const cursorPacket = computed(() => {
  const s = scope.value
  if (!s) return null
  return opusScopeCursorPacket(s, Math.min(timeline.current, s.steps.length - 1))
})

/** Step within the scope → the neighboring segments. */
function openSegmentIndex(index: number): void {
  const m = model.value
  if (!m) return
  const size = fileStore.opusSegmentSize
  const position = Math.min(index * size, m.container.audioPackets.length - 1)
  fileStore.openOpusPacketAt(position)
  const s = fileStore.activeOpusScope
  if (s) timeline.goTo(0)
}

const segmentCount = computed(() => {
  const m = model.value
  if (!m) return 0
  return Math.ceil(m.container.audioPackets.length / Math.max(1, fileStore.opusSegmentSize))
})

/** Close the scope — back to the container steps. */
function closeScope(): void {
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
          gain {{ (model.container.head.outputGain / 256).toFixed(2) }} dB
          <!-- An MKV track scope has NO Ogg pages (the packets come
               from Matroska blocks) — the page line stays absent
               rather than showing a lying "0 pages · CRCs ✓". -->
          <template v-if="model.container.pages.length > 0">
            · {{ model.container.pages.length.toLocaleString() }} pages
            <span :class="model.container.pages.every((p) => p.crcOk) ? 'text-emerald-500' : 'font-bold text-red-400'">
              {{
                model.container.pages.every((p) => p.crcOk)
                  ? '· CRCs ✓'
                  : `· ${model.container.pages.filter((p) => !p.crcOk).length} CRC failures`
              }}
            </span>
          </template>
          <template v-else> · Matroska track packets (no Ogg pages)</template>
        </p>
        <p v-if="model.error" class="mt-1 rounded bg-red-950 px-1.5 py-0.5 text-[10px] text-red-400">
          {{ model.error }}
        </p>
      </header>

      <template v-if="segment">
        <!-- The open segment: its packets ARE the timeline. -->
        <section>
          <div class="mb-1 flex items-baseline justify-between">
            <h4 class="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
              Segment {{ segment.index }} — packets {{ segment.packetStart }}–{{
                segment.packetEnd - 1
              }}
            </h4>
            <span class="flex gap-1">
              <button
                type="button"
                data-testid="opus-segment-prev"
                class="rounded bg-slate-800 px-1.5 py-0.5 text-slate-300 hover:bg-slate-700 disabled:opacity-30"
                :disabled="segment.index === 0"
                title="the previous segment (decoded from its end state — exact threading)"
                @click="openSegmentIndex(segment.index - 1)"
              >
                ←
              </button>
              <button
                type="button"
                data-testid="opus-segment-next"
                class="rounded bg-slate-800 px-1.5 py-0.5 text-slate-300 hover:bg-slate-700 disabled:opacity-30"
                :disabled="segment.index >= segmentCount - 1"
                title="the next segment (continues from this one's exit state)"
                @click="openSegmentIndex(segment.index + 1)"
              >
                →
              </button>
            </span>
          </div>
          <p
            v-if="segment.approximate"
            class="mb-1 rounded border border-amber-900/60 bg-amber-950/20 px-1.5 py-1 text-[10px] leading-relaxed text-amber-200"
            title="This segment decoded from a fresh state (a seek): its first ~1–2 frames' energies are approximate until the prediction converges — what libopus does when seeking."
          >
            ≈ seek segment — first frames' energies approximate
          </p>
          <ul class="max-h-96 space-y-1 overflow-y-auto">
            <li v-for="(entry, i) in segment.perPacket" :key="entry.packetIndex">
              <button
                type="button"
                :data-testid="`opus-scope-packet-${entry.packetIndex}`"
                class="w-full rounded-lg border px-2 py-1.5 text-left transition-colors hover:bg-slate-900"
                :class="[
                  cursorPacket?.localIndex === i
                    ? 'border-sky-600 bg-sky-950/30'
                    : 'border-slate-800 bg-slate-900/60',
                ]"
                :title="`jump to packet #${entry.packetIndex}'s decode steps`"
                @click="timeline.goTo(scope?.packetStepIndex[i] ?? 0)"
              >
                <span class="flex items-center justify-between gap-2">
                  <span class="font-semibold text-slate-300">
                    packet #{{ entry.packetIndex }}
                    <span v-if="cursorPacket?.localIndex === i" class="text-sky-400">◀ here</span>
                  </span>
                  <span class="text-[10px] text-slate-500">
                    {{ entry.frames.length }} frame{{ entry.frames.length === 1 ? '' : 's' }}
                  </span>
                </span>
              </button>
            </li>
          </ul>
          <button
            type="button"
            data-testid="opus-close-packet"
            class="mt-2 w-full rounded-lg bg-slate-800 px-2 py-1 text-[10px] font-semibold text-slate-200 hover:bg-slate-700"
            @click="closeScope"
          >
            ← back to container
          </button>
        </section>
      </template>

      <section v-else class="rounded-lg border border-slate-800 bg-slate-900/40 p-2 text-[10px] leading-relaxed text-slate-500">
        <p class="font-semibold text-slate-400">No packet open</p>
        <p class="mt-0.5">
          Packets decode on demand from the
          <span class="text-sky-400">Overview</span> tab (packet grid) or by clicking the
          Audio tab's waveform and energy map. Opening one puts its whole segment on the
          timeline.
        </p>
      </section>
    </template>
  </nav>
</template>
