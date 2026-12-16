<script setup lang="ts">
import { computed } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import type { DecodeStep } from '@/lib/steps'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const segment = computed(() => fileStore.activeMp3Segment)

/** Reservoir steps of the active segment, with their frame headers. */
interface ReservoirRow {
  step: Extract<DecodeStep, { type: 'mp3:reservoir' }>
  frameBytes: number
  reservoirUse: number
  headerKbps: number
}

const rows = computed<ReservoirRow[]>(() => {
  const seg = segment.value
  if (!seg) return []
  const out: ReservoirRow[] = []
  for (const step of seg.steps) {
    if (step.type !== 'mp3:reservoir') continue
    const frame = seg.frames.find((f) => f.index === step.frameIndex)
    out.push({
      step,
      frameBytes: frame ? frame.byteEnd - frame.byteStart : 0,
      reservoirUse: step.bytesFromReservoir,
      headerKbps: frame?.header.bitrateKbps ?? 0,
    })
  }
  return out
})

/** Max bytes any frame takes from the reservoir (chart scale). */
const maxReservoir = computed(() =>
  rows.value.reduce((max, r) => Math.max(max, r.step.mainDataBegin), 1),
)

const currentFrame = computed(() => {
  const seg = segment.value
  if (!seg) return null
  const current = timeline.current
  for (const frame of seg.frames) {
    if (current >= frame.stepStart && current < frame.stepEnd) return frame
  }
  return null
})

/** Reservoir size over time (for the header readout). */
const totalStored = computed(() =>
  rows.value.length ? rows.value[rows.value.length - 1]!.step.bytesStoredAfter : 0,
)

const barHeight = (fromReservoir: number): number =>
  Math.max(2, (fromReservoir / maxReservoir.value) * 56)
</script>

<template>
  <div v-if="segment" data-testid="reservoir-panel" class="flex h-full flex-col gap-3 p-4">
    <div class="text-xs text-slate-400">
      <p class="mb-1">
        The <span class="font-semibold text-slate-300">bit reservoir</span> is MP3's borrow-and-spend
        trick: each frame's main data may start up to 511 bytes
        <em>before</em> the frame — in bytes earlier frames left unused. A frame whose main data
        spans earlier frames' tails is marked blue below; a red bar means the frame could not
        assemble its main data (decoded as silence).
      </p>
      <p class="font-mono text-[11px] text-slate-500">
        {{ rows.length }} frames · reservoir holds {{ totalStored }} B after the last one
      </p>
    </div>

    <!-- One bar per frame: height = main_data_begin, color = bytes from
         the reservoir vs this frame. -->
    <div class="min-h-0 flex-1 overflow-y-auto">
      <table class="w-full text-left text-[11px]">
        <thead class="sticky top-0 bg-slate-950 text-[10px] uppercase tracking-wider text-slate-500">
          <tr>
            <th class="px-2 py-1">frame</th>
            <th class="px-2 py-1">main data</th>
            <th class="px-2 py-1">from reservoir</th>
            <th class="px-2 py-1">stored after</th>
            <th class="px-2 py-1">earliest source</th>
            <th class="px-2 py-1">bar = main_data_begin</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="row in rows"
            :key="row.step.frameIndex"
            class="border-t border-slate-900 font-mono"
            :class="currentFrame?.index === row.step.frameIndex ? 'bg-sky-950/60' : ''"
          >
            <td class="px-2 py-1 text-slate-300">frame #{{ row.step.frameIndex }}</td>
            <td class="px-2 py-1 text-slate-400">
              {{ row.step.mainDataBegin + row.frameBytes }} B
            </td>
            <td class="px-2 py-1" :class="row.step.bytesFromReservoir > 0 ? 'text-sky-300' : 'text-slate-500'">
              {{ row.step.bytesFromReservoir }} B
            </td>
            <td class="px-2 py-1 text-slate-400">{{ row.step.bytesStoredAfter }} B</td>
            <td class="px-2 py-1 text-slate-500">
              <template v-if="row.step.oldestReservoirFrame !== 2147483647 && row.step.oldestReservoirFrame < row.step.frameIndex">
                frame #{{ row.step.oldestReservoirFrame }}
              </template>
              <template v-else>—</template>
            </td>
            <td class="px-2 py-1">
              <div
                class="flex items-end"
                :title="`main_data_begin ${row.step.mainDataBegin} B, ${row.step.bytesFromReservoir} from the reservoir`"
              >
                <div
                  class="rounded-t"
                  :class="row.step.bytesFromReservoir < row.step.mainDataBegin ? 'bg-red-500' : 'bg-sky-500'"
                  :style="{ height: `${barHeight(row.step.mainDataBegin)}px`, width: '24px' }"
                />
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
