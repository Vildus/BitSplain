<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'

import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => {
  const m = fileStore.model
  return m?.kind === 'jpeg' ? m : null
})
const scan = computed(() => fileStore.activeJpegScan)

type Channel = 'rgb' | 'y' | 'cb' | 'cr'
const channel = ref<Channel>('rgb')
const CHANNELS: { id: Channel; label: string }[] = [
  { id: 'rgb', label: 'RGB' },
  { id: 'y', label: 'Y' },
  { id: 'cb', label: 'Cb' },
  { id: 'cr', label: 'Cr' },
]

// ---- layered canvas painting ----
const canvasRef = ref<HTMLCanvasElement | null>(null)
let paintFrame: number | null = null

/** Blocks decoded at the cursor, per component. */
const decodedBlocks = computed(() => {
  const s = scan.value
  if (!s) return new Map<number, number>()
  const perComponent = new Map<number, number>()
  const end = Math.min(timeline.current, s.stepEnd - 1) - s.stepStart
  for (let i = 0; i <= end; i++) {
    const step = s.steps[i]
    if (step?.type === 'jpeg:dc') {
      perComponent.set(step.componentIndex, Math.max(perComponent.get(step.componentIndex) ?? 0, step.block + 1))
    }
  }
  return perComponent
})

/** The current step's block (for the highlight). */
const currentBlock = computed(() => {
  const step = timeline.currentStep
  if (step && (step.type === 'jpeg:dc' || step.type === 'jpeg:ac' || step.type === 'jpeg:eob')) {
    return { componentIndex: step.componentIndex, block: step.block }
  }
  return null
})

function paint(): void {
  paintFrame = null
  const canvas = canvasRef.value
  const m = model.value
  if (!canvas || !m || !m.pixels) return
  const ctx = canvas.getContext('2d')
  if (!ctx) return // jsdom

  const W = m.container.width
  const H = m.container.height
  if (canvas.width !== W || canvas.height !== H) {
    canvas.width = W
    canvas.height = H
  }
  const ch = channel.value

  if (ch === 'rgb') {
    const img = ctx.createImageData(W, H)
    img.data.set(m.pixels)
    ctx.putImageData(img, 0, 0)
  } else {
    // A single component plane at its NATIVE resolution (the honest
    // view: Cb/Cr are quarter-size in 4:2:0). Scale up with nearest.
    const compIndex = ch === 'y' ? 0 : ch === 'cb' ? 1 : 2
    const comp = m.container.components[compIndex]
    const plane = m.componentPlanes[compIndex]
    if (!comp || !plane) return
    const dw = comp.downsampledWidth
    const dh = comp.downsampledHeight
    const img = ctx.createImageData(W, H)
    const stride = comp.blocksWide * 8
    for (let y = 0; y < H; y++) {
      const srcY = Math.min(dh - 1, Math.floor((y * dh) / H))
      for (let x = 0; x < W; x++) {
        const srcX = Math.min(dw - 1, Math.floor((x * dw) / W))
        const v = plane[srcY * stride + srcX]!
        const at = (y * W + x) * 4
        img.data[at] = v
        img.data[at + 1] = v
        img.data[at + 2] = v
        img.data[at + 3] = 255
      }
    }
    ctx.putImageData(img, 0, 0)
  }

  // Dim overlay for undecoded blocks (per the Y component's progress).
  const s = scan.value
  if (s && decodedBlocks.value.get(0) !== undefined) {
    const comp = m.container.components[0]!
    const decoded = decodedBlocks.value.get(0) ?? 0
    const totalBlocks = comp.blocksWide * comp.blocksHigh
    if (decoded < totalBlocks) {
      ctx.fillStyle = 'rgba(11, 18, 32, 0.75)'
      const blockRows = Math.ceil(decoded / comp.blocksWide)
      const dimFrom = blockRows * 8 * (H / (comp.blocksHigh * 8))
      if (dimFrom < H) ctx.fillRect(0, dimFrom, W, H - dimFrom)
      const fullRows = Math.floor(decoded / comp.blocksWide)
      const partial = decoded - fullRows * comp.blocksWide
      if (partial > 0 && dimFrom >= H) {
        // Last row group partially decoded.
        ctx.fillRect(partial * 8 * (W / (comp.blocksWide * 8)), (H * fullRows * 8) / (comp.blocksHigh * 8), W, H)
      }
    }
  }

  // The current block highlighted.
  const cur = currentBlock.value
  if (cur) {
    const comp = m.container.components[cur.componentIndex]!
    const maxH = Math.max(...m.container.components.map((c) => c.h))
    const maxV = Math.max(...m.container.components.map((c) => c.v))
    const blockRow = Math.floor(cur.block / comp.blocksWide)
    const blockCol = cur.block % comp.blocksWide
    const scaleX = W / (comp.blocksWide * 8)
    const scaleY = H / (comp.blocksHigh * 8)
    const x = blockCol * 8 * scaleX
    const y = blockRow * 8 * scaleY
    ctx.strokeStyle = 'rgba(251, 191, 36, 0.9)'
    ctx.lineWidth = Math.max(1, scaleX)
    ctx.strokeRect(x, y, 8 * scaleX, 8 * scaleY)
    void maxH
    void maxV
  }
}

function requestPaint(): void {
  if (paintFrame !== null) return
  paintFrame = requestAnimationFrame(paint)
}

watch([model, scan, decodedBlocks, currentBlock, channel], requestPaint)
onMounted(requestPaint)
onBeforeUnmount(() => {
  if (paintFrame !== null) cancelAnimationFrame(paintFrame)
})

const channelComp = (ch: Channel) => {
  const m = model.value
  if (!m) return null
  const index = ch === 'y' ? 0 : ch === 'cb' ? 1 : 2
  return m.container.components[index] ?? null
}

const yBlockTotal = computed(() => {
  const comp = model.value?.container.components[0]
  return comp ? comp.blocksWide * comp.blocksHigh : 0
})

/** Click a pixel → jump to its block's DC step. */
function onCanvasClick(event: MouseEvent): void {
  const canvas = canvasRef.value
  const m = model.value
  const s = scan.value
  if (!canvas || !m || !s) return
  const rect = canvas.getBoundingClientRect()
  const x = Math.max(0, Math.floor(((event.clientX - rect.left) / rect.width) * m.container.width))
  const y = Math.max(0, Math.floor(((event.clientY - rect.top) / rect.height) * m.container.height))
  const comp = m.container.components[0]!
  const blockCol = Math.floor(x / ((m.container.width / comp.blocksWide) | 0 || 1))
  const blockRow = Math.floor(y / ((m.container.height / comp.blocksHigh) | 0 || 1))
  const block = Math.min(comp.blocksWide * comp.blocksHigh - 1, blockRow * comp.blocksWide + blockCol)
  const stepIdx = s.steps.findIndex(
    (st) => st.type === 'jpeg:dc' && st.componentIndex === 0 && st.block === block,
  )
  if (stepIdx >= 0) {
    timeline.pause()
    timeline.goTo(s.stepStart + stepIdx)
  }
}
</script>

<template>
  <div data-testid="jpeg-image-panel" class="space-y-4 p-4">
    <template v-if="model">
      <section class="rounded-xl border border-slate-800 bg-slate-900/40 p-4">
        <div class="mb-2 flex flex-wrap items-baseline justify-between gap-2">
          <h3 class="text-sm font-bold text-slate-200">
            {{ model.container.width }}×{{ model.container.height }}
            <span class="ml-2 text-[11px] font-normal text-slate-500">
              {{ model.container.components.length === 1 ? 'grayscale' : 'YCbCr' }}
              {{
                model.container.components.length > 1
                  ? `· ${model.container.components.map((c) => `${c.h}×${c.v}`).join(' + ')} sampling`
                  : ''
              }}
            </span>
          </h3>
          <div class="flex gap-1">
            <button
              v-for="c of CHANNELS"
              :key="c.id"
              type="button"
              class="rounded-lg px-2.5 py-1 text-xs font-medium transition-colors"
              :class="channel === c.id ? 'bg-sky-600 text-white' : 'bg-slate-800 text-slate-300 hover:bg-slate-700'"
              :data-testid="`jpeg-channel-${c.id}`"
              @click="channel = c.id"
            >
              {{ c.label }}
            </button>
          </div>
        </div>

        <div class="overflow-hidden rounded-lg border border-slate-800 bg-slate-950">
          <canvas
            v-if="model.pixels"
            ref="canvasRef"
            data-testid="jpeg-canvas"
            class="block w-full"
            style="image-rendering: pixelated"
            @click="onCanvasClick"
          />
          <p v-else class="p-4 text-xs text-slate-500">
            Open a scan to decode the image.
          </p>
        </div>

        <p v-if="scan" class="mt-2 font-mono text-[11px] text-slate-500" data-testid="jpeg-frame-readout">
          <template v-if="channel === 'rgb'">
            reconstructed image{{ model.container.components.length > 1 ? ' (YCbCr → RGB)' : ' (grayscale)' }}
          </template>
          <template v-else>
            {{ channel.toUpperCase() }} plane —
            {{ channelComp(channel)?.downsampledWidth ?? '?' }}×{{
              channelComp(channel)?.downsampledHeight ?? '?'
            }}
            samples{{ model.container.components.length > 1 ? ' (note the resolution)' : '' }}
          </template>
          · {{ decodedBlocks.get(0) ?? 0 }}/{{ yBlockTotal }} blocks decoded at the cursor
        </p>
      </section>

      <p class="text-[11px] leading-relaxed text-slate-500">
        The RGB view is the byte-exact reconstruction (libjpeg's arithmetic, verified against
        PIL). The Y/Cb/Cr views show each component plane at its true resolution — in 4:2:0 the
        chroma planes are half-size in both dimensions, which is most of JPEG's first
        compression step. Click a pixel to jump to its block's DC step.
      </p>
    </template>
    <p v-else class="text-xs text-slate-500">Load a JPEG to see it decode.</p>
  </div>
</template>
