<script setup lang="ts">
/**
 * The AVC sample's Image tab: the reconstructed frame painted
 * macroblock row by macroblock row as the timeline cursor passes each
 * row's avc:row step. The default view is the DEBLOCKED picture (the
 * final image, like WebP's lossy panel); the pipeline views show the
 * pre-filter samples and the Y / Cb / Cr planes (the real sample
 * values, grayscale). The bottom toolbox explains the hovered pixel —
 * the raw Y/Cb/Cr samples of the shown stage, never just the display
 * RGB.
 */
import { computed, ref } from 'vue'

import PixelCanvas from '@/components/PixelCanvas.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => fileStore.activeAvcFrame)

type ViewMode = 'filtered' | 'image' | 'y' | 'cb' | 'cr'
/** The final (post-loop-filter) picture by default — the WebP
 *  convention: the image you actually get. */
const viewMode = ref<ViewMode>('filtered')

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
  const filtered = new Uint8Array(w * h * 4)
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
      const [fr, fg, fb] = ycbcrToRgb(frameFiltered.y[y * frameFiltered.mbW * 16 + x]!, frameFiltered.cb[(y >> 1) * cw + (x >> 1)]!, frameFiltered.cr[(y >> 1) * cw + (x >> 1)]!)
      filtered[i] = fr
      filtered[i + 1] = fg
      filtered[i + 2] = fb
      filtered[i + 3] = 255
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

/** The hovered pixel's raw samples, from the frame the active view
 *  shows (the deblocked one in the final view, the constructed one
 *  in the pipeline/plane views). */
const hover = ref<{ x: number; y: number } | null>(null)
const hoverSample = computed(() => {
  const m = model.value
  const h = hover.value
  if (!m || !h) return null
  const frame = viewMode.value === 'filtered' ? m.frameFiltered : m.frame
  const cw = frame.mbW * 8
  const y = frame.y[h.y * frame.mbW * 16 + h.x]!
  const cb = frame.cb[(h.y >> 1) * cw + (h.x >> 1)]!
  const cr = frame.cr[(h.y >> 1) * cw + (h.x >> 1)]!
  return {
    stage: viewMode.value === 'filtered' ? 'deblocked' : 'pre-deblocking',
    y,
    cb,
    cr,
    rgb: ycbcrToRgb(y, cb, cr),
    mbRow: Math.floor(h.y / 16),
    mbCol: Math.floor(h.x / 16),
  }
})

const VIEW_LABELS: Record<ViewMode, string> = {
  filtered: 'final',
  image: 'pre-filter',
  y: 'Y',
  cb: 'Cb',
  cr: 'Cr',
}
const VIEW_TITLES: Record<ViewMode, string> = {
  filtered: 'The final picture — after the deblocking filter (what a decoder outputs)',
  image: 'The constructed samples before the deblocking filter — the reconstruction stage',
  y: 'The luma plane as grayscale (the real Y sample values)',
  cb: 'The Cb plane as grayscale, upsampled for display (the real half-resolution samples)',
  cr: 'The Cr plane as grayscale, upsampled for display (the real half-resolution samples)',
}
/** The caption line under the canvas: what the current view shows. */
const VIEW_CAPTIONS: Record<ViewMode, string> = {
  filtered: 'the final picture — after the deblocking filter',
  image: 'the reconstructed samples — before the deblocking filter',
  y: 'the luma plane (grayscale, the real Y sample values)',
  cb: 'the Cb plane (grayscale, the real half-resolution samples)',
  cr: 'the Cr plane (grayscale, the real half-resolution samples)',
}
</script>

<template>
  <div v-if="model" data-testid="avc-image-panel" class="flex h-full flex-col gap-3 p-4">
    <!-- A single image: the size info on the left of the caption line,
         the view switcher RIGHT-aligned beside it (the standard image
         panel layout — a left chip row is for multi-image files). -->
    <div class="flex min-h-0 flex-1 gap-3">
      <div class="flex min-w-0 flex-1 flex-col gap-2">
        <div class="flex items-center gap-2 text-[11px] text-slate-500">
          <span>
            {{ model.width }}×{{ model.height }},
            {{ model.frame.mbW }}×{{ model.frame.mbH }} macroblocks — video sample {{ model.sampleIndex + 1 }}
          </span>
          <div class="ml-auto flex items-center gap-1" data-testid="avc-view-chips">
            <button
              v-for="(label, mode) in VIEW_LABELS"
              :key="mode"
              type="button"
              class="rounded border px-2 py-0.5 text-[11px] transition-colors"
              :class="
                viewMode === mode
                  ? 'border-sky-500 bg-sky-950/40 text-sky-200'
                  : 'border-slate-700 text-slate-400 hover:bg-slate-800'
              "
              :data-testid="`avc-view-${mode}`"
              :title="VIEW_TITLES[mode as ViewMode]"
              @click="viewMode = mode as ViewMode"
            >{{ label }}</button>
          </div>
        </div>
        <PixelCanvas
          :pixels="pixels"
          :info="info"
          :scanlines="scanlines"
          :completed-count="completedCount"
          :byte-range="null"
          @hover="(p) => (hover = p)"
        />
        <!-- The caption line: what the current view shows (always
             rendered — an appearing caption must not push anything). -->
        <p class="text-[11px] text-slate-500" data-testid="avc-view-caption">
          {{ VIEW_CAPTIONS[viewMode] }}
        </p>
      </div>
    </div>

    <!-- The bottom toolbox: the hovered pixel's raw samples. -->
    <div
      v-if="hoverSample"
      class="shrink-0 rounded-xl border border-slate-800 bg-slate-900/60 p-3 font-mono text-xs"
      data-testid="avc-hover-toolbox"
    >
      <span class="font-bold text-slate-200">sample ({{ hover!.x }},{{ hover!.y }}) — {{ hoverSample.stage }}</span>
      <p class="text-[11px] leading-relaxed text-slate-400">
        macroblock ({{ hoverSample.mbRow }},{{ hoverSample.mbCol }}) ·
        Y={{ hoverSample.y }} Cb={{ hoverSample.cb }} Cr={{ hoverSample.cr }} ·
        display rgb({{ hoverSample.rgb.join(',') }}) — a BT.601 conversion of the samples, not the data itself
      </p>
    </div>
  </div>
</template>
