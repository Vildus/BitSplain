<script setup lang="ts">
import { computed, ref, watch } from 'vue'

import { lazyPanel } from '@/components/async-chunk'
import PixelCanvas from '@/components/PixelCanvas.vue'
import GifImagePanel from '@/components/panels/GifImagePanel.vue'
import JpegImagePanel from '@/components/panels/JpegImagePanel.vue'
import WebpImagePanel from '@/components/panels/WebpImagePanel.vue'
import ApngImagePanel from '@/components/panels/ApngImagePanel.vue'
import AvcImagePanel from '@/components/panels/AvcImagePanel.vue'
import Vp8VideoPanel from '@/components/panels/Vp8VideoPanel.vue'

// VP9's image panel pulls the VP9 decoder/model helpers into its own
// chunk; it loads only when a VP9 sample is actually shown.
const Vp9VideoPanel = lazyPanel(() => import('@/components/panels/Vp9VideoPanel.vue'))
const Av1ImagePanel = lazyPanel(() => import('@/components/panels/Av1ImagePanel.vue'))
const AvifImagePanel = lazyPanel(() => import('@/components/panels/AvifImagePanel.vue'))
import { FILTER_NAMES } from '@/lib/png/filters'
import { highlightRects } from '@/lib/png/canvas-math'
import { gainFromSamples, gainToSlider, lumaDelta, signedDelta, sliderToGain, tintFor } from '@/lib/residual-view'
import { ADAM7_PASSES, channelsPerPixel, COLOR_TYPE_NAMES, passWidth } from '@/lib/png/pixels'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => {
  const m = fileStore.model
  return m?.kind === 'png' ? m : null
})

/** Show the filtered stream (pre-reconstruction) instead of the final
 *  pixels — PNG's analog of webp's pre-transform residual. */
const showResidual = ref(false)
/** Show the PREDICTION image: what the filters predicted (final −
 *  residual per byte — the reconstruction is exactly prediction +
 *  filtered, so this is exact). */
const showPrediction = ref(false)
/** Render the alpha channel as grayscale instead of RGB. */
const showAlpha = ref(false)

/** The residual view needs at least one byte per pixel — sub-byte
 *  depths (1/2/4-bit) pack multiple pixels into each filtered byte,
 *  so their filtered stream has no per-pixel view. */
const residualAvailable = computed(() => (model.value?.info.bitDepth ?? 0) >= 8)

/** The residual display: the raw encoded bytes (academic — what is
 *  actually in the stream) or the error tint (how wrong the row
 *  filters' predictions were, amber/sky at a gain). */
const residualMode = ref<'error' | 'raw'>('error')
/** The error view's gain: auto (p99 normalization) or manual slider. */
const gainIsAuto = ref(true)
const gainSlider = ref(50)

/** Walk the filtered stream's pixel groups at the final image's
 *  geometry: visit(outputRgbaIndex, r, g, b, signedDelta,
 *  alphaByte|null). The bytes are the raw display channels (high
 * bytes for 16-bit samples, gray for 1-channel types — gray and
 * palette indices). */
function walkResidual(
  m: NonNullable<(typeof model)['value']>,
  visit: (o: number, r: number, g: number, b: number, delta: number, alphaByte: number | null) => void,
): void {
  const { width, height, colorType, bitDepth, interlaced } = m.info
  const channels = channelsPerPixel(colorType)
  const bps = bitDepth === 16 ? 2 : 1
  const group = channels * bps
  for (const s of m.scanlines) {
    const geometry = interlaced ? ADAM7_PASSES[s.pass]! : { xStart: 0, yStart: 0, xStep: 1, yStep: 1 }
    const y = geometry.yStart + s.rowIndex * geometry.yStep
    if (y < 0 || y >= height) continue
    const rowPixels = passWidth(geometry, width)
    const data = m.filtered.subarray(s.filteredStart + 1, s.filteredEnd)
    for (let i = 0; i < rowPixels; i++) {
      const g = i * group
      if (g + group > data.length) break
      const o = (y * width + geometry.xStart + i * geometry.xStep) * 4
      const b0 = data[g]!
      if (channels >= 3) {
        const b1 = data[g + bps]!
        const b2 = data[g + 2 * bps]!
        visit(o, b0, b1, b2, lumaDelta(b0, b1, b2), channels === 4 ? data[g + 3 * bps]! : null)
      } else {
        visit(o, b0, b0, b0, signedDelta(b0), channels === 2 ? data[g + bps]! : null)
      }
    }
  }
}

/** The auto-gain for whatever delta the residual view currently shows
 *  (the luma, or the alpha sample in the alpha view). */
const residualGainAuto = computed(() => {
  const m = model.value
  if (!m || !residualAvailable.value) return 1
  const alphaView = showAlpha.value
  const samples: number[] = []
  let seen = 0
  const stride = Math.max(1, Math.floor((m.info.width * m.info.height) / 100_000))
  walkResidual(m, (o, r, g, b, delta, alphaByte) => {
    void o
    void r
    void g
    void b
    if (seen++ % stride === 0) {
      samples.push(Math.abs(alphaView && alphaByte !== null ? signedDelta(alphaByte) : delta))
    }
  })
  return gainFromSamples(samples)
})

// The thumb always shows the truth: while auto is active (including
// on first opening a residual view — it used to sit at its default
// middle position, lying), park it at the auto gain's position.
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

/** The residual view's display bytes — opaque either way: the
 *  filtered alpha delta is 0 wherever the filter predicts alpha
 *  exactly (255−255), which as display alpha would blank the canvas
 *  (the webp residual lesson). */
const residualDisplay = computed<Uint8Array>(() => {
  const m = model.value
  if (!m || !residualAvailable.value) return new Uint8Array(0)
  const out = new Uint8Array(m.info.width * m.info.height * 4)
  const mode = residualMode.value
  const alphaView = showAlpha.value
  const gain = residualGain.value
  walkResidual(m, (o, r, g, b, delta, alphaByte) => {
    if (mode === 'raw') {
      if (alphaView && alphaByte !== null) {
        out[o] = out[o + 1] = out[o + 2] = alphaByte
      } else {
        out[o] = r
        out[o + 1] = g
        out[o + 2] = b
      }
    } else {
      const d = alphaView ? (alphaByte !== null ? signedDelta(alphaByte) : delta) : delta
      const [tr, tg, tb] = tintFor(d, gain)
      out[o] = tr
      out[o + 1] = tg
      out[o + 2] = tb
    }
    out[o + 3] = 255
  })
  return out
})

/** The prediction view's bytes: final − residual per channel (the
 *  reconstruction is prediction + filtered byte, so the subtraction
 *  recovers the prediction exactly — per byte, per scanline). */
const predictionDisplay = computed<Uint8Array>(() => {
  const m = model.value
  if (!m || !residualAvailable.value) return new Uint8Array(0)
  const out = new Uint8Array(m.info.width * m.info.height * 4)
  const final = m.pixels
  walkResidual(m, (o, r, g, b) => {
    // prediction = final − signed residual, per channel.
    out[o] = (final[o]! - signedDelta(r)) & 0xff
    out[o + 1] = (final[o + 1]! - signedDelta(g)) & 0xff
    out[o + 2] = (final[o + 2]! - signedDelta(b)) & 0xff
    out[o + 3] = final[o + 3]!
  })
  return out
})

/** The display bytes: final or residual base, then the alpha view. */
const displayPixels = computed<Uint8Array>(() => {
  const m = model.value
  if (!m) return new Uint8Array(0)
  if (showPrediction.value && residualAvailable.value) return predictionDisplay.value
  if (showResidual.value && residualAvailable.value) return residualDisplay.value
  if (!showAlpha.value) return m.pixels
  const out = new Uint8Array(m.pixels.length)
  for (let i = 0; i < m.pixels.length; i += 4) {
    out[i] = out[i + 1] = out[i + 2] = m.pixels[i + 3]!
    out[i + 3] = 255
  }
  return out
})

/** Scanlines complete at the current timeline position. */
const completedCount = computed(() => {
  const scanlines = model.value?.scanlines ?? []
  const current = timeline.current
  let count = 0
  for (const scanline of scanlines) {
    if (scanline.stepIndex <= current) count++
    else break
  }
  return count
})

const currentScanline = computed(() => {
  const scanlines = model.value?.scanlines ?? []
  return completedCount.value > 0 ? scanlines[completedCount.value - 1]! : null
})

/**
 * The filtered byte range the current step is decoding: a literal writes
 * one byte, a match writes its length — the highlight covers the pixels
 * these bytes become.
 */
const byteRange = computed<readonly [number, number] | null>(() => {
  const current = timeline.currentStep
  if (!current) return null
  if (current.type === 'deflate:token:literal') {
    return [current.outputStart, current.outputStart + 1]
  }
  if (current.type === 'deflate:token:match') {
    return [current.outputStart, current.outputStart + current.length]
  }
  return null
})

// --- Hover filter-math inspector ---
const hovered = ref<{ x: number; y: number } | null>(null)

function onHover(pixel: { x: number; y: number } | null): void {
  hovered.value = pixel
}

function onPixelClick(pixel: { x: number; y: number }): void {
  // Jump to the scanline step that owns this pixel.
  const m = model.value
  if (!m) return
  for (let i = 0; i < m.scanlines.length; i++) {
    const s = m.scanlines[i]!
    const geometry = m.info.interlaced
      ? ADAM7_PASSES[s.pass]!
      : { xStart: 0, yStart: 0, xStep: 1, yStep: 1 }
    const y = geometry.yStart + s.rowIndex * geometry.yStep
    if (
      y === pixel.y &&
      pixel.x >= geometry.xStart &&
      (pixel.x - geometry.xStart) % geometry.xStep === 0
    ) {
      timeline.pause()
      timeline.goTo(s.stepIndex)
      return
    }
  }
}

/** The pixel's scanline + its neighbors' data. */
const hoverInfo = computed(() => {
  const m = model.value
  const h = hovered.value
  if (!m || !h || m.pixels.length === 0) return null
  let owner: (typeof m.scanlines)[number] | null = null
  for (const s of m.scanlines.slice(0, completedCount.value)) {
    const geometry = m.info.interlaced
      ? ADAM7_PASSES[s.pass]!
      : { xStart: 0, yStart: 0, xStep: 1, yStep: 1 }
    const y = geometry.yStart + s.rowIndex * geometry.yStep
    if (y === h.y && (h.x - geometry.xStart) % geometry.xStep === 0 && h.x >= geometry.xStart) {
      owner = s
    }
  }
  if (!owner) return null
  const pixels = m.pixels
  const rgba = [...pixels.subarray((h.y * m.info.width + h.x) * 4, (h.y * m.info.width + h.x) * 4 + 4)]
  const left =
    h.x > 0
      ? [...pixels.subarray((h.y * m.info.width + h.x - 1) * 4, (h.y * m.info.width + h.x - 1) * 4 + 3)]
      : null
  const up =
    h.y > 0
      ? [...pixels.subarray(((h.y - 1) * m.info.width + h.x) * 4, ((h.y - 1) * m.info.width + h.x) * 4 + 3)]
      : null
  const ul =
    h.x > 0 && h.y > 0
      ? [
          ...pixels.subarray(
            ((h.y - 1) * m.info.width + h.x - 1) * 4,
            ((h.y - 1) * m.info.width + h.x - 1) * 4 + 3,
          ),
        ]
      : null
  return { scanline: owner, filterName: FILTER_NAMES[owner.filterType] ?? '?', rgba, left, up, ul }
})

// --- Filter strip ---
const filterColors = ['bg-slate-600', 'bg-sky-600', 'bg-emerald-600', 'bg-violet-600', 'bg-amber-600']
const maxStripCells = 2048

const stripByPass = computed(() => {
  const m = model.value
  if (!m) return []
  const cells = m.scanlines.map((s, index) => ({
    pass: s.pass,
    rowIndex: s.rowIndex,
    filterType: s.filterType,
    complete: s.stepIndex <= timeline.current,
    stepIndex: s.stepIndex,
    index,
  }))
  const capped = cells.length > maxStripCells ? cells.slice(0, maxStripCells) : cells
  const groups: (typeof capped)[] = []
  for (const cell of capped) {
    const group = groups[cell.pass] ?? (groups[cell.pass] = [])
    group.push(cell)
  }
  return groups
})

/** The decode-highlight readout: which pixels the current step is writing. */
const cursorInfo = computed(() => {
  const m = model.value
  const range = byteRange.value
  if (!m || !range) return null
  const bytes = range[1] - range[0]
  const rects = highlightRects(range[0], range[1], m.scanlines, {
    width: m.info.width,
    height: m.info.height,
    bitDepth: m.info.bitDepth,
    channels: channelsPerPixel(m.info.colorType),
    interlaced: m.info.interlaced,
  })
  if (rects.length === 0) {
    // Only the filter byte — the first byte of a row, before any pixels.
    for (const s of m.scanlines) {
      if (range[0] >= s.filteredStart && range[0] < s.filteredEnd) {
        const geometry = m.info.interlaced ? ADAM7_PASSES[s.pass]! : null
        const y = geometry ? geometry.yStart + s.rowIndex * geometry.yStep : s.rowIndex
        return { text: `writing the filter byte (byte 1/${s.filteredEnd - s.filteredStart}) of image row ${y}` }
      }
    }
    return null
  }
  const rows = [...new Set(rects.map((r) => r.y))]
  const first = rects[0]!
  const last = rects[rects.length - 1]!
  if (rows.length === 1) {
    return {
      text: `writing ${bytes} filtered byte${bytes === 1 ? '' : 's'} → image row ${rows[0]}: pixels x ${first.x}–${first.x + first.w - 1}`,
    }
  }
  return {
    text: `writing ${bytes} filtered bytes → a strip across image rows ${rows[0]}–${rows[rows.length - 1]} (${first.x}–${first.x + first.w - 1} … ${last.x}–${last.x + last.w - 1})`,
  }
})

function jumpToScanline(stepIndex: number): void {
  timeline.pause()
  timeline.goTo(stepIndex)
}

/** Pass-map status: done / current / pending. */
function passStatus(pass: number): string {
  const m = model.value
  if (!m) return 'border-slate-800 bg-slate-950'
  const current = currentScanline.value
  const done = current ? pass < current.pass : false
  const active = current ? pass === current.pass : false
  if (done) return 'border-emerald-800 bg-emerald-950'
  if (active) return 'border-sky-500 bg-sky-950'
  return 'border-slate-800 bg-slate-950'
}

function passCellClass(pass: number, cell: number): string {
  const geometry = ADAM7_PASSES[pass]!
  const x = cell % 8
  const y = Math.floor(cell / 8)
  const inPass =
    x >= geometry.xStart &&
    (x - geometry.xStart) % geometry.xStep === 0 &&
    y >= geometry.yStart &&
    (y - geometry.yStart) % geometry.yStep === 0
  if (!inPass) return 'bg-slate-800/40'
  return passStatus(pass).includes('emerald') ? 'bg-emerald-500' : 'bg-sky-500'
}
</script>

<template>
  <!-- GIF files get their own image panel (animation, per-frame decode). -->
  <GifImagePanel v-if="fileStore.isGif" />
  <!-- JPEG files get their own image panel (channels, block progress). -->
  <JpegImagePanel v-else-if="fileStore.isJpeg" />
  <!-- WebP files get their own image panel (residual view, predictor math). -->
  <WebpImagePanel v-else-if="fileStore.isWebp" />
  <!-- APNG: lazy frame decode, compositing, and the animation player. -->
  <ApngImagePanel v-else-if="model?.animation" />
  <!-- An open AVC sample gets its own image panel (the reconstructed
       frame, painted per macroblock row). -->
  <AvcImagePanel v-else-if="fileStore.avcSampleOk" />
  <Vp8VideoPanel v-else-if="fileStore.vp8SampleOk" />
  <Vp9VideoPanel v-else-if="fileStore.vp9SampleOk" />
  <AvifImagePanel v-else-if="fileStore.activeAvifComposed" />
  <Av1ImagePanel v-else-if="fileStore.av1SampleOk || fileStore.avifItemOk" />
  <div v-else data-testid="image-panel" class="flex h-full flex-col gap-3 p-4">
    <!-- Image + filter strip -->
    <div class="flex min-h-0 flex-1 gap-3">
      <div class="flex min-w-0 flex-1 flex-col gap-2">
        <div class="flex items-center gap-2 text-[11px] text-slate-500">
          <span>
            {{ model?.info.width }}×{{ model?.info.height }},
            {{ model?.info.bitDepth }}-bit
            {{ model && COLOR_TYPE_NAMES[model.info.colorType] }}
            <template v-if="model?.info.interlaced">· Adam7</template>
          </span>
          <span class="ml-auto">
            {{ completedCount }}/{{ model?.scanlines.length ?? 0 }} scanlines
          </span>
          <!-- One right-aligned group, ordered so appearing controls
               grow to the LEFT — the residual and alpha buttons never
               move under the mouse. -->
          <div class="flex items-center gap-2">
            <template v-if="showResidual && residualAvailable && residualMode === 'error'">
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
              v-if="showResidual && residualAvailable"
              class="flex items-center overflow-hidden rounded border border-slate-700"
              data-testid="residual-mode"
            >
              <button
                type="button"
                data-testid="residual-mode-error"
                class="px-1.5 py-0.5 text-[10px] transition-colors"
                :class="residualMode === 'error' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
                title="How wrong the filters' predictions were — signed deltas as an amber/sky tint at a gain"
                @click="residualMode = 'error'"
              >
                error
              </button>
              <button
                type="button"
                data-testid="residual-mode-raw"
                class="px-1.5 py-0.5 text-[10px] transition-colors"
                :class="residualMode === 'raw' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
                title="The actual encoded bytes (small +δ ≈ black, small −δ ≈ saturated)"
                @click="residualMode = 'raw'"
              >
                raw
              </button>
            </div>
            <button
              type="button"
              data-testid="prediction-toggle"
              class="rounded border border-slate-700 px-2 py-0.5 text-[11px] transition-colors"
              :class="showPrediction ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
              :disabled="!residualAvailable"
              :title="
                residualAvailable
                  ? 'The image the filters predicted — final − filtered per byte (the reconstruction is exactly prediction + filtered)'
                  : 'bit depths below 8 pack multiple pixels into each filtered byte — no per-pixel view'
              "
              @click="showPrediction = !showPrediction; if (showPrediction) showResidual = false"
            >
              prediction view
            </button>
            <button
              type="button"
              data-testid="residual-toggle"
              class="rounded border border-slate-700 px-2 py-0.5 transition-colors"
              :class="showResidual ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
              :disabled="!residualAvailable"
              :title="
                residualAvailable
                  ? 'Toggle between the final image and the filtered stream the DEFLATE output carries'
                  : 'bit depths below 8 pack multiple pixels into each filtered byte — no per-pixel view'
              "
              @click="showResidual = !showResidual; if (showResidual) showPrediction = false"
            >
              residual view
            </button>
            <button
              type="button"
              data-testid="alpha-toggle"
              class="rounded border border-slate-700 px-2 py-0.5 transition-colors"
              :class="showAlpha ? 'bg-sky-600 text-white' : 'text-slate-400 hover:bg-slate-800'"
              title="Render the alpha channel alone as grayscale"
              @click="showAlpha = !showAlpha"
            >
              alpha view
            </button>
          </div>
        </div>
        <!-- Always rendered (a stable line) so appearing captions
             don't shift the canvas below. -->
        <p class="text-[10px] text-slate-500" data-testid="png-view-caption">
          {{
            showPrediction || showResidual || showAlpha
              ? (showPrediction
                  ? 'the predicted image — what the filters predicted, before any residual corrected it'
                  : showResidual
                    ? residualMode === 'error'
                      ? 'the filtered stream — the error view: amber = the prediction undershot, sky = overshot, black = right'
                      : 'the filtered stream (pre-reconstruction) — the actual encoded bytes'
                    : 'the final image') + (showAlpha ? ' · the alpha channel' : '')
              : 'the final image'
          }}
        </p>
        <PixelCanvas
          v-if="model"
          :pixels="displayPixels"
          :info="model.info"
          :scanlines="model.scanlines"
          :completed-count="completedCount"
          :byte-range="byteRange"
          @hover="onHover"
          @pixel-click="onPixelClick"
        />
        <p v-else class="p-4 text-xs text-slate-500">No image data decoded (decode error).</p>
      </div>

      <!-- Filter strip: one cell per scanline, color = filter type -->
      <div class="flex w-24 shrink-0 flex-col gap-2" data-testid="filter-strip">
        <p class="text-[10px] uppercase tracking-wider text-slate-500">filters</p>
        <div class="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">
          <div v-for="(passCells, passIndex) in stripByPass" :key="passIndex" class="flex flex-col">
            <div class="flex flex-wrap gap-px">
              <button
                v-for="cell in passCells"
                :key="cell.index"
                type="button"
                class="h-2 w-2 rounded-[1px]"
                :class="[filterColors[cell.filterType], cell.complete ? 'opacity-100' : 'opacity-20']"
                :title="`pass ${cell.pass + 1}, row ${cell.rowIndex}: ${FILTER_NAMES[cell.filterType]} — click to jump`"
                @click="jumpToScanline(cell.stepIndex)"
              />
            </div>
          </div>
        </div>
        <div class="space-y-0.5 text-[9px] text-slate-500">
          <p v-for="(name, i) in FILTER_NAMES" :key="name" class="flex items-center gap-1">
            <span class="inline-block h-2 w-3 rounded-sm" :class="filterColors[i]" />
            {{ name }}
          </p>
        </div>
      </div>
    </div>

    <!-- Decode highlight readout -->
    <div
      v-if="cursorInfo"
      class="shrink-0 rounded-lg border border-sky-900/50 bg-sky-950/20 px-3 py-1.5 font-mono text-[11px] text-sky-300"
      data-testid="byte-cursor-info"
    >
      {{ cursorInfo.text }}
    </div>

    <!-- Hover filter-math inspector -->
    <div
      v-if="hoverInfo"
      class="shrink-0 rounded-xl border border-slate-800 bg-slate-900/60 p-3 font-mono text-xs"
      data-testid="filter-math"
    >
      <p class="mb-1 text-slate-300">
        pixel ({{ hovered!.x }}, {{ hovered!.y }}) —
        <span class="font-bold text-sky-300">{{ hoverInfo.filterName }}</span> filter,
        pass {{ hoverInfo.scanline.pass + 1 }}, row {{ hoverInfo.scanline.rowIndex }}
      </p>
      <div class="flex flex-wrap items-center gap-x-6 gap-y-1">
        <span class="flex items-center gap-1 text-slate-400">
          RGBA:
          <span
            class="inline-block size-3 rounded-sm border border-black/30"
            :style="{
              backgroundColor: `rgb(${hoverInfo.rgba[0]}, ${hoverInfo.rgba[1]}, ${hoverInfo.rgba[2]})`,
            }"
          />
          {{ hoverInfo.rgba.join(', ') }}
        </span>
        <span class="flex items-center gap-1 text-slate-500">
          a (left):
          <span
            v-if="hoverInfo.left"
            class="inline-block size-3 rounded-sm border border-black/30"
            :style="{ backgroundColor: `rgb(${hoverInfo.left[0]}, ${hoverInfo.left[1]}, ${hoverInfo.left[2]})` }"
          />
          {{ hoverInfo.left?.join(', ') ?? '—' }}
        </span>
        <span class="flex items-center gap-1 text-slate-500">
          b (above):
          <span
            v-if="hoverInfo.up"
            class="inline-block size-3 rounded-sm border border-black/30"
            :style="{ backgroundColor: `rgb(${hoverInfo.up[0]}, ${hoverInfo.up[1]}, ${hoverInfo.up[2]})` }"
          />
          {{ hoverInfo.up?.join(', ') ?? '—' }}
        </span>
        <span class="flex items-center gap-1 text-slate-500">
          c (upper-left):
          <span
            v-if="hoverInfo.ul"
            class="inline-block size-3 rounded-sm border border-black/30"
            :style="{ backgroundColor: `rgb(${hoverInfo.ul[0]}, ${hoverInfo.ul[1]}, ${hoverInfo.ul[2]})` }"
          />
          {{ hoverInfo.ul?.join(', ') ?? '—' }}
        </span>
      </div>
      <p class="mt-1 text-[11px] leading-relaxed text-slate-500">
        The filter reversed this pixel as
        {{
          hoverInfo.scanline.filterType === 0
            ? 'Recon(x) = Filt(x) (no filter)'
            : hoverInfo.scanline.filterType === 1
              ? 'Recon(x) = Filt(x) + Recon(a)'
              : hoverInfo.scanline.filterType === 2
                ? 'Recon(x) = Filt(x) + Recon(b)'
                : hoverInfo.scanline.filterType === 3
                  ? 'Recon(x) = Filt(x) + floor((Recon(a) + Recon(b)) / 2)'
                  : 'Recon(x) = Filt(x) + Paeth(Recon(a), Recon(b), Recon(c))'
        }}
        — the swatches above are the reconstructed neighbor pixels it used.
      </p>
    </div>

    <!-- Adam7 pass map -->
    <div v-if="model?.info.interlaced" class="shrink-0" data-testid="pass-map">
      <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">Adam7 passes</p>
      <div class="flex gap-1">
        <div
          v-for="(geometry, pass) in ADAM7_PASSES"
          :key="pass"
          class="flex h-10 w-14 flex-col overflow-hidden rounded border"
          :class="passStatus(pass)"
          :title="`pass ${pass + 1}: x=${geometry.xStart}+k·${geometry.xStep}, y=${geometry.yStart}+k·${geometry.yStep}`"
        >
          <div class="grid h-full grid-cols-8 grid-rows-8 gap-px p-0.5">
            <span
              v-for="cell in 64"
              :key="cell"
              class="rounded-[1px]"
              :class="passCellClass(pass, cell - 1)"
            />
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
