<script setup lang="ts">
import { computed, ref, watch, nextTick } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { sideInfoSize } from '@/lib/mp3/decode-mp3-container'
import type { DecodeStep } from '@/lib/steps'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const segment = computed(() => fileStore.activeMp3Segment)

/** Reservoir steps of the active segment, with their frame headers. */
interface ReservoirRow {
  step: Extract<DecodeStep, { type: 'mp3:reservoir' }>
  frameBytes: number
  /** Where this frame's own main data lives on the file. */
  ownStart: number
  ownLength: number
}

const rows = computed<ReservoirRow[]>(() => {
  const seg = segment.value
  if (!seg) return []
  const out: ReservoirRow[] = []
  for (const step of seg.steps) {
    if (step.type !== 'mp3:reservoir') continue
    const frame = seg.frames.find((f) => f.index === step.frameIndex)
    const header = frame?.header
    const ownStart = frame && header
      ? frame.byteStart + 4 + (header.protectedByCrc ? 2 : 0) + sideInfoSize(header)
      : 0
    out.push({
      step,
      frameBytes: frame ? frame.byteEnd - frame.byteStart : 0,
      ownStart,
      ownLength: frame ? Math.max(0, frame.byteEnd - ownStart) : 0,
    })
  }
  return out
})

const currentFrame = computed(() => {
  const seg = segment.value
  if (!seg) return null
  const current = timeline.current
  for (const frame of seg.frames) {
    if (current >= frame.stepStart && current < frame.stepEnd) return frame
  }
  return null
})

/** Keep the current frame's row visible while the timeline moves. */
const tableRef = ref<HTMLDivElement | null>(null)

watch(currentFrame, async (frame) => {
  if (!frame || !tableRef.value) return
  await nextTick()
  const row = tableRef.value.querySelector(`[data-frame-row="${frame.index}"]`)
  row?.scrollIntoView({ block: 'nearest' })
})

const totalStored = computed(() =>
  rows.value.length ? rows.value[rows.value.length - 1]!.step.bytesStoredAfter : 0,
)

/** Strip geometry: each row renders within its own byte window (the
 *  union of the frame's main data and everything it borrows), so the
 *  borrowed reaches are actually visible. */
function rowWindow(row: ReservoirRow): { min: number; span: number } {
  let min = row.ownStart
  let max = row.ownStart + row.ownLength
  for (const b of row.step.borrowed) {
    min = Math.min(min, b.fileStart)
    max = Math.max(max, b.fileStart + b.length)
  }
  const span = Math.max(1, max - min)
  return { min, span }
}

function stripLeft(row: ReservoirRow, fileStart: number): number {
  const { min, span } = rowWindow(row)
  return Math.min(100, Math.max(0, ((fileStart - min) / span) * 100))
}

function stripWidth(row: ReservoirRow, start: number, length: number): number {
  const { span } = rowWindow(row)
  return Math.min(100 - stripLeft(row, start), (length / span) * 100)
}
</script>

<template>
  <div v-if="segment" data-testid="reservoir-panel" class="flex h-full flex-col gap-3 p-4">
    <div class="text-xs text-slate-400">
      <p class="mb-1">
        The <span class="font-semibold text-slate-300">bit reservoir</span> is MP3's borrow-and-spend
        trick: each frame's main data may start up to 511 bytes
        <em>before</em> the frame — in bytes earlier frames left unused. Each row's strip shows the
        frame's main-data window: <span class="text-sky-300">the frame's own bytes</span> and
        <span class="text-teal-300">the borrowed reaches</span> into earlier frames; the row the
        timeline is decoding is highlighted.
      </p>
      <p class="font-mono text-[11px] text-slate-500">
        {{ rows.length }} frames · reservoir holds {{ totalStored }} B after the last one
      </p>
    </div>

    <div ref="tableRef" class="min-h-0 flex-1 overflow-y-auto">
      <table class="w-full text-left text-[11px]">
        <thead class="sticky top-0 bg-slate-950 text-[10px] uppercase tracking-wider text-slate-500">
          <tr>
            <th class="px-2 py-1">frame</th>
            <th class="px-2 py-1">main data</th>
            <th class="px-2 py-1">from reservoir</th>
            <th class="px-2 py-1">stored after</th>
            <th class="px-2 py-1">main data on the file</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="row in rows"
            :key="row.step.frameIndex"
            :data-frame-row="row.step.frameIndex"
            class="border-t border-slate-900 font-mono"
            :class="currentFrame?.index === row.step.frameIndex ? 'bg-sky-950/60 ring-1 ring-inset ring-sky-800' : ''"
          >
            <td class="px-2 py-1 text-slate-300">
              frame #{{ row.step.frameIndex }}
              <span v-if="currentFrame?.index === row.step.frameIndex" class="text-amber-400">◀</span>
            </td>
            <td class="px-2 py-1 text-slate-400">
              {{ row.step.mainDataBegin + row.ownLength }} B
            </td>
            <td class="px-2 py-1" :class="row.step.bytesFromReservoir > 0 ? 'text-teal-300' : 'text-slate-500'">
              {{ row.step.bytesFromReservoir }} B
            </td>
            <td class="px-2 py-1 text-slate-400">{{ row.step.bytesStoredAfter }} B</td>
            <td class="px-2 py-1">
              <div
                data-testid="reservoir-strip"
                class="relative h-3 w-full overflow-hidden rounded border border-slate-800 bg-slate-950"
                :title="`frame #${row.step.frameIndex}: main data = ${row.step.borrowed.map((b) => `${b.length} B from frame #${b.frameIndex}`).join(' + ')} + ${row.ownLength} B of this frame — the strip's gap is the frame's header + side info (not main data)`"
              >
                <div
                  class="absolute top-0 h-full bg-sky-500/70"
                  :style="{ left: `${stripLeft(row, row.ownStart)}%`, width: `${Math.max(0.5, stripWidth(row, row.ownStart, row.ownLength))}%` }"
                />
                <div
                  v-for="(b, bi) in row.step.borrowed"
                  :key="bi"
                  class="absolute top-0 h-full bg-teal-500/70"
                  :style="{ left: `${stripLeft(row, b.fileStart)}%`, width: `${Math.max(0.5, stripWidth(row, b.fileStart, b.length))}%` }"
                />
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
