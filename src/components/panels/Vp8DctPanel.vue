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
import { computed } from 'vue'

import { UV_MODE_NAMES, YMODE_NAMES } from '@/lib/webp/vp8/tables'
import { BMODE_NAMES } from '@/lib/webp/vp8/tables'
import { predictLuma4, predictSquare } from '@/lib/webp/vp8/predict-view'
import { vp8IdctAdd, vp8IdctResidual, vp8TransformForCode } from '@/lib/webp/vp8/reconstruct'
import {
  interChromaMv,
  predictInterBlock,
  type Vp8InterMbInfo,
} from '@/lib/webp/vp8/inter-predict'
import { vp8ReferenceFrames } from '@/lib/webp/vp8/video-frame'
import { vp8MbAtCursor, type WebpVp8MbModel } from '@/lib/webp/webp-model'
import type { Vp8MbData } from '@/lib/webp/vp8/tokens'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const INTER_MODE_NAMES: Record<number, string> = {
  5: 'NEARESTMV',
  6: 'NEARMV',
  7: 'ZEROMV',
  8: 'NEWMV',
  9: 'SPLITMV',
}

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => {
  const m = fileStore.model
  return m?.kind === 'webp' ? m : null
})
const vp8 = computed(() => {
  // The VP8 video scope's frame (an MKV track) takes precedence; the
  // WebP container's own lossy image is the fallback.
  const scope = fileStore.activeVp8SampleModel
  if (scope) return scope
  return model.value?.vp8 ?? null
})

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
  // The Y2 detour: once the Walsh–Hadamard block is decoded, its
  // output IS the sixteen luma blocks' DCs — mark position 0 of every
  // Y block with the final values (the spread is all-at-once).
  const y2 = map.get('0:0')
  const res = residual.value
  if (y2 && cur >= y2.lastIndex && res) {
    for (let n = 0; n < 16; n++) {
      const p = map.get(`1:${n}`)
      if (p && !p.values.has(0)) p.values.set(0, res.coeffs[n * 16]!)
    }
  }
  return map
})

/** Whether the macroblock's tokens have begun at the cursor. */
const tokensStarted = computed(() => {
  const range = tokenRange.value
  return range !== null && timeline.current >= range.start
})

/** A cell's decoded state: read → the value; pending → null. */
function cellValue(key: string, position: number): { decoded: boolean; value: number | null } {
  const p = progress.value?.get(key)
  if (!p || !p.values.has(position)) return { decoded: false, value: null }
  return { decoded: true, value: p.values.get(position) ?? null }
}

/** Whether a block's last event has passed (its label shows). */
function blockEventsDone(key: string): boolean {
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
  // B_PRED and SPLITMV are the two 4×4 token shapes (no Y2). Other
  // inter modes (NEAREST/NEAR/ZERO/NEW) keep the Y2 block.
  const isI4x4 = m.ymode === 4 || m.interMode === 9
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

// ---- the block pipeline (the JPEG live-IDCT treatment) ----

/** The block under the cursor: the current token's block, else the
 *  block whose decode is in progress. */
const currentBlock = computed<{ plane: number; block: number } | null>(() => {
  const range = tokenRange.value
  if (!range) return null
  const steps = timeline.steps
  const cur = timeline.current
  let last: { plane: number; block: number } | null = null
  for (let i = range.start; i < range.end && i < steps.length; i++) {
    const s = steps[i]!
    if (s.type !== 'vp8:token') continue
    if (i > cur) break
    last = { plane: s.plane, block: s.block }
  }
  return last
})

/** The MB's inter-prediction inputs (for the DCT block view). */
function interInfoOf(m: WebpVp8MbModel): Vp8InterMbInfo | null {
  const refFrame = m.refFrame ?? 0
  if (refFrame === 0) return null
  const mv = m.mv ?? { row: 0, col: 0 }
  const mvs =
    m.interMode === 9 && m.mv4?.length === 16
      ? m.mv4
      : new Array(16).fill(null).map(() => ({ row: mv.row, col: mv.col }))
  const uvMvs =
    m.uvMvs && m.uvMvs.length > 0
      ? m.uvMvs
      : [interChromaMv(mv)]
  return { isInter: true, refFrame, mvs, uvMvs, needClamp: m.needClamp ?? false }
}

/** The block's prediction, computed exactly as the reconstructor did
 *  it: an inter MB reads its reference with its MV (the DCT block's
 *  own sub-MV for SPLITMV); an intra MB uses the neighbor predictors.
 *  Null for Y2 (no spatial prediction). */
const prediction = computed<number[] | null>(() => {
  const v = vp8.value
  const m = mb.value
  const cb = currentBlock.value
  if (!v || !m || !cb || cb.plane === 0) return null
  const refs =
    'referencePlanes' in v
      ? vp8ReferenceFrames(v as import('@/lib/webp/vp8/video-frame').Vp8VideoSampleModel)
      : null
  const info = interInfoOf(m)
  if (refs && info) {
    return predictInterBlock(
      info,
      refs,
      m.mbCol,
      m.mbRow,
      cb.plane === 1 ? 0 : cb.plane === 2 ? 1 : 2,
      cb.block,
      v.header.version,
      v.header.version === 3,
    )
  }
  const pre = v.preFilter
  if (cb.plane === 1) {
    if (m.ymode === 4) {
      return predictLuma4(pre, m.mbCol, m.mbRow, cb.block, m.bmodes[cb.block] ?? 0, m.mbCol === v.mbW - 1)
    }
    const full = predictSquare(pre, 0, m.mbCol * 16, m.mbRow * 16, 16, m.ymode)
    const sub = cb.block
    const ox = (sub % 4) * 4
    const oy = Math.floor(sub / 4) * 4
    return Array.from({ length: 16 }, (_, i) => full[(oy + Math.floor(i / 4)) * 16 + ox + (i % 4)]!)
  }
  // Chroma: the 8×8 prediction, this block's quadrant.
  const full = predictSquare(pre, cb.plane as 1 | 2, m.mbCol * 8, m.mbRow * 8, 8, m.uvmode)
  const ox = (cb.block % 2) * 4
  const oy = Math.floor(cb.block / 2) * 4
  return Array.from({ length: 16 }, (_, i) => full[(oy + Math.floor(i / 4)) * 8 + ox + (i % 4)]!)
})

/** The block's coefficients as decoded so far (pending = 0 — the
 *  not-yet-known contribute nothing to the partial view). */
const partialCoeffs = computed<number[]>(() => {
  const cb = currentBlock.value
  const p = cb ? progress.value?.get(`${cb.plane}:${cb.block}`) : null
  const out = new Array(16).fill(0)
  if (!p) return out
  for (let i = 0; i < 16; i++) {
    const v = p.values.get(i)
    if (v !== undefined && v !== null) out[i] = v
  }
  return out
})

/** The partial reconstruction: while the block's tokens decode, the
 *  full IDCT of the coefficients so far (JPEG's sharpening); once
 *  complete, the transform the decoder actually applies (the DC-only
 *  / AC3 shortcuts differ from the full IDCT — the exact result). */
const partialReconstruction = computed<number[] | null>(() => {
  const pred = prediction.value
  if (!pred) return null
  if (blockDone.value) {
    const code = blockCode.value
    const coeffs = blockFinalCoeffs.value
    if (code !== null && coeffs) return vp8TransformForCode(code, coeffs, pred)
  }
  return vp8IdctAdd(partialCoeffs.value, pred)
})

/** The block's nz code + final coefficients (from the residual). */
const blockCode = computed<number | null>(() => {
  const cb = currentBlock.value
  const res = residual.value
  if (!cb || !res || cb.plane === 0) return null
  if (cb.plane === 1) return (res.nonZeroY >>> (30 - 2 * cb.block)) & 3
  const bits = cb.plane === 2 ? res.nonZeroUV & 0xff : (res.nonZeroUV >>> 8) & 0xff
  return (bits >>> (6 - 2 * cb.block)) & 3
})

const blockFinalCoeffs = computed<number[] | null>(() => {
  const cb = currentBlock.value
  const res = residual.value
  if (!cb || !res || cb.plane === 0) return null
  const off = cb.plane === 1 ? cb.block * 16 : 256 + (cb.plane - 2) * 64 + cb.block * 16
  return Array.from(res.coeffs.subarray(off, off + 16))
})

/** The residual alone: the IDCT's signed output (what the
 *  coefficients contribute before the prediction is added). */
const partialResidual = computed<number[] | null>(() => {
  if (!prediction.value) return null
  return vp8IdctResidual(partialCoeffs.value)
})

/** A plane crop helper for the final views. */
function planeCrop(planes: { y: Uint8Array; u: Uint8Array; v: Uint8Array; yStride: number; uvStride: number }, plane: number, block: number, m: { mbRow: number; mbCol: number }): number[] {
  if (plane === 0) {
    // Y2: no pixels — the WHT domain (shown via the coefficients).
    return []
  }
  if (plane === 1) {
    const x0 = m.mbCol * 16 + (block % 4) * 4
    const y0 = m.mbRow * 16 + Math.floor(block / 4) * 4
    return Array.from({ length: 16 }, (_, i) => planes.y[(y0 + Math.floor(i / 4)) * planes.yStride + x0 + (i % 4)]!)
  }
  const buf = plane === 2 ? planes.u : planes.v
  const x0 = m.mbCol * 8 + (block % 2) * 4
  const y0 = m.mbRow * 8 + Math.floor(block / 2) * 4
  return Array.from({ length: 16 }, (_, i) => buf[(y0 + Math.floor(i / 4)) * planes.uvStride + x0 + (i % 4)]!)
}

/** The block's FINAL reconstruction (pre-filter) and the
 *  loop-filtered result, with the filter's changes marked. */
const blockFinal = computed<{ preFilter: number[]; filtered: number[]; changed: boolean[] } | null>(() => {
  const v = vp8.value
  const m = mb.value
  const cb = currentBlock.value
  if (!v || !m || !cb || cb.plane === 0) return null
  const preFilter = planeCrop(v.preFilter, cb.plane, cb.block, m)
  const filtered = planeCrop(v.planes, cb.plane, cb.block, m)
  const changed = preFilter.map((p, i) => p !== filtered[i])
  return { preFilter, filtered, changed }
})

/** The block's mode name for the pipeline header. */
const blockModeName = computed<string | null>(() => {
  const m = mb.value
  const cb = currentBlock.value
  if (!m || !cb) return null
  if (cb.plane === 0) return 'Y2 — the Walsh–Hadamard luma DCs (no spatial prediction)'
  const refFrame = m.refFrame ?? 0
  if (refFrame !== 0) {
    const refName = refFrame === 1 ? 'last' : refFrame === 2 ? 'golden' : 'alt-ref'
    const modeName = INTER_MODE_NAMES[m.interMode ?? -1] ?? 'inter'
    const mv = cb.plane === 1 && m.interMode === 9 ? m.mv4?.[cb.block] : m.mv
    const where = cb.plane === 1 ? 'luma 4×4' : cb.plane === 2 ? 'U 4×4' : 'V 4×4'
    return `${where} ${modeName} from ${refName}, MV (${mv?.row ?? 0},${mv?.col ?? 0}) 1/8 px`
  }
  if (cb.plane === 1) {
    if (m.ymode === 4) return `4×4 ${BMODE_NAMES[m.bmodes[cb.block] ?? 0]} (the sub-block's directional prediction)`
    return `16×16 ${YMODE_NAMES[m.ymode]} (the whole macroblock's prediction, this 4×4 corner)`
  }
  return `chroma ${UV_MODE_NAMES[m.uvmode]} (the 8×8 prediction's quadrant)`
})

/** Whether the block's tokens have all passed (the exactness
 *  boundary: partial reconstruction === the pre-filter crop). */
const blockDone = computed(() => {
  const cb = currentBlock.value
  if (!cb) return false
  const p = progress.value?.get(`${cb.plane}:${cb.block}`)
  return p !== undefined && timeline.current >= p.lastIndex
})
</script>

<template>
  <div data-testid="vp8-dct-panel" class="flex h-full flex-col gap-3 overflow-y-auto p-4">
    <template v-if="vp8">
      <div class="flex flex-wrap items-baseline justify-between gap-2">
        <h3 class="text-sm font-bold text-slate-200">
          <template v-if="mb">
            <template v-if="(mb.refFrame ?? 0) !== 0">
              MB ({{ mb.mbRow }},{{ mb.mbCol }}):
              {{ INTER_MODE_NAMES[mb.interMode ?? -1] ?? 'inter' }} from
              {{ mb.refFrame === 1 ? 'last' : mb.refFrame === 2 ? 'golden' : 'alt-ref' }} ·
              MV ({{ mb.mv?.row ?? 0 }},{{ mb.mv?.col ?? 0 }}) 1/8 px
            </template>
            <template v-else>
              MB ({{ mb.mbRow }},{{ mb.mbCol }}):
              {{ mb.ymode === 4 ? '4×4 B_PRED' : YMODE_NAMES[mb.ymode] }} luma ·
              {{ UV_MODE_NAMES[mb.uvmode] }} chroma
            </template>
          </template>
          <template v-else>no macroblock decoded yet</template>
        </h3>
        <p v-if="mb" class="font-mono text-[11px] text-slate-500">
          segment {{ mb.segmentId }}{{ mb.skip ? ' · skip bit (no tokens)' : '' }} ·
          {{ residual?.nzTotal ?? 0 }} non-zero coefficients
        </p>
      </div>

      <!-- The comprehension intro. -->
      <section class="rounded-lg border border-slate-800 bg-slate-900/40 p-3">
        <h3 class="mb-1 text-sm font-bold text-slate-200">What you are looking at</h3>
        <p class="text-xs leading-relaxed text-slate-400">
          VP8 codes each macroblock as a <span class="text-slate-200">prediction</span> (copied or
          averaged from the already-decoded neighbors — the modes in the Macroblocks tab) plus a
          <span class="text-slate-200">residual</span>: the DCT of the difference, quantized and
          token-coded. In 16×16 macroblocks the sixteen luma blocks' averages detour through
          <span class="text-slate-200">Y2</span>, a Walsh–Hadamard transform of the block averages
          (cheap for smooth areas). Reconstruction is prediction + the inverse DCT of the
          dequantized residuals, clamped — then the in-loop
          <span class="text-slate-200">deblocking filter</span> smooths the block edges (part of
          the bitstream: skipping it changes the pixels), and finally
          YUV → RGB with 2× chroma upsampling. Follow the timeline: the coefficient grids below
          fill in token by token, and the block pipeline at the bottom shows the followed block's
          prediction, its residual, their sum, and the deblocked result.
        </p>
      </section>

      <!-- Quantization: per-segment cards, the active one highlighted. -->
      <section>
        <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
          quantization (per segment — the macroblock's quality tier)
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
            :title="`Segments are per-macroblock QUALITY TIERS — the encoder assigned ${s.mbs} macroblocks to this tier, each decoding with these dequant factors (its QIndex + the header's deltas). Bigger factors = coarser quantization = more loss.`"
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
              <p class="text-center text-[10px] text-slate-500" title="The sixteen luma blocks' averages (DCs), coded together through a Walsh–Hadamard transform — the value shown for block (r,c) lands in Y block r,c's DC slot.">Y2 → the luma DCs (WHT)</p>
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
                  {{ b.label }}<span v-if="b.code && blockEventsDone(b.key)"> · {{ TRANSFORM_LABELS[b.code] }}</span>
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

        <!-- The block pipeline: prediction → +residual → = → filtered. -->
        <section
          v-if="currentBlock && prediction && partialReconstruction && blockFinal"
          class="shrink-0 rounded-lg border border-slate-800 bg-slate-900/40 p-3"
          data-testid="vp8-pipeline"
        >
          <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
            the block under construction — {{ blockModeName }}
          </p>
          <div class="flex flex-wrap items-start gap-4">
            <div class="flex flex-col gap-1">
              <div
                class="gap-[1px] font-mono text-[9px]"
                style="display: grid; grid-template-columns: repeat(4, 30px); grid-template-rows: repeat(4, 22px)"
                data-testid="vp8-pipeline-prediction"
              >
                <div
                  v-for="(v, i) in prediction"
                  :key="i"
                  class="flex items-center justify-center rounded-[1px] bg-slate-800/70 text-slate-200"
                  :title="`predicted (${i % 4}, ${Math.floor(i / 4)}): ${v}`"
                >
                  {{ v }}
                </div>
              </div>
              <p class="text-center text-[10px] text-slate-500">prediction (from the neighbors)</p>
            </div>
            <div class="flex flex-col gap-1">
              <div
                class="gap-[1px] font-mono text-[9px]"
                style="display: grid; grid-template-columns: repeat(4, 30px); grid-template-rows: repeat(4, 22px)"
                data-testid="vp8-pipeline-residual"
              >
                <div
                  v-for="(v, i) in partialResidual"
                  :key="i"
                  class="flex items-center justify-center rounded-[1px]"
                  :class="v === 0 ? 'bg-slate-900 text-slate-600' : v > 0 ? 'bg-amber-900/80 text-amber-100' : 'bg-sky-900/80 text-sky-100'"
                  :title="`the IDCT's contribution (${i % 4}, ${Math.floor(i / 4)}): ${v > 0 ? '+' : ''}${v}`"
                >
                  {{ v > 0 ? `+${v}` : v }}
                </div>
              </div>
              <p class="text-center text-[10px] text-slate-500">
                + the IDCT of the residuals so far
              </p>
            </div>
            <div class="flex flex-col gap-1">
              <div
                class="gap-[1px] font-mono text-[9px]"
                style="display: grid; grid-template-columns: repeat(4, 30px); grid-template-rows: repeat(4, 22px)"
                data-testid="vp8-pipeline-sum"
              >
                <div
                  v-for="(v, i) in partialReconstruction"
                  :key="i"
                  class="flex items-center justify-center rounded-[1px]"
                  :class="blockDone && v !== blockFinal.preFilter[i] ? 'bg-red-900 text-red-200' : 'bg-slate-800/70 text-slate-100'"
                  :title="`reconstruction (${i % 4}, ${Math.floor(i / 4)}): ${v}`"
                >
                  {{ v }}
                </div>
              </div>
              <p class="text-center text-[10px] text-slate-500">
                = reconstruction{{ blockDone ? ' (complete — matches the pre-filter plane)' : ' (sharpening…)' }}
              </p>
            </div>
            <div class="flex flex-col gap-1">
              <div
                class="gap-[1px] font-mono text-[9px]"
                style="display: grid; grid-template-columns: repeat(4, 30px); grid-template-rows: repeat(4, 22px)"
                data-testid="vp8-pipeline-filtered"
              >
                <div
                  v-for="(v, i) in blockFinal.filtered"
                  :key="i"
                  class="flex items-center justify-center rounded-[1px]"
                  :class="blockFinal.changed[i] ? 'bg-emerald-700 text-white' : 'bg-slate-800/70 text-slate-100'"
                  :title="`after the loop filter (${i % 4}, ${Math.floor(i / 4)}): ${v}${blockFinal.changed[i] ? ` — the filter changed it (was ${blockFinal.preFilter[i]})` : ''}`"
                >
                  {{ v }}
                </div>
              </div>
              <p class="text-center text-[10px] text-slate-500">
                after the loop filter (green = the deblock changed it)
              </p>
            </div>
          </div>
        </section>

        <!-- The block-layout mini-map: which block is which. -->
        <section v-if="currentBlock" class="shrink-0 rounded-lg border border-slate-800 bg-slate-900/40 p-3">
          <p class="mb-2 text-[10px] uppercase tracking-wider text-slate-500">
            the macroblock's layout (the followed block highlighted)
          </p>
          <div class="flex items-center gap-4">
            <div>
              <div class="grid grid-cols-4 gap-px" data-testid="vp8-minimap">
                <div
                  v-for="n in 16"
                  :key="n"
                  class="flex h-5 w-6 items-center justify-center rounded-[1px] font-mono text-[8px]"
                  :class="
                    currentBlock.plane === 1 && currentBlock.block === n - 1
                      ? 'bg-sky-600 text-white'
                      : 'bg-slate-800 text-slate-500'
                  "
                  :title="`luma 4×4 block ${n - 1}${mb?.ymode === 4 ? ` — ${BMODE_NAMES[mb?.bmodes[n - 1] ?? 0]}` : ''}`"
                >
                  {{ n - 1 }}
                </div>
              </div>
              <p class="mt-1 text-center text-[9px] text-slate-500">Y (luma)</p>
            </div>
            <div v-for="pl of [2, 3] as const" :key="pl">
              <div class="grid grid-cols-2 gap-px">
                <div
                  v-for="k in 4"
                  :key="k"
                  class="flex h-5 w-6 items-center justify-center rounded-[1px] font-mono text-[8px]"
                  :class="
                    currentBlock.plane === pl && currentBlock.block === k - 1
                      ? 'bg-sky-600 text-white'
                      : 'bg-slate-800 text-slate-500'
                  "
                  :title="`${pl === 2 ? 'U' : 'V'} (chroma) block ${k - 1}`"
                >
                  {{ k - 1 }}
                </div>
              </div>
              <p class="mt-1 text-center text-[9px] text-slate-500">{{ pl === 2 ? 'U' : 'V' }} (chroma)</p>
            </div>
          </div>
        </section>
      </template>
    </template>
    <p v-else class="rounded-lg border border-slate-800 bg-slate-950 p-4 text-xs text-slate-500">
      Not a lossy WebP.
    </p>
  </div>
</template>
