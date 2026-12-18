<script setup lang="ts">
/**
 * The VP8 DCT tab (the JPEG DCT tab's shape): one view following the
 * decode. For the macroblock at the timeline cursor:
 *
 * - the quantization view: per-segment cards with the QIndex and the
 *   six dequant factors (the DQT analog), the current macroblock's
 *   segment highlighted while it decodes;
 * - the coefficient blocks: the Y2 Walsh–Hadamard output (the 16
 *   luma DCs, 16×16 luma only) plus every 4×4 block — 16 luma, U, V —
 *   with its dequantized values and transform choice (none / DC-only /
 *   AC3 / full IDCT), the values arriving when the timeline passes the
 *   macroblock's token step;
 * - the reconstructed output: the macroblock's luma plane and final
 *   RGBA pixels, cropped from the decoded frame.
 */
import { computed, nextTick, ref, watch } from 'vue'

import { UV_MODE_NAMES, YMODE_NAMES } from '@/lib/webp/vp8/tables'
import { vp8MbAtCursor, type WebpVp8MbModel } from '@/lib/webp/webp-model'
import type { Vp8MbData } from '@/lib/webp/vp8/tokens'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => {
  const m = fileStore.model
  return m?.kind === 'webp' ? m : null
})
const vp8 = computed(() => model.value?.vp8 ?? null)

/** The macroblock index at the cursor (the last vp8:mb step at or
 *  before the timeline position — ascending in raster order). */
/** The macroblock index at the cursor (see vp8MbAtCursor). */
const currentMbIndex = computed<number>(() =>
  vp8.value ? vp8MbAtCursor(vp8.value.mbs, timeline.current) : -1,
)

const mb = computed<WebpVp8MbModel | null>(() =>
  currentMbIndex.value >= 0 ? vp8.value?.mbs[currentMbIndex.value]! ?? null : null,
)



const residual = computed<Vp8MbData | null>(() =>
  currentMbIndex.value >= 0 ? vp8.value?.residuals[currentMbIndex.value] ?? null : null,
)

// ---- the token-phase progress (JPEG's fill-in-one-at-a-time) ----

/** The macroblock's contiguous token-step range in the step log. */
const tokenRange = computed<{ start: number; end: number } | null>(() => {
  const v = vp8.value
  const m = mb.value
  if (!v || !m || currentMbIndex.value < 0) return null
  const next = v.mbs[currentMbIndex.value + 1]?.tokenStepIndex
  const end = next ?? (m.rowStepIndex || timeline.steps.length)
  return { start: m.tokenStepIndex, end: Math.max(m.tokenStepIndex, end) }
})

/** Per-block progress from the token steps: which positions have
 *  been read at the cursor (coeff → the value; zero/eob → null) and
 *  the block's last event index (the completion gate). */
interface BlockProgress {
  values: Map<number, number | null>
  lastIndex: number
}

const progress = computed<Map<string, BlockProgress> | null>(() => {
  const range = tokenRange.value
  if (!range) return null
  const steps = timeline.steps
  const cur = timeline.current
  const map = new Map<string, BlockProgress>()
  for (let i = range.start; i < range.end && i < steps.length; i++) {
    const s = steps[i]!
    if (s.type !== 'vp8:token') continue
    const key = `${s.plane}:${s.block}`
    let p = map.get(key)
    if (!p) {
      p = { values: new Map(), lastIndex: i }
      map.set(key, p)
    }
    p.lastIndex = i
    if (i > cur) continue
    if (s.kind === 'coeff') {
      p.values.set(s.position, s.value * (s.dequant ?? 1))
    } else if (s.kind === 'zero') {
      for (let k = 0; k < s.value; k++) p.values.set(s.position + k, null)
    } else {
      for (let k = s.position; k < 16; k++) p.values.set(k, null)
    }
  }
  return map
})

/** Whether the macroblock's tokens have begun at the cursor. */
const tokensStarted = computed(() => {
  const range = tokenRange.value
  return range !== null && timeline.current >= range.start
})

/** Whether ALL of the macroblock's tokens have passed (the output
 *  views gate on it — showing final pixels before their tokens
 *  would be a lie). */
const tokensDone = computed(() => {
  const p = progress.value
  if (!p || p.size === 0) return true
  let last = -1
  for (const b of p.values()) last = Math.max(last, b.lastIndex)
  return timeline.current >= last
})

/** A cell's decoded state: read → the value; pending → null. */
function cellValue(key: string, position: number): { decoded: boolean; value: number | null } {
  const p = progress.value?.get(key)
  if (!p || !p.values.has(position)) return { decoded: false, value: null }
  return { decoded: true, value: p.values.get(position) ?? null }
}

/** Whether a block's last event has passed (its label shows). */
function blockDone(key: string): boolean {
  const p = progress.value?.get(key)
  return p !== undefined && timeline.current >= p.lastIndex
}

// ---- the per-segment quant view ----

interface SegmentInfo {
  id: number
  mbs: number
  ydc: number
  yac: number
  y2dc: number
  y2ac: number
  uvdc: number
  uvac: number
}

const segments = computed<SegmentInfo[]>(() => {
  const v = vp8.value
  if (!v) return []
  const byId = new Map<number, SegmentInfo>()
  for (const m of v.mbs) {
    let s = byId.get(m.segmentId)
    if (!s) {
      s = {
        id: m.segmentId,
        mbs: 0,
        ydc: m.ydc,
        yac: m.yac,
        y2dc: m.y2dc,
        y2ac: m.y2ac,
        uvdc: m.uvdc,
        uvac: m.uvac,
      }
      byId.set(m.segmentId, s)
    }
    s.mbs++
  }
  return [...byId.values()].sort((a, b) => a.id - b.id)
})

// ---- the coefficient blocks ----

/** The transform choice per block, from the 2-bit nz codes. */
const TRANSFORM_LABELS = ['no transform', 'DC only', '≤ 3 coeffs (AC3 shortcut)', 'full IDCT'] as const

interface BlockView {
  key: string
  /** Display label. */
  label: string
  /** The 16 dequantized coefficients, natural order. */
  coeffs: number[]
  code: number
}

/** Y2 (the WHT-spread luma DCs) + the 16 luma + U/V blocks. */
const blocks = computed<{ y2: BlockView | null; y: BlockView[]; u: BlockView[]; v: BlockView[] }>(() => {
  const m = mb.value
  const res = residual.value
  const v = vp8.value
  if (!m || !v) return { y2: null, y: [], u: [], v: [] }
  const nzY = res?.nonZeroY ?? 0
  const nzUV = res?.nonZeroUV ?? 0
  const isI4x4 = m.ymode === 4
  const yBlocks: BlockView[] = []
  for (let n = 0; n < 16; n++) {
    yBlocks.push({
      key: `1:${n}`,
      label: `Y ${n}`,
      coeffs: res ? Array.from(res.coeffs.subarray(n * 16, n * 16 + 16)) : new Array(16).fill(0),
      code: (nzY >>> (30 - 2 * n)) & 3,
    })
  }
  const chroma = (offset: number, name: 'u' | 'v'): BlockView[] => {
    const bits = name === 'u' ? nzUV & 0xff : (nzUV >>> 8) & 0xff
    const out: BlockView[] = []
    for (let k = 0; k < 4; k++) {
      out.push({
        key: `${name === 'u' ? 2 : 3}:${k}`,
        label: `${name.toUpperCase()} ${k}`,
        coeffs: res ? Array.from(res.coeffs.subarray(offset + k * 16, offset + k * 16 + 16)) : new Array(16).fill(0),
        code: (bits >>> (6 - 2 * k)) & 3,
      })
    }
    return out
  }
  let y2: BlockView | null = null
  if (!isI4x4 && res) {
    // The Y2 block's inverse WHT output: the 16 luma DCs, spread into
    // each Y block's DC slot (block n's DC at coeffs[n * 16]).
    y2 = {
      key: 'y2',
      label: 'Y2 (WHT → luma DCs)',
      coeffs: Array.from({ length: 16 }, (_, n) => res.coeffs[n * 16]!),
      code: 3,
    }
  }
  return {
    y2,
    y: yBlocks,
    u: chroma(16 * 16, 'u'),
    v: chroma(20 * 16, 'v'),
  }
})

/** Cell classes: zero vs nonzero, with a magnitude ramp. */
function coeffClass(v: number): string {
  if (v === 0) return 'bg-slate-900 text-slate-600'
  const a = Math.min(1, Math.log2(1 + Math.abs(v)) / 9)
  if (a < 0.33) return 'bg-amber-950/70 text-amber-300'
  if (a < 0.66) return 'bg-amber-900/80 text-amber-100'
  return 'bg-amber-500/90 text-slate-950'
}

// ---- the reconstructed output ----

const yCanvas = ref<HTMLCanvasElement | null>(null)
const rgbaCanvas = ref<HTMLCanvasElement | null>(null)

function drawOutput(): void {
  const v = vp8.value
  const m = mb.value
  if (!v || !m) return
  const w = Math.min(16, v.header.width - m.mbCol * 16)
  const h = Math.min(16, v.header.height - m.mbRow * 16)
  if (w <= 0 || h <= 0) return
  const yc = yCanvas.value
  if (yc) {
    yc.width = w
    yc.height = h
    const ctx = yc.getContext('2d')
    if (!ctx) return
    const img = ctx.createImageData(w, h)
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const val = v.planes.y[(m.mbRow * 16 + y) * v.planes.yStride + m.mbCol * 16 + x]!
        const o = (y * w + x) * 4
        img.data[o] = val
        img.data[o + 1] = val
        img.data[o + 2] = val
        img.data[o + 3] = 255
      }
    }
    ctx.putImageData(img, 0, 0)
  }
  const rc = rgbaCanvas.value
  if (rc && model.value) {
    rc.width = w
    rc.height = h
    const ctx = rc.getContext('2d')
    if (!ctx) return
    const img = ctx.createImageData(w, h)
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const src = ((m.mbRow * 16 + y) * v.header.width + m.mbCol * 16 + x) * 4
        const o = (y * w + x) * 4
        img.data[o] = model.value.pixels[src]!
        img.data[o + 1] = model.value.pixels[src + 1]!
        img.data[o + 2] = model.value.pixels[src + 2]!
        img.data[o + 3] = 255
      }
    }
    ctx.putImageData(img, 0, 0)
  }
}

watch([currentMbIndex, tokensDone], () => void nextTick(drawOutput))
</script>

<template>
  <div data-testid="vp8-dct-panel" class="flex h-full flex-col gap-3 overflow-y-auto p-4">
    <template v-if="vp8">
      <div class="flex flex-wrap items-baseline justify-between gap-2">
        <h3 class="text-sm font-bold text-slate-200">
          <template v-if="mb">
            MB ({{ mb.mbRow }},{{
              mb.mbCol
            }}): {{ mb.ymode === 4 ? '4×4 B_PRED' : YMODE_NAMES[mb.ymode] }} luma ·
            {{ UV_MODE_NAMES[mb.uvmode] }} chroma
          </template>
          <template v-else>no macroblock decoded yet</template>
        </h3>
        <p v-if="mb" class="font-mono text-[11px] text-slate-500">
          segment {{ mb.segmentId }}{{ mb.skip ? ' · skip bit (no tokens)' : '' }} ·
          {{ residual?.nzTotal ?? 0 }} non-zero coefficients
        </p>
      </div>

      <!-- Quantization: per-segment cards, the active one highlighted. -->
      <section>
        <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
          quantization (per segment)
        </p>
        <div class="flex flex-wrap gap-2">
          <div
            v-for="s in segments"
            :key="s.id"
            class="rounded-lg border p-2 font-mono text-[11px]"
            :class="
              mb && mb.segmentId === s.id && tokensStarted
                ? 'border-rose-600 bg-rose-950/40'
                : 'border-slate-800 bg-slate-900/40'
            "
            :data-testid="`vp8-segment-${s.id}`"
            :title="`${s.mbs} macroblocks decode with these factors (QIndex + the header's deltas)`"
          >
            <p class="text-slate-300">segment {{ s.id }} <span class="text-slate-500">· {{ s.mbs }} MBs</span></p>
            <p class="mt-1 grid grid-cols-3 gap-x-3 gap-y-0.5 text-slate-400">
              <span>y DC {{ s.ydc }}</span>
              <span>y AC {{ s.yac }}</span>
              <span />
              <span>y2 DC {{ s.y2dc }}</span>
              <span>y2 AC {{ s.y2ac }}</span>
              <span />
              <span>uv DC {{ s.uvdc }}</span>
              <span>uv AC {{ s.uvac }}</span>
              <span />
            </p>
          </div>
        </div>
      </section>

      <template v-if="mb">
        <!-- The coefficient blocks: Y2, 16 luma, U, V. -->
        <section v-if="tokensStarted && residual">
          <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
            dequantized coefficients (natural order)
          </p>
          <div class="flex flex-wrap items-start gap-4">
            <div v-if="blocks.y2" class="flex flex-col gap-1">
              <div
                class="gap-[1px] font-mono text-[9px]"
                style="display: grid; grid-template-columns: repeat(4, 30px); grid-template-rows: repeat(4, 22px)"
                data-testid="vp8-y2"
              >
                <div
                  v-for="(cv, i) in blocks.y2.coeffs"
                  :key="i"
                  class="flex items-center justify-center rounded-[1px]"
                  :class="cellValue('0:0', i).decoded ? coeffClass(cv) : 'border border-dashed border-slate-800 bg-slate-950 text-transparent'"
                  :title="`block ${Math.floor(i / 4)},${i % 4}'s DC: ${cv}`"
                >
                  {{ cellValue('0:0', i).decoded ? (cv === 0 ? '·' : cv) : '' }}
                </div>
              </div>
              <p class="text-center text-[10px] text-slate-500">Y2 → luma DCs</p>
            </div>
            <div class="grid grid-cols-4 gap-1" data-testid="vp8-y-blocks">
              <div v-for="b in blocks.y" :key="b.key" class="flex flex-col gap-1">
                <div
                  class="gap-[1px] font-mono text-[8px]"
                  style="display: grid; grid-template-columns: repeat(4, 24px); grid-template-rows: repeat(4, 18px)"
                >
                  <div
                    v-for="(cv, i) in b.coeffs"
                    :key="i"
                    class="flex items-center justify-center rounded-[1px]"
                    :class="cellValue(b.key, i).decoded ? coeffClass(cv) : 'border border-dashed border-slate-800 bg-slate-950 text-transparent'"
                    :title="`${b.label} natural (${i % 4}, ${Math.floor(i / 4)}): ${cv}`"
                  >
                    {{ cellValue(b.key, i).decoded ? (cv === 0 ? '·' : cv) : '' }}
                  </div>
                </div>
                <p class="text-center text-[9px] text-slate-500">
                  {{ b.label }}<span v-if="b.code && blockDone(b.key)"> · {{ TRANSFORM_LABELS[b.code] }}</span>
                </p>
              </div>
            </div>
            <div class="flex gap-4" data-testid="vp8-uv-blocks">
              <div v-for="plane of [['u', blocks.u], ['v', blocks.v]] as const" :key="plane[0]" class="flex flex-col gap-1">
                <div class="grid grid-cols-2 gap-1">
                  <div v-for="b in plane[1]" :key="b.key" class="flex flex-col gap-1">
                    <div
                      class="gap-[1px] font-mono text-[8px]"
                      style="display: grid; grid-template-columns: repeat(4, 24px); grid-template-rows: repeat(4, 18px)"
                    >
                      <div
                        v-for="(cv, i) in b.coeffs"
                        :key="i"
                        class="flex items-center justify-center rounded-[1px]"
                        :class="cellValue(b.key, i).decoded ? coeffClass(cv) : 'border border-dashed border-slate-800 bg-slate-950 text-transparent'"
                        :title="`${b.label} natural (${i % 4}, ${Math.floor(i / 4)}): ${cv}`"
                      >
                        {{ cellValue(b.key, i).decoded ? (cv === 0 ? '·' : cv) : '' }}
                      </div>
                    </div>
                  </div>
                </div>
                <p class="text-center text-[10px] text-slate-500">{{ plane[0].toUpperCase() }} blocks</p>
              </div>
            </div>
          </div>
        </section>
        <p
          v-else-if="!mb.skip"
          class="rounded-lg border border-slate-800 bg-slate-950 p-3 text-xs text-slate-500"
        >
          The coefficients arrive at this macroblock's token step — step forward (or click the
          macroblock in the Macroblocks tab) to see them.
        </p>
        <p v-else class="rounded-lg border border-slate-800 bg-slate-950 p-3 text-xs text-slate-500">
          The skip bit spared this macroblock — no coefficients; the prediction IS the output.
        </p>

        <!-- The reconstructed output. -->
        <section v-if="tokensDone || mb.skip" class="flex flex-wrap items-start gap-4">
          <div class="flex flex-col gap-1">
            <canvas
              ref="yCanvas"
              class="rounded border border-slate-800"
              style="width: 128px; height: 128px; image-rendering: pixelated"
              data-testid="vp8-y-crop"
            />
            <p class="text-center text-[10px] text-slate-500">luma plane (post filter)</p>
          </div>
          <div class="flex flex-col gap-1">
            <canvas
              ref="rgbaCanvas"
              class="rounded border border-slate-800"
              style="width: 128px; height: 128px; image-rendering: pixelated"
              data-testid="vp8-rgba-crop"
            />
            <p class="text-center text-[10px] text-slate-500">final pixels</p>
          </div>
        </section>
      </template>
    </template>
    <p v-else class="rounded-lg border border-slate-800 bg-slate-950 p-4 text-xs text-slate-500">
      Not a lossy WebP.
    </p>
  </div>
</template>
