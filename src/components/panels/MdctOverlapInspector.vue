<script setup lang="ts">
/**
 * The shared three-lane overlap inspector: previous frame's tail (A),
 * current frame's head (B), and the mixed output (A+B). The lanes are
 * the actual per-sample contributions, not a redrawing of the final
 * waveform; a region band marks where the two frames are windowed
 * together and where the previous tail is only copied in.
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import type { OverlapLaneTrace } from '@/lib/audio/overlap-view'

const props = withDefaults(
  defineProps<{
    traces: OverlapLaneTrace[]
    title?: string
    emptyText?: string
    note?: string
    error?: string
    /** Draw the half-way marker. Only meaningful for Opus's 60/120
     *  TDAC split — for other codecs it is an arbitrary cut line. */
    showMidpoint?: boolean
    testid?: string
  }>(),
  {
    title: 'Overlap inspector — previous tail (A) + current head (B) → mixed (A+B)',
    emptyText: 'No MDCT overlap trace for this frame.',
    note: '',
    error: '',
    showMidpoint: false,
    testid: 'overlap-inspector',
  },
)

const canvasRef = ref<HTMLCanvasElement | null>(null)
const selected = ref(0)
const current = computed(() => props.traces[selected.value] ?? null)

watch(
  () => props.traces,
  () => {
    if (selected.value >= props.traces.length) selected.value = 0
    void nextTick(draw)
  },
)
watch(selected, () => void nextTick(draw))

function durationLabel(trace: OverlapLaneTrace): string {
  const n = trace.mixed.length
  const rate = trace.sampleRate
  if (!rate) return `${n.toLocaleString()} samples`
  const ms = (n / rate) * 1000
  return `${n.toLocaleString()} samples · ${ms.toFixed(2)} ms`
}

function draw(): void {
  const canvas = canvasRef.value
  if (!canvas) return
  const dpr = window.devicePixelRatio || 1
  const w = Math.max(1, Math.floor(canvas.clientWidth))
  const h = Math.max(1, Math.floor(canvas.clientHeight))
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr)
    canvas.height = Math.round(h * dpr)
  }
  const ctx = canvas.getContext('2d')
  if (!ctx) return
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.fillStyle = '#0f172a'
  ctx.fillRect(0, 0, w, h)
  const trace = current.value
  if (!trace) return

  const lanes = [
    { label: 'previous tail (A)', values: trace.previous, color: '#f59e0b' },
    { label: 'current head (B)', values: trace.current, color: '#38bdf8' },
    { label: 'mixed (A+B)', values: trace.mixed, color: '#34d399' },
  ]
  let maxAbs = 1e-12
  for (const lane of lanes) {
    for (let i = 0; i < lane.values.length; i++) {
      maxAbs = Math.max(maxAbs, Math.abs(lane.values[i]!))
    }
  }
  const laneH = h / 3
  const n = Math.max(1, trace.mixed.length)
  const pxPerSample = w / n
  const region = (from: number | undefined, to: number | undefined, fill: string) => {
    if (from === undefined || to === undefined || to <= from) return
    const x0 = Math.max(0, from) * pxPerSample
    const x1 = Math.min(n, to) * pxPerSample
    if (x1 <= x0) return
    ctx.fillStyle = fill
    ctx.fillRect(x0, 0, x1 - x0, h)
  }
  // Left-context (previous tail copied in) and the genuine TDAC region.
  region(trace.leftContextStart, trace.leftContextEnd, 'rgba(245, 158, 11, 0.06)')
  region(trace.overlapStart, trace.overlapEnd, 'rgba(56, 189, 248, 0.10)')

  for (let lane = 0; lane < lanes.length; lane++) {
    const { label, values, color } = lanes[lane]!
    const top = lane * laneH
    const mid = top + laneH / 2 + 5
    ctx.fillStyle = '#64748b'
    ctx.font = '9px ui-monospace, monospace'
    ctx.fillText(`${label} · ${values.length.toLocaleString()}`, 6, top + 10)
    ctx.strokeStyle = '#1e293b'
    ctx.lineWidth = 1
    ctx.beginPath()
    ctx.moveTo(0, mid + 0.5)
    ctx.lineTo(w, mid + 0.5)
    ctx.stroke()
    ctx.strokeStyle = color
    ctx.lineWidth = 1.25
    ctx.beginPath()
    for (let i = 0; i < values.length; i++) {
      const x = i * pxPerSample
      const y = mid - (values[i]! / maxAbs) * (laneH / 2 - 11)
      if (i === 0) ctx.moveTo(x, y)
      else ctx.lineTo(x, y)
    }
    ctx.stroke()
    if (lane === 2) {
      const x = Math.floor(n / 2) * pxPerSample
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.45)'
      ctx.setLineDash([3, 3])
      ctx.beginPath()
      ctx.moveTo(x, top + 14)
      ctx.lineTo(x, top + laneH - 2)
      ctx.stroke()
      ctx.setLineDash([])
    }
  }
}

let resizeObserver: ResizeObserver | null = null
onMounted(() => {
  resizeObserver = new ResizeObserver(() => draw())
  if (canvasRef.value?.parentElement) resizeObserver.observe(canvasRef.value.parentElement)
  draw()
})
onBeforeUnmount(() => resizeObserver?.disconnect())
</script>

<template>
  <section
    :data-testid="testid"
    class="shrink-0 rounded-xl border border-slate-800 bg-slate-900/40 p-3"
  >
    <h4 class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
      {{ title }}
    </h4>
    <p v-if="error" class="mb-2 text-[10px] text-rose-300">{{ error }}</p>
    <p v-else-if="note" class="mb-2 text-[10px] text-amber-300">{{ note }}</p>
    <template v-if="traces.length && current">
      <div
        v-if="traces.length > 1"
        class="mb-2 flex flex-wrap gap-1"
        :data-testid="`${testid}-traces`"
      >
        <button
          v-for="(trace, i) in traces"
          :key="i"
          type="button"
          :data-testid="`${testid}-trace-${i}`"
          class="rounded-full border px-2 py-0.5 font-mono text-[10px] transition-colors"
          :class="i === selected
            ? 'border-sky-400 bg-sky-600 text-white'
            : 'border-slate-700 text-slate-400 hover:bg-slate-800'"
          @click="selected = i"
        >
          {{ trace.label }}
        </button>
      </div>
      <canvas
        ref="canvasRef"
        :data-testid="`${testid}-canvas`"
        class="h-40 w-full rounded-lg border border-slate-800"
      />
      <p class="mt-1 text-[10px] leading-relaxed text-slate-500">
        {{ durationLabel(current) }}.
        <span v-if="(current.leftContextEnd ?? 0) > 0 || (current.overlapEnd ?? 0) > 0">
          Amber band: the previous tail is copied in; blue band: the previous
          tail and this frame are windowed together.
        </span>
        <span v-if="current.note">{{ current.note }}</span>
      </p>
    </template>
    <p v-else-if="error" class="text-[10px] leading-relaxed text-rose-300">{{ error }}</p>
    <p v-else class="text-[10px] leading-relaxed text-slate-500">{{ emptyText }}</p>
  </section>
</template>