/**
 * VP8 inter frames (RFC 6386 §9/§11/§12): the frame header's inter
 * sections, the macroblock mode + motion-vector walk over partition 0,
 * the reference-frame prediction (inter-predict.ts), and the state
 * update (the three reference buffers, the carried probabilities,
 * the segment map/features).
 *
 * The decoder semantics follow libvpx's decodemv.c/findnearmv.c —
 * the census order, the mode contexts, the MV clamping and the split
 * fills are ported from the reference, and the tables are generated
 * from it (scripts/gen-vp8-inter-tables.py). Every inter frame is
 * verified byte-exact against the reference decoder's own I420
 * output.
 */
import type { DecodeStep } from '../../steps'
import { withBools, type Vp8BoolDecoder } from './bool-decoder'
import { decodeVp8FrameHeader, type Vp8FrameHeader } from './frame-header'
import { decodeVp8FrameBody, type Vp8Mb } from './mb-modes'
import {
  BMODE_NAMES,
  BMODE_PROBS,
  BMODE_TREE,
  B_PRED,
  UV_MODE_NAMES,
  YMODE_NAMES,
} from './tables'
import { Vp8ValueRecorder } from './values'
import {
  VP8_MBSPLIT_FILL_COUNT,
  VP8_MBSPLIT_FILL_OFFSET,
  VP8_MBSPLIT_OFFSET,
  VP8_MODE_CONTEXTS,
  VP8_SMALL_MVTREE,
  VP8_SUB_MV_REF_PROB3,
  VP8_UV_MODE_TREE,
  VP8_YMODE_TREE,
} from './inter-tables'
import type { Vp8DecoderState } from './state'
import type { Vp8Planes } from './reconstruct'
import { interChromaMv, splitChromaMv, type Vp8InterMbInfo } from './inter-predict'

/** The MB_PREDICTION_MODE values (libvpx blockd.h). */
const NEARESTMV = 5
const NEARMV = 6
const ZEROMV = 7
const NEWMV = 8
const SPLITMV = 9

/** Reference frames (libvpx MV_REFERENCE_FRAME): INTRA 0, LAST 1,
 *  GOLDEN 2, ALTREF 3. */
const INTRA_FRAME = 0
const LAST_FRAME = 1
const GOLDEN_FRAME = 2
const ALTREF_FRAME = 3

const CNT_INTRA = 0
const CNT_NEAREST = 1
const CNT_NEAR = 2
const CNT_SPLITMV = 3

const MVP_SIGN = 1
const MVP_SHORT = 2
const MVP_BITS = 9

/** One macroblock of an inter frame. Extends the keyframe MB with
 *  the inter fields the reconstruction and UI need. */
export interface Vp8InterMb extends Vp8Mb {
  refFrame: number
  /** The inter mode (NEARESTMV..SPLITMV); absent for intra MBs. */
  interMode?: number
  /** The MB's MV (1/8 px): mbmi.mv — for SPLITMV, the last
   *  sub-block's (libvpx's mbmi.mv = bmi[15].mv). */
  mv: { row: number; col: number }
  /** The 16 sub-block MVs (SPLITMV; else the MB's mv repeated). */
  mv4: { row: number; col: number }[]
  /** Chroma MVs: one (non-split) or four (SPLITMV). */
  uvMvs: { row: number; col: number }[]
  needClamp: boolean
}

export interface Vp8InterFrameResult {
  header: Vp8FrameHeader
  mbs: Vp8InterMb[]
  partition0BytesConsumed: number
  residuals: (import('./tokens').Vp8MbData | null)[]
  tokenBytesConsumed: number[]
  planes: Vp8Planes
  preFilter: Vp8Planes
  pixels: Uint8Array
  rowSnapshots: import('./mb-modes').Vp8RowSnapshot[]
}

// ---- small helpers ---------------------------------------------------------

function mvZero(mv: { row: number; col: number }): boolean {
  return mv.row === 0 && mv.col === 0
}

function mvEq(a: { row: number; col: number }, b: { row: number; col: number }): boolean {
  return a.row === b.row && a.col === b.col
}

/** libvpx's mv_bias: a neighbor from a reference with a different
 *  sign bias flips before it joins the census. */
function mvBias(
  mv: { row: number; col: number },
  refFrame: number,
  targetRef: number,
  signBias: [number, number],
): { row: number; col: number } {
  const refBias = refFrame === GOLDEN_FRAME ? signBias[0] : refFrame === ALTREF_FRAME ? signBias[1] : 0
  const targetBias = targetRef === GOLDEN_FRAME ? signBias[0] : targetRef === ALTREF_FRAME ? signBias[1] : 0
  return refBias !== targetBias ? { row: -mv.row, col: -mv.col } : { row: mv.row, col: mv.col }
}

/** Tree read: positive = node index, <= 0 = leaf (-value). */
function readTree(
  dec: Vp8BoolDecoder,
  tree: readonly number[],
  probs: readonly number[],
  ctx: string,
): number {
  let i = 0
  for (;;) {
    const bit = dec.decision(probs[i >> 1]!, `${ctx} [${i >> 1}]`)
    const v = bit === 1 ? tree[i + 1]! : tree[i]!
    if (v <= 0) return -v
    i = v
  }
}

/** libvpx's read_mvcomponent: the signed MV magnitude from the MV
 *  context's probabilities (1/2 px units; the caller doubles). */
function readMvComponent(dec: Vp8BoolDecoder, probs: readonly number[], ctx: string): number {
  let x = 0
  if (dec.decision(probs[0]!, `${ctx} short?`)) {
    x = (dec.decision(probs[MVP_BITS]!, `${ctx} bit 0`) ? 1 : 0) |
        (dec.decision(probs[MVP_BITS + 1]!, `${ctx} bit 1`) ? 2 : 0) |
        (dec.decision(probs[MVP_BITS + 2]!, `${ctx} bit 2`) ? 4 : 0)
    for (let i = 9; i > 3; i--) {
      x += dec.decision(probs[MVP_BITS + i]!, `${ctx} bit ${i}`) << i
    }
    if ((x & 0xfff0) === 0 || dec.decision(probs[MVP_BITS + 3]!, `${ctx} bit 3`)) x += 8
  } else {
    x = readTree(dec, VP8_SMALL_MVTREE, probs.slice(MVP_SHORT), `${ctx} short tree`)
  }
  if (x !== 0 && dec.decision(probs[MVP_SIGN]!, `${ctx} sign`)) x = -x
  return x
}

function readMv(dec: Vp8BoolDecoder, mvProbs: number[][], ctx: string): { row: number; col: number } {
  return {
    row: readMvComponent(dec, mvProbs[0]!, `${ctx} row`) * 2,
    col: readMvComponent(dec, mvProbs[1]!, `${ctx} col`) * 2,
  }
}

/** The MV clamp for the near/nearest mode candidates (libvpx
 *  vp8_clamp_mv2 — the ±16 px band around the MB). */
function clampMvCandidate(mv: { row: number; col: number }, mbX: number, mbY: number, mbW: number, mbH: number): { row: number; col: number } {
  const left = -(mbX * 16 * 8) - 16 * 8
  const right = (mbW - 1 - mbX) * 16 * 8 + 16 * 8
  const top = -(mbY * 16 * 8) - 16 * 8
  const bottom = (mbH - 1 - mbY) * 16 * 8 + 16 * 8
  return {
    row: mv.row < top ? top : mv.row > bottom ? bottom : mv.row,
    col: mv.col < left ? left : mv.col > right ? right : mv.col,
  }
}

/** libvpx's NEED_TO_CLAMP check (the extended ±16 px tap window). */
function checkMvBounds(
  mv: { row: number; col: number },
  mbX: number,
  mbY: number,
  mbW: number,
  mbH: number,
): boolean {
  const left = -(mbX * 16 * 8) - 16 * 8
  const right = (mbW - 1 - mbX) * 16 * 8 + 16 * 8
  const top = -(mbY * 16 * 8) - 16 * 8
  const bottom = (mbH - 1 - mbY) * 16 * 8 + 16 * 8
  return mv.col < left || mv.col > right || mv.row < top || mv.row > bottom
}

/** The sub-MV reference probabilities by the left/above relation
 *  (libvpx get_sub_mv_ref_prob). */
function subMvRefProb(leftmv: { row: number; col: number }, abovemv: { row: number; col: number }): readonly number[] {
  const lez = mvZero(leftmv) ? 1 : 0
  const aez = mvZero(abovemv) ? 1 : 0
  const lea = mvEq(leftmv, abovemv) ? 1 : 0
  return VP8_SUB_MV_REF_PROB3[(aez << 2) | (lez << 1) | lea]!
}

interface MbContext {
  mbW: number
  mbH: number
  mbs: (Vp8InterMb | null)[]
  header: Vp8FrameHeader
  state: Vp8DecoderState | undefined
  signBias: [number, number]
  dec: Vp8BoolDecoder
}

/** The neighbor for the mode/MV contexts: an out-of-frame neighbor
 *  is an intra MB with a zero MV (the border semantics). */
function neighbor(ctx: MbContext, row: number, col: number): Vp8InterMb | null {
  if (row < 0 || col < 0 || row >= ctx.mbH || col >= ctx.mbW) return null
  return ctx.mbs[row * ctx.mbW + col]
}

/** SPLITMV: decode the split config + per-subset MVs (libvpx
 *  decode_split_mv). */
function decodeSplitMv(
  ctx: MbContext,
  mb: Vp8InterMb,
  best: { row: number; col: number },
  values: Vp8ValueRecorder,
): void {
  const { dec, header } = ctx
  const splitStart = values.start()
  let s = 3
  let numP = 16
  if (dec.decision(110, 'split: 8x8 or smaller?')) {
    s = 2
    numP = 4
    if (dec.decision(111, 'split: 8x8 or 4x4?')) {
      s = dec.decision(150, 'split: 16x8 (0) or 8x16 (1)')
      numP = 2
    }
  }
  mb.splitConfig = s
  const splitNames = ['16×8', '8×16', '8×8', '4×4']
  values.push(
    'split shape',
    splitNames[s] ?? `${s}`,
    `${numP} coded partition${numP === 1 ? '' : 's'}; each is one motion vector shared by its 4×4 blocks`,
    splitStart,
  )
  for (let j = 0; j < numP; j++) {
    const subStart = values.start()
    const k = VP8_MBSPLIT_OFFSET[s]![j]!
    const left = (k & 3) === 0 ? neighbor(ctx, mb.mbRow, mb.mbCol - 1) : ctx.mbs[mb.mbRow * ctx.mbW + mb.mbCol]
    const leftmv =
      (k & 3) === 0
        ? left && left.refFrame !== INTRA_FRAME
          ? left.interMode === SPLITMV
            ? left.mv4[k + 3]!
            : left.mv
          : { row: 0, col: 0 }
        : mb.mv4[k - 1]!
    const above = (k >> 2) === 0 ? neighbor(ctx, mb.mbRow - 1, mb.mbCol) : null
    const abovemv =
      (k >> 2) === 0
        ? above && above.refFrame !== INTRA_FRAME
          ? above.interMode === SPLITMV
            ? above.mv4[k + 12]!
            : above.mv
          : { row: 0, col: 0 }
        : mb.mv4[k - 4]!
    const prob = subMvRefProb(leftmv, abovemv)
    let blockmv: { row: number; col: number }
    if (dec.decision(prob[0]!, 'submv: left?')) {
      if (dec.decision(prob[1]!, 'submv: above?')) {
        if (dec.decision(prob[2]!, 'submv: new?')) {
          const row = readMvComponent(dec, header.mvProbs[0]!, 'submv row') * 2 + best.row
          const col = readMvComponent(dec, header.mvProbs[1]!, 'submv col') * 2 + best.col
          blockmv = { row, col }
        } else {
          blockmv = { row: 0, col: 0 }
        }
      } else {
        blockmv = { row: abovemv.row, col: abovemv.col }
      }
    } else {
      blockmv = { row: leftmv.row, col: leftmv.col }
    }
    const subEnd = values.current()
    if (checkMvBounds(blockmv, mb.mbCol, mb.mbRow, ctx.mbW, ctx.mbH)) mb.needClamp = true
    // Fill the subset's blocks — subsequent subsets read these back
    // as their left/above neighbors.
    const fillCount = VP8_MBSPLIT_FILL_COUNT[s]!
    for (let f = 0; f < fillCount; f++) {
      const idx = VP8_MBSPLIT_FILL_OFFSET[s]![j * fillCount + f]!
      mb.mv4[idx] = { row: blockmv.row, col: blockmv.col }
      values.push(
        `4×4 #${idx} MV`,
        `(${blockmv.row},${blockmv.col})`,
        `partition ${j} of the ${splitNames[s]} split — one coded MV shared by ${fillCount} sub-block${fillCount === 1 ? '' : 's'}`,
        subStart,
        subEnd,
      )
    }
  }
  mb.mv = mb.mv4[15]!
}

/** The mode census (libvpx read_mb_modes_mv's inline version): count
 *  the distinct neighbor MVs by weight, then read the mode tree. */
function readInterModeAndMv(
  ctx: MbContext,
  mb: Vp8InterMb,
  values: Vp8ValueRecorder,
): void {
  const { dec, header } = ctx
  const above = neighbor(ctx, mb.mbRow - 1, mb.mbCol)
  const left = neighbor(ctx, mb.mbRow, mb.mbCol - 1)
  const aboveLeft = neighbor(ctx, mb.mbRow - 1, mb.mbCol - 1)
  const cnt = [0, 0, 0, 0]
  const nmv = [
    { row: 0, col: 0 },
    { row: 0, col: 0 },
    { row: 0, col: 0 },
    { row: 0, col: 0 },
  ]
  let nmvIdx = 0

  if (above && above.refFrame !== INTRA_FRAME) {
    if (!mvZero(above.mv)) {
      nmvIdx++
      nmv[nmvIdx] = mvBias(above.mv, above.refFrame, mb.refFrame, ctx.signBias)
    }
    cnt[nmvIdx] = (cnt[nmvIdx] ?? 0) + 2
  }
  if (left && left.refFrame !== INTRA_FRAME) {
    if (!mvZero(left.mv)) {
      const mv = mvBias(left.mv, left.refFrame, mb.refFrame, ctx.signBias)
      if (!mvEq(mv, nmv[nmvIdx]!)) {
        nmvIdx++
        nmv[nmvIdx] = mv
      }
      cnt[nmvIdx] = (cnt[nmvIdx] ?? 0) + 2
    } else {
      cnt[CNT_INTRA] = (cnt[CNT_INTRA] ?? 0) + 2
    }
  }
  if (aboveLeft && aboveLeft.refFrame !== INTRA_FRAME) {
    if (!mvZero(aboveLeft.mv)) {
      const mv = mvBias(aboveLeft.mv, aboveLeft.refFrame, mb.refFrame, ctx.signBias)
      if (!mvEq(mv, nmv[nmvIdx]!)) {
        nmvIdx++
        nmv[nmvIdx] = mv
      }
      cnt[nmvIdx] = (cnt[nmvIdx] ?? 0) + 1
    } else {
      cnt[CNT_INTRA] = (cnt[CNT_INTRA] ?? 0) + 1
    }
  }

  const probCtx = (row: number, which: number) =>
    `MB (${mb.mbRow},${mb.mbCol}) mode context [${row}][${which}]`
  const modeMeaning =
    `mode tree over the initial neighbor MV census (intra ${cnt[CNT_INTRA]}, ` +
    `nearest ${cnt[CNT_NEAREST]}, near ${cnt[CNT_NEAR]})`
  const modeStart = values.start()

  if (dec.decision(VP8_MODE_CONTEXTS[cnt[CNT_INTRA]!]![0]!, probCtx(cnt[CNT_INTRA]!, 0)) !== 0) {
    // Three distinct MVs: fold the above-left into NEAREST, then
    // order near/nearest by weight.
    cnt[CNT_NEAREST] = (cnt[CNT_NEAREST]! +
      ((cnt[CNT_SPLITMV]! > 0 && mvEq(nmv[nmvIdx]!, nmv[CNT_NEAREST]!)) ? 1 : 0)) | 0
    if (cnt[CNT_NEAR]! > cnt[CNT_NEAREST]!) {
      const t = cnt[CNT_NEAREST]!
      cnt[CNT_NEAREST] = cnt[CNT_NEAR]!
      cnt[CNT_NEAR] = t
      const mvTmp = nmv[CNT_NEAREST]!
      nmv[CNT_NEAREST] = nmv[CNT_NEAR]!
      nmv[CNT_NEAR] = mvTmp
    }
    if (dec.decision(VP8_MODE_CONTEXTS[cnt[CNT_NEAREST]!]![1]!, probCtx(cnt[CNT_NEAREST]!, 1)) !== 0) {
      if (dec.decision(VP8_MODE_CONTEXTS[cnt[CNT_NEAR]!]![2]!, probCtx(cnt[CNT_NEAR]!, 2)) !== 0) {
        // NEWMV vs SPLITMV.
        const splitCount =
          ((above?.interMode === SPLITMV ? 1 : 0) + (left?.interMode === SPLITMV ? 1 : 0)) * 2 +
          (aboveLeft?.interMode === SPLITMV ? 1 : 0)
        cnt[CNT_SPLITMV] = splitCount
        const nearIndex = CNT_INTRA + (cnt[CNT_NEAREST]! >= cnt[CNT_INTRA]! ? 1 : 0)
        const best = clampMvCandidate(nmv[nearIndex]!, mb.mbCol, mb.mbRow, ctx.mbW, ctx.mbH)
        if (dec.decision(VP8_MODE_CONTEXTS[cnt[CNT_SPLITMV]!]![3]!, probCtx(cnt[CNT_SPLITMV]!, 3)) !== 0) {
          const modeEnd = values.current()
          mb.interMode = SPLITMV
          mb.mv4 = new Array(16).fill(null).map(() => ({ row: 0, col: 0 }))
          mb.needClamp = false
          values.push(
            'inter mode',
            'SPLITMV',
            `${modeMeaning}; split-neighbor context ${splitCount} — the MB is split into independently-coded 4×4 partitions`,
            modeStart,
            modeEnd,
          )
          decodeSplitMv(ctx, mb, best, values)
        } else {
          const modeEnd = values.current()
          mb.interMode = NEWMV
          values.push(
            'inter mode',
            'NEWMV',
            `${modeMeaning}; an explicit MV delta follows`,
            modeStart,
            modeEnd,
          )
          const mvStart = values.start()
          const mv = readMv(dec, header.mvProbs, `MB (${mb.mbRow},${mb.mbCol}) mv`)
          mv.row += best.row
          mv.col += best.col
          mb.mv = mv
          mb.mv4 = new Array(16).fill(null).map(() => ({ row: mv.row, col: mv.col }))
          mb.needClamp = checkMvBounds(
            mb.mv,
            mb.mbCol,
            mb.mbRow,
            ctx.mbW,
            ctx.mbH,
          )
          values.push(
            'motion vector',
            `(${mv.row},${mv.col})`,
            `explicit delta (${mv.row - best.row},${mv.col - best.col}) from the clamped best neighbor (${best.row},${best.col}), in 1/8-pixel units`,
            mvStart,
          )
        }
      } else {
        const modeEnd = values.current()
        mb.interMode = NEARMV
        mb.mv = clampMvCandidate(nmv[CNT_NEAR]!, mb.mbCol, mb.mbRow, ctx.mbW, ctx.mbH)
        mb.mv4 = new Array(16).fill(null).map(() => ({ row: mb.mv.row, col: mb.mv.col }))
        values.push(
          'inter mode',
          'NEARMV',
          `${modeMeaning}; the second-nearest neighbor MV is used`,
          modeStart,
          modeEnd,
        )
        const mvStart = values.start()
        values.push(
          'motion vector',
          `(${mb.mv.row},${mb.mv.col})`,
          'inferred from the near neighbor — no MV bits are read',
          mvStart,
        )
      }
    } else {
      const modeEnd = values.current()
      mb.interMode = NEARESTMV
      mb.mv = clampMvCandidate(nmv[CNT_NEAREST]!, mb.mbCol, mb.mbRow, ctx.mbW, ctx.mbH)
      mb.mv4 = new Array(16).fill(null).map(() => ({ row: mb.mv.row, col: mb.mv.col }))
      values.push(
        'inter mode',
        'NEARESTMV',
        `${modeMeaning}; the nearest neighbor MV is used`,
        modeStart,
        modeEnd,
      )
      const mvStart = values.start()
      values.push(
        'motion vector',
        `(${mb.mv.row},${mb.mv.col})`,
        'inferred from the nearest neighbor — no MV bits are read',
        mvStart,
      )
    }
  } else {
    const modeEnd = values.current()
    mb.interMode = ZEROMV
    mb.mv = { row: 0, col: 0 }
    mb.mv4 = new Array(16).fill(null).map(() => ({ row: 0, col: 0 }))
    values.push(
      'inter mode',
      'ZEROMV',
      `${modeMeaning}; no motion`,
      modeStart,
      modeEnd,
    )
    const mvStart = values.start()
    values.push(
      'motion vector',
      '(0,0)',
      'inferred: ZEROMV always uses a zero vector',
      mvStart,
    )
  }
}

/** Read one MB's mode + motion (the inter path) — writes the MB in
 *  the frame grid, which subsequent MBs read as a neighbor. */
function* readInterMb(ctx: MbContext, mb: Vp8InterMb): Generator<DecodeStep> {
  const { dec, header } = ctx
  const values = new Vp8ValueRecorder(dec)
  // The segment map: only when the frame updates it; otherwise the
  // inherited id (the state's map; a keyframe starts from 0).
  let valueStart = values.start()
  if (header.segmentation.enabled && header.segmentation.updateMap) {
    const seg = header.segmentation
    if (dec.decision(seg.treeProbs[0]!, `MB (${mb.mbRow},${mb.mbCol}) segment 0`) === 1) {
      mb.segmentId = 2 + dec.decision(seg.treeProbs[2]!, `MB (${mb.mbRow},${mb.mbCol}) segment 2`)
    } else {
      mb.segmentId = dec.decision(seg.treeProbs[1]!, `MB (${mb.mbRow},${mb.mbCol}) segment 1`)
    }
  } else {
    mb.segmentId = ctx.state ? ctx.state.segmentMap[mb.mbRow * ctx.mbW + mb.mbCol]! : 0
  }
  values.push(
    'segment',
    `${mb.segmentId}`,
    header.segmentation.enabled
      ? header.segmentation.updateMap
        ? 'read from the frame’s segment map tree'
        : 'inherited from the previous frame’s segment map'
      : 'segmentation is disabled — segment 0',
    valueStart,
  )

  // The coefficient-skip bit comes BEFORE the mode (libvpx
  // decode_mb_mode_mvs).
  valueStart = values.start()
  if (header.coeffSkipEnabled) mb.skip = dec.decision(header.coeffSkipFalse, `MB (${mb.mbRow},${mb.mbCol}) skip`) === 1
  else mb.skip = false
  values.push(
    'coefficient skip',
    mb.skip ? 'skip' : 'coded',
    header.coeffSkipEnabled
      ? 'the frame’s coeffSkipFalse probability codes this MB’s residual presence'
      : 'coefficient skipping is disabled — every MB has residuals',
    valueStart,
  )

  // The reference frame: 0 = intra, 1 = last, 2 = golden, 3 = alt.
  valueStart = values.start()
  mb.refFrame = dec.decision(header.probIntra, `MB (${mb.mbRow},${mb.mbCol}) intra?`) === 0
    ? INTRA_FRAME
    : dec.decision(header.probLast, `MB (${mb.mbRow},${mb.mbCol}) last?`) === 0
      ? LAST_FRAME
      : 2 + dec.decision(header.probGf, `MB (${mb.mbRow},${mb.mbCol}) golden?`)
  const refNames = ['intra', 'last', 'golden', 'alt-ref']
  values.push(
    'reference',
    refNames[mb.refFrame] ?? `${mb.refFrame}`,
    mb.refFrame === INTRA_FRAME
      ? 'an intra-coded MB inside an inter frame — no motion compensation'
      : mb.refFrame === LAST_FRAME
        ? 'the previous frame’s reconstruction'
        : mb.refFrame === GOLDEN_FRAME
          ? 'the golden reference buffer'
          : 'the alternate reference buffer',
    valueStart,
  )

  if (mb.refFrame === INTRA_FRAME) {
    // Intra MB inside an inter frame: the inter ymode tree (frame
    // probs), the 4x4 modes with the FIXED inter bmode probs (no
    // above/left context in inter frames), then uv.
    valueStart = values.start()
    const ymode = readTree(dec, VP8_YMODE_TREE, header.yModeProbs, `MB (${mb.mbRow},${mb.mbCol}) y mode`)
    mb.ymode = ymode
    mb.mv = { row: 0, col: 0 }
    mb.mv4 = new Array(16).fill(null).map(() => ({ row: 0, col: 0 }))
    values.push(
      'luma mode',
      ymode === B_PRED ? 'B_PRED (4×4)' : (YMODE_NAMES[ymode] ?? `${ymode}`),
      ymode === B_PRED
        ? 'the inter-frame y-mode tree selected B_PRED; sixteen fixed-probability 4×4 trees follow'
        : 'one 16×16 luma predictor for this intra MB',
      valueStart,
    )
    if (ymode === B_PRED) {
      for (let i = 0; i < 16; i++) {
        const subStart = values.start()
        const bmode = readTree(dec, BMODE_TREE, BMODE_PROBS, `MB (${mb.mbRow},${mb.mbCol}) bmode ${i}`)
        mb.bmodes.push(bmode)
        values.push(
          `4×4 #${i}`,
          BMODE_NAMES[bmode] ?? `${bmode}`,
          `sub-block row ${i >> 2}, column ${i & 3}; inter frames use the fixed bmode probabilities (no above/left context)`,
          subStart,
        )
      }
    }
    valueStart = values.start()
    mb.uvmode = readTree(dec, VP8_UV_MODE_TREE, header.uvModeProbs, `MB (${mb.mbRow},${mb.mbCol}) uv mode`)
    values.push(
      'chroma mode',
      UV_MODE_NAMES[mb.uvmode] ?? `${mb.uvmode}`,
      'one predictor for both 8×8 chroma planes',
      valueStart,
    )
  } else {
    readInterModeAndMv(ctx, mb, values)
    if (mb.interMode === SPLITMV) {
      mb.uvMvs = []
      for (let i = 0; i < 4; i++) {
        // libvpx build_4x4uvmvs: yoffset = (i>>1)*8 + (i&1)*2 — the
        // 2×2 luma sub-block group covering this 4×4 chroma block.
        const yoffset = (i >> 1) * 8 + (i & 1) * 2
        const sub = [
          mb.mv4[yoffset]!,
          mb.mv4[yoffset + 1]!,
          mb.mv4[yoffset + 4]!,
          mb.mv4[yoffset + 5]!,
        ]
        mb.uvMvs.push(splitChromaMv(sub))
      }
    } else {
      mb.uvMvs = [interChromaMv(mb.mv)]
    }
  }

  // The MB's own step: its mode/MV decisions (the tokens follow in
  // the DCT partitions).
  const span = dec.collectedSpan()
  const modeText =
    mb.refFrame === INTRA_FRAME
      ? mb.ymode === B_PRED
        ? 'intra 4×4 B_PRED'
        : `intra ${mb.ymode}`
      : `${INTER_MODE_NAMES[mb.interMode!] ?? '?'}, mv (${mb.mv.row},${mb.mv.col})${mb.refFrame === GOLDEN_FRAME ? ', golden' : mb.refFrame === ALTREF_FRAME ? ', alt-ref' : ''}`
  yield withBools(
    {
      type: 'vp8:mb',
      category: 'vp8',
      bitStart: span.bitStart,
      bitEnd: span.bitEnd,
      description:
        `MB (${mb.mbRow},${mb.mbCol}): ${modeText}` +
        (header.coeffSkipEnabled ? (mb.skip ? ', no coefficients' : ', has coefficients') : '') +
        (mb.segmentId !== 0 ? `, segment ${mb.segmentId}` : ''),
      mbRow: mb.mbRow,
      mbCol: mb.mbCol,
      segmentId: mb.segmentId,
      skip: mb.skip,
      ymode: mb.ymode,
      uvmode: mb.uvmode,
      ...(mb.ymode === B_PRED ? { bmodes: mb.bmodes } : {}),
      refFrame: mb.refFrame,
      mv: { row: mb.mv.row, col: mb.mv.col },
      ...(mb.mv4 ? { mv4: mb.mv4 } : {}),
      ...(mb.interMode !== undefined ? { interMode: mb.interMode } : {}),
      ...(mb.splitConfig !== undefined ? { splitConfig: mb.splitConfig } : {}),
      values: values.rows,
      bools: [],
    },
    dec,
  )
}

const INTER_MODE_NAMES: Record<number, string> = {
  [NEARESTMV]: 'NEARESTMV',
  [NEARMV]: 'NEARMV',
  [ZEROMV]: 'ZEROMV',
  [NEWMV]: 'NEWMV',
  [SPLITMV]: 'SPLITMV',
}

/** The per-MB loop-filter strength (libvpx vp8_loop_filter_frame_init
 *  + the INTER hev table). */
function mbFilterLevel(
  header: Vp8FrameHeader,
  mb: Vp8InterMb,
  segFilter: number[],
  segFeatureMode: number,
): { fInner: boolean; fLimit: number; fILevel: number; hevThresh: number } {
  let level: number
  if (header.segmentation.enabled) {
    level = segFeatureMode === 1 ? segFilter[mb.segmentId]! : header.filter.level + segFilter[mb.segmentId]!
    level = level < 0 ? 0 : level > 63 ? 63 : level
  } else {
    level = header.filter.level
  }
  const modeIndex =
    mb.refFrame === INTRA_FRAME
      ? mb.ymode === B_PRED
        ? 0
        : 1
      : mb.interMode === ZEROMV
        ? 1
        : mb.interMode === SPLITMV
          ? 3
          : 2
  if (header.filter.deltaEnabled) {
    if (mb.refFrame === INTRA_FRAME) {
      level += header.filter.refDeltas[0]!
      if (mb.ymode === B_PRED) level += header.filter.modeDeltas[0]!
    } else {
      level += header.filter.refDeltas[mb.refFrame]!
      level += header.filter.modeDeltas[modeIndex]!
    }
  }
  level = level < 0 ? 0 : level > 63 ? 63 : level
  const fInner = mb.ymode === B_PRED || mb.interMode === SPLITMV || !mb.skip
  if (level === 0) return { fInner, fLimit: 0, fILevel: 0, hevThresh: 0 }
  let ilevel = level
  if (header.filter.sharpness > 0) {
    if (header.filter.sharpness > 4) ilevel >>= 2
    else ilevel >>= 1
    if (ilevel > 9 - header.filter.sharpness) ilevel = 9 - header.filter.sharpness
  }
  if (ilevel < 1) ilevel = 1
  // The INTER frame's hev threshold table (libvpx lf_init_lut).
  const hevThresh = level >= 40 ? 3 : level >= 20 ? 2 : level >= 15 ? 1 : 0
  return { fInner, fLimit: 2 * level + ilevel, fILevel: ilevel, hevThresh }
}

export interface Vp8InterDecodeResult {
  frame: Vp8InterFrameResult
  /** The state after this frame (references, probabilities, segment
   *  map) — the caller threads it to the next frame. */
  state: Vp8DecoderState
}

/** Decode one INTER frame against the stream state. The state is
 *  read for dimensions/probabilities/references; the returned state
 *  is the post-frame one (references refreshed/copied per the header
 *  flags, probabilities persisted or restored). */
export function* decodeVp8InterFrame(
  bytes: Uint8Array,
  frameStart: number,
  frameEnd: number,
  state: Vp8DecoderState,
  sampleIndex?: number,
): Generator<DecodeStep, Vp8InterDecodeResult> {
  const { header, decoder } = yield* decodeVp8FrameHeader(bytes, frameStart, frameEnd, state)
  const mbW = (header.width + 15) >> 4
  const mbH = (header.height + 15) >> 4

  // The segmentation data in force: the frame's updates, or the
  // inherited values (a keyframe resets to zeros).
  const segFeatureMode = header.segmentation.updateFeatures
    ? header.segmentation.featureMode
    : state.segFeatureMode
  const segQuant = header.segmentation.updateFeatures ? [...header.segmentation.quant] : state.segQuant
  const segFilter = header.segmentation.updateFeatures ? [...header.segmentation.filter] : state.segFilter

  const mbs: Vp8InterMb[] = []
  const ctx: MbContext = {
    mbW,
    mbH,
    mbs: new Array(mbW * mbH).fill(null),
    header,
    state,
    signBias: header.refFrameSignBias,
    dec: decoder,
  }
  // The mode walk: partition 0, raster order.
  for (let row = 0; row < mbH; row++) {
    for (let col = 0; col < mbW; col++) {
      const mb: Vp8InterMb = {
        mbRow: row,
        mbCol: col,
        segmentId: 0,
        skip: false,
        ymode: 0,
        uvmode: 0,
        bmodes: [],
        ydc: 0,
        yac: 0,
        y2dc: 0,
        y2ac: 0,
        uvdc: 0,
        uvac: 0,
        refFrame: INTRA_FRAME,
        mv: { row: 0, col: 0 },
        mv4: [],
        uvMvs: [],
        needClamp: false,
      }
      mbs.push(mb)
      ctx.mbs[row * mbW + col] = mb
      yield* readInterMb(ctx, mb)
    }
  }

  // The dequant factors (the segment values in force).
  for (const mb of mbs) {
    const seg = { quant: segQuant, featureMode: segFeatureMode }
    const q = seg.featureMode === 1 ? seg.quant[mb.segmentId]! : header.quant.yAc + (seg.quant[mb.segmentId]! ?? 0)
    const qindex = q < 0 ? 0 : q > 127 ? 127 : q
    // libvpx's clamp_qindex range is 0..127 (QINDEX_RANGE).
    const yac = AC_QLOOKUP[qindex]!
    mb.yac = yac
    mb.ydc = DC_QLOOKUP[clampIdx(qindex + header.quant.yDc)]!
    mb.y2dc = DC_QLOOKUP[clampIdx(qindex + header.quant.y2Dc)]! * 2
    mb.y2ac = Math.max(8, (AC_QLOOKUP[clampIdx(qindex + header.quant.y2Ac)]! * 101581) >> 16)
    mb.uvdc = Math.min(132, DC_QLOOKUP[clampIdx(qindex + header.quant.uvDc)]!)
    mb.uvac = AC_QLOOKUP[clampIdx(qindex + header.quant.uvAc)]!
  }

  const refs: Record<number, import('./inter-predict').Vp8RefFrame> = {
    [LAST_FRAME]: { planes: state.last, width: state.width, height: state.height },
    [GOLDEN_FRAME]: { planes: state.golden, width: state.width, height: state.height },
    [ALTREF_FRAME]: { planes: state.altref, width: state.width, height: state.height },
  }
  const interMbs: (Vp8InterMbInfo | null)[] = mbs.map((mb) => {
    if (mb.refFrame === INTRA_FRAME) return null
    return {
      isInter: true,
      refFrame: mb.refFrame,
      mvs: mb.mv4.length === 16 ? mb.mv4 : new Array(16).fill(null).map(() => ({ row: mb.mv.row, col: mb.mv.col })),
      uvMvs: mb.uvMvs,
      needClamp: mb.needClamp,
    }
  })

  // Filter levels per MB (the inter rules + the INTER hev table).
  const filterLevels = mbs.map((mb) => mbFilterLevel(header, mb, segFilter, segFeatureMode))

  const body = yield* decodeVp8FrameBody(bytes, frameEnd, header, mbs, {
    refs,
    mbs: interMbs,
    version: header.version,
    fullPixel: header.version === 3,
    mbFilterLevels: filterLevels,
  })

  const frame: Vp8InterFrameResult = {
    header,
    mbs,
    partition0BytesConsumed: decoder.bytesConsumed,
    residuals: body.residuals,
    tokenBytesConsumed: body.tokenBytesConsumed,
    planes: body.planes,
    preFilter: body.preFilter,
    pixels: body.pixels,
    rowSnapshots: body.rowSnapshots,
  }
  // ---- The state update (libvpx swap_frame_buffers order: copies
  //      read the OLD references; refreshes land after). ----
  const current = body.planes
  const newState: Vp8DecoderState = {
    width: state.width,
    height: state.height,
    tokenProbs: header.refreshEntropy ? header.tokenProbs : state.tokenProbs,
    mvProbs: header.mvProbs,
    yModeProbs: header.yModeProbs,
    uvModeProbs: header.uvModeProbs,
    quantDeltas: {
      yDc: header.quant.yDc,
      y2Ac: header.quant.y2Ac,
      y2Dc: header.quant.y2Dc,
      uvDc: header.quant.uvDc,
      uvAc: header.quant.uvAc,
    },
    lfRefDeltas: [...header.filter.refDeltas],
    lfModeDeltas: [...header.filter.modeDeltas],
    segmentMap: state.segmentMap.slice(),
    segTreeProbs: [...header.segmentation.treeProbs],
    segQuant: header.segmentation.updateFeatures ? [...header.segmentation.quant] : state.segQuant,
    segFilter: header.segmentation.updateFeatures ? [...header.segmentation.filter] : state.segFilter,
    segFeatureMode: header.segmentation.updateFeatures
      ? header.segmentation.featureMode
      : state.segFeatureMode,
    segEnabled: header.segmentation.enabled,
    last: state.last,
    golden: state.golden,
    altref: state.altref,
    lastSample: state.lastSample ?? null,
    goldenSample: state.goldenSample ?? null,
    altrefSample: state.altrefSample ?? null,
  }
  if (header.segmentation.enabled && header.segmentation.updateMap) {
    for (const mb of mbs) newState.segmentMap[mb.mbRow * mbW + mb.mbCol] = mb.segmentId
  }
  // libvpx swap_frame_buffers: the alt-ref copy lands FIRST, then
  // the golden copy (which may take the just-copied alt-ref), then
  // the refreshes. Assigning both copies from the OLD buffers loses
  // the chain: copy_arf=2 followed by copy_gf=2 must leave BOTH on
  // the old golden, not golden=old altref.
  let newLast = state.last
  let newAltref = state.altref
  let newLastSample = state.lastSample ?? null
  let newGoldenSample = state.goldenSample ?? null
  let newAltrefSample = state.altrefSample ?? null
  const currentSample = sampleIndex ?? null
  if (header.copyBufferToArf === 1) {
    newAltref = state.last
    newAltrefSample = state.lastSample ?? null
  } else if (header.copyBufferToArf === 2) {
    newAltref = state.golden
    newAltrefSample = state.goldenSample ?? null
  }
  let newGolden = state.golden
  if (header.copyBufferToGf === 1) {
    newGolden = state.last
    newGoldenSample = state.lastSample ?? null
  } else if (header.copyBufferToGf === 2) {
    newGolden = newAltref
    newGoldenSample = newAltrefSample
  }
  if (header.refreshGolden) {
    newGolden = current
    newGoldenSample = currentSample
  }
  if (header.refreshAltref) {
    newAltref = current
    newAltrefSample = currentSample
  }
  if (header.refreshLast) {
    newLast = current
    newLastSample = currentSample
  }
  newState.last = newLast
  newState.golden = newGolden
  newState.altref = newAltref
  newState.lastSample = newLastSample
  newState.goldenSample = newGoldenSample
  newState.altrefSample = newAltrefSample

  return { frame, state: newState }
}

function clampIdx(v: number): number {
  return v < 0 ? 0 : v > 127 ? 127 : v
}

import { AC_QLOOKUP, DC_QLOOKUP } from './tables'
