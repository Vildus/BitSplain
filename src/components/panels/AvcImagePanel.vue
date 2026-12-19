<script setup lang="ts">
/**
 * The AVC sample's Image tab: the reconstructed frame painted
 * macroblock row by macroblock row as the timeline cursor passes each
 * row's avc:row step. The default view is the DEBLOCKED picture (the
 * final image, like WebP's lossy panel); the pipeline views show the
 * pre-filter reconstruction, the PREDICTION (what the intra modes
 * predict, zero residuals) and the RESIDUAL (the dequantized,
 * inverse-transformed delta — amber/sky error tint at a gain, or the
 * raw modulo-256 view), plus the Y / Cb / Cr planes (the real sample
 * values, grayscale). The bottom toolbox explains the hovered pixel —
 * the raw samples of the shown stage, or the signed residual delta.
 */
import { computed, ref, watch } from 'vue'

import PixelCanvas from '@/components/PixelCanvas.vue'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'
import { residualAutoGain, gainToSlider, sliderToGain, tintFor } from '@/lib/residual-view'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => fileStore.activeAvcFrame)

type ViewMode = 'filtered' | 'image' | 'prediction' | 'residual' | 'y' | 'cb' | 'cr'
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
 *  Every PICTURE stage is composed: the deblocked final, the
 *  pre-filter reconstruction, and the prediction. */
const pixelCache = new WeakMap<
  object,
  { image: Uint8Array; filtered: Uint8Array; prediction: Uint8Array; y: Uint8Array; cb: Uint8Array; cr: Uint8Array }
>()
const planes = computed(() => {
  const m = model.value
  if (!m) return null
  const cached = pixelCache.get(m)
  if (cached) return cached
  const { frame, frameFiltered, prediction } = m
  const w = m.width
  const h = m.height
  const cw = frame.mbW * 8
  const gray = (v: number) => Math.max(0, Math.min(255, Math.round((v - 16) * 255 / 219)))
  const compose = (src: typeof frame): Uint8Array => {
    const out = new Uint8Array(w * h * 4)
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4
        const [r, g, b] = ycbcrToRgb(
          src.y[y * src.mbW * 16 + x]!,
          src.cb[(y >> 1) * cw + (x >> 1)]!,
          src.cr[(y >> 1) * cw + (x >> 1)]!,
        )
        out[i] = r
        out[i + 1] = g
        out[i + 2] = b
        out[i + 3] = 255
      }
    }
    return out
  }
  const image = compose(frame)
  const filtered = compose(frameFiltered)
  const pred = compose(prediction)
  const yPlane = new Uint8Array(w * h * 4)
  const cbPlane = new Uint8Array(w * h * 4)
  const crPlane = new Uint8Array(w * h * 4)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      const gy = gray(frame.y[y * frame.mbW * 16 + x]!)
      yPlane[i] = gy
      yPlane[i + 1] = gy
      yPlane[i + 2] = gy
      yPlane[i + 3] = 255
      const gc = gray(frame.cb[(y >> 1) * cw + (x >> 1)]!)
      cbPlane[i] = gc
      cbPlane[i + 1] = gc
      cbPlane[i + 2] = gc
      cbPlane[i + 3] = 255
      const gcr = gray(frame.cr[(y >> 1) * cw + (x >> 1)]!)
      crPlane[i] = gcr
      crPlane[i + 1] = gcr
      crPlane[i + 2] = gcr
      crPlane[i + 3] = 255
    }
  }
  const out = { image, filtered, prediction: pred, y: yPlane, cb: cbPlane, cr: crPlane }
  pixelCache.set(m, out)
  return out
})

/** The residual view's display: the error tint (amber/sky at a gain)
 *  or the raw modulo-256 grayscale — the LUMA delta, like WebP's
 *  lossy residual view. */
const residualMode = ref<'error' | 'raw'>('error')
/** The error view's gain: auto (p99 normalization) or manual slider. */
const gainIsAuto = ref(true)
const gainSlider = ref(50)

/** The auto-gain over the luma residual (the true signed deltas). */
const residualGainAuto = computed(() => {
  const m = model.value
  if (!m) return 1
  return residualAutoGain(m.residual.y.length, (i) => m.residual.y[i]!)
})

// The thumb always shows the truth: while auto is active (including
// on first opening the residual view), park it at the auto gain's
// position.
watch(
  residualGainAuto,
  (auto) => {
    if (gainIsAuto.value) gainSlider.value = gainToSlider(auto)
  },
  { immediate: true },
)

/** The effective gain; clicking auto also parks the slider thumb at
 *  the auto position, so the control always shows the truth. */
const residualGain = computed(() =>
  gainIsAuto.value ? residualGainAuto.value : sliderToGain(gainSlider.value),
)

function useAutoGain(): void {
  gainIsAuto.value = true
  gainSlider.value = gainToSlider(residualGainAuto.value)
}

const residualPixels = computed(() => {
  const m = model.value
  if (!m) return new Uint8Array(0)
  const w = m.width
  const h = m.height
  const stride = m.frame.mbW * 16
  const out = new Uint8Array(w * h * 4)
  // The raw mode: the luma delta modulo 256 (the academic view —
  //  small +δ ≈ black, small −δ ≈ saturated, PNG/WebP's convention).
  if (residualMode.value === 'raw') {
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4
        const d = m.residual.y[y * stride + x]! & 0xff
        out[i] = d
        out[i + 1] = d
        out[i + 2] = d
        out[i + 3] = 255
      }
    }
    return out
  }
  // The error view: the diverging tint over the signed delta.
  const gain = residualGain.value
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4
      const [r, g, b] = tintFor(m.residual.y[y * stride + x]!, gain)
      out[i] = r
      out[i + 1] = g
      out[i + 2] = b
      out[i + 3] = 255
    }
  }
  return out
})

const pixels = computed(() => {
  const p = planes.value
  if (!p) return new Uint8Array(0)
  if (viewMode.value === 'filtered') return p.filtered
  if (viewMode.value === 'prediction') return p.prediction
  if (viewMode.value === 'residual') return residualPixels.value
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

const hover = ref<{ x: number; y: number } | null>(null)
/** The hovered pixel, in the units of the ACTIVE view: the raw
 *  Y/Cb/Cr samples of the shown picture stage, or — in the residual
 *  view — the true signed deltas the inverse transform added to the
 *  prediction (never a display-only value). */
const hoverSample = computed(() => {
  const m = model.value
  const h = hover.value
  if (!m || !h) return null
  const cw = m.frame.mbW * 8
  const mbRow = Math.floor(h.y / 16)
  const mbCol = Math.floor(h.x / 16)
  if (viewMode.value === 'residual') {
    return {
      kind: 'delta' as const,
      y: m.residual.y[h.y * m.frame.mbW * 16 + h.x]!,
      cb: m.residual.cb[(h.y >> 1) * cw + (h.x >> 1)]!,
      cr: m.residual.cr[(h.y >> 1) * cw + (h.x >> 1)]!,
      mbRow,
      mbCol,
    }
  }
  const frame = viewMode.value === 'filtered' ? m.frameFiltered : viewMode.value === 'prediction' ? m.prediction : m.frame
  const y = frame.y[h.y * frame.mbW * 16 + h.x]!
  const cb = frame.cb[(h.y >> 1) * cw + (h.x >> 1)]!
  const cr = frame.cr[(h.y >> 1) * cw + (h.x >> 1)]!
  return {
    kind: 'samples' as const,
    stage:
      viewMode.value === 'filtered'
        ? 'deblocked'
        : viewMode.value === 'prediction'
          ? 'prediction'
          : viewMode.value === 'image'
            ? 'pre-deblocking'
            : 'pre-deblocking plane',
    y,
    cb,
    cr,
    rgb: ycbcrToRgb(y, cb, cr),
    mbRow,
    mbCol,
  }
})

const VIEW_LABELS: Record<ViewMode, string> = {
  filtered: 'final',
  image: 'pre-filter',
  prediction: 'prediction',
  residual: 'residual',
  y: 'Y',
  cb: 'Cb',
  cr: 'Cr',
}
const VIEW_TITLES: Record<ViewMode, string> = {
  filtered: 'The final picture — after the deblocking filter (what a decoder outputs)',
  image: 'The constructed samples before the deblocking filter — the reconstruction stage',
  prediction: 'What the intra modes predict with zero residuals — prediction + residual is the reconstruction',
  residual: 'How wrong the predictions were — the dequantized, inverse-transformed delta (the luma delta, amber +/sky −)',
  y: 'The luma plane as grayscale (the real Y sample values)',
  cb: 'The Cb plane as grayscale, upsampled for display (the real half-resolution samples)',
  cr: 'The Cr plane as grayscale, upsampled for display (the real half-resolution samples)',
}
/** The caption line under the canvas: what the current view shows. */
const VIEW_CAPTIONS: Record<ViewMode, string> = {
  filtered: 'the final picture — after the deblocking filter',
  image: 'the reconstructed samples — before the deblocking filter',
  prediction: 'the prediction — what the intra modes predict, zero residuals (prediction + residual = the pre-filter picture)',
  residual: 'the residual — the luma delta the transform coding carries (amber +/sky −; the chroma deltas on hover)',
  y: 'the luma plane (grayscale, the real Y sample values)',
  cb: 'the Cb plane (grayscale, the real half-resolution samples)',
  cr: 'the Cr plane (grayscale, the real half-resolution samples)',
}
</script>

<template>
  <div v-if="model" data-testid="avc-image-panel" class="flex h-full flex-col gap-3 p-4">
    <!-- A single image: the size info on the left of the caption line,
         the view switcher RIGHT-aligned beside it (the standard image
         panel layout — a left chip row is for multi-image files). The
         residual controls appear at the far LEFT of the stable chips —
         appearing controls grow left, the chips never move. -->
    <div class="flex min-h-0 flex-1 gap-3">
      <div class="flex min-w-0 flex-1 flex-col gap-2">
        <div class="flex items-center gap-2 text-[11px] text-slate-500">
          <span>
            {{ model.width }}×{{ model.height }},
            {{ model.frame.mbW }}×{{ model.frame.mbH }} macroblocks — video sample {{ model.sampleIndex + 1 }}
          </span>
          <div class="ml-auto flex items-center gap-2" data-testid="avc-view-chips">
            <template v-if="viewMode === 'residual' && residualMode === 'error'">
              <input
                v-model.number="gainSlider"
                type="range"
                min="0"
                max="100"
                class="w-20"
                data-testid="residual-gain"
                :title="`amplify the error tint (currently ×${residualGain.toFixed(1)})`"
                @input="gainIsAuto = false"
              />
              <button
                type="button"
                data-testid="residual-gain-auto"
                class="rounded border border-slate-700 px-1.5 py-0.5 text-[10px] transition-colors"
                :class="gainIsAuto ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
                title="Auto-gain: the residual's 99th-percentile delta maps to full intensity"
                @click="useAutoGain"
              >
                auto ×{{ residualGainAuto.toFixed(1) }}
              </button>
            </template>
            <div
              v-if="viewMode === 'residual'"
              class="flex items-center overflow-hidden rounded border border-slate-700"
              data-testid="residual-mode"
            >
              <button
                type="button"
                data-testid="residual-mode-error"
                class="px-1.5 py-0.5 text-[10px] transition-colors"
                :class="residualMode === 'error' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
                title="How wrong the predictions were — the signed luma delta as an amber/sky tint at a gain"
                @click="residualMode = 'error'"
              >
                error
              </button>
              <button
                type="button"
                data-testid="residual-mode-raw"
                class="px-1.5 py-0.5 text-[10px] transition-colors"
                :class="residualMode === 'raw' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
                title="The luma delta modulo 256 (the academic view — small +δ ≈ black, small −δ ≈ saturated)"
                @click="residualMode = 'raw'"
              >
                raw
              </button>
            </div>
            <div class="flex items-center gap-1">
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

    <!-- The bottom toolbox: the hovered pixel, in the active view's
         units (raw samples, or the signed residual deltas). -->
    <div
      v-if="hoverSample"
      class="shrink-0 rounded-xl border border-slate-800 bg-slate-900/60 p-3 font-mono text-xs"
      data-testid="avc-hover-toolbox"
    >
      <span class="font-bold text-slate-200">
        sample ({{ hover!.x }},{{ hover!.y }}) —
        {{ hoverSample.kind === 'delta' ? 'residual' : hoverSample.stage }}
      </span>
      <p v-if="hoverSample.kind === 'samples'" class="text-[11px] leading-relaxed text-slate-400">
        macroblock ({{ hoverSample.mbRow }},{{ hoverSample.mbCol }}) ·
        Y={{ hoverSample.y }} Cb={{ hoverSample.cb }} Cr={{ hoverSample.cr }} ·
        display rgb({{ hoverSample.rgb.join(',') }}) — a BT.601 conversion of the samples, not the data itself
      </p>
      <p v-else class="text-[11px] leading-relaxed text-slate-400">
        macroblock ({{ hoverSample.mbRow }},{{ hoverSample.mbCol }}) ·
        the signed deltas the inverse transform added to the prediction:
        YΔ={{ hoverSample.y > 0 ? '+' : '' }}{{ hoverSample.y }}
        CbΔ={{ hoverSample.cb > 0 ? '+' : '' }}{{ hoverSample.cb }}
        CrΔ={{ hoverSample.cr > 0 ? '+' : '' }}{{ hoverSample.cr }} —
        the view tints the luma delta; the readout gives all three
      </p>
    </div>
  </div>
</template>
