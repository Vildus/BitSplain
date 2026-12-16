<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch, nextTick } from 'vue'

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
  /** Timeline step index (click-to-jump for the reach map). */
  stepIndex: number
  frameBytes: number
  /** Where this frame's own main data lives on the file. */
  ownStart: number
  ownLength: number
}

const rows = computed<ReservoirRow[]>(() => {
  const seg = segment.value
  if (!seg) return []
  const out: ReservoirRow[] = []
  for (let i = 0; i < seg.steps.length; i++) {
    const step = seg.steps[i]
    if (step.type !== 'mp3:reservoir') continue
    const frame = seg.frames.find((f) => f.index === step.frameIndex)
    const header = frame?.header
    const ownStart = frame && header
      ? frame.byteStart + 4 + (header.protectedByCrc ? 2 : 0) + sideInfoSize(header)
      : 0
    out.push({
      step,
      stepIndex: seg.stepStart + i,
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

// ---- the segment-wide reach map: every frame's main-data window at once ----
const mapRef = ref<HTMLCanvasElement | null>(null)
let mapFrame: number | null = null
const mapHover = ref<number | null>(null)

/** The byte span the map covers: every frame's window, end to end. */
const mapSpan = computed(() => {
  let min = Number.MAX_SAFE_INTEGER
  let max = 0
  for (const row of rows.value) {
    const w = rowWindow(row)
    min = Math.min(min, w.min)
    max = Math.max(max, row.ownStart + row.ownLength)
  }
  return { min, max, span: Math.max(1, max - min) }
})

/** The step types that consume bitstream bits — only these move the
 *  read cursor (granule/stereo/synthesis steps read nothing; their
 *  bitStart is just the frame header, which would fake a read). */
const READING_STEPS = new Set([
  'mp3:frame-header',
  'mp3:reservoir',
  'mp3:side-info',
  'mp3:scf',
  'mp3:huffman',
  'mp3:count1',
])

/** The file byte the current step is reading, when it is reading one
 *  inside the map's span. */
const readByte = computed<number | null>(() => {
  const step = timeline.currentStep
  if (!step || !READING_STEPS.has(step.type)) return null
  const byte = Math.floor(step.bitStart / 8)
  const { min, span } = mapSpan.value
  return byte >= min && byte < min + span ? byte : null
})

/** The readout: whose bytes the cursor is currently inside. */
const readout = computed<string | null>(() => {
  const seg = segment.value
  const byte = readByte.value
  if (seg === null || byte === null) return null
  for (const frame of seg.frames) {
    if (byte >= frame.byteStart && byte < frame.byteEnd) {
      const own = frame.index === currentFrame.value?.index
      return own
        ? `reading byte ${byte.toLocaleString()} — frame #${frame.index}'s own bytes`
        : `reading byte ${byte.toLocaleString()} — inside frame #${frame.index}'s unspent bytes (borrowed)`
    }
  }
  return `reading byte ${byte.toLocaleString()}`
})

/** Is the read cursor inside this row's window? (Its strip shows it.) */
function rowShowsCursor(row: ReservoirRow): boolean {
  const byte = readByte.value
  if (byte === null) return false
  const { min, span } = rowWindow(row)
  return byte >= min && byte < min + span
}

/** The cursor's position in a row's strip (0–100 % of its window). */
function stripCursorLeft(row: ReservoirRow): number {
  return stripLeft(row, readByte.value ?? 0)
}

function paintMap(): void {
  mapFrame = null
  const canvas = mapRef.value
  const list = rows.value
  if (!canvas || list.length === 0) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  const dpr = window.devicePixelRatio || 1
  const cssW = canvas.clientWidth || 600
  const rowH = 9
  const cssH = list.length * rowH + 6
  if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
    canvas.width = Math.round(cssW * dpr)
    canvas.height = Math.round(cssH * dpr)
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.clearRect(0, 0, cssW, cssH)
  ctx.fillStyle = '#0b1220'
  ctx.fillRect(0, 0, cssW, cssH)

  const { min, span } = mapSpan.value
  const x = (byte: number): number => ((byte - min) / span) * cssW
  const current = currentFrame.value?.index

  for (let i = 0; i < list.length; i++) {
    const row = list[i]!
    const y = i * rowH + 3
    const isCurrent = current === row.step.frameIndex
    const isHover = mapHover.value === i
    if (isCurrent) {
      // Full-width band for the frame being decoded — the cursor below
      // can sit over a DIFFERENT row (the borrowed bytes it reads),
      // and that split is the whole point of the view.
      ctx.fillStyle = 'rgba(56, 189, 248, 0.16)'
      ctx.fillRect(0, y - 2, cssW, rowH + 1)
    }
    // The window's full extent as a faint track (borrow + own + the
    // header/side-info gap in between).
    ctx.fillStyle = isCurrent || isHover ? 'rgba(56, 189, 248, 0.13)' : 'rgba(148, 163, 184, 0.07)'
    ctx.fillRect(x(rowWindow(row).min), y, Math.max(1, x(row.ownStart + row.ownLength) - x(rowWindow(row).min)), rowH - 3)
    // Borrowed reaches: teal.
    for (const b of row.step.borrowed) {
      ctx.fillStyle = isCurrent ? 'rgba(45, 212, 191, 0.95)' : 'rgba(45, 212, 191, 0.75)'
      ctx.fillRect(x(b.fileStart), y, Math.max(1, x(b.fileStart + b.length) - x(b.fileStart)), rowH - 3)
    }
    // The frame's own bytes: sky.
    ctx.fillStyle = isCurrent ? 'rgba(56, 189, 248, 0.95)' : 'rgba(56, 189, 248, 0.75)'
    ctx.fillRect(x(row.ownStart), y, Math.max(1, x(row.ownStart + row.ownLength) - x(row.ownStart)), rowH - 3)
    // A marker at the frame's own start for orientation.
    ctx.fillStyle = isCurrent ? '#fbbf24' : 'rgba(148, 163, 184, 0.4)'
    ctx.fillRect(x(row.ownStart) - 0.5, y - 2, 1, rowH + 1)
  }

  // The read cursor: the byte the current step consumes, full height.
  const byte = readByte.value
  if (byte !== null) {
    const cx = x(byte)
    ctx.fillStyle = 'rgba(251, 191, 36, 0.9)'
    ctx.fillRect(cx - 1, 0, 2, cssH)
    // A small base tick so the exact byte is readable at a glance.
    ctx.fillStyle = '#fbbf24'
    ctx.fillRect(cx - 2, cssH - 3, 4, 3)
  }

  // The hovered row's guide.
  if (mapHover.value !== null && mapHover.value < list.length) {
    const y = mapHover.value! * rowH + 3
    ctx.strokeStyle = 'rgba(251, 191, 36, 0.5)'
    ctx.lineWidth = 1
    ctx.strokeRect(0.5, y - 2.5, cssW - 1, rowH + 2)
  }
}

function requestMapPaint(): void {
  if (mapFrame !== null) return
  mapFrame = requestAnimationFrame(paintMap)
}

watch([rows, currentFrame, readByte, mapHover, mapRef], requestMapPaint)
onMounted(requestMapPaint)
onBeforeUnmount(() => {
  if (mapFrame !== null) cancelAnimationFrame(mapFrame)
})

function mapHeight(): number {
  return rows.value.length * 9 + 6
}

const mapHoverInfo = computed(() => {
  const i = mapHover.value
  if (i === null || i >= rows.value.length) return null
  const row = rows.value[i]!
  const borrowed = row.step.borrowed.map((b) => `${b.length} B from frame #${b.frameIndex}`).join(' + ')
  return {
    frame: row.step.frameIndex,
    text:
      row.step.mainDataBegin > 0
        ? `frame #${row.step.frameIndex}: ${borrowed || 'nothing'} borrowed + ${row.ownLength} B own (bytes ${rowWindow(row).min}–${row.ownStart + row.ownLength})`
        : `frame #${row.step.frameIndex}: no borrow — ${row.ownLength} B of main data (bytes ${row.ownStart}–${row.ownStart + row.ownLength})`,
  }
})

function onMapPointerMove(event: PointerEvent): void {
  const canvas = mapRef.value
  if (!canvas) return
  const rect = canvas.getBoundingClientRect()
  const y = event.clientY - rect.top
  mapHover.value = Math.max(0, Math.min(rows.value.length - 1, Math.floor((y - 3) / 9)))
}

function jumpToRow(index: number): void {
  const row = rows.value[index]
  if (!row) return
  timeline.pause()
  timeline.goTo(row.stepIndex)
}
</script>

<template>
  <div v-if="segment" data-testid="reservoir-panel" class="flex h-full flex-col gap-3 p-4">
    <div class="text-xs text-slate-400">
      <p class="mb-1">
        Every MP3 frame must be a fixed size (its bitrate ÷ sample rate), but the amount of
        audio data it needs varies — so frames rarely fill exactly. Instead of wasting the
        leftover bytes, the encoder <span class="font-semibold text-slate-300">banks</span> them:
        each frame's side info carries a
        <span class="font-mono text-teal-300">main_data_begin</span> number (up to 511) that says
        "my audio data starts this many bytes <em>before</em> me — in bytes my predecessors left
        unspent". A hard passage can then spend several frames' worth of bits at once, paid back
        later when the music gets easier.
      </p>
      <p class="font-mono text-[11px] text-slate-500">
        {{ rows.length }} frames · reservoir holds {{ totalStored }} B after the last one
      </p>
    </div>

    <!-- The segment-wide reach map: every frame's main-data window at
         once, on one byte axis — the borrow-backs are the teal reaches
         left of each frame's own (sky) bytes. -->
    <div class="space-y-1">
      <div class="flex items-baseline justify-between font-mono text-[10px] text-slate-500">
        <span>
          file bytes {{ mapSpan.min.toLocaleString() }}–{{ (mapSpan.min + mapSpan.span).toLocaleString() }}
          — <span class="text-teal-300">borrowed</span> · <span class="text-sky-300">own main data</span>
        </span>
        <span v-if="mapHoverInfo" class="truncate pl-2 text-amber-300">{{ mapHoverInfo.text }}</span>
        <span v-else-if="readout" data-testid="reservoir-readout" class="truncate pl-2 text-amber-300">
          {{ readout }}
        </span>
        <span v-else>hover a row · click to jump to that frame's reservoir step</span>
      </div>
      <canvas
        ref="mapRef"
        data-testid="reservoir-reach-map"
        class="w-full cursor-pointer rounded border border-slate-800 bg-slate-950"
        :style="{ height: `${mapHeight()}px` }"
        @pointermove="onMapPointerMove"
        @pointerleave="mapHover = null"
        @click="jumpToRow(mapHover ?? 0)"
      />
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
                <!-- The read cursor: appears in every row whose window
                     contains the byte being read — the current frame's
                     strip AND the earlier frames it borrows from. -->
                <div
                  v-if="rowShowsCursor(row)"
                  data-testid="reservoir-read-cursor"
                  class="absolute top-0 z-10 h-full w-0.5 bg-amber-400"
                  :style="{ left: `${stripCursorLeft(row)}%` }"
                  :title="`the timeline is reading byte ${readByte} right now`"
                />
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>
</template>
