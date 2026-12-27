<script setup lang="ts">
/** VP9 Image tab: the final (post-loop-filter) picture by default,
 *  the pipeline views, reference-slot views (last/golden/alt-ref
 *  with their slot and sample provenance), a vector motion overlay
 *  and a pixel-click jump to the block's mode step. All VP9 data is
 *  the decoded frame model; hidden superframe members share the
 *  same step timeline. */
import { computed, ref, shallowRef, watch } from 'vue'

import PixelCanvas from '@/components/PixelCanvas.vue'
import { gainToSlider, lumaDelta, residualAutoGain, sliderToGain, tintFor } from '@/lib/residual-view'
import {
  VP9_PIPELINE_VIEWS,
  VP9_PIPELINE_VIEW_LABELS,
  VP9_PIPELINE_VIEW_TITLES,
  computeVp9PipelineViews,
  computeVp9PlaneViews,
  type Vp9PipelineView,
  type Vp9PipelineViews,
} from '@/lib/vp9/pipeline-views'
import { vp9PlanesToRgba, vp9ReferenceDisplayPlanes, vp9ModelForStep } from '@/lib/vp9/model'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const frame = computed(() => {
  const sample = fileStore.activeVp9SampleModel
  return sample ? vp9ModelForStep(sample, timeline.current) : null
})
const samples = computed(() => fileStore.activeVp9VideoTrack?.track.samples ?? [])
const trackHasInter = computed(() => samples.value.some((s) => !s.idr))
const refView = computed(() => fileStore.vp9RefView)

const view = ref<Vp9PipelineView>('final')
const VIEW_LABELS = VP9_PIPELINE_VIEW_LABELS
const VIEW_TITLES = VP9_PIPELINE_VIEW_TITLES

async function openSample(index: number): Promise<void> {
  timeline.pause()
  const ok = await fileStore.openVp9SampleAtAsync(index)
  if (ok) timeline.goTo(fileStore.activeVp9SampleModel?.stepStart ?? 0)
}

const refChips = computed(() => {
  const refs = frame.value?.references
  if (!refs) return []
  return [
    { id: 'last' as const, name: 'last', slot: refs.last, index: refs.indices[0] },
    { id: 'golden' as const, name: 'golden', slot: refs.golden, index: refs.indices[1] },
    { id: 'altref' as const, name: 'alt-ref', slot: refs.altref, index: refs.indices[2] },
  ]
})
const REF_ACTIVE: Record<'last' | 'golden' | 'altref', string> = {
  last: 'border-amber-500 bg-amber-600 text-white',
  golden: 'border-sky-500 bg-sky-600 text-white',
  altref: 'border-violet-500 bg-violet-600 text-white',
}
const REF_IDLE: Record<'last' | 'golden' | 'altref', string> = {
  last: 'border-amber-800 text-amber-300 hover:border-amber-600',
  golden: 'border-sky-800 text-sky-300 hover:border-sky-600',
  altref: 'border-violet-800 text-violet-300 hover:border-violet-600',
}

const refPixelsCache = new WeakMap<object, Uint8Array>()
const referencePixels = computed<Uint8Array | null>(() => {
  const f = frame.value
  const rv = refView.value
  if (!f?.references || !rv) return null
  const slot = rv === 'last' ? f.references.last : rv === 'golden' ? f.references.golden : f.references.altref
  if (!slot) return null
  const cached = refPixelsCache.get(slot.planes)
  if (cached) return cached
  const cropped = vp9ReferenceDisplayPlanes(slot)
  const rgba = vp9PlanesToRgba(cropped, slot.width, slot.height)
  refPixelsCache.set(slot.planes, rgba)
  return rgba
})
const referenceLabel = computed(() => {
  const rv = refView.value
  const chip = refChips.value.find((c) => c.id === rv)
  if (!rv || !chip) return ''
  return `${chip.name} reference · slot ${chip.index}${chip.slot?.sampleIndex != null ? ` · sample ${chip.slot.sampleIndex + 1}` : ''}`
})

// ---- Lazy pipeline views (per-frame WeakMap). ----
const pipelineCache = new WeakMap<object, Vp9PipelineViews>()
const pipelineVersion = ref(0)
const pipelineLoadingFrame = shallowRef<object | null>(null)
function setPipelineLoading(value: object | null): void {
  pipelineLoadingFrame.value = value
}
const lossyViewsLoading = computed(() => pipelineLoadingFrame.value === frame.value)
const currentPipelineViews = computed<Vp9PipelineViews | null>(() => {
  void pipelineVersion.value
  const f = frame.value
  return f ? (pipelineCache.get(f) ?? null) : null
})
const planeViews = computed(() => {
  const f = frame.value
  return f ? computeVp9PlaneViews(f) : null
})
watch(
  [frame, view],
  ([f, v]) => {
    if (!f) return
    const needs = v === 'prefilter' || v === 'prediction' || v === 'residual'
    if (!needs || pipelineCache.has(f) || pipelineLoadingFrame.value === f) return
    pipelineLoadingFrame.value = f
    setTimeout(() => {
      try {
        pipelineCache.set(f, computeVp9PipelineViews(f))
        pipelineVersion.value++
      } finally {
        if (pipelineLoadingFrame.value === f) setPipelineLoading(null)
      }
    }, 0)
  },
  { immediate: true },
)

// ---- Residual gain. ----
const gainIsAuto = ref(true)
const gainSlider = ref(50)
const residualMode = ref<'error' | 'raw'>('error')
const residualGainAuto = computed(() => {
  const res = currentPipelineViews.value?.residualRgba
  if (!res) return 1
  return residualAutoGain(res.length / 4, (i) => lumaDelta(res[i * 4]!, res[i * 4 + 1]!, res[i * 4 + 2]!))
})
const residualGain = computed(() =>
  gainIsAuto.value ? residualGainAuto.value : sliderToGain(gainSlider.value),
)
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

let lastPixels: Uint8Array | null = null
let lastPixelsFrame: object | null = null
function hold(f: object, pixels: Uint8Array): Uint8Array {
  lastPixelsFrame = f
  lastPixels = pixels
  return pixels
}

// ---- Overlay: block tint (modes) + motion vectors. Strokes are
//      vector (constant screen width), never baked. ----
type Overlay = 'off' | 'modes' | 'vectors'
const overlay = ref<Overlay>('off')
const overlayPct = ref(50)
const overlayStrength = computed(() => (Math.round(overlayPct.value / 5) * 5) / 100)
const REF_COLORS: Record<number, readonly [number, number, number]> = {
  1: [245, 158, 11],
  2: [56, 189, 248],
  3: [167, 139, 250],
}
const INTRA_COLOR = [100, 116, 139] as const
const overlayInactive = computed(() => view.value === 'residual' || refView.value !== null)

function paintOverlay(ctx: CanvasRenderingContext2D, vp: { zoom: number }): void {
  const f = frame.value
  if (!f || overlay.value === 'off') return
  const zoom = vp.zoom || 1
  const cur = timeline.current
  const strength = overlayStrength.value
  ctx.save()
  if (overlay.value === 'modes') {
    for (const block of f.blocks) {
      if (block.modeStepIndex > cur) continue
      const color = block.isInter ? (REF_COLORS[block.refFrame] ?? INTRA_COLOR) : INTRA_COLOR
      ctx.globalAlpha = strength * (block.isInter ? 0.35 : 0.5)
      ctx.fillStyle = `rgb(${color[0]},${color[1]},${color[2]})`
      ctx.fillRect(block.miCol * 8, block.miRow * 8, block.bw * 8, block.bh * 8)
    }
  }
  // Leaf-block boundaries for both overlays (vector strokes, never
  // baked hairlines); the mode tint shows the partition tree.
  ctx.globalAlpha = Math.min(1, strength + 0.25)
  ctx.strokeStyle = 'rgba(15, 23, 42, 0.65)'
  ctx.lineWidth = 0.5 / zoom
  ctx.beginPath()
  for (const block of f.blocks) {
    if (block.modeStepIndex > cur) continue
    ctx.rect(block.miCol * 8, block.miRow * 8, block.bw * 8, block.bh * 8)
  }
  ctx.stroke()
  if (overlay.value === 'vectors') {
    ctx.lineWidth = 1.25 / zoom
    const head = 4 / zoom
    for (const block of f.blocks) {
      if (!block.isInter || block.modeStepIndex > cur) continue
      const color = REF_COLORS[block.refFrame] ?? [148, 163, 184]
      ctx.globalAlpha = strength
      ctx.strokeStyle = `rgb(${color[0]},${color[1]},${color[2]})`
      ctx.fillStyle = ctx.strokeStyle
      const count = block.bsize < 3 ? 4 : 1
      for (let i = 0; i < count; i++) {
        const mv = block.bsize < 3 ? (block.bmiMvs[i] ?? block.mv) : block.mv
        const bx = block.miCol * 8 + (count === 4 ? (i % 2) * 4 : 0)
        const by = block.miRow * 8 + (count === 4 ? Math.floor(i / 2) * 4 : 0)
        const size = count === 4 ? 4 : block.bw * 8
        const x0 = bx + size / 2
        const y0 = by + (count === 4 ? size / 2 : (block.bh * 8) / 2)
        const x1 = x0 + mv.col / 8
        const y1 = y0 + mv.row / 8
        ctx.beginPath()
        ctx.moveTo(x0, y0)
        ctx.lineTo(x1, y1)
        const dx = x1 - x0
        const dy = y1 - y0
        const len = Math.hypot(dx, dy)
        if (len * zoom > head * 2.5) {
          const ux = (dx / len) * head
          const uy = (dy / len) * head
          const px = -uy * 0.45
          const py = ux * 0.45
          ctx.moveTo(x1, y1)
          ctx.lineTo(x1 - ux + px, y1 - uy + py)
          ctx.moveTo(x1, y1)
          ctx.lineTo(x1 - ux - px, y1 - uy - py)
        }
        ctx.stroke()
      }
    }
  }
  ctx.restore()
}
const overlayPainter = computed(() => {
  void timeline.current
  void overlay.value
  void overlayStrength.value
  return (ctx: CanvasRenderingContext2D, vp: { zoom: number }): void => paintOverlay(ctx, vp)
})

const canvasPixels = computed<Uint8Array>(() => {
  const f = frame.value
  if (!f) return new Uint8Array(0)
  if (referencePixels.value) return hold(f, referencePixels.value)
  if (view.value === 'final') return hold(f, f.pixels)
  if (view.value === 'y' || view.value === 'cb' || view.value === 'cr') {
    const planes = planeViews.value
    return hold(f, planes ? planes[view.value] : f.pixels)
  }
  const views = currentPipelineViews.value
  if (!views) return lastPixelsFrame === f && lastPixels ? lastPixels : f.pixels
  if (view.value === 'prediction') return hold(f, views.predictionRgba)
  if (view.value === 'prefilter') return hold(f, views.preFilterRgba)
  const base = views.residualRgba
  if (residualMode.value === 'raw') {
    const out = new Uint8Array(base.length)
    out.set(base)
    for (let i = 3; i < out.length; i += 4) out[i] = 255
    return hold(f, out)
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
  return hold(f, out)
})

const info = computed(() => ({
  width: frame.value?.width ?? 0,
  height: frame.value?.height ?? 0,
  bitDepth: 8,
  colorType: 2 as const,
  interlaced: false,
}))

// Row reveal: the vp9:row steps anchor each 8-pixel superblock row.
const rowStepIndices = computed(() => {
  const f = frame.value
  const map = new Map<number, number>()
  if (!f) return map
  for (let i = f.stepStart; i < f.stepEnd && i < f.steps.length; i++) {
    const step = f.steps[i]!
    if (step.type === 'vp9:row') map.set(step.miRow, i)
  }
  return map
})
const scanlines = computed(() => {
  const f = frame.value
  if (!f) return []
  return Array.from({ length: f.height }, (_, rowIndex) => {
    const miRow = Math.floor(rowIndex / 8) * 8
    return {
      pass: 0,
      rowIndex,
      filteredStart: rowIndex * f.width * 4 - 1,
      filteredEnd: (rowIndex + 1) * f.width * 4,
      stepIndex: rowStepIndices.value.get(miRow) ?? 0,
      filterType: 0,
    }
  })
})
const completedCount = computed(() => {
  let n = 0
  for (const row of scanlines.value) {
    if (row.stepIndex <= timeline.current) n++
    else break
  }
  return n
})
const displayScanlines = computed(() => {
  if (!refView.value) return scanlines.value
  return scanlines.value.map((row) => ({ ...row, stepIndex: 0 }))
})
const displayCompleted = computed(() =>
  refView.value ? displayScanlines.value.length : completedCount.value,
)

// ---- Hover readout: raw samples + the block's own mode/MV. ----
const hovered = ref<{ x: number; y: number } | null>(null)
const hover = computed(() => {
  const f = frame.value
  const h = hovered.value
  if (!f || !h || h.x >= f.width || h.y >= f.height) return null
  const block = f.miGrid[Math.floor(h.y / 8) * f.miCols + Math.floor(h.x / 8)]
  if (!block) return null
  const source =
    refView.value && f.references
      ? (() => {
          const rv = refView.value
          const slot = rv === 'last' ? f.references.last : rv === 'golden' ? f.references.golden : f.references.altref
          return slot ? vp9ReferenceDisplayPlanes(slot) : null
        })()
      : view.value === 'final'
        ? f.planes
        : view.value === 'prefilter' || view.value === 'prediction' || view.value === 'residual'
          ? f.preFilterPlanes
          : f.preFilterPlanes
  const sx = Math.min(h.x, (source?.width ?? f.width) - 1)
  const sy = Math.min(h.y, (source?.height ?? f.height) - 1)
  const cw = (source?.width ?? f.width + 1) >> 1
  const yv = source ? source.y[sy * source.width + sx]! : 0
  const uv = source ? source.u[(sy >> 1) * cw + (sx >> 1)]! : 0
  const vv = source ? source.v[(sy >> 1) * cw + (sx >> 1)]! : 0
  const mode = block.isInter
    ? `inter ${block.refFrame}${block.refFrame2 && block.refFrame2 > 0 ? `+${block.refFrame2}` : ''}, MV (${block.mv.row},${block.mv.col})${block.bsize < 3 ? ' (sub-8×8)' : ''}`
    : `intra mode ${block.mode}, UV ${block.uvMode ?? 0}`
  return {
    x: h.x,
    y: h.y,
    yv,
    uv,
    vv,
    text: `block (${block.miRow},${block.miCol}) ${block.bw * 8}×${block.bh * 8}, ${mode}, tx ${block.txSize}, ${block.skip ? 'skip' : 'coded'}`,
  }
})

function onImageClick({ x, y }: { x: number; y: number }): void {
  const f = frame.value
  if (!f) return
  const block = f.miGrid[Math.floor(y / 8) * f.miCols + Math.floor(x / 8)]
  if (!block) return
  timeline.pause()
  timeline.goTo(block.modeStepIndex)
}
</script>

<template>
  <div data-testid="vp9-image-panel" class="flex h-full min-h-0 flex-col gap-2 p-4">
    <template v-if="frame">
      <div class="flex flex-wrap items-center gap-2">
        <div v-if="trackHasInter" class="flex flex-wrap items-center gap-1" data-testid="vp9-ref-chips">
          <button
            type="button"
            class="rounded-full border px-2 py-0.5 text-[11px] transition-colors"
            :class="refView === null ? 'border-sky-500 bg-sky-600 text-white' : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
            data-testid="vp9-ref-auto"
            title="Follow the open frame (the default); the reference chips pin a reference picture"
            @click="fileStore.clearVp9RefView()"
          >auto</button>
          <button
            v-for="chip in refChips"
            :key="chip.id"
            type="button"
            class="rounded-full border px-2 py-0.5 text-[11px] transition-colors"
            :class="refView === chip.id ? REF_ACTIVE[chip.id] : REF_IDLE[chip.id]"
            :data-testid="`vp9-ref-${chip.id}`"
            :title="`${chip.name} reference — slot ${chip.index}${chip.slot?.sampleIndex != null ? ` (sample ${chip.slot.sampleIndex + 1})` : ''}; click to pin, ▸ opens its sample`"
            @click="fileStore.pinVp9Ref(chip.id)"
          >
            {{ chip.name }} · slot {{ chip.index }}{{ chip.slot?.sampleIndex != null ? ` · s${chip.slot.sampleIndex + 1}` : '' }}
            <span
              v-if="chip.slot?.sampleIndex != null"
              class="ml-1 cursor-pointer underline"
              @click.stop="openSample(chip.slot.sampleIndex!)"
            >▸</span>
          </button>
          <span v-if="refChips.length === 0" class="text-[10px] text-slate-600" data-testid="vp9-ref-none">
            this frame references nothing
          </span>
        </div>
        <div class="ml-auto flex items-center gap-1" data-testid="vp9-view-switcher">
          <button
            v-for="v in VP9_PIPELINE_VIEWS"
            :key="v"
            type="button"
            class="rounded border px-2 py-0.5 text-[11px] transition-colors"
            :class="view === v ? 'border-sky-500 bg-sky-600 text-white' : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
            :title="VIEW_TITLES[v]"
            :data-testid="`vp9-view-${v}`"
            @click="view = v"
          >{{ VIEW_LABELS[v] }}</button>
        </div>
      </div>

      <div class="flex min-h-0 flex-1" data-testid="vp9-image-canvas">
        <PixelCanvas
          :pixels="canvasPixels"
          :info="info"
          :scanlines="displayScanlines"
          :completed-count="displayCompleted"
          :byte-range="null"
          :overlay-paint="overlay === 'off' ? null : overlayPainter"
          hint="scroll = zoom · drag = pan · click a pixel to open its block"
          @image-click="onImageClick"
          @image-hover="hovered = $event"
        />
      </div>

      <p class="min-h-[1rem] text-[11px] text-slate-500" data-testid="vp9-image-caption">
        <template v-if="refView">{{ referenceLabel }} — a silently decoded reference picture (no pipeline stages)</template>
        <template v-else>{{ VIEW_TITLES[view] }}</template>
      </p>

      <div class="flex flex-wrap items-center gap-3 rounded-xl border border-slate-800 bg-slate-950/60 px-3 py-2 text-[11px] text-slate-400">
        <span class="font-mono" data-testid="vp9-hover-readout">
          <template v-if="hover">
            ({{ hover.x }},{{ hover.y }}) Y {{ hover.yv }} · Cb {{ hover.uv }} · Cr {{ hover.vv }} — {{ hover.text }}
          </template>
          <template v-else>hover the picture for raw samples + the block's mode</template>
        </span>
        <span class="ml-auto flex items-center gap-1">
          <span class="text-slate-500">overlay</span>
          <button
            v-for="o in (['off', 'modes', 'vectors'] as const)"
            :key="o"
            type="button"
            class="rounded border px-2 py-0.5"
            :class="overlay === o ? 'border-sky-500 bg-sky-600 text-white' : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
            :disabled="overlayInactive"
            :data-testid="`vp9-overlay-${o}`"
            @click="overlay = o"
          >{{ o }}</button>
          <input
            v-if="overlay !== 'off'"
            v-model.number="overlayPct"
            type="range"
            min="10"
            max="100"
            step="5"
            class="w-20"
            data-testid="vp9-overlay-opacity"
          />
        </span>
      </div>

      <div
        v-if="view === 'residual' && !refView"
        class="flex flex-wrap items-center gap-2 text-[11px] text-slate-400"
      >
        <button
          type="button"
          class="rounded border px-2 py-0.5"
          :class="residualMode === 'error' ? 'border-sky-500 bg-sky-600 text-white' : 'border-slate-700'"
          data-testid="vp9-residual-error"
          @click="residualMode = 'error'"
        >error tint</button>
        <button
          type="button"
          class="rounded border px-2 py-0.5"
          :class="residualMode === 'raw' ? 'border-sky-500 bg-sky-600 text-white' : 'border-slate-700'"
          data-testid="vp9-residual-raw"
          @click="residualMode = 'raw'"
        >raw delta</button>
        <template v-if="residualMode === 'error'">
          <input
            v-model.number="gainSlider"
            type="range"
            min="0"
            max="100"
            class="w-28"
            data-testid="vp9-residual-gain"
            @input="gainIsAuto = false"
          />
          <button
            type="button"
            class="rounded border px-2 py-0.5"
            :class="gainIsAuto ? 'border-sky-500 bg-sky-600 text-white' : 'border-slate-700'"
            data-testid="vp9-residual-auto"
            @click="useAutoGain"
          >auto</button>
          <span class="font-mono">{{ residualGain.toFixed(2) }}×</span>
        </template>
        <span v-if="lossyViewsLoading" class="text-slate-500" data-testid="vp9-pipeline-loading">computing…</span>
      </div>
    </template>
    <p v-else class="rounded-lg border border-slate-800 bg-slate-950 p-4 text-xs text-slate-500">
      Open a VP9 video sample from the sidebar.
    </p>
  </div>
</template>
