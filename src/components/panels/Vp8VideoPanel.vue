<script setup lang="ts">
/**
 * The VP8 VIDEO Image panel (the container revolution, stage A): the
 * frame strip (the track's samples, I/P letters from the frame tag),
 * the pipeline views (final / prediction / residual / iDCT — the same
 * `computeVp8PipelineViews` the WebP lossy panel uses), the hover
 * readout (raw Y samples + the prediction math), and the pixel
 * click-jump to the macroblock's own mode step.
 *
 * Stage A scope: KEYFRAMES decode. An inter frame's strip row is
 * clickable and its open names the stage honestly (the sidebar's rose
 * box); the frame's decode is the next stage.
 */
import { computed, ref, watch } from 'vue'
import { nextTick } from 'vue'

import PixelCanvas from '@/components/PixelCanvas.vue'
import { BMODE_EXPLANATIONS, BMODE_NAMES, SQUARE_EXPLANATIONS, UV_MODE_NAMES, YMODE_NAMES } from '@/lib/webp/vp8/tables'
import { blendVp8MbOverlay, type Vp8OverlayView } from '@/lib/webp/vp8/colors'
import { predictLuma4, predictSquare } from '@/lib/webp/vp8/predict-view'
import { computeVp8PipelineViews, type Vp8PipelineViews } from '@/lib/webp/vp8/pipeline-views'
import { gainToSlider, lumaDelta, residualAutoGain, sliderToGain, tintFor } from '@/lib/residual-view'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

/** The open frame's model (the store's VP8 scope). */
const frame = computed(() => fileStore.activeVp8SampleModel)
/** The track's samples (the frame strip). */
const samples = computed(() => fileStore.activeVp8VideoTrack?.track.samples ?? [])
const activeSampleIndex = computed(() => fileStore.activeVp8SampleIndex)

function openSample(index: number): void {
  timeline.pause()
  fileStore.openVp8SampleAt(index)
  // Jump to the frame's first step only when the open succeeded (an
  // inter frame's error keeps the timeline and names the stage).
  if (fileStore.activeVp8SampleIndex >= 0) timeline.goTo(0)
}

// The strip keeps the open chip in view (the AVC strip's scroll).
const stripRef = ref<HTMLElement | null>(null)
watch(
  () => fileStore.activeVp8SampleIndex,
  async (idx) => {
    if (idx < 0 || !stripRef.value) return
    await nextTick()
    stripRef.value.querySelector<HTMLElement>(`[data-chip="${idx}"]`)?.scrollIntoView?.({
      inline: 'nearest',
      block: 'nearest',
    })
  },
  { immediate: true, flush: 'post' },
)

// ---- The pipeline views (lazy, like the WebP panel) ----
type LossyView = 'final' | 'prediction' | 'residual' | 'idct'
const view = ref<LossyView>('final')
const lossyViews = ref<Vp8PipelineViews | null>(null)
const lossyViewsLoading = ref(false)
const lossyViewsFrame = ref<object | null>(null)

watch(
  [frame, view],
  ([f, v]) => {
    if (!f || v === 'final') return
    if (lossyViewsFrame.value === f && lossyViews.value) return
    lossyViewsFrame.value = f
    lossyViews.value = null
    lossyViewsLoading.value = true
    setTimeout(() => {
      try {
        if (!frame.value) return
        lossyViews.value = computeVp8PipelineViews(
          frame.value.preFilter,
          frame.value.mbs,
          frame.value.mbW,
          frame.value.width,
          frame.value.height,
        )
      } finally {
        lossyViewsLoading.value = false
      }
    }, 0)
  },
  { immediate: true },
)

const VIEW_LABELS: Record<LossyView, string> = {
  final: 'final',
  prediction: 'prediction',
  residual: 'residual',
  idct: 'iDCT output',
}
const VIEW_TOOLTIPS: Record<LossyView, string> = {
  final: 'the deblocked keyframe — what a decoder outputs',
  prediction: 'the intra prediction alone (the image if every residual were zero)',
  residual: 'the prediction error: an auto-gained error tint, or the raw delta bytes',
  idct: 'the reconstruction before the loop filter (the prediction inputs)',
}

// ---- The residual gain: the CANONICAL control, copied from the
//      PNG/WebP panels — the shared auto-gain math, the thumb parked
//      at the auto gain's position while auto is active (the thumb
//      shows the truth; a default center position is a lie), the
//      active auto button carrying the fill. ----
const gainIsAuto = ref(true)
const gainSlider = ref(50)
const residualGainAuto = computed(() => {
  const res = lossyViews.value?.residualRgba
  if (!res) return 1
  return residualAutoGain(res.length / 4, (i) =>
    lumaDelta(res[i * 4]!, res[i * 4 + 1]!, res[i * 4 + 2]!),
  )
})
const residualGain = computed(() =>
  gainIsAuto.value ? residualGainAuto.value : sliderToGain(gainSlider.value),
)
// The thumb always shows the truth: while auto is active (including
// on first opening a residual view), park it at the auto gain.
watch(
  residualGainAuto,
  (auto) => {
    if (gainIsAuto.value) gainSlider.value = gainToSlider(auto)
  },
  { immediate: true },
)
function useAutoGain(): void {
  gainIsAuto.value = true
  gainSlider.value = gainToSlider(residualGainAuto.value)
}

// ---- The canvas pixels per view ----
const info = computed(() => ({
  width: frame.value?.width ?? 0,
  height: frame.value?.height ?? 0,
  bitDepth: 8,
  colorType: 2 as const,
  interlaced: false,
}))

const canvasPixels = computed<Uint8Array>(() => {
  const f = frame.value
  if (!f) return new Uint8Array(0)
  if (view.value === 'final') {
    return blendVp8MbOverlay(f.pixels, f.mbs, overlay.value, overlayOpacity.value, f.width, f.height)
  }
  const views = lossyViews.value
  if (!views) return new Uint8Array(0)
  if (view.value === 'prediction') {
    return blendVp8MbOverlay(views.predictionRgba, f.mbs, overlay.value, overlayOpacity.value, f.width, f.height)
  }
  if (view.value === 'idct') {
    return blendVp8MbOverlay(views.idctRgba, f.mbs, overlay.value, overlayOpacity.value, f.width, f.height)
  }
  // The residual: the raw delta bytes, or the error tint (no overlay
  // — the delta bytes' geometry is not the macroblock map's).
  const base = views.residualRgba
  if (residualMode.value === 'raw') {
    const out = new Uint8Array(base.length)
    out.set(base)
    for (let i = 3; i < out.length; i += 4) out[i] = 255
    return out
  }
  const out = new Uint8Array(base.length)
  const gain = residualGain.value
  for (let i = 0; i < out.length; i += 4) {
    const [r, g, b] = tintFor(lumaDelta(base[i]!, base[i + 1]!, base[i + 2]!), gain)
    out[i] = r
    out[i + 1] = g
    out[i + 2] = b
    out[i + 3] = 255
  }
  return out
})

const residualMode = ref<'error' | 'raw'>('error')

// ---- The macroblock-map overlay (the WebP lossy column, on the
//      video scope): the modes superimposed on the frame; OFF by
//      default; the residual view deactivates it (the delta bytes
//      have a different geometry — dimmed, never gone, §4.2). ----
const overlay = ref<Vp8OverlayView>('off')
const overlayOpacityPct = ref(50)
const overlayOpacity = computed(() => (Math.round(overlayOpacityPct.value / 5) * 5) / 100)
const OVERLAY_LABELS: Record<Vp8OverlayView, string> = {
  off: 'off',
  ymode: 'luma modes',
  uvmode: 'chroma modes',
  segment: 'segments',
  skip: 'skip bit',
}
const overlayInactive = computed(() => view.value === 'residual')

// ---- The reveal: each 16-row band completes at its MB row's
//      vp8:row step (the WebP row reveal, on the video scope). ----
const scanlines = computed(() => {
  const f = frame.value
  if (!f) return []
  return Array.from({ length: f.height }, (_, rowIndex) => {
    const mbRow = Math.min(Math.floor(rowIndex / 16), f.mbH - 1)
    return {
      pass: 0,
      rowIndex,
      filteredStart: rowIndex * f.width * 4 - 1,
      filteredEnd: (rowIndex + 1) * f.width * 4,
      stepIndex: f.mbs[mbRow * f.mbW]?.rowStepIndex ?? 0,
      filterType: 0,
    }
  })
})
const completedCount = computed(() => {
  const f = frame.value
  if (!f) return 0
  let n = 0
  for (const row of scanlines.value) {
    if (row.stepIndex <= timeline.current) n++
    else break
  }
  return n
})

// ---- The hover: the raw samples + the prediction math (the WebP
//      lossy readout, on the video scope's frame). ----
const hovered = ref<{ x: number; y: number } | null>(null)
const hover = computed(() => {
  const f = frame.value
  const h = hovered.value
  if (!f || !h) return null
  if (h.x >= f.width || h.y >= f.height) return null
  const mbRow = Math.floor(h.y / 16)
  const mbCol = Math.floor(h.x / 16)
  const mb = f.mbs[mbRow * f.mbW + mbCol]
  if (!mb) return null
  const row = scanlines.value[h.y]
  if (!row || row.stepIndex > timeline.current) return null
  const sub = Math.floor((h.y % 16) / 4) * 4 + Math.floor((h.x % 16) / 4)
  const is4x4 = mb.ymode === 4
  const lumaMode = is4x4 ? (mb.bmodes[sub] ?? 0) : mb.ymode
  let predLuma: number
  if (is4x4) {
    const values = predictLuma4(f.preFilter, mbCol, mbRow, sub, lumaMode, mbCol === f.mbW - 1)
    predLuma = values[(h.y % 4) * 4 + (h.x % 4)]!
  } else {
    const values = predictSquare(f.preFilter, 0, mbCol * 16, mbRow * 16, 16, lumaMode)
    predLuma = values[(h.y % 16) * 16 + (h.x % 16)]!
  }
  const pre = f.preFilter
  const actualLuma = pre.y[h.y * pre.yStride + h.x]!
  const i = (h.y * f.width + h.x) * 4
  const rgba: [number, number, number, number] = [f.pixels[i]!, f.pixels[i + 1]!, f.pixels[i + 2]!, 255]
  return {
    mbRow,
    mbCol,
    sub,
    modeName: is4x4 ? (BMODE_NAMES[lumaMode] ?? '?') : (YMODE_NAMES[lumaMode] ?? '?'),
    explanation: is4x4 ? (BMODE_EXPLANATIONS[lumaMode] ?? '') : (SQUARE_EXPLANATIONS[lumaMode] ?? ''),
    chromaModeName: UV_MODE_NAMES[mb.uvmode] ?? '?',
    predLuma,
    actualLuma,
    delta: actualLuma - predLuma,
    rgba,
  }
})

/** Click a pixel: jump to that macroblock's mode read. */
function onPixelClick(p: { x: number; y: number }): void {
  const f = frame.value
  if (!f) return
  const mbRow = Math.floor(p.y / 16)
  const mbCol = Math.floor(p.x / 16)
  const mb = f.mbs[mbRow * f.mbW + mbCol]
  if (mb && mb.modeStepIndex >= 0) {
    timeline.pause()
    timeline.goTo(mb.modeStepIndex)
  }
}

const kindSummary = computed(() => {
  const i = samples.value.filter((s) => s.idr).length
  return `${samples.value.length} samples · ${i} keyframe${i === 1 ? '' : 's'} — keyframes decode; inter frames are the next stage`
})
</script>

<template>
  <div data-testid="vp8-video-panel" class="flex h-full min-h-0 flex-col gap-2 p-4">
    <!-- The frame strip: the AVC Image tab's shape — a horizontal
         scroll (never a wrap, §4.2/§4.1), the "frames" label, the
         full sky fill on the open chip, sky border for keyframes.
         AMBER vs SKY is the SIDEBAR lists' language; the strip's
         open chip is the full sky fill (concrete chips pin). -->
    <div v-if="samples.length > 1" class="flex items-center gap-2" data-testid="vp8-frame-strip">
      <span class="shrink-0 text-[10px] uppercase tracking-wider text-slate-600">frames</span>
      <div ref="stripRef" class="flex min-w-0 flex-1 gap-1 overflow-x-auto pb-0.5">
        <button
          v-for="s in samples"
          :key="s.index"
          type="button"
          class="shrink-0 whitespace-nowrap rounded-full border px-2 py-0.5 font-mono text-[11px] transition-colors"
          :class="[
            s.index === activeSampleIndex
              ? 'border-sky-400 bg-sky-600 text-white'
              : s.idr
                ? 'border-sky-800 text-sky-300 hover:border-sky-600 hover:bg-sky-950/40'
                : 'border-slate-700 text-slate-400 hover:border-slate-600 hover:bg-slate-800',
          ]"
          :data-chip="s.index"
          :data-testid="`vp8-frame-${s.index}`"
          :title="`video frame ${s.index + 1} — ${s.idr ? 'a keyframe (intra): decodes standalone' : 'an inter frame — the decode is the next stage'}; click to open`"
          @click="openSample(s.index)"
        >{{ s.index + 1 }}<span class="ml-1" :class="s.idr ? 'text-sky-400' : 'text-slate-500'">{{ s.sliceKind }}</span></button>
      </div>
    </div>

    <!-- The toolbar: ONE right-aligned group (§4.2) — the
         conditional residual controls grow to the LEFT of the stable
         view chips, which never move: (slider · auto) — (error/raw
         switcher) — the view chips. The controls are the canonical
         PNG/WebP set, copy-for-copy. -->
    <div class="flex items-center gap-2">
      <div class="ml-auto flex items-center gap-1">
        <template v-if="view === 'residual' && lossyViews">
          <template v-if="residualMode === 'error'">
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
              title="Auto-gain: the image's 99th-percentile error maps to full intensity"
              @click="useAutoGain"
            >
              auto ×{{ residualGainAuto.toFixed(1) }}
            </button>
          </template>
          <div
            class="flex items-center overflow-hidden rounded border border-slate-700"
            data-testid="residual-mode"
          >
            <button
              type="button"
              data-testid="residual-mode-error"
              class="px-1.5 py-0.5 text-[10px] transition-colors"
              :class="residualMode === 'error' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
              title="How wrong the predictions were — the luma delta, amber +/sky −, amplified"
              @click="residualMode = 'error'"
            >
              error
            </button>
            <button
              type="button"
              data-testid="residual-mode-raw"
              class="px-1.5 py-0.5 text-[10px] transition-colors"
              :class="residualMode === 'raw' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
              title="The delta bytes as stored — the academic view (small +δ ≈ black, small −δ ≈ saturated)"
              @click="residualMode = 'raw'"
            >
              raw
            </button>
          </div>
        </template>
        <span v-if="lossyViewsLoading" class="text-[10px] text-slate-500" data-testid="vp8-views-computing">
          computing the pipeline views…
        </span>
        <button
          v-for="(label, id) in VIEW_LABELS"
          :key="id"
          type="button"
          class="rounded border px-2 py-0.5 text-[11px] transition-colors"
          :class="view === id ? 'border-sky-500 bg-sky-950/40 text-sky-200' : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
          :data-testid="`vp8-view-${id}`"
          :title="VIEW_TOOLTIPS[id]"
          @click="view = id as LossyView"
        >{{ label }}</button>
      </div>
    </div>

    <!-- The canvas row: the canvas column + the macroblock-map
         column beside it (the WebP lossy layout). -->
    <div class="flex min-h-0 flex-1 gap-3" data-testid="vp8-canvas">
      <div class="flex min-w-0 flex-1 flex-col">
        <PixelCanvas
          :pixels="canvasPixels"
          :info="info"
          :scanlines="scanlines"
          :completed-count="completedCount"
          :byte-range="null"
          hint="scroll = zoom · drag = pan · click a pixel to jump to its macroblock"
          @hover="(p) => (hovered = p)"
          @pixel-click="onPixelClick"
        />
      </div>

      <!-- The macroblock-map column: always rendered while a frame
           shows (no layout shift); deactivated (dimmed) on the
           residual view — the delta bytes have a different geometry. -->
      <div
        class="flex w-36 shrink-0 flex-col gap-2 transition-opacity"
        :class="overlayInactive ? 'pointer-events-none opacity-30' : ''"
        :title="overlayInactive ? 'the residual stream has a different geometry — no macroblock map over it' : undefined"
        data-testid="vp8-overlay-panel"
      >
        <p class="text-[10px] uppercase tracking-wider text-slate-500">macroblock map</p>
        <div class="flex flex-col gap-1">
          <button
            v-for="(label, role) in OVERLAY_LABELS"
            :key="role"
            type="button"
            class="w-full rounded border px-2 py-1 text-left text-[10px] transition-colors"
            :class="overlay === role ? 'border-sky-500 bg-sky-950/40 text-sky-200' : 'border-slate-800 text-slate-400 hover:bg-slate-800'"
            :data-testid="`vp8-overlay-${role}`"
            :title="role === 'off' ? 'No overlay' : `Superimpose the macroblocks' ${label} onto the image`"
            @click="overlay = role"
          >
            {{ label }}
          </button>
        </div>
        <label class="flex flex-col gap-1 text-[9px] text-slate-500" title="Overlay blend strength">
          opacity {{ overlayOpacityPct }}%
          <input
            v-model.number="overlayOpacityPct"
            type="range"
            min="0"
            max="100"
            step="5"
            class="accent-sky-500"
            data-testid="vp8-overlay-opacity"
            :disabled="overlay === 'off'"
          />
        </label>
      </div>
    </div>

    <!-- The caption: always rendered (an empty span keeps the
         layout, §4.2) -->
    <p class="min-h-[16px] text-[11px] text-slate-500">
      <template v-if="frame">
        frame {{ activeSampleIndex + 1 }} — a VP8 keyframe, {{ frame.width }}×{{ frame.height }},
        {{ frame.mbW * frame.mbH }} macroblocks · {{ lossyViewsLoading ? 'computing the prediction view…' : VIEW_LABELS[view] }}
      </template>
      <span v-else>{{ kindSummary }} — click a keyframe to open its decode</span>
    </p>

    <!-- The hover toolbox -->
    <div
      v-if="hover"
      class="rounded-xl border border-slate-800 bg-slate-900/60 p-3 text-[11px] leading-relaxed text-slate-400"
      data-testid="vp8-hover"
    >
      <p>
        MB ({{ hover.mbRow }},{{ hover.mbCol }}){{ hover.modeName }}
        <span class="font-bold text-sky-300">{{ hover.modeName }}</span>
        {{ hover.explanation }}. Chroma: {{ hover.chromaModeName }}.
      </p>
      <p class="mt-1 flex items-center gap-2">
        <span class="inline-block h-3 w-3 rounded-sm border border-slate-600" :style="{ backgroundColor: `rgb(${hover.rgba[0]}, ${hover.rgba[1]}, ${hover.rgba[2]})` }"></span>
        final RGBA {{ hover.rgba.slice(0, 3).join(', ') }}
        · prediction {{ hover.predLuma }} · actual {{ hover.actualLuma }} ·
        <span :class="hover.delta === 0 ? 'text-slate-500' : 'text-amber-300'">delta {{ hover.delta > 0 ? '+' : '' }}{{ hover.delta }}</span>
      </p>
    </div>
  </div>
</template>
