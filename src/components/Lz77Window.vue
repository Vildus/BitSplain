<script setup lang="ts">
import { computed } from 'vue'

import { displayChar } from '@/utils/format'

const props = defineProps<{
  output: Uint8Array
  byteIsMatch: Uint8Array | null
  /** The match being visualized, if the current step is a match. */
  match: { distance: number; length: number; outputStart: number } | null
  /** Current output position (end of the window) for non-match steps. */
  position: number
  /** The format's real window size (DEFLATE's 32 KiB, zstd's
   *  windowLog, LZMA's dictionary…). */
  windowSize?: number
  /** The header label, e.g. "32 KiB LZ77 window". */
  windowLabel?: string
}>()

const BUCKETS = 512

const matchSrc = computed<[number, number] | null>(() => {
  if (!props.match) return null
  return [props.match.outputStart - props.match.distance, props.match.outputStart - props.match.distance + props.match.length]
})

const windowRange = computed<[number, number]>(() => {
  const end = props.match
    ? Math.min(props.output.length, props.match.outputStart + props.match.length)
    : props.position
  const start = Math.max(0, (props.match ? props.match.outputStart : props.position) - (props.windowSize ?? 32768))
  return [start, end]
})

const markerPosition = computed(() => (props.match ? props.match.outputStart : props.position))

interface Bucket {
  index: number
  inSrc: boolean
  inDst: boolean
  isMatchByte: boolean
}

const buckets = computed<Bucket[]>(() => {
  const [start, end] = windowRange.value
  const span = Math.max(1, end - start)
  const bucketWidth = span / BUCKETS
  const result: Bucket[] = []
  const dst = props.match
    ? ([props.match.outputStart, props.match.outputStart + props.match.length] as [number, number])
    : null
  const src = matchSrc.value
  for (let i = 0; i < BUCKETS; i++) {
    const bStart = start + i * bucketWidth
    const bEnd = bStart + bucketWidth
    let inSrc = false
    let inDst = false
    let isMatchByte = false
    if (src && bEnd > src[0] && bStart < src[1]) inSrc = true
    if (dst && bEnd > dst[0] && bStart < dst[1]) inDst = true
    if (props.byteIsMatch) {
      const from = Math.max(0, Math.floor(bStart))
      const to = Math.min(props.byteIsMatch.length, Math.ceil(bEnd))
      for (let b = from; b < to; b++) {
        if (props.byteIsMatch[b]) {
          isMatchByte = true
          break
        }
      }
    }
    result.push({ index: i, inSrc, inDst, isMatchByte })
  }
  return result
})

function bucketFill(bucket: Bucket): string {
  if (bucket.inSrc) return '#10b981'
  if (bucket.inDst) return '#f59e0b'
  if (bucket.isMatchByte) return '#065f46'
  return '#1e293b'
}

const markerBucket = computed(() => {
  const [start, end] = windowRange.value
  const span = Math.max(1, end - start)
  return Math.floor(((markerPosition.value - start) / span) * BUCKETS)
})

/** Human-readable preview of the copy. */
const copyPreview = computed<{ source: string; target: string } | null>(() => {
  if (!props.match) return null
  const { distance, length, outputStart } = props.match
  const srcStart = outputStart - distance
  const take = Math.min(length, 48)
  let source = ''
  for (let i = 0; i < take; i++) {
    source += displayChar(props.output[srcStart + i] ?? 0)
  }
  let target = ''
  for (let i = 0; i < take; i++) {
    target += displayChar(props.output[outputStart + i] ?? 0)
  }
  return { source, target }
})

const overlap = computed(() => {
  if (!props.match) return false
  return props.match.length > props.match.distance
})
</script>

<template>
  <div data-testid="lz77-window" class="space-y-4">
    <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
      <header class="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h3 class="text-sm font-bold text-slate-200">{{ windowLabel ?? '32 KiB LZ77 window' }}</h3>
        <p class="text-[11px] text-slate-500">
          window = output bytes
          {{ windowRange[0].toLocaleString() }}–{{ windowRange[1].toLocaleString() }}
          <template v-if="match">
            · copying from {{ matchSrc![0] }}–{{ matchSrc![1] }} (green) into
            {{ match.outputStart }}–{{ match.outputStart + match.length }} (amber)
          </template>
        </p>
      </header>

      <!-- window map -->
      <svg
        viewBox="0 0 512 36"
        class="h-9 w-full rounded bg-slate-950"
        preserveAspectRatio="none"
        role="img"
        aria-label="LZ77 window map"
      >
        <rect
          v-for="bucket in buckets"
          :key="bucket.index"
          :x="bucket.index"
          y="4"
          width="1"
          height="28"
          :fill="bucketFill(bucket)"
        />
        <rect
          :x="Math.max(0, markerBucket - 1)"
          y="0"
          width="2"
          height="36"
          fill="#f43f5e"
        />
      </svg>
      <div class="mt-1 flex justify-between text-[10px] text-slate-600">
        <span>oldest byte ←</span>
        <span class="text-rose-400">▮ current position</span>
        <span>→ newest byte</span>
      </div>
    </section>

    <section v-if="match" class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
      <h3 class="mb-3 text-sm font-bold text-slate-200">The copy, byte by byte</h3>
      <dl class="grid grid-cols-[max-content_1fr] items-baseline gap-x-6 gap-y-1 font-mono text-xs">
        <dt class="text-slate-500">distance</dt>
        <dd class="text-emerald-400">{{ match.distance }} bytes back</dd>
        <dt class="text-slate-500">length</dt>
        <dd class="text-amber-400">{{ match.length }} bytes</dd>
        <template v-if="overlap">
          <dt class="text-slate-500">overlap</dt>
          <dd class="text-sky-300">
            length &gt; distance — the source range extends while it is being copied
            (the classic LZ77 run trick)
          </dd>
        </template>
        <dt class="text-slate-500">source</dt>
        <dd class="break-all rounded bg-emerald-950/60 px-2 py-0.5 text-emerald-300">
          {{ copyPreview?.source }}…
        </dd>
        <dt class="text-slate-500">writes</dt>
        <dd class="break-all rounded bg-amber-950/60 px-2 py-0.5 text-amber-300">
          {{ copyPreview?.target }}…
        </dd>
      </dl>
    </section>

    <p v-else class="rounded-xl border border-dashed border-slate-800 p-4 text-xs text-slate-500">
      No match is active at this step — literals are appended directly to the output. Step onto a
      <span class="font-semibold text-emerald-400">match token</span> in the timeline to see a
      back-reference copy animated above.
    </p>
  </div>
</template>
