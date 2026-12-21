/**
 * The CABAC views' shared library: the context families (the spec's
 * I-slice context map — which ctxIdx belongs to which syntax
 * element), the context-init replay (the Contexts tab's drifting
 * grid, the LzmaModelPanel pattern: replay every bin's transition up
 * to the cursor), and the probability readouts the EC strip shows.
 *
 * The family ranges derive from the generated offset tables
 * (cabac-tables.ts — ffmpeg's ctx layout), pinned by the unit test
 * against the walk's ACTUALLY-USED contexts.
 */
import type { DecodeStep, AvcCodeBin } from '../steps'
import { TRANS_IDX_LPS, TRANS_IDX_MPS, RANGE_TAB_LPS, CONTEXT_INIT_I, CONTEXT_INIT_PB } from './cabac-tables'
import type { CabacContext } from './cabac'

const clip3 = (lo: number, hi: number, v: number): number => (v < lo ? lo : v > hi ? hi : v)

/** Initialize the context set per §9.3.1 (preCtxState =
 * Clip3(1, 126, ((m × Clip3(0, 51, SliceQPY)) >> 4) + n)) — the ONE
 * source the walk and the views share. `initIdc` = null selects the
 * I-slice table (spec Table 9-12); a number selects the P/SP/B
 * table of that cabac_init_idc (Table 9-13 — P, SP and B share it). */
export function initCabacContexts(qpY: number, initIdc: number | null = null): CabacContext[] {
  let table = initIdc === null ? CONTEXT_INIT_I : CONTEXT_INIT_PB[initIdc] ?? CONTEXT_INIT_I
  if (initIdc !== null && process.env.DBGO1) table = table.slice(1)
  const out: CabacContext[] = []
  for (const [m, n] of table) {
    const pre = clip3(1, 126, ((m * clip3(0, 51, qpY)) >> 4) + n)
    out.push(pre <= 63 ? { state: 63 - pre, valMps: 0 } : { state: pre - 64, valMps: 1 })
  }
  return out
}

/** One syntax-element family of CABAC contexts — the spec's I-slice
 * context map (which ctxIdx range decodes what). */
export interface CabacContextFamily {
  key: string
  label: string
  /** The ctxIdx range (inclusive). */
  from: number
  to: number
  /** How the context increment is derived (the honest "why this
   *  context" — the codes tab shows it per read). */
  inc: string
}

/** The I-slice context families, in ctxIdx order. */
export const CABAC_FAMILIES: readonly CabacContextFamily[] = [
  { key: 'mb_type', label: 'mb_type', from: 3, to: 10, inc: 'the left/top macroblocks being I_16x16 (the 3-prefix), then the cbp/pred-mode suffix bins' },
  { key: 'qp', label: 'mb_qp_delta', from: 60, to: 63, inc: 'the PREVIOUS macroblock changed the quantizer (lastQscaleDiff ≠ 0)' },
  { key: 'chroma', label: 'intra_chroma_pred_mode', from: 64, to: 67, inc: 'the left/top neighbors using a non-DC chroma mode' },
  { key: 'modes', label: 'intra pred modes', from: 68, to: 69, inc: 'fixed: 68 = the "use the predicted mode" flag, 69 = the 3 rem bits' },
  { key: 'cbp', label: 'coded_block_pattern', from: 73, to: 84, inc: 'the neighbors\' already-read CBP bits (each bin sees its own quadrant\'s pattern so far)' },
  { key: 'cbf', label: 'coded_block_flag', from: 85, to: 104, inc: 'the left/top BLOCKS carrying coefficients (nnz > 0); the 8×8 blocks read none' },
  { key: 'sig', label: 'significant_coeff_flag', from: 105, to: 165, inc: 'the scan position (low positions get their own contexts — they are coded more often)' },
  { key: 'last', label: 'last_significant_coeff_flag', from: 166, to: 226, inc: 'the scan position' },
  { key: 'abs', label: 'coeff_abs_level', from: 227, to: 275, inc: 'the level NODE state (0-4): small levels are common, so the node tracks how big the recent ones were' },
  { key: 't8x8', label: 'transform_8x8_flag', from: 399, to: 401, inc: 'the left/top macroblocks using 8×8 transforms' },
  { key: 'sig8', label: 'significant_coeff_flag (8×8)', from: 402, to: 416, inc: 'the scan position (15 contexts over the 64 positions)' },
  { key: 'last8', label: 'last_significant_coeff_flag (8×8)', from: 417, to: 425, inc: 'the scan position' },
  { key: 'abs8', label: 'coeff_abs_level (8×8)', from: 426, to: 435, inc: 'the level NODE state (0-4)' },
]

/** The family a ctxIdx belongs to (null: outside the I-slice set —
 * should not happen for I-slice walks). */
export function familyOfCtx(ctxIdx: number): CabacContextFamily | null {
  for (const f of CABAC_FAMILIES) {
    if (ctxIdx >= f.from && ctxIdx <= f.to) return f
  }
  return null
}

/** The flattened bins of a decode, typed-array backed — the replay's
 *  and the grid's ONE-TIME walk of the steps (WeakMap-cached on the
 *  steps array; a real video's first frame carries half a million
 *  bins, and iterating them through Vue's reactive proxies per
 *  cursor move was the 0.5 s/step freeze). */
export interface CabacTimeline {
  /** The bin count. */
  length: number
  /** Per bin: the context index (−1 = bypass/terminate). */
  ctxIdx: Int32Array
  /** Per bin: its value and the context's valMps. */
  bin: Uint8Array
  valMps: Uint8Array
  /** Per bin: the context's state before it (bypass: −1). */
  stateBefore: Int16Array
  /** Per step: the flat index of its first bin (`length + 1`
   *  entries — step s's bins are [stepBins[s], stepBins[s+1])). */
  stepBins: Uint32Array
  /** The step each bin rode on. */
  stepIndex: Uint32Array
  /** The contexts this decode uses, ascending. */
  used: number[]
}

const timelines = new WeakMap<readonly DecodeStep[], CabacTimeline>()

/** The flattened timeline of a decode (cached — the flatten walks
 *  the steps once; pass the RAW steps array when inside Vue). */
export function cabacTimeline(steps: readonly DecodeStep[]): CabacTimeline {
  const cached = timelines.get(steps)
  if (cached) return cached
  // Count first, then fill — the arrays are exact-size.
  let length = 0
  for (const step of steps) {
    if (step.type === 'avc:cabac') length += step.bins.length
    else if (step.type === 'avc:mb') {
      for (const c of step.codes) length += c.bins?.length ?? 0
    }
  }
  const tl: CabacTimeline = {
    length,
    ctxIdx: new Int32Array(length),
    bin: new Uint8Array(length),
    valMps: new Uint8Array(length),
    stateBefore: new Int16Array(length),
    stepBins: new Uint32Array(steps.length + 1),
    stepIndex: new Uint32Array(length),
    used: [],
  }
  const usedSet = new Set<number>()
  let j = 0
  for (let s = 0; s < steps.length; s++) {
    tl.stepBins[s] = j
    const step = steps[s]!
    const emit = (b: AvcCodeBin): void => {
      tl.ctxIdx[j] = b.ctxIdx ?? -1
      tl.bin[j] = b.bin
      tl.valMps[j] = b.valMps
      tl.stateBefore[j] = b.stateBefore
      tl.stepIndex[j] = s
      if (b.ctxIdx !== null) usedSet.add(b.ctxIdx)
      j++
    }
    if (step.type === 'avc:cabac') {
      for (const b of step.bins) emit(b)
    } else if (step.type === 'avc:mb') {
      for (const c of step.codes) {
        for (const b of c.bins ?? []) emit(b)
      }
    }
  }
  tl.stepBins[steps.length] = j
  tl.used = [...usedSet].sort((a, b) => a - b)
  timelines.set(steps, tl)
  return tl
}

/** Every context this decode used (the Contexts tab shows exactly
 *  these — no dead contexts from unused syntax elements). Cached in
 *  the flattened timeline. */
export function usedContexts(steps: readonly DecodeStep[]): Set<number> {
  return new Set(cabacTimeline(steps).used)
}

/** The contexts' states AS OF the timeline cursor: replay every bin's
 *  transition from the slice-QP init (the LZMA model panel's exact
 *  pattern — bins carry their stateBefore, so the replay is exact and
 *  self-checking). The tight typed-array loop (no generator, no
 *  proxies) keeps a real frame's half-million-bin replay in single
 *  milliseconds. */
export function buildCabacStates(
  steps: readonly DecodeStep[],
  upto: number,
  sliceQp: number,
  initIdc: number | null = null,
): CabacContext[] {
  const tl = cabacTimeline(steps)
  const states = initCabacContexts(sliceQp, initIdc)
  // The replay boundary: the end of step `upto`'s bins.
  const end = tl.stepBins[Math.min(upto + 1, tl.stepBins.length - 1)]!
  for (let i = 0; i < end; i++) {
    const c = tl.ctxIdx[i]!
    if (c < 0) continue // bypass: no context to adapt
    const ctx = states[c]!
    const before = tl.stateBefore[i]!
    // The bins record their stateBefore — a mismatch means the
    // replay diverged from the walk (a bug, not a rendering issue).
    if (before !== -1 && before !== ctx.state) {
      throw new Error(
        `CABAC state replay diverged at context ${c}: expected ${before}, replay has ${ctx.state}`,
      )
    }
    // The transition: the MPS path (bin === valMps) or the LPS.
    ctx.state =
      tl.bin[i] === tl.valMps[i]
        ? TRANS_IDX_MPS[ctx.state]!
        : TRANS_IDX_LPS[ctx.state]!
  }
  return states
}

/** The context's estimated LPS probability — the honest readout of
 *  what a state MEANS, derived from Table 9-44 (rLps at the widest
 *  range quantization over that range: state 0 → 240/480 = 50%,
 *  state 63 → 2/480 ≈ 0.4%). */
export function lpsProbability(state: number): number {
  return RANGE_TAB_LPS[Math.min(63, Math.max(0, state))]![3]! / 480
}

/** The readouts of one bin for the EC strip: the interval arithmetic
 *  the LZMA EC view shows, in CABAC's terms. The pre-bin interval
 *  [0, range) splits at range − rLps: the LOWER part is the MPS
 *  sub-interval (bin = valMps), the UPPER the LPS — the offset's
 *  position picks one. Bypass bins: the interval simply halves. */
export function binInterval(b: AvcCodeBin): {
  /** The MPS/LPS split point, in percent of the pre-bin range. */
  boundPct: number
  /** The offset's position in the pre-bin range (%). */
  offsetPct: number
  /** The chosen sub-interval (percent of the pre-bin range). */
  chosenFrom: number
  chosenTo: number
  /** The chosen interval's share of the range (the shrink before
   *  renormalization). */
  share: number
} {
  const range = b.rangeBefore
  const offsetPct = (b.offsetBefore / range) * 100
  if (b.rLps === 0) {
    // Bypass (or a terminate with no split): the interval halves.
    return { boundPct: 50, offsetPct, chosenFrom: b.bin === 1 ? 50 : 0, chosenTo: b.bin === 1 ? 100 : 50, share: 0.5 }
  }
  const bound = range - b.rLps
  const boundPct = (bound / range) * 100
  const choseMps = b.bin === b.valMps
  return {
    boundPct,
    offsetPct,
    chosenFrom: choseMps ? 0 : boundPct,
    chosenTo: choseMps ? boundPct : 100,
    share: choseMps ? bound / range : b.rLps / range,
  }
}
