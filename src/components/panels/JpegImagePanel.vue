<script setup lang="ts">
/**
 * The JPEG image tab: the byte-exact reconstruction in the shared
 * zoomable canvas (wheel zoom, drag pan, minimap, pixel grid), with a
 * PER-BLOCK decode-progress dim mask (cleared block-by-block as the
 * DC steps pass — incremental forward, rebuild backward), the current
 * block outlined, Y/Cb/Cr/RGB channel views at the planes' true
 * resolution, and exact click-to-jump to the clicked pixel's block.
 */
import { computed, ref, watch } from 'vue'

import ZoomableCanvas from '@/components/ZoomableCanvas.vue'
import { replayJpegCursor, jpegDecodeOrder, maskDecodedCount } from '@/lib/jpeg/replay'
import type { Viewport } from '@/lib/png/canvas-math'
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

const componentName = (index: number): string =>
  index === 0 ? 'Y' : index === 1 ? 'Cb' : 'Cr'

/** The cursor state (shared replay — agrees with the DCT tab). */
const cursor = computed(() =>
  model.value ? replayJpegCursor(timeline.steps, timeline.current, scan.value?.initialPlanes ?? undefined) : null,
)

/** Decoded blocks per component (from the shared replay). */
const decodedBlocks = computed(() => cursor.value?.decodedBlocks ?? new Map<number, number>())

/**
 * The per-component block DECODE order (MCU order for interleaved
 * scans) — see jpegDecodeOrder in replay.ts.
 */
const decodeOrder = computed<Map<number, number[]> | null>(() => {
  const m = model.value
  const s = scan.value
  if (!m || !s) return null
  const scanInfo = m.container.scans[s.index]!
  return jpegDecodeOrder(
    m.container.components,
    scanInfo.interleaved,
    scanInfo.mcusPerRow,
    scanInfo.mcuCount,
  )
})

/** The first N blocks of a component's decode order. */
function decodedBlockList(componentIndex: number, count: number): number[] {
  const order = decodeOrder.value?.get(componentIndex) ?? []
  return order.slice(0, count)
}

/** The current block (for the outline), full-resolution rect. */
const currentBlockRect = computed(() => {
  const m = model.value
  const cb = cursor.value?.currentBlock
  if (!m || !cb) return null
  const comp = m.container.components[cb.componentIndex]!
  const W = m.container.width
  const H = m.container.height
  const scaleX = W / comp.downsampledWidth
  const scaleY = H / comp.downsampledHeight
  const blockRow = Math.floor(cb.block / comp.blocksWide)
  const blockCol = cb.block % comp.blocksWide
  return {
    componentIndex: cb.componentIndex,
    x: blockCol * 8 * scaleX,
    y: blockRow * 8 * scaleY,
    w: 8 * scaleX,
    h: 8 * scaleY,
  }
})

/** A component's block rect in full-resolution image coordinates. */
function blockRect(componentIndex: number, block: number): { x: number; y: number; w: number; h: number } | null {
  const m = model.value
  if (!m) return null
  const comp = m.container.components[componentIndex]!
  if (!comp) return null
  const W = m.container.width
  const H = m.container.height
  const scaleX = W / comp.downsampledWidth
  const scaleY = H / comp.downsampledHeight
  const blockRow = Math.floor(block / comp.blocksWide)
  const blockCol = block % comp.blocksWide
  return { x: blockCol * 8 * scaleX, y: blockRow * 8 * scaleY, w: 8 * scaleX, h: 8 * scaleY }
}

// ---- the offscreen image layer (per channel selection) ----
let imageCanvas: HTMLCanvasElement | null = null
let imageCanvasChannel: Channel | null = null
/** Which scan's pixels the cached canvas holds — progressive scans
 * re-render the image from their cumulative planes. */
let imageCanvasScan = -1

function ensureImageCanvas(): HTMLCanvasElement | null {
  const m = model.value
  const s = scan.value
  if (!m || !m.pixels) return null
  const scanIndex = s?.index ?? -1
  if (imageCanvas && imageCanvasChannel === channel.value && imageCanvasScan === scanIndex) {
    return imageCanvas
  }
  imageCanvasScan = scanIndex
  const W = m.container.width
  const H = m.container.height
  const canvas = document.createElement('canvas')
  canvas.width = W
  canvas.height = H
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  const img = ctx.createImageData(W, H)
  const ch = channel.value
  if (ch === 'rgb') {
    img.data.set(m.pixels)
  } else {
    const compIndex = ch === 'y' ? 0 : ch === 'cb' ? 1 : 2
    const comp = m.container.components[compIndex]!
    const plane = m.componentPlanes[compIndex]
    if (plane) {
      const stride = comp.blocksWide * 8
      for (let y = 0; y < H; y++) {
        const srcY = Math.min(comp.downsampledHeight - 1, Math.floor((y * comp.downsampledHeight) / H))
        for (let x = 0; x < W; x++) {
          const srcX = Math.min(comp.downsampledWidth - 1, Math.floor((x * comp.downsampledWidth) / W))
          const v = plane[srcY * stride + srcX]!
          const at = (y * W + x) * 4
          img.data[at] = v
          img.data[at + 1] = v
          img.data[at + 2] = v
          img.data[at + 3] = 255
        }
      }
    }
  }
  ctx.putImageData(img, 0, 0)
  imageCanvas = canvas
  imageCanvasChannel = channel.value
  return canvas
}

// ---- the per-block dim mask (layered: incremental forward) ----
let maskCanvas: HTMLCanvasElement | null = null
let maskSyncedTo = -1 // decoded-count the mask reflects (Y component)

function ensureMask(): HTMLCanvasElement | null {
  const m = model.value
  if (!m) return null
  const W = m.container.width
  const H = m.container.height
  if (!maskCanvas) maskCanvas = document.createElement('canvas')
  if (maskCanvas.width !== W || maskCanvas.height !== H) {
    maskCanvas.width = W
    maskCanvas.height = H
    maskSyncedTo = -1
  }
  return maskCanvas
}

/** Dim opacity: fresh coefficients hide hard; refinement passes that
 * revisit visible blocks dim lightly so the image stays readable. */
const maskOpacity = computed(() => {
  const m = model.value
  const s = scan.value
  if (!m) return 0.75
  const scanInfo = m.container.scans[s?.index ?? 0]
  if (scanInfo && scanInfo.kind !== 'baseline' && scanInfo.ah > 0) return 0.35
  return 0.75
})

function syncMask(): void {
  const m = model.value
  const mask = ensureMask()
  if (!m || !mask) return
  const ctx = mask.getContext('2d')
  if (!ctx) return
  // Track the scan's OWN component: chroma-only progressive scans
  // must unhide their blocks even though Y is untouched.
  const scanInfo = scan.value ? m.container.scans[scan.value.index]! : null
  const s = scan.value
  const decoded = scanInfo && s
    ? maskDecodedCount(
        {
          interleaved: scanInfo.interleaved,
          componentIndex: scanInfo.components[0]!.index,
          mcuCount: s.mcuCount,
          stepEnd: s.stepEnd,
        },
        cursor.value,
        timeline.current,
      )
    : 0
  const scanComp = scanInfo ? scanInfo.components[0]!.index : 0
  if (maskSyncedTo < 0 || decoded < maskSyncedTo) {
    // Rebuild: fill, then clear every decoded block (in decode order).
    ctx.clearRect(0, 0, mask.width, mask.height)
    ctx.fillStyle = `rgba(11, 18, 32, ${maskOpacity.value})`
    ctx.fillRect(0, 0, mask.width, mask.height)
    for (const b of decodedBlockList(scanComp, decoded)) clearBlock(ctx, scanComp, b)
    maskSyncedTo = decoded
    return
  }
  // Incremental forward: clear the newly decoded blocks.
  for (const b of decodedBlockList(scanComp, decoded).slice(maskSyncedTo)) clearBlock(ctx, scanComp, b)
  maskSyncedTo = decoded
}

function clearBlock(ctx: CanvasRenderingContext2D, componentIndex: number, block: number): void {
  const rect = blockRect(componentIndex, block)
  if (!rect) return
  ctx.clearRect(rect.x, rect.y, rect.w, rect.h)
}

// ---- the content painters ----
function paintContent(ctx: CanvasRenderingContext2D, viewport: Viewport): void {
  const m = model.value
  if (!m) return
  const image = ensureImageCanvas()
  if (image) ctx.drawImage(image, 0, 0)
  syncMask()
  if (maskCanvas) ctx.drawImage(maskCanvas, 0, 0)
  // The current block outline.
  const rect = currentBlockRect.value
  if (rect) {
    ctx.save()
    ctx.lineWidth = Math.max(2 / viewport.zoom, 1.5 / viewport.zoom)
    ctx.strokeStyle = 'rgba(251, 191, 36, 0.9)'
    ctx.strokeRect(rect.x, rect.y, rect.w, rect.h)
    ctx.restore()
  }
}

function paintMinimapContent(ctx: CanvasRenderingContext2D): void {
  const image = ensureImageCanvas()
  if (image) ctx.drawImage(image, 0, 0)
}

/** Click a pixel → jump to its block's DC step (exact math, no drift). */
function onImageClick(point: { x: number; y: number }): void {
  const m = model.value
  const s = scan.value
  if (!m || !s) return
  const comp = m.container.components[0]!
  // Image pixel → component sample → block. Exact float math.
  const sampleX = (point.x * comp.downsampledWidth) / m.container.width
  const sampleY = (point.y * comp.downsampledHeight) / m.container.height
  const blockCol = Math.min(comp.blocksWide - 1, Math.floor(sampleX / 8))
  const blockRow = Math.min(comp.blocksHigh - 1, Math.floor(sampleY / 8))
  const block = blockRow * comp.blocksWide + blockCol
  const stepIdx = s.steps.findIndex(
    (st) => st.type === 'jpeg:dc' && st.componentIndex === 0 && st.block === block,
  )
  if (stepIdx >= 0) {
    timeline.pause()
    timeline.goTo(s.stepStart + stepIdx)
  }
}

const zoomable = ref<InstanceType<typeof ZoomableCanvas> | null>(null)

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

// Content changes (timeline, channel) repaint through the child's
// exposed repaint — the canvas repaint is always a single rAF away.
watch([scan, decodedBlocks, currentBlockRect, channel, () => timeline.current], () => {
  zoomable.value?.repaint()
})
</script>

<template>
  <div data-testid="jpeg-image-panel" class="flex h-full flex-col gap-3 p-4">
    <template v-if="model">
      <div class="flex flex-wrap items-baseline justify-between gap-2">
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

      <ZoomableCanvas
        v-if="model.pixels"
        ref="zoomable"
        :image-width="model.container.width"
        :image-height="model.container.height"
        :paint="paintContent"
        :paint-minimap="paintMinimapContent"
        @image-click="onImageClick"
      />
      <p v-else class="rounded-lg border border-slate-800 bg-slate-950 p-4 text-xs text-slate-500">
        Open a scan to decode the image.
      </p>

      <p v-if="scan" class="font-mono text-[11px] text-slate-500" data-testid="jpeg-frame-readout">
        <template v-if="channel === 'rgb'">
          reconstructed image{{ model.container.components.length > 1 ? ' (YCbCr → RGB)' : ' (grayscale)' }}
        </template>
        <template v-else>
          {{ channel.toUpperCase() }} plane — {{ channelComp(channel)?.downsampledWidth ?? '?' }}×{{
            channelComp(channel)?.downsampledHeight ?? '?'
          }}
          samples
        </template>
        ·
        {{
          channel === 'rgb'
            ? decodedBlocks.get(0) ?? 0
            : decodedBlocks.get(channel === 'y' ? 0 : channel === 'cb' ? 1 : 2) ?? 0
        }}/{{
          channel === 'rgb'
            ? yBlockTotal
            : (channelComp(channel)?.blocksWide ?? 0) * (channelComp(channel)?.blocksHigh ?? 0)
        }}
        blocks decoded at the cursor
        <template v-if="cursor?.currentBlock">
          · current: {{ componentName(cursor.currentBlock.componentIndex) }} block #{{
            cursor.currentBlock.block
          }}
        </template>
      </p>

      <p class="text-[11px] leading-relaxed text-slate-500">
        The RGB view is the byte-exact reconstruction (libjpeg's arithmetic, verified against
        PIL). Channel views show each component at its true resolution — in 4:2:0 the chroma
        planes are half-size. Blocks dim until their DC step passes the cursor; the amber outline
        follows the block being decoded. Click a pixel to jump to its block.
      </p>
    </template>
    <p v-else class="text-xs text-slate-500">Load a JPEG to see it decode.</p>
  </div>
</template>
