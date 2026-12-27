/** VP9 coefficient token decode (the detokenizer), one transform unit
 *  at a time. Hot path: the bool decisions are NOT retained (a real
 *  frame has millions); each emitted `vp9:token` step carries the
 *  honest byte span its renorm anchors covered, and the EC tab can
 *  re-derive the bools from a row snapshot (the VP8 pattern).
 *
 * The arithmetic follows libvpx's decode_coefs: EOB/zero/one nodes
 * first, then the Pareto-model tail for magnitudes ≥2, category
 * literals, a sign bit, dequantization, and the neighbor-context
 * update for the next coefficient.
 */
import type { DecodeStep, Vp9BoolRecord, Vp9TokenStep } from '../steps'
import type { Vp9BoolDecoder } from './bool-decoder'
import {
  VP9_CAT1_PROB,
  VP9_CAT2_PROB,
  VP9_CAT3_PROB,
  VP9_CAT4_PROB,
  VP9_CAT5_PROB,
  VP9_CAT6_PROB,
  VP9_COEFBAND_TRANS_4X4,
  VP9_COEFBAND_TRANS_8X8PLUS,
  VP9_PARETO8_FULL,
  VP9_SCAN_ORDERS,
} from './tables'
import { intraModeToTxType } from './constants'
import type { Vp9CoefProbs } from './state'
import type { Vp9FrameCounts } from './counts'

const CAT_MIN = [0, 0, 0, 0, 0, 5, 7, 11, 19, 35, 67]

export interface Vp9TuResidual {
  blockIndex: number
  plane: number
  /** TU index in this block's raster decode order (planes included). */
  tuIndex: number
  /** The TU's top-left in 4×4 units within the plane's block. */
  x: number
  y: number
  txSize: number
  txType: number
  /** Dequantized coefficients in raster order (tx width × height). */
  coeffs: Int32Array
  /** Number of coded coefficients (EOB). */
  eob: number
}

export interface Vp9TokenContext {
  dec: Vp9BoolDecoder
  /** Coefficient probabilities indexed by transform size. */
  coefProbs: Vp9CoefProbs[]
  aboveContext: Uint8Array[]
  leftContext: Uint8Array[]
  miRow: number
  miCol: number
  /** Frame dimensions in MI cells (8×8). libvpx clips the token walk
   *  to these, and a partially visible TU only writes the visible
   *  part of the entropy context (get_ctx_shift). */
  miRows: number
  miCols: number
  bsize: number
  segmentId: number
  isInter: boolean
  lossless: boolean
  txSize: number
  mode: number
  uvMode: number
  bmiModes: number[]
  /** Per-plane dequant [dc, ac] for THIS block's segment. */
  dequant: [[number, number], [number, number], [number, number]]
  blockIndex: number
  steps: DecodeStep[]
  /** Optional adaptation counts (absent for UI/silent decodes that
   *  only need the steps). */
  counts?: Vp9FrameCounts
  /** EC replay: receives every token event's bool decisions for the
   *  target block (the caller sets quiet=false for that block). */
  onToken?: (bools: Vp9BoolRecord[]) => void
}

function anyNonzero(values: Uint8Array, start: number, count: number): boolean {
  for (let i = 0; i < count; i++) if (values[start + i]) return true
  return false
}

function setContexts(
  values: Uint8Array,
  start: number,
  count: number,
  nonzero: boolean,
): void {
  values.fill(nonzero ? 1 : 0, start, start + count)
}

function tokenStep(
  ctx: Vp9TokenContext,
  plane: number,
  tuIndex: number,
  txSize: number,
  txType: number,
  kind: Vp9TokenStep['kind'],
  position: number,
  value: number,
  dequant?: number,
): void {
  ctx.steps.push({
    type: 'vp9:token',
    category: 'vp9',
    ...ctx.dec.eventEnd(),
    miRow: ctx.miRow,
    miCol: ctx.miCol,
    plane,
    tuIndex,
    txSize,
    txType,
    kind,
    position,
    value,
    dequant,
    blockIndex: ctx.blockIndex,
  })
  if (ctx.onToken) ctx.onToken(ctx.dec.takeBools())
}

/** Decode one transform unit's coefficients. Returns the EOB count. */
function decodeCoefs(
  ctx: Vp9TokenContext,
  plane: number,
  tuIndex: number,
  x: number,
  y: number,
  txSize: number,
  txType: number,
  txCoefProbs: Vp9CoefProbs,
  maxBlocksWide: number,
  maxBlocksHigh: number,
): { coeffs: Int32Array; eob: number } {
  const dec = ctx.dec
  const maxEob = 16 << (txSize << 1)
  const coeffs = new Int32Array(maxEob)
  const tokenCache = new Uint8Array(maxEob)
  const scanOrder = VP9_SCAN_ORDERS[txSize][txType]
  const scan = scanOrder.scan
  const neighbors = scanOrder.neighbors
  const bandTranslate = txSize === 0 ? VP9_COEFBAND_TRANS_4X4 : VP9_COEFBAND_TRANS_8X8PLUS
  const planeType = plane > 0 ? 1 : 0
  const ref = ctx.isInter ? 1 : 0
  const coefProbs = txCoefProbs[planeType]![ref]!
  const dequant = ctx.dequant[plane]!
  const dqShift = txSize === 3 ? 1 : 0
  const aboveBase = (ctx.miCol * 2) >> (plane > 0 ? 1 : 0)
  const leftBase = ((ctx.miRow * 2) & 15) >> (plane > 0 ? 1 : 0)
  const width = 1 << txSize
  let c = 0
  let ctxIndex =
    (anyNonzero(ctx.aboveContext[plane]!, aboveBase + x, width) ? 1 : 0) +
    (anyNonzero(ctx.leftContext[plane]!, leftBase + y, width) ? 1 : 0)
  let band = bandTranslate[c]!
  let dqv = dequant[0]
  const probabilities = (): readonly number[] => coefProbs[band]![ctxIndex]!
  const contextUpdate = (): void => {
    const nb0 = neighbors[2 * c]!
    const nb1 = neighbors[2 * c + 1]!
    ctxIndex = (1 + tokenCache[nb0]! + tokenCache[nb1]!) >> 1
  }

  while (c < maxEob) {
    let prob = probabilities()
    if (ctx.counts) ctx.counts.eobBranch[txSize]![planeType]![ref]![band]![ctxIndex]!++
    // End of block.
    dec.beginEvent()
    if (!dec.decision(prob[0]!, 'coef eob')) {
      if (ctx.counts) ctx.counts.coef[txSize]![planeType]![ref]![band]![ctxIndex]![3]++
      tokenStep(ctx, plane, tuIndex, txSize, txType, 'eob', c, 0)
      break
    }
    // Zero coefficients: aggregate the run into one step.
    let zeroRun = 0
    const zeroStart = c
    while (!dec.decision(prob[1]!, 'coef zero')) {
      if (ctx.counts) ctx.counts.coef[txSize]![planeType]![ref]![band]![ctxIndex]![0]++
      // A zero before the first nonzero coefficient still switches
      // the dequant factor to AC (libvpx sets dqv = dq[1] here).
      dqv = dequant[1]
      tokenCache[scan[c]!] = 0
      zeroRun++
      c++
      if (c >= maxEob) break
      contextUpdate()
      band = bandTranslate[c]!
      prob = probabilities()
    }
    if (zeroRun > 0) {
      tokenStep(ctx, plane, tuIndex, txSize, txType, 'zero', zeroStart, zeroRun)
      dec.beginEvent()
    }
    if (c >= maxEob) break

    const probAfterZeros = probabilities()
    let value = 0
    let rawToken = 0
    let cacheToken = 0
    if (dec.decision(probAfterZeros[2]!, 'coef one')) {
      // libvpx counts every magnitude >= 2 in the TWO_TOKEN slot;
      // the tail/category branches are not separate count slots.
      if (ctx.counts) ctx.counts.coef[txSize]![planeType]![ref]![band]![ctxIndex]![2]++
      const p = VP9_PARETO8_FULL[probAfterZeros[2]! - 1]!
      cacheToken = 2
      if (dec.decision(p[0]!, 'coef tail')) {
        if (dec.decision(p[3]!, 'coef high')) {
          cacheToken = 5
          if (dec.decision(p[5]!, 'coef cat 5/6')) {
            if (dec.decision(p[7]!, 'coef cat 6')) {
              value = CAT_MIN[10]! + readCategory(dec, VP9_CAT6_PROB, 14)
            } else {
              value = CAT_MIN[9]! + readCategory(dec, VP9_CAT5_PROB, 5)
            }
          } else if (dec.decision(p[6]!, 'coef cat 4')) {
            value = CAT_MIN[8]! + readCategory(dec, VP9_CAT4_PROB, 4)
          } else {
            value = CAT_MIN[7]! + readCategory(dec, VP9_CAT3_PROB, 3)
          }
        } else {
          cacheToken = 4
          if (dec.decision(p[4]!, 'coef cat 2')) {
            value = CAT_MIN[6]! + readCategory(dec, VP9_CAT2_PROB, 2)
          } else {
            value = CAT_MIN[5]! + readCategory(dec, VP9_CAT1_PROB, 1)
          }
        }
        rawToken = value
        value = (value * dqv) >> dqShift
      } else {
        if (dec.decision(p[1]!, 'coef three')) {
          cacheToken = 3
          rawToken = 3 + dec.decision(p[2]!, 'coef three extra')
          value = (rawToken * dqv) >> dqShift
        } else {
          cacheToken = 2
          rawToken = 2
          value = (2 * dqv) >> dqShift
        }
      }
    } else {
      cacheToken = 1
      if (ctx.counts) ctx.counts.coef[txSize]![planeType]![ref]![band]![ctxIndex]![1]++
      rawToken = 1
      value = dqv >> dqShift
    }
    tokenCache[scan[c]!] = cacheToken
    const negative = dec.literal('coef sign') === 1
    const coefficient = negative ? -value : value
    const rawCoefficient = negative ? -rawToken : rawToken
    coeffs[scan[c]!] = coefficient
    tokenStep(
      ctx,
      plane,
      tuIndex,
      txSize,
      txType,
      'coeff',
      c,
      rawCoefficient,
      dqv,
    )
    c++
    contextUpdate()
    band = bandTranslate[c] ?? band
    dqv = dequant[1]
  }

  const nonzero = c > 0
  // libvpx's get_ctx_shift: a TU clipped by the frame edge only
  // writes the context entries that correspond to visible 4×4 cells.
  // Reading still spans the full transform width (the bool-decoder
  // context lookup uses a whole-width load and treats any nonzero as
  // occupied), which is why only the writes are clipped here.
  const visibleW = Math.max(0, Math.min(width, maxBlocksWide - x))
  const visibleH = Math.max(0, Math.min(width, maxBlocksHigh - y))
  setContexts(ctx.aboveContext[plane]!, aboveBase + x, visibleW, nonzero)
  setContexts(ctx.leftContext[plane]!, leftBase + y, visibleH, nonzero)
  return { coeffs, eob: c }
}

function readCategory(
  dec: Vp9BoolDecoder,
  probs: readonly number[],
  bits: number,
): number {
  let v = 0
  for (let i = 0; i < bits; i++) v = (v << 1) | dec.decision(probs[i]!, 'coef category bits')
  return v
}

/** Decode all transform units of one block in the VP9 plane/raster
 *  order. Returns the dequantized residual per TU (for reconstruct). */
export function decodeVp9BlockTokens(ctx: Vp9TokenContext): Vp9TuResidual[] {
  const out: Vp9TuResidual[] = []
  const bw = blockSize8x8(ctx.bsize).w
  const bh = blockSize8x8(ctx.bsize).h
  let tuIndex = 0
  for (let plane = 0; plane < 3; plane++) {
    const ssX = plane > 0 ? 1 : 0
    const ssY = plane > 0 ? 1 : 0
    const n4w = (bw << 1) >> ssX
    const n4h = (bh << 1) >> ssY
    // libvpx's max_blocks_wide/high (predict_recon_intra/inter): the
    // token walk stops at the frame's MI-aligned edge. `miRows` /
    // `miCols` are MI-rounded, so this is the coded edge, not the
    // visible crop; it only drops TUs wholly beyond the coded frame.
    const maxBlocksWide = Math.min(n4w, ((ctx.miCols - ctx.miCol) * 2) >> ssX)
    const maxBlocksHigh = Math.min(n4h, ((ctx.miRows - ctx.miRow) * 2) >> ssY)
    const txSize = plane > 0 ? uvTxSize(ctx.bsize, ctx.txSize, ssX, ssY) : ctx.txSize
    const step = 1 << txSize
    for (let row = 0; row < maxBlocksHigh; row += step) {
      for (let col = 0; col < maxBlocksWide; col += step) {
        const mode = plane === 0
          ? (ctx.bsize < 3 ? ctx.bmiModes[(row << 1) + col] ?? ctx.mode : ctx.mode)
          : ctx.uvMode
        const txType = plane > 0 || ctx.lossless
          ? 0
          : ctx.isInter
            ? 0
            : intraModeToTxType(mode)
        const { coeffs, eob } = decodeCoefs(
          ctx,
          plane,
          tuIndex,
          col,
          row,
          txSize,
          txType,
          ctx.coefProbs[txSize]!,
          maxBlocksWide,
          maxBlocksHigh,
        )
        out.push({
          blockIndex: ctx.blockIndex,
          plane,
          tuIndex,
          x: col,
          y: row,
          txSize,
          txType,
          coeffs,
          eob,
        })
        tuIndex++
      }
    }
  }
  return out
}

function blockSize8x8(bsize: number): { w: number; h: number } {
  // The bwl/bhl passed to decode_block for the partition leaf: for
  // sub-8×8 leaves the block covers one MI cell (8×8); larger blocks
  // cover their actual 8×8 footprint.
  const dims: [number, number][] = [
    [1, 1], [1, 1], [1, 1], [1, 1], [1, 2], [2, 1], [2, 2],
    [2, 4], [4, 2], [4, 4], [4, 8], [8, 4], [8, 8],
  ]
  const [w, h] = dims[bsize] ?? [1, 1]
  return { w, h }
}

function uvTxSize(bsize: number, txSize: number, ssX: number, ssY: number): number {
  // VP9's uv_txsize_lookup; generated table is [bsize][tx][ssx][ssy].
  return VP9_UV_TXSIZE_LOOKUP[bsize]?.[txSize]?.[ssX]?.[ssY] ?? 0
}

// The generated UV lookup.
import { VP9_UV_TXSIZE_LOOKUP } from './tables'
