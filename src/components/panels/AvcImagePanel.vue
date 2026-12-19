<script setup lang="ts">
/**
 * The AVC sample's Image tab: the reconstructed frame (pre-deblocking
 * samples), painted macroblock row by macroblock row as the timeline
 * cursor passes each row's avc:row step. The chroma views show the
 * actual Cb/Cr planes at their real half resolution (upsampled for
 * display, honestly labeled) — the hover readout always gives the
 * raw Y/Cb/Cr sample values, never the display RGB.
 */
import { computed, ref } from 'vue'

import PixelCanvas from '@/components/PixelCanvas.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => fileStore.activeAvcFrame)

type ViewMode = 'image' | 'filtered' | 'y' | 'cb' | 'cr'
const viewMode = ref<ViewMode>('image')

/** YCbCr → RGB, BT.601 limited range (the video-range conversion —
 *  the samples are studio-swing Y [16..235] and the display follows). */
function ycbcrToRgb(y: number, cb: number, cr: number): [number, number, number] {
  const yy = 1.164 * (y - 16)
  return [
    Math.round(Math.max(0, Math.min(255, yy + 1.596 * (cr - 128)))),
    Math.round(Math.max(0, Math.min(255, yy - 0.391 * (cb - 128) - 0.813 * (cr - 128)))),
    Math.round(Math.max(0, Math.min(255, yy + 2.018 * (cb - 128)))),
  ]
}

/** The full-frame RGBA, composed once per frame model (the row reveal
 *  is PixelCanvas's incremental job — this never re-runs per step).
 *  Both stages are composed: the pre-deblocking samples and the
 *  deblocked (final) picture. */
const pixelCache = new WeakMap<object, { image: Uint8Array; filtered: Uint8Array; y: Uint8Array; cb: Uint8Array; cr: Uint8Array }>()
const planes = computed(() => {
  const m = model.value
  if (!m) return null
  const cached = pixelCache.get(m)
  if (cached) return cached
  const { frame, frameFiltered } = m
  const w = m.width
  const h = m.height
  const cw = frame.mbW * 8
  const image = new Uint8Array(w * h * 4)
  const gray = (v: number) => Math.max(0, Math.min(255, Math.round((v - 16) * 255 / 219)))
  const yPlane = new Uint8Array(w * h * 4)
  const cbPlane = new Uint8Array(w * h * 4)
  const crPlane = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      const Y = frame.y[y * frame.mbW * 16 + x]!
      const Cb = frame.cb[(y >> 1) * cw + (x >> 1)]!
      const Cr = frame.cr[(y >> 1) * cw + (x >> 1)]!
      const [r, g, b] = ycbcrToRgb(Y, Cb, Cr)
      image[i] = r
      image[i + 1] = g
      image[i + 2] = b
      image[i + 3] = 255
      const gy = gray(Y)
      yPlane[i] = gy
      yPlane[i + 1] = gy
      yPlane[i + 2] = gy
      yPlane[i + 3] = 255
      const gc = gray(Cb)
      cbPlane[i] = gc
      cbPlane[i + 1] = gc
      cbPlane[i + 2] = gc
      cbPlane[i + 3] = 255
      const gcr = gray(Cr)
      crPlane[i] = gcr
      crPlane[i + 1] = gcr
      crPlane[i + 2] = gcr
      crPlane[i + 3] = 255
    }
  }
  // The deblocked (final) picture — the same conversion over the
  //  filtered samples.
  const filtered = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      const [r, g, b] = ycbcrToRgb(frameFiltered.y[y * frameFiltered.mbW * 16 + x]!, frameFiltered.cb[(y >> 1) * cw + (x >> 1)]!, frameFiltered.cr[(y >> 1) * cw + (x >> 1)]!)
      filtered[i] = r
      filtered[i + 1] = g
      filtered[i + 2] = b
      filtered[i + 3] = 255
    }
  }
  const out = { image, filtered, y: yPlane, cb: cbPlane, cr: crPlane }
  pixelCache.set(m, out)
  return out
})

const pixels = computed(() => {
  const p = planes.value
  if (!p) return new Uint8Array(0)
  if (viewMode.value === 'filtered') return p.filtered
  if (viewMode.value === 'y') return p.y
  if (viewMode.value === 'cb') return p.cb
  if (viewMode.value === 'cr') return p.cr
  return p.image
})

const info = computed(() => ({
  width: model.value?.width ?? 0,
  height: model.value?.height ?? 0,
  bitDepth: 8,
  colorType: 2 as const,
  interlaced: false,
}))

/** Scanline-likes for PixelCanvas: one per pixel row, gated by its
 *  MACROBLOCK row's completion step (16 pixel rows reveal together). */
const scanlines = computed(() => {
  const m = model.value
  if (!m) return []
  const rowStep = new Map<number, number>()
  for (const r of m.rows) rowStep.set(r.mbRow, r.stepIndex)
  return Array.from({ length: m.height }, (_, rowIndex) => {
    const step = rowStep.get(Math.floor(rowIndex / 16)) ?? Number.MAX_SAFE_INTEGER
    return {
      pass: 0,
      rowIndex,
      filteredStart: rowIndex * m.width * 4 - 1,
      filteredEnd: (rowIndex + 1) * m.width * 4,
      stepIndex: step,
      filterType: 0,
    }
  })
})

const completedCount = computed(() => {
  let count = 0
  for (const s of scanlines.value) {
    if (s.stepIndex > timeline.current) break
    count++
  }
  return count
})

/** The hover readout: the RAW sample values at the pixel. */
const hover = ref<{ x: number; y: number } | null>(null)
const hoverSample = computed(() => {
  const m = model.value
  const h = hover.value
  if (!m || !h) return null
  const { frame } = m
  const cw = frame.mbW * 8
  return {
    y: frame.y[h.y * frame.mbW * 16 + h.x]!,
    cb: frame.cb[(h.y >> 1) * cw + (h.x >> 1)]!,
    cr: frame.cr[(h.y >> 1) * cw + (h.x >> 1)]!,
  }
})

const VIEW_LABELS: Record<ViewMode, string> = {
  image: 'pre-filter',
  filtered: 'deblocked',
  y: 'Y plane',
  cb: 'Cb plane',
  cr: 'Cr plane',
}
</script>

<template>
  <div v-if="model" data-testid="avc-image-panel" class="flex h-full flex-col gap-3 p-4">
    <div class="flex items-center gap-2 text-[11px] text-slate-500">
      <span>
        {{ model.width }}×{{ model.height }},
        {{ model.frame.mbW }}×{{ model.frame.mbH }} macroblocks — video sample {{ model.sampleIndex + 1 }}
      </span>
      <span class="ml-auto">the reconstructed picture — switch to "deblocked" for the post-loop-filter final</span>
    </div>
    <div class="flex min-h-0 flex-1 gap-3">
      <PixelCanvas
        :pixels="pixels"
        :info="info"
        :scanlines="scanlines"
        :completed-count="completedCount"
        :byte-range="null"
        @hover="(p) => (hover = p)"
      />
    </div>

    <div class="flex items-center gap-2 text-[11px]">
      <span class="text-slate-500">view:</span>
      <button
        v-for="(label, mode) in VIEW_LABELS"
        :key="mode"
        class="rounded border px-2 py-0.5"
        :class="viewMode === mode ? 'border-cyan-700 bg-cyan-950 text-cyan-300' : 'border-slate-700 bg-slate-900 text-slate-400 hover:bg-slate-800'"
        :data-testid="`avc-view-${mode}`"
        @click="viewMode = mode as ViewMode"
      >{{ label }}</button>
      <span v-if="hoverSample" class="ml-auto font-mono text-slate-400">
        ({{ hover!.x }},{{ hover!.y }}) Y={{ hoverSample.y }} Cb={{ hoverSample.cb }} Cr={{ hoverSample.cr }}
      </span>
    </div>
  </div>
</template>
