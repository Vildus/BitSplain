<script setup lang="ts">
/**
 * The AVC DCT tab (the VP8/JPEG DCT treatment): one view following
 * the decode. For the macroblock at the timeline cursor:
 *
 * - the quantization card: the MB's running QPs and the dequant
 *   factors they select (levelScale[qp%6][pos] << ⌊qp/6⌋ — the DQT
 *   analog, per macroblock instead of per segment);
 * - the coefficient blocks: every residual block of the macroblock —
 *   the I_16x16 luma DC Hadamard detour, the luma blocks (4×4 or the
 *   8×8's sub-blocks), the chroma DC and AC blocks — in SCAN order
 *   (the decode order), dequantized, filling in as the timeline
 *   passes the VLC reads (a cell appears when its coefficient's read
 *   passes; the zeros place when the block's run-befores complete);
 * - the block pipeline: the followed block's prediction crop, its
 *   residual, their sum (the pre-deblock reconstruction), and the
 *   deblocked result — all cropped from the exposed planes, exactly
 *   the decoder's values;
 * - the macroblock layout mini-map with the followed block
 *   highlighted.
 */
import { computed } from 'vue'

import { avcDequantBlock, avcQuantFactors } from '@/lib/avc/reconstruct'
import type { AvcMb } from '@/lib/avc/mb-layer'
import { INTRA_16x16_MODES, INTRA_CHROMA_MODES, INTRA_4x4_MODES, LUMA_BLOCK_ORDER } from '@/lib/avc/mb-layer'
import { useFileStore } from '@/stores/file-store'
import { useTimelineStore } from '@/stores/timeline-store'

const fileStore = useFileStore()
const timeline = useTimelineStore()

const model = computed(() => fileStore.activeAvcFrame)

/** The macroblock at the cursor (the avc:mb step's own, or the owner
 *  of the residual read under the cursor — CAVLC's VLC reads and
 *  CABAC's bin reads alike). */
const currentMb = computed<AvcMb | null>(() => {
  const m = model.value
  const step = timeline.currentStep
  if (!m || !step || (step.type !== 'avc:mb' && step.type !== 'avc:cavlc' && step.type !== 'avc:cabac')) return null
  return m.mbs.find((mb) => mb.mbIndex === step.mbIndex) ?? null
})

/** The mode record of the current MB (the QPs live there). */
const currentModes = computed(() => model.value?.modes.find((mb) => mb.mbIndex === currentMb.value?.mbIndex) ?? null)

/** The quantization card's factors. */
const quant = computed(() =>
  currentModes.value ? avcQuantFactors(currentModes.value.qpY, currentModes.value.qpC) : null,
)

// ---- the VLC-read progress (JPEG's fill-in-one-at-a-time) ----

/** The macroblock's contiguous step range in the step log. */
const stepRange = computed<{ start: number; end: number } | null>(() => {
  const m = model.value
  const mb = currentMb.value
  if (!m || !mb) return null
  const mine = m.mbSteps.find((s) => s.mbIndex === mb.mbIndex)
  if (!mine) return null
  const idx = m.mbSteps.indexOf(mine)
  const next = m.mbSteps[idx + 1]?.stepIndex
  return { start: mine.stepIndex, end: next ?? timeline.steps.length }
})

/** A block's progress: which decode-order coefficient indices have
 *  been read at the cursor, and the block's last read's step index. */
interface BlockProgress {
  values: Map<number, number>
  lastIndex: number
}

/** The block key: plane, block number, and the DC flag (the numbers
 *  overlap between the DC and AC blocks). */
const keyOf = (plane: number, block: number, isDc?: boolean): string => `${plane}:${block}:${isDc ? 'dc' : 'ac'}`

const progress = computed<Map<string, BlockProgress> | null>(() => {
  const range = stepRange.value
  if (!range) return null
  const steps = timeline.steps
  const cur = timeline.current
  const map = new Map<string, BlockProgress>()
  /** The cat-5 reads' per-sub-block level counter (the k-th level of
   *  a sub-block = the k-th nonzero in its scan order). */
  const cat5Counts = new Map<string, number>()
  for (let i = range.start; i < range.end && i < steps.length; i++) {
    const s = steps[i]!
    if (s.type !== 'avc:cavlc' && s.type !== 'avc:cabac') continue
    let key = keyOf(s.plane, s.block, s.isDc)
    if (s.type === 'avc:cabac' && s.cat === 5) {
      // The 8×8 reads reference the QUADRANT (block = the 8×8 index,
      // position = the 64-scan); the model's blocks are the split
      // 4×4 sub-blocks — position p → sub p&3, cell p>>2.
      const sub = (s.position ?? 0) & 3
      key = keyOf(0, LUMA_BLOCK_ORDER[s.block * 4 + sub]!, false)
    }
    let p = map.get(key)
    if (!p) {
      p = { values: new Map(), lastIndex: i }
      map.set(key, p)
    }
    p.lastIndex = i
    if (i > cur) continue
    if (s.type === 'avc:cavlc') {
      if (s.kind === 't1' || s.kind === 'level') p.values.set(s.k ?? 0, s.value ?? 0)
    } else if (s.kind === 'level') {
      if (s.cat === 5) {
        const k = cat5Counts.get(key) ?? 0
        cat5Counts.set(key, k + 1)
        p.values.set(k, s.value)
      } else {
        p.values.set(s.position ?? 0, s.value)
      }
    }
  }
  return map
})

// ---- the coefficient blocks ----

interface BlockView {
  key: string
  label: string
  /** The dequantized coefficients, scan order. */
  coeffs: number[]
  /** The raw levels (pre-dequant), scan order — the hover truth. */
  levels: number[]
  /** Grid side (2 for chroma DC, 4 for 4×4 blocks, 8 for 8×8). */
  side: number
  /** True for AC-only blocks (I_16x16 luma / chroma AC): scan
   *  position 0 — the DC — belongs to the Hadamard detour, and the
   *  grid renders its placeholder cell first. */
  dcSlot: boolean
  /** The k-th NON-ZERO coefficient's scan position (decode order
   *  k → cell index) — the fill-in placement. */
  nonZeroScan: number[]
  title: string
}

/** The block view list: the MB's residual blocks in read order. */
const blocks = computed<BlockView[]>(() => {
  const mb = currentMb.value
  const modes = currentModes.value
  if (!mb || !modes) return []
  const out: BlockView[] = []
  for (const b of mb.blocks) {
    const coeff = b.result.coeff
    const levels = Array.from(coeff)
    const isDc = b.isDc === true
    let label: string
    let kind: '4x4' | 'acScan1' | 'dc16' | 'chromaDc' | '8x8'
    let side = 4
    if (b.plane === 0) {
      if (isDc) {
        label = 'Y DC (Hadamard)'
        kind = 'dc16'
      } else if (mb.isI16x16) {
        label = `Y ${b.block - 1} AC`
        kind = 'acScan1'
      } else if (mb.transform8x8) {
        label = `Y8 sub ${b.block}`
        kind = '4x4'
      } else {
        label = `Y ${b.block}`
        kind = '4x4'
      }
    } else {
      const pl = b.plane === 1 ? 'Cb' : 'Cr'
      if (isDc) {
        label = `${pl} DC (Hadamard)`
        kind = 'chromaDc'
        side = 2
      } else {
        label = `${pl} ${b.block - 1} AC`
        kind = 'acScan1'
      }
    }
    const qp = b.plane === 0 ? modes.qpY : modes.qpC
    const coeffs = avcDequantBlock(coeff, qp, kind)
    // The non-zero scan positions in decode order: the k-th non-zero
    //  coefficient fills cell `nonZeroScan[k]`.
    const nonZeroScan: number[] = []
    for (let i = 0; i < coeff.length; i++) if (coeff[i] !== 0) nonZeroScan.push(i)
    out.push({
      key: keyOf(b.plane, b.block, isDc),
      label,
      coeffs,
      levels,
      side,
      dcSlot: kind === 'acScan1',
      nonZeroScan,
      title:
        b.plane === 0
          ? `luma block — qp ${modes.qpY}`
          : `${b.plane === 1 ? 'Cb' : 'Cr'} block — the chroma-mapped qp ${modes.qpC}`,
    })
  }
  return out
})

/** A cell's decoded state: read → the value; pending → null. */
function cellState(b: BlockView, cell: number): { decoded: boolean; value: number | null } {
  const p = progress.value?.get(b.key)
  if (!p) return { decoded: false, value: null }
  // Complete: the whole scan (zeros included) is placed.
  if (timeline.current >= p.lastIndex) return { decoded: true, value: b.coeffs[cell] ?? 0 }
  const k = b.nonZeroScan.indexOf(cell)
  if (k >= 0 && p.values.has(k)) return { decoded: true, value: b.coeffs[cell] ?? 0 }
  return { decoded: false, value: null }
}

/** Cell classes: zero vs nonzero, with a magnitude ramp. */
function coeffClass(v: number): string {
  if (v === 0) return 'bg-slate-900 text-slate-600'
  const a = Math.min(1, Math.log2(1 + Math.abs(v)) / 9)
  if (a < 0.33) return 'bg-amber-950/70 text-amber-300'
  if (a < 0.66) return 'bg-amber-900/80 text-amber-100'
  return 'bg-amber-500/90 text-slate-950'
}

// ---- the block pipeline (crops from the exposed planes) ----

/** The followed block: the last VLC read at or before the cursor. */
const currentBlock = computed<{ plane: 0 | 1 | 2; block: number; isDc: boolean } | null>(() => {
  const range = stepRange.value
  if (!range) return null
  const steps = timeline.steps
  const cur = timeline.current
  let last: { plane: 0 | 1 | 2; block: number; isDc: boolean } | null = null
  for (let i = range.start; i < range.end && i < steps.length; i++) {
    const s = steps[i]!
    if (s.type !== 'avc:cavlc' && s.type !== 'avc:cabac') continue
    if (i > cur) break
    if (s.type === 'avc:cabac' && s.cat === 5) {
      const sub = (s.position ?? 0) & 3
      last = { plane: 0, block: LUMA_BLOCK_ORDER[s.block * 4 + sub]!, isDc: false }
    } else {
      last = { plane: s.plane, block: s.block, isDc: s.isDc === true }
    }
  }
  return last
})

/** The pipeline crop: [x0, y0, side] of the followed block in its
 *  plane, or null for the DC detours (Hadamard domain, no spatial
 *  block) and before any read passes. */
const crop = computed<{ x0: number; y0: number; side: number; plane: 0 | 1 | 2 } | null>(() => {
  const mb = currentMb.value
  const cb = currentBlock.value
  if (!mb || !cb || cb.isDc) return null
  if (cb.plane === 0) {
    if (mb.transform8x8) {
      // The 8×8 quadrant containing the followed sub-block.
      return {
        x0: mb.mbCol * 16 + (Math.floor(cb.block / 4) % 2) * 8,
        y0: mb.mbRow * 16 + Math.floor(cb.block / 8) * 8,
        side: 8,
        plane: 0,
      }
    }
    const raster = mb.isI16x16 ? cb.block - 1 : cb.block
    return {
      x0: mb.mbCol * 16 + (raster % 4) * 4,
      y0: mb.mbRow * 16 + Math.floor(raster / 4) * 4,
      side: 4,
      plane: 0,
    }
  }
  const b = cb.block - 1
  return {
    x0: mb.mbCol * 8 + (b % 2) * 4,
    y0: mb.mbRow * 8 + Math.floor(b / 2) * 4,
    side: 4,
    plane: cb.plane,
  }
})

/** Crop a window from a sample plane. */
function planeCrop(plane: Uint8Array, stride: number, c: { x0: number; y0: number; side: number }): number[] {
  const out: number[] = []
  for (let y = 0; y < c.side; y++) {
    for (let x = 0; x < c.side; x++) out.push(plane[(c.y0 + y) * stride + c.x0 + x]!)
  }
  return out
}

/** The pipeline's four stages, cropped from the exposed planes —
 *  exactly the decoder's values. */
const pipeline = computed<
  { prediction: number[]; residual: number[]; sum: number[]; filtered: number[]; changed: boolean[] } | null
>(() => {
  const m = model.value
  const c = crop.value
  if (!m || !c) return null
  const lumaStride = m.frame.mbW * 16
  const chromaStride = m.frame.mbW * 8
  const pick = (f: { y: Uint8Array; cb: Uint8Array; cr: Uint8Array }): Uint8Array =>
    c.plane === 0 ? f.y : c.plane === 1 ? f.cb : f.cr
  const res = c.plane === 0 ? m.residual.y : c.plane === 1 ? m.residual.cb : m.residual.cr
  const stride = c.plane === 0 ? lumaStride : chromaStride
  const prediction = planeCrop(pick(m.prediction), stride, c)
  const sum = planeCrop(pick(m.frame), stride, c)
  const filtered = planeCrop(pick(m.frameFiltered), stride, c)
  const residual: number[] = []
  for (let y = 0; y < c.side; y++) {
    for (let x = 0; x < c.side; x++) residual.push(res[(c.y0 + y) * stride + c.x0 + x]!)
  }
  return {
    prediction,
    residual,
    sum,
    filtered,
    changed: sum.map((v, i) => v !== filtered[i]),
  }
})

/** The followed block's name for the pipeline header. */
const blockName = computed<string | null>(() => {
  const mb = currentMb.value
  const cb = currentBlock.value
  if (!mb || !cb) return null
  if (cb.isDc) {
    return cb.plane === 0 ? 'the luma DC Hadamard detour (no spatial block)' : 'the chroma DC Hadamard detour (no spatial block)'
  }
  if (cb.plane === 0) {
    const raster = mb.isI16x16 ? cb.block - 1 : cb.block
    if (mb.isI16x16) return `Y ${raster} AC — the 16×16 ${INTRA_16x16_MODES[mb.predMode]} prediction's 4×4 corner`
    if (mb.transform8x8) return `Y8 sub ${raster} — the 8×8 ${INTRA_4x4_MODES[mb.subModes?.[cb.block] ?? 0] ?? '?'} prediction's 4×4 corner`
    return `Y ${raster} — the ${INTRA_4x4_MODES[mb.subModes?.[cb.block] ?? 0] ?? '?'} prediction`
  }
  const b = cb.block - 1
  return `${cb.plane === 1 ? 'Cb' : 'Cr'} ${b} AC — the ${INTRA_CHROMA_MODES[mb.chromaMode]} prediction's quadrant`
})

/** The block under construction is complete (its reads all passed). */
const followedDone = computed(() => {
  const cb = currentBlock.value
  if (!cb) return false
  const p = progress.value?.get(keyOf(cb.plane, cb.block, cb.isDc))
  return p !== undefined && timeline.current >= p.lastIndex
})

const nzCount = computed(() =>
  currentMb.value ? currentMb.value.blocks.reduce((n, b) => n + Array.from(b.result.coeff).filter((v) => v !== 0).length, 0) : 0,
)
</script>

<template>
  <div v-if="model" data-testid="avc-dct-panel" class="flex h-full flex-col gap-3 overflow-y-auto p-4">
    <template v-if="currentMb">
      <div class="flex flex-wrap items-baseline justify-between gap-2">
        <h3 class="text-sm font-bold text-slate-200">
          MB ({{ currentMb.mbRow }},{{ currentMb.mbCol }}):
          {{
            currentMb.pcm
              ? 'I_PCM — raw samples'
              : currentMb.isI16x16
                ? `I_16x16 ${INTRA_16x16_MODES[currentMb.predMode]}`
                : `I_NxN (${currentMb.transform8x8 ? '8×8' : '4×4'} blocks)`
          }}
          <template v-if="!currentMb.pcm"> · {{ INTRA_CHROMA_MODES[currentMb.chromaMode] }} chroma</template>
        </h3>
        <p class="font-mono text-[11px] text-slate-500">
          qp {{ currentModes?.qpY }} (chroma {{ currentModes?.qpC }}) ·
          {{ currentMb.blocks.length }} residual block{{ currentMb.blocks.length === 1 ? '' : 's' }} ·
          {{ nzCount }} non-zero coefficients
        </p>
      </div>

      <!-- The comprehension intro. -->
      <section class="rounded-lg border border-slate-800 bg-slate-900/40 p-3">
        <h3 class="mb-1 text-sm font-bold text-slate-200">What you are looking at</h3>
        <p class="text-xs leading-relaxed text-slate-400">
          H.264 codes each macroblock as a <span class="text-slate-200">prediction</span> (copied or
          averaged from the already-decoded neighbors — the modes in the Macroblocks tab) plus a
          <span class="text-slate-200">residual</span>: the integer DCT of the difference, quantized
          (level × a position-dependent scale, per the macroblock's QP) and CAVLC-coded. I_16x16
          macroblocks detour their sixteen luma averages through a
          <span class="text-slate-200">Hadamard transform</span> (cheap for smooth areas), as does
          each chroma plane's 2×2 of block averages. Reconstruction is prediction + the inverse
          transform of the dequantized residuals, clamped — then the in-loop
          <span class="text-slate-200">deblocking filter</span> smooths the block edges (part of the
          bitstream: skipping it changes the pixels). Follow the timeline: the coefficient grids
          below fill in VLC read by read — in scan order, the decode order — and the block pipeline
          at the bottom shows the followed block's prediction, its residual, their sum, and the
          deblocked result.
        </p>
      </section>

      <!-- Quantization: the macroblock's QPs and dequant factors. -->
      <section v-if="quant">
        <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
          quantization (this macroblock's running QPs)
        </p>
        <div
          class="inline-block rounded-lg border border-slate-800 bg-slate-900/40 p-2 font-mono text-[11px] text-slate-400"
          data-testid="avc-quant"
          :title="`H.264 has no quantization TABLE — the dequant is arithmetic: level × levelScale[qp%6][position] << ⌊qp/6⌋, then >> 4. Every macroblock carries its own running QP (mb_qp_delta is cumulative within the slice), so the factors differ per macroblock. The AC scales are position-dependent; the values shown are the DC position and the (0,1) AC position.`"
        >
          <p class="text-slate-300">
            qpY {{ quant.qpY }} = 6·{{ Math.floor(quant.qpY / 6) }} + {{ quant.qpY % 6 }}
            <span class="text-slate-500">· qpC {{ quant.qpC }} (chroma-mapped)</span>
          </p>
          <p class="mt-1 grid grid-cols-2 gap-x-6 gap-y-0.5">
            <span>luma DC {{ quant.lumaDc }}</span>
            <span>luma AC {{ quant.lumaAc }}</span>
            <span>chroma DC {{ quant.chromaDc }}</span>
            <span>chroma AC {{ quant.chromaAc }}</span>
            <span v-if="currentMb?.transform8x8">8×8 DC {{ quant.luma8x8Dc }}</span>
          </p>
        </div>
      </section>

      <!-- The coefficient blocks, scan order, filling in. -->
      <section v-if="blocks.length > 0">
        <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
          dequantized coefficients (scan order — the decode order)
        </p>
        <div class="flex flex-wrap items-start gap-2" data-testid="avc-coeff-blocks">
          <div v-for="b in blocks" :key="b.key" class="flex flex-col gap-1">
            <div
              class="gap-[1px] font-mono text-[8px]"
              :style="{
                display: 'grid',
                gridTemplateColumns: `repeat(${b.side}, 24px)`,
                gridTemplateRows: `repeat(${b.side}, 18px)`,
              }"
            >
              <div
                v-if="b.dcSlot"
                class="flex items-center justify-center rounded-[1px] bg-slate-950 text-[7px] text-slate-600"
                title="scan position 0 — this block's DC lives in the Hadamard detour block"
              >
                DC
              </div>
              <div
                v-for="(cv, i) in b.coeffs"
                :key="i"
                class="flex items-center justify-center rounded-[1px]"
                :class="
                  cellState(b, i).decoded
                    ? coeffClass(cv)
                    : 'border border-dashed border-slate-800 bg-slate-950 text-transparent'
                "
                :title="`${b.label}, scan ${b.dcSlot ? i + 1 : i}: level ${b.levels[i] ?? 0} → dequantized ${cv}${cellState(b, i).decoded ? '' : ' (not read yet)'}`"
              >
                {{ cellState(b, i).decoded ? (cv === 0 ? '·' : cv) : '' }}
              </div>
            </div>
            <p class="text-center text-[9px] text-slate-500" :title="b.title">{{ b.label }}</p>
          </div>
        </div>
      </section>
      <p v-else class="rounded-lg border border-slate-800 bg-slate-950 p-3 text-xs text-slate-500">
        No residual blocks — the coded pattern says this macroblock's prediction IS the output.
      </p>

      <!-- The block pipeline: prediction → +residual → = → deblocked. -->
      <section
        v-if="currentBlock && pipeline && !currentBlock.isDc"
        class="shrink-0 rounded-lg border border-slate-800 bg-slate-900/40 p-3"
        data-testid="avc-pipeline"
      >
        <p class="mb-1 text-[10px] uppercase tracking-wider text-slate-500">
          the block under construction — {{ blockName }}
        </p>
        <div class="flex flex-wrap items-start gap-4">
          <div class="flex flex-col gap-1">
            <div
              class="gap-[1px] font-mono text-[9px]"
              :style="{
                display: 'grid',
                gridTemplateColumns: `repeat(${crop?.side ?? 4}, 30px)`,
                gridTemplateRows: `repeat(${crop?.side ?? 4}, 22px)`,
              }"
              data-testid="avc-pipeline-prediction"
            >
              <div
                v-for="(v, i) in pipeline.prediction"
                :key="i"
                class="flex items-center justify-center rounded-[1px] bg-slate-800/70 text-slate-200"
                :title="`predicted sample ${i}: ${v}`"
              >
                {{ v }}
              </div>
            </div>
            <p class="text-center text-[10px] text-slate-500">prediction (from the neighbors)</p>
          </div>
          <div class="flex flex-col gap-1">
            <div
              class="gap-[1px] font-mono text-[9px]"
              :style="{
                display: 'grid',
                gridTemplateColumns: `repeat(${crop?.side ?? 4}, 30px)`,
                gridTemplateRows: `repeat(${crop?.side ?? 4}, 22px)`,
              }"
              data-testid="avc-pipeline-residual"
            >
              <div
                v-for="(v, i) in pipeline.residual"
                :key="i"
                class="flex items-center justify-center rounded-[1px]"
                :class="v === 0 ? 'bg-slate-900 text-slate-600' : v > 0 ? 'bg-amber-900/80 text-amber-100' : 'bg-sky-900/80 text-sky-100'"
                :title="`the inverse transform's contribution ${i}: ${v > 0 ? '+' : ''}${v}`"
              >
                {{ v > 0 ? `+${v}` : v }}
              </div>
            </div>
            <p class="text-center text-[10px] text-slate-500">+ the inverse transform of the residuals</p>
          </div>
          <div class="flex flex-col gap-1">
            <div
              class="gap-[1px] font-mono text-[9px]"
              :style="{
                display: 'grid',
                gridTemplateColumns: `repeat(${crop?.side ?? 4}, 30px)`,
                gridTemplateRows: `repeat(${crop?.side ?? 4}, 22px)`,
              }"
              data-testid="avc-pipeline-sum"
            >
              <div
                v-for="(v, i) in pipeline.sum"
                :key="i"
                class="flex items-center justify-center rounded-[1px] bg-slate-800/70 text-slate-100"
                :title="`reconstruction ${i}: ${v}`"
              >
                {{ v }}
              </div>
            </div>
            <p class="text-center text-[10px] text-slate-500">
              = reconstruction{{ followedDone ? ' (the reads have all passed)' : '' }}
            </p>
          </div>
          <div class="flex flex-col gap-1">
            <div
              class="gap-[1px] font-mono text-[9px]"
              :style="{
                display: 'grid',
                gridTemplateColumns: `repeat(${crop?.side ?? 4}, 30px)`,
                gridTemplateRows: `repeat(${crop?.side ?? 4}, 22px)`,
              }"
              data-testid="avc-pipeline-filtered"
            >
              <div
                v-for="(v, i) in pipeline.filtered"
                :key="i"
                class="flex items-center justify-center rounded-[1px]"
                :class="pipeline.changed[i] ? 'bg-emerald-700 text-white' : 'bg-slate-800/70 text-slate-100'"
                :title="`after the deblocking filter ${i}: ${v}${pipeline.changed[i] ? ` — the filter changed it (was ${pipeline.sum[i]})` : ''}`"
              >
                {{ v }}
              </div>
            </div>
            <p class="text-center text-[10px] text-slate-500">
              after the deblocking filter (green = the filter changed it)
            </p>
          </div>
        </div>
      </section>
      <p
        v-else-if="currentBlock?.isDc"
        class="rounded-lg border border-slate-800 bg-slate-950 p-3 text-xs text-slate-500"
      >
        The followed read belongs to the <span class="text-slate-300">DC Hadamard detour</span> —
        the block averages' transform domain, no spatial block. Its sixteen (luma) or four (chroma)
        values land in the coefficient grid above; the spatial pipeline resumes at the AC reads.
      </p>

      <!-- The macroblock layout mini-map: which block is which. -->
      <section v-if="currentMb && !currentMb.pcm" class="shrink-0 rounded-lg border border-slate-800 bg-slate-900/40 p-3">
        <p class="mb-2 text-[10px] uppercase tracking-wider text-slate-500">
          the macroblock's layout (the followed block highlighted)
        </p>
        <div class="flex items-center gap-4">
          <div>
            <div class="grid grid-cols-4 gap-px" data-testid="avc-minimap">
              <div
                v-for="n in 16"
                :key="n"
                class="flex h-5 w-6 items-center justify-center rounded-[1px] font-mono text-[8px]"
                :class="
                  currentBlock && currentBlock.plane === 0 && !currentBlock.isDc &&
                  (currentMb.isI16x16 ? currentBlock.block === n : currentBlock.block === n - 1)
                    ? 'bg-sky-600 text-white'
                    : 'bg-slate-800 text-slate-500'
                "
                :title="`luma 4×4 block ${n - 1}${currentMb.transform8x8 ? ` — sub-block of 8×8 block ${Math.floor((n - 1) / 4)}` : ''}`"
              >
                {{ n - 1 }}
              </div>
            </div>
            <p class="mt-1 text-center text-[9px] text-slate-500">Y (luma)</p>
          </div>
          <div v-for="pl of [1, 2] as const" :key="pl">
            <div class="grid grid-cols-2 gap-px">
              <div
                v-for="k in 4"
                :key="k"
                class="flex h-5 w-6 items-center justify-center rounded-[1px] font-mono text-[8px]"
                :class="
                  currentBlock && currentBlock.plane === pl && !currentBlock.isDc && currentBlock.block === k
                    ? 'bg-sky-600 text-white'
                    : 'bg-slate-800 text-slate-500'
                "
                :title="`${pl === 1 ? 'Cb' : 'Cr'} (chroma) AC block ${k - 1}`"
              >
                {{ k - 1 }}
              </div>
            </div>
            <p class="mt-1 text-center text-[9px] text-slate-500">{{ pl === 1 ? 'Cb' : 'Cr' }} (chroma)</p>
          </div>
        </div>
      </section>
    </template>
    <p v-else class="rounded-lg border border-slate-800 bg-slate-950 p-4 text-xs text-slate-500">
      No macroblock at the cursor — step into the macroblock walk (or click a macroblock in the
      Macroblocks tab).
    </p>
  </div>
</template>
