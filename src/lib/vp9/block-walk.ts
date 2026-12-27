/** VP9 tile/superblock block walk: partition recursion, mode info and
 *  coefficient tokens. This is the S2/S4 shared syntax walk — the
 *  keyframe path is complete here; inter mode info fills in the
 *  reference/motion branches as the inter stage lands.
 *
 * The decoder state is explicit (MI grid, segment map, partition and
 * entropy contexts) so the same code serves silent state walks and
 * the visible stepped decode.
 */
import type { DecodeStep, Vp9BlockStep, Vp9PartitionStep } from '../steps'
import { Vp9BoolDecoder, withBools } from './bool-decoder'
import { Vp9ValueRecorder } from './values'
import {
  VP9_INTRA_MODE_TREE,
  VP9_INTER_MODE_TREE,
  VP9_SWITCHABLE_INTERP_TREE,
  VP9_MV_JOINT_TREE,
  VP9_MV_CLASS_TREE,
  VP9_MV_FP_TREE,
  VP9_MV_REF_BLOCKS,
  VP9_MODE_2_COUNTER,
  VP9_COUNTER_TO_CONTEXT,
  VP9_KF_PARTITION_PROBS,
  VP9_KF_UV_MODE_PROB,
  VP9_KF_Y_MODE_PROB,
  VP9_MAX_TXSIZE_LOOKUP,
  VP9_PARTITION_CONTEXT_LOOKUP,
  VP9_PARTITION_TREE,
  VP9_SUBSIZE_LOOKUP,
  VP9_SIZE_GROUP_LOOKUP,
  VP9_TX_MODE_TO_BIGGEST_TX_SIZE,
  VP9_AC_QLOOKUP,
  VP9_DC_QLOOKUP,
} from './tables'
import {
  INTRA_MODE_NAMES,
  PARTITION_NAMES,
  intraModeToTxType,
} from './constants'
import type {
  Vp9DecoderState,
  Vp9FrameContext,
  Vp9MiCell,
} from './state'
import { alignMiToSb, miColsFor, miRowsFor } from './state'
import type { Vp9UncompressedHeader } from './uncompressed-header'
import type { Vp9CompressedHeader } from './compressed-header'
import { vp9CompoundReferences } from './compressed-header'
import type { Vp9TuResidual } from './tokens'
import { decodeVp9BlockTokens } from './tokens'
import { createVp9FrameCounts, incrementVp9MvCounts, type Vp9FrameCounts } from './counts'

const PARTITION_NONE = 0
const PARTITION_HORZ = 1
const PARTITION_VERT = 2
const PARTITION_SPLIT = 3

const INTRA_FRAME = 0
const LAST_FRAME = 1
const GOLDEN_FRAME = 2
const ALTREF_FRAME = 3
const NO_REF_FRAME = -1

const SEG_LVL_ALT_Q = 0
const SEG_LVL_ALT_LF = 1
const SEG_LVL_REF_FRAME = 2
const SEG_LVL_SKIP = 3

export interface Vp9DecodedBlock extends Vp9MiCell {
  /** 8×8 units covered (the decode_block bw/bh). */
  bw: number
  bh: number
  /** The four sub-8×8 luma modes / MVs (second ref for compound). */
  bmiModes: number[]
  bmiMvs: { row: number; col: number }[]
  bmiMvs2: { row: number; col: number }[]
  segIdPredicted: boolean
  /** Dequant factors actually used for this block's segment. */
  dequant: [[number, number], [number, number], [number, number]]
  /** Residual transform units in decode order (empty when skipped). */
  residuals: Vp9TuResidual[]
  /** Step index of the block's mode step. */
  modeStepIndex: number
  /** First token step index (or steps.length for a skipped block). */
  tokenStepIndex: number
}

export interface Vp9TileBuffer {
  tileRow: number
  tileCol: number
  miRowStart: number
  miRowEnd: number
  miColStart: number
  miColEnd: number
  dataStart: number
  dataEnd: number
}

const NEARESTMV = 10
const NEARMV = 11
const ZEROMV = 12
const NEWMV = 13
const LAST = 1
const GOLDEN = 2
const ALTREF = 3

function hasSecondRef(mi: Vp9DecodedBlock | null): boolean {
  return !!mi && (mi.refFrame2 ?? -1) > INTRA_FRAME
}
function isInterMi(mi: Vp9DecodedBlock | null): boolean {
  return !!mi && mi.isInter
}
function ref0(mi: Vp9DecodedBlock | null): number {
  return mi ? mi.refFrame : INTRA_FRAME
}
function ref1(mi: Vp9DecodedBlock | null): number {
  return mi ? (mi.refFrame2 ?? -1) : -1
}

/** get_intra_inter_context (vp9_pred_common.h). */
function intraInterContext(
  above: Vp9DecodedBlock | null,
  left: Vp9DecodedBlock | null,
): number {
  const ha = !!above
  const hl = !!left
  if (ha && hl) {
    const ai = !isInterMi(above)
    const li = !isInterMi(left)
    return ai && li ? 3 : ai || li ? 1 : 0
  }
  if (ha || hl) return 2 * (isInterMi(ha ? above : left) ? 0 : 1)
  return 0
}

/** get_pred_context_switchable_interp. */
function switchableInterpContext(
  above: Vp9DecodedBlock | null,
  left: Vp9DecodedBlock | null,
): number {
  const a = above ? above.interpolationFilter : 3
  const l = left ? left.interpolationFilter : 3
  if (l === a) return l
  if (l === 3) return a
  if (a === 3) return l
  return 3
}

/** vp9_get_pred_context_single_ref_p1. */
function singleRefContextP1(
  above: Vp9DecodedBlock | null,
  left: Vp9DecodedBlock | null,
): number {
  const ha = !!above
  const hl = !!left
  if (ha && hl) {
    const ai = !isInterMi(above)
    const li = !isInterMi(left)
    if (ai && li) return 2
    if (ai || li) {
      const edge = ai ? left! : above!
      if (!hasSecondRef(edge)) return 4 * (ref0(edge) === LAST ? 1 : 0)
      return 1 + (ref0(edge) === LAST || ref1(edge) === LAST ? 1 : 0)
    }
    const aSecond = hasSecondRef(above)
    const lSecond = hasSecondRef(left)
    if (aSecond && lSecond) {
      return 1 + (ref0(above) === LAST || ref1(above) === LAST || ref0(left) === LAST || ref1(left) === LAST ? 1 : 0)
    }
    if (aSecond || lSecond) {
      const rfs = !aSecond ? ref0(above) : ref0(left)
      const crf1 = aSecond ? ref0(above) : ref0(left)
      const crf2 = aSecond ? ref1(above) : ref1(left)
      if (rfs === LAST) return 3 + (crf1 === LAST || crf2 === LAST ? 1 : 0)
      return crf1 === LAST || crf2 === LAST ? 1 : 0
    }
    return 2 * (ref0(above) === LAST ? 1 : 0) + 2 * (ref0(left) === LAST ? 1 : 0)
  }
  if (ha || hl) {
    const edge = (ha ? above : left)!
    if (!isInterMi(edge)) return 2
    if (!hasSecondRef(edge)) return 4 * (ref0(edge) === LAST ? 1 : 0)
    return 1 + (ref0(edge) === LAST || ref1(edge) === LAST ? 1 : 0)
  }
  return 2
}

/** vp9_get_pred_context_single_ref_p2. */
function singleRefContextP2(
  above: Vp9DecodedBlock | null,
  left: Vp9DecodedBlock | null,
): number {
  const ha = !!above
  const hl = !!left
  if (ha && hl) {
    const ai = !isInterMi(above)
    const li = !isInterMi(left)
    if (ai && li) return 2
    if (ai || li) {
      const edge = ai ? left! : above!
      if (!hasSecondRef(edge)) {
        if (ref0(edge) === LAST) return 3
        return 4 * (ref0(edge) === GOLDEN ? 1 : 0)
      }
      return 1 + 2 * (ref0(edge) === GOLDEN || ref1(edge) === GOLDEN ? 1 : 0)
    }
    const aSecond = hasSecondRef(above)
    const lSecond = hasSecondRef(left)
    if (aSecond && lSecond) {
      if (ref0(above) === ref0(left) && ref1(above) === ref1(left)) {
        return 3 * (ref0(above) === GOLDEN || ref1(above) === GOLDEN || ref0(left) === GOLDEN || ref1(left) === GOLDEN ? 1 : 0)
      }
      return 2
    }
    if (aSecond || lSecond) {
      const rfs = !aSecond ? ref0(above) : ref0(left)
      const crf1 = aSecond ? ref0(above) : ref0(left)
      const crf2 = aSecond ? ref1(above) : ref1(left)
      if (rfs === GOLDEN) return 3 + (crf1 === GOLDEN || crf2 === GOLDEN ? 1 : 0)
      if (rfs === ALTREF) return crf1 === GOLDEN || crf2 === GOLDEN ? 1 : 0
      return 1 + 2 * (crf1 === GOLDEN || crf2 === GOLDEN ? 1 : 0)
    }
    if (ref0(above) === LAST && ref0(left) === LAST) return 3
    if (ref0(above) === LAST || ref0(left) === LAST) {
      const edge0 = ref0(above) === LAST ? ref0(left) : ref0(above)
      return 4 * (edge0 === GOLDEN ? 1 : 0)
    }
    return 2 * (ref0(above) === GOLDEN ? 1 : 0) + 2 * (ref0(left) === GOLDEN ? 1 : 0)
  }
  if (ha || hl) {
    const edge = (ha ? above : left)!
    if (!isInterMi(edge) || (ref0(edge) === LAST && !hasSecondRef(edge))) return 2
    if (!hasSecondRef(edge)) return 4 * (ref0(edge) === GOLDEN ? 1 : 0)
    return 3 * (ref0(edge) === GOLDEN || ref1(edge) === GOLDEN ? 1 : 0)
  }
  return 2
}

/** vp9_get_reference_mode_context (needs the frame's compound config). */
function referenceModeContext(
  above: Vp9DecodedBlock | null,
  left: Vp9DecodedBlock | null,
  compFixed: number,
): number {
  const ha = !!above
  const hl = !!left
  if (ha && hl) {
    if (!hasSecondRef(above) && !hasSecondRef(left)) {
      return (ref0(above) === compFixed ? 1 : 0) ^ (ref0(left) === compFixed ? 1 : 0)
    }
    if (!hasSecondRef(above)) return 2 + (ref0(above) === compFixed || !isInterMi(above) ? 1 : 0)
    if (!hasSecondRef(left)) return 2 + (ref0(left) === compFixed || !isInterMi(left) ? 1 : 0)
    return 4
  }
  if (ha || hl) {
    const edge = (ha ? above : left)!
    if (!hasSecondRef(edge)) return ref0(edge) === compFixed ? 1 : 0
    return 3
  }
  return 1
}

/** vp9_get_pred_context_comp_ref_p. */
function compRefContext(
  above: Vp9DecodedBlock | null,
  left: Vp9DecodedBlock | null,
  refSignBias: readonly number[],
  compFixed: number,
  compVar: readonly [number, number],
): number {
  const fixRefIdx = refSignBias[compFixed - 1] ?? 0
  const varRefIdx = fixRefIdx ? 0 : 1
  const ha = !!above
  const hl = !!left
  if (ha && hl) {
    const ai = !isInterMi(above)
    const li = !isInterMi(left)
    if (ai && li) return 2
    if (ai || li) {
      const edge = ai ? left! : above!
      if (!hasSecondRef(edge)) return 1 + 2 * (ref0(edge) !== compVar[1] ? 1 : 0)
      // libvpx reads ref_frame[var_ref_idx]: the variable member of
      // the compound pair, which is ref 0 when the sign-bias layout
      // puts the fixed reference in slot 1.
      return 1 + 2 * ((varRefIdx === 0 ? ref0(edge) : ref1(edge)) !== compVar[1] ? 1 : 0)
    }
    const lSg = !hasSecondRef(left)
    const aSg = !hasSecondRef(above)
    const aboveVar = aSg ? ref0(above) : (varRefIdx === 0 ? ref0(above) : ref1(above))
    const leftVar = lSg ? ref0(left) : (varRefIdx === 0 ? ref0(left) : ref1(left))
    if (aboveVar === leftVar && compVar[1] === aboveVar) return 0
    if (lSg && aSg) {
      if ((aboveVar === compFixed && leftVar === compVar[0]) || (leftVar === compFixed && aboveVar === compVar[0])) return 4
      if (aboveVar === leftVar) return 3
      return 1
    }
    if (lSg || aSg) {
      const vrfc = lSg ? aboveVar : leftVar
      const rfs = aSg ? aboveVar : leftVar
      if (vrfc === compVar[1] && rfs !== compVar[1]) return 1
      if (rfs === compVar[1] && vrfc !== compVar[1]) return 2
      return 4
    }
    if (aboveVar === leftVar) return 4
    return 2
  }
  if (ha || hl) {
    const edge = (ha ? above : left)!
    if (!isInterMi(edge)) return 2
    if (hasSecondRef(edge)) return 4 * ((varRefIdx === 0 ? ref0(edge) : ref1(edge)) !== compVar[1] ? 1 : 0)
    return 3 * (ref0(edge) !== compVar[1] ? 1 : 0)
  }
  return 2
}

export interface Vp9FrameWalkResult {
  blocks: Vp9DecodedBlock[]
  miGrid: (Vp9DecodedBlock | null)[]
  segmentMap: Uint8Array
  residuals: Vp9TuResidual[]
  tileBuffers: Vp9TileBuffer[]
  steps: DecodeStep[]
  /** Symbol counts for the optional frame-context adaptation pass. */
  counts: Vp9FrameCounts
}

export interface Vp9FrameWalkOptions {
  bytes: Uint8Array
  header: Vp9UncompressedHeader
  compressed: Vp9CompressedHeader
  frameContext: Vp9FrameContext
  state: Vp9DecoderState
  frameType: 'key' | 'inter'
  sampleIndex: number | null
  /** Reuse a counts object (tests/instrumentation); otherwise the
   *  walk allocates its own. */
  counts?: Vp9FrameCounts
  /** EC replay: decode ONE block's tokens with bool recording on and
   *  hand each token event's decisions to the caller. The rest of the
   *  frame stays quiet (no bool records). */
  tokenBoolTarget?: {
    blockIndex: number
    onToken: (bools: import('../steps').Vp9BoolRecord[]) => void
  }
}

interface TileState extends Vp9TileBuffer {
  dec: Vp9BoolDecoder
  leftSeg: Uint8Array
  leftContext: Uint8Array[]
}

function clip(value: number, lo: number, hi: number): number {
  return value < lo ? lo : value > hi ? hi : value
}

function segFeatureActive(seg: Vp9UncompressedHeader['segmentation'], segment: number, feature: number): boolean {
  return seg.enabled && seg.featureMask[segment]?.[feature] === 1
}

function segFeatureValue(seg: Vp9UncompressedHeader['segmentation'], segment: number, feature: number): number {
  return seg.featureData[segment]?.[feature] ?? 0
}

/** The tile grid and byte ranges (4-byte big-endian sizes for every
 *  tile except the last). */
export function splitVp9Tiles(
  bytes: Uint8Array,
  header: Vp9UncompressedHeader,
): Vp9TileBuffer[] {
  const { tileRows, tileCols, miRowStarts, miRowEnds, miColStarts, miColEnds } = header.tileInfo
  const out: Vp9TileBuffer[] = []
  let at = header.compressedHeaderEnd
  for (let r = 0; r < tileRows; r++) {
    for (let c = 0; c < tileCols; c++) {
      const last = r === tileRows - 1 && c === tileCols - 1
      let size: number
      if (last) {
        size = header.frameEnd - at
      } else {
        if (at + 4 > header.frameEnd) throw new Error('VP9 tile size overruns the frame')
        size = ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0
        at += 4
        if (size === 0 || at + size > header.frameEnd) {
          throw new Error(`VP9 tile ${r},${c} size ${size} overruns the frame`)
        }
      }
      out.push({
        tileRow: r,
        tileCol: c,
        miRowStart: miRowStarts[r]!,
        miRowEnd: miRowEnds[r]!,
        miColStart: miColStarts[c]!,
        miColEnd: miColEnds[c]!,
        dataStart: at,
        dataEnd: at + size,
      })
      at += size
    }
  }
  return out
}

export function walkVp9Frame(options: Vp9FrameWalkOptions): Vp9FrameWalkResult {
  const { bytes, header, frameContext, state } = options
  const counts = options.counts ?? createVp9FrameCounts()
  const miRows = miRowsFor(header.height)
  const miCols = miColsFor(header.width)
  const alignedCols = alignMiToSb(miCols)
  const blocks: Vp9DecodedBlock[] = []
  const miGrid: (Vp9DecodedBlock | null)[] = Array(miRows * miCols).fill(null)
  const segmentMap = new Uint8Array(miRows * miCols)
  const steps: DecodeStep[] = []
  const residuals: Vp9TuResidual[] = []
  const tileBuffers = splitVp9Tiles(bytes, header)
  const tileSteps: DecodeStep[] = tileBuffers.map((t) => ({
    type: 'vp9:tile',
    category: 'vp9',
    bitStart: t.dataStart * 8,
    bitEnd: t.dataEnd * 8,
    description: `tile ${t.tileRow},${t.tileCol}: MI rows ${t.miRowStart}–${t.miRowEnd}, cols ${t.miColStart}–${t.miColEnd}, ${t.dataEnd - t.dataStart} B`,
    tileRow: t.tileRow,
    tileCol: t.tileCol,
    miRowStart: t.miRowStart,
    miRowEnd: t.miRowEnd,
    miColStart: t.miColStart,
    miColEnd: t.miColEnd,
  }))
  steps.push(...tileSteps)

  // Per-plane entropy contexts: above runs across the frame; left is
  // per tile (reset at every superblock row of that tile).
  const aboveContext = [0, 1, 2].map((plane) => {
    const ss = plane > 0 ? 1 : 0
    return new Uint8Array((alignedCols * 2) >> ss)
  })
  const tiles: TileState[] = tileBuffers.map((t) => {
    const dec = new Vp9BoolDecoder(bytes, t.dataStart, t.dataEnd)
    dec.readMarker()
    return {
      ...t,
      dec,
      leftSeg: new Uint8Array(8),
      leftContext: [0, 1, 2].map((plane) => new Uint8Array(plane > 0 ? 8 : 16)),
    }
  })
  const aboveSeg = new Uint8Array(alignedCols)
  const isKey = options.frameType === 'key'

  // Frame-level mode-info context: keyframe modes use the fixed
  // keyframe probabilities; inter modes use the selected frame
  // context's adaptive probabilities.
  const fc = frameContext

  const getAboveMi = (miRow: number, miCol: number): Vp9DecodedBlock | null =>
    miRow > 0 ? miGrid[(miRow - 1) * miCols + miCol] : null
  const getLeftMi = (tile: TileState, miRow: number, miCol: number): Vp9DecodedBlock | null =>
    miCol > tile.miColStart ? miGrid[miRow * miCols + miCol - 1] : null

  const partitionContext = (
    tile: TileState,
    miRow: number,
    miCol: number,
    bsl: number,
  ): number => {
    const above = (aboveSeg[miCol]! >> bsl) & 1
    const left = (tile.leftSeg[miRow & 7]! >> bsl) & 1
    return left * 2 + above + bsl * 4
  }

  const readPartition = (
    tile: TileState,
    miRow: number,
    miCol: number,
    hasRows: boolean,
    hasCols: boolean,
    bsl: number,
  ): { partition: number; context: number } => {
    const context = partitionContext(tile, miRow, miCol, bsl)
    const probs = isKey || options.header.intraOnly
      ? VP9_KF_PARTITION_PROBS[context]!
      : fc.partitionProbs[context]!
    const rec = new Vp9ValueRecorder(tile.dec)
    const start = rec.start()
    let partition: number
    if (hasRows && hasCols) {
      partition = tile.dec.tree(VP9_PARTITION_TREE, probs, 'partition')
    } else if (!hasRows && hasCols) {
      partition = tile.dec.decision(probs[1]!, 'partition bottom edge') ? PARTITION_SPLIT : PARTITION_HORZ
    } else if (hasRows && !hasCols) {
      partition = tile.dec.decision(probs[2]!, 'partition right edge') ? PARTITION_SPLIT : PARTITION_VERT
    } else {
      partition = PARTITION_SPLIT
    }
    rec.push(
      'partition',
      PARTITION_NAMES[partition] ?? `${partition}`,
      hasRows && hasCols
        ? `partition tree, context ${context}`
        : 'frame-edge partition (fewer bits than a full tree)',
      start,
    )
    counts.partition[context]![partition]!++
    return { partition, context }
  }

  const updatePartitionContext = (
    tile: TileState,
    miRow: number,
    miCol: number,
    subsize: number,
    bw: number,
  ): void => {
    const lookup = VP9_PARTITION_CONTEXT_LOOKUP[subsize]!
    aboveSeg.fill(lookup[0]!, miCol, miCol + bw)
    tile.leftSeg.fill(lookup[1]!, miRow & 7, (miRow & 7) + bw)
  }

  const modeY = (mi: Vp9DecodedBlock | null, index: number): number => {
    if (!mi || mi.isInter) return 0
    return mi.bsize < 3 ? (mi.bmiModes[index] ?? mi.mode) : mi.mode
  }
  const aboveBlockMode = (mi: Vp9DecodedBlock, above: Vp9DecodedBlock | null, b: number): number => {
    if (b === 0 || b === 1) {
      if (!above || above.isInter) return 0
      return modeY(above, b + 2)
    }
    return mi.bmiModes[b - 2] ?? 0
  }
  const leftBlockMode = (mi: Vp9DecodedBlock, left: Vp9DecodedBlock | null, b: number): number => {
    if (b === 0 || b === 2) {
      if (!left || left.isInter) return 0
      return modeY(left, b + 1)
    }
    return mi.bmiModes[b - 1] ?? 0
  }

  const txSizeContext = (
    above: Vp9DecodedBlock | null,
    left: Vp9DecodedBlock | null,
    maxTx: number,
  ): number => {
    let aboveCtx = above && !above.skip ? above.txSize : maxTx
    let leftCtx = left && !left.skip ? left.txSize : maxTx
    if (!left) leftCtx = aboveCtx
    if (!above) aboveCtx = leftCtx
    return aboveCtx + leftCtx > maxTx ? 1 : 0
  }

  const readTxSize = (
    tile: TileState,
    mi: Vp9DecodedBlock,
    above: Vp9DecodedBlock | null,
    left: Vp9DecodedBlock | null,
    allowSelect: boolean,
  ): number => {
    const maxTx = VP9_MAX_TXSIZE_LOOKUP[mi.bsize] ?? 0
    if (!(allowSelect && options.compressed.txMode === 4 && mi.bsize >= 3)) {
      return Math.min(maxTx, VP9_TX_MODE_TO_BIGGEST_TX_SIZE[options.compressed.txMode] ?? 0)
    }
    const ctx = txSizeContext(above, left, maxTx)
    const probs = maxTx === 1
      ? fc.txProbs.p8x8[ctx]!
      : maxTx === 2
        ? fc.txProbs.p16x16[ctx]!
        : fc.txProbs.p32x32[ctx]!
    let tx = tile.dec.decision(probs[0]!, `tx size context ${ctx}`)
    if (tx !== 0 && maxTx >= 2) {
      tx += tile.dec.decision(probs[1]!, `tx size context ${ctx} 16×16`)
      if (tx !== 1 && maxTx >= 3) tx += tile.dec.decision(probs[2]!, `tx size context ${ctx} 32×32`)
    }
    if (maxTx === 1) counts.tx.p8x8[ctx]![tx]!++
    else if (maxTx === 2) counts.tx.p16x16[ctx]![tx]!++
    else counts.tx.p32x32[ctx]![tx]!++
    return tx
  }

  const readSegment = (
    tile: TileState,
    miRow: number,
    miCol: number,
    xMis: number,
    yMis: number,
    rec: Vp9ValueRecorder,
  ): number => {
    const seg = header.segmentation
    if (!seg.enabled) return 0
    if (!seg.updateMap) {
      // Intra frames copy the previous frame's segment map verbatim
      // (libvpx's read_intra_segment_id); the returned segment id is 0
      // even though the copied map is written for later frames.
      const previous = state.lastSegmentMap
      for (let y = 0; y < yMis; y++) {
        for (let x = 0; x < xMis; x++) {
          const at = (miRow + y) * miCols + miCol + x
          segmentMap[at] = previous ? previous[at] ?? 0 : 0
        }
      }
      return 0
    }
    const start = rec.start()
    const id = tile.dec.tree(
      [2, 4, 6, 8, 10, 12, 0, -1, -2, -3, -4, -5, -6, -7],
      seg.treeProbs,
      'segment id',
    )
    rec.push('segment', `${id}`, `segment-tree read, context 0`, start)
    for (let y = 0; y < yMis; y++) {
      for (let x = 0; x < xMis; x++) segmentMap[(miRow + y) * miCols + miCol + x] = id
    }
    return id
  }

  const readSkip = (
    tile: TileState,
    segmentId: number,
    above: Vp9DecodedBlock | null,
    left: Vp9DecodedBlock | null,
    rec: Vp9ValueRecorder,
  ): boolean => {
    if (segFeatureActive(header.segmentation, segmentId, SEG_LVL_SKIP)) return true
    const ctx = (above?.skip ? 1 : 0) + (left?.skip ? 1 : 0)
    const start = rec.start()
    const skip = tile.dec.decision(fc.skipProbs[ctx]!, `skip context ${ctx}`) === 1
    counts.skip[ctx]![skip ? 1 : 0]!++
    rec.push('skip', `${skip}`, `skip context ${ctx}`, start)
    return skip
  }

  const readIntraMode = (
    tile: TileState,
    probs: readonly number[],
    context: string,
  ): number => tile.dec.tree(VP9_INTRA_MODE_TREE, probs, context)

  const dequantForSegment = (segmentId: number): [[number, number], [number, number], [number, number]] => {
    const seg = header.segmentation
    const q = segFeatureActive(seg, segmentId, SEG_LVL_ALT_Q)
      ? seg.absDelta
        ? segFeatureValue(seg, segmentId, SEG_LVL_ALT_Q)
        : header.quant.baseQindex + segFeatureValue(seg, segmentId, SEG_LVL_ALT_Q)
      : header.quant.baseQindex
    const qindex = clip(q, 0, 255)
    const yDc = VP9_DC_QLOOKUP[clip(qindex + header.quant.yDcDeltaQ, 0, 255)]!
    const yAc = VP9_AC_QLOOKUP[qindex]!
    const uvDc = VP9_DC_QLOOKUP[clip(qindex + header.quant.uvDcDeltaQ, 0, 255)]!
    const uvAc = VP9_AC_QLOOKUP[clip(qindex + header.quant.uvAcDeltaQ, 0, 255)]!
    return [[yDc, yAc], [uvDc, uvAc], [uvDc, uvAc]]
  }

  // ------------------------------------------------------------------
  // Inter mode info: references, inter modes and motion vectors.
  // ------------------------------------------------------------------

  const isInside = (
    tile: TileState,
    miRow: number,
    miCol: number,
    dRow: number,
    dCol: number,
  ): boolean => {
    const r = miRow + dRow
    const c = miCol + dCol
    return !(r < 0 || c < tile.miColStart || r >= miRows || c >= tile.miColEnd)
  }

  const mvAt = (mi: Vp9DecodedBlock, which: number): { row: number; col: number } =>
    which === 0 ? mi.mv : (mi.mv2 ?? { row: 0, col: 0 })

  const subBlockMv = (
    candidate: Vp9DecodedBlock,
    which: number,
    searchCol: number,
    block: number,
  ): { row: number; col: number } => {
    if (block >= 0 && candidate.bsize < 3) {
      const table = [[1, 2], [1, 3], [3, 2], [3, 3]]
      const idx = table[block]![searchCol === 0 ? 1 : 0]!
      const mvs = which === 0 ? candidate.bmiMvs : candidate.bmiMvs2
      return mvs[idx] ?? mvAt(candidate, which)
    }
    return mvAt(candidate, which)
  }

  const clampMvRef = (mv: { row: number; col: number }, bw: number, bh: number, miRow: number, miCol: number): { row: number; col: number } => {
    const left = -miCol * 64 - 128
    const right = (miCols - bw - miCol) * 64 + 128
    const top = -miRow * 64 - 128
    const bottom = (miRows - bh - miRow) * 64 + 128
    return {
      row: mv.row < top ? top : mv.row > bottom ? bottom : mv.row,
      col: mv.col < left ? left : mv.col > right ? right : mv.col,
    }
  }

  const scaleMv = (
    candidate: Vp9DecodedBlock,
    which: number,
    targetRef: number,
  ): { row: number; col: number } => {
    const mv = { ...mvAt(candidate, which) }
    const sourceRef = which === 0 ? candidate.refFrame : (candidate.refFrame2 ?? -1)
    const sourceBias = header.refSignBias[sourceRef - 1] ?? 0
    const targetBias = header.refSignBias[targetRef - 1] ?? 0
    if (sourceBias !== targetBias) {
      mv.row = -mv.row
      mv.col = -mv.col
    }
    return mv
  }

  const lowerMvPrecision = (mv: { row: number; col: number }): { row: number; col: number } => {
    const useHp = header.allowHighPrecisionMv && Math.abs(mv.row) < 64 && Math.abs(mv.col) < 64
    if (useHp) return mv
    return {
      row: mv.row & 1 ? mv.row + (mv.row > 0 ? -1 : 1) : mv.row,
      col: mv.col & 1 ? mv.col + (mv.col > 0 ? -1 : 1) : mv.col,
    }
  }

  const findMvRefs = (
    tile: TileState,
    mi: Vp9DecodedBlock,
    mode: number,
    refFrame: number,
    block: number,
  ): { list: { row: number; col: number }[]; count: number } => {
    const mvRefSearch = VP9_MV_REF_BLOCKS[mi.bsize]!
    const list = [{ row: 0, col: 0 }, { row: 0, col: 0 }]
    let count = 0
    let differentRefFound = false
    const earlyBreak = mode !== NEARMV
    let done = false
    const add = (mv: { row: number; col: number }): void => {
      if (count) {
        if (mv.row !== list[0]!.row || mv.col !== list[0]!.col) {
          list[count] = { row: mv.row, col: mv.col }
          count++
          done = true
        }
      } else {
        list[0] = { row: mv.row, col: mv.col }
        count = 1
        if (earlyBreak) done = true
      }
    }
    let i = 0
    if (block >= 0) {
      for (; i < 2; i++) {
        const pos = mvRefSearch[i]!
        if (!isInside(tile, mi.miRow, mi.miCol, pos[0]!, pos[1]!)) continue
        const candidate = miGrid[(mi.miRow + pos[0]!) * miCols + mi.miCol + pos[1]!]!
        differentRefFound = true
        if (candidate.refFrame === refFrame) {
          add(subBlockMv(candidate, 0, pos[1]!, block))
        } else if ((candidate.refFrame2 ?? -1) === refFrame) {
          add(subBlockMv(candidate, 1, pos[1]!, block))
        }
        if (done) break
      }
    }
    if (!done) {
      for (; i < 8; i++) {
        const pos = mvRefSearch[i]!
        if (!isInside(tile, mi.miRow, mi.miCol, pos[0]!, pos[1]!)) continue
        const candidate = miGrid[(mi.miRow + pos[0]!) * miCols + mi.miCol + pos[1]!]
        if (!candidate) {
          throw new Error(`VP9 MV ref neighbor not decoded: block ${mi.miRow},${mi.miCol} bs${mi.bsize} pos ${pos[0]},${pos[1]} (i=${i}); recent ${blocks.slice(-8).map((b) => `${b.miRow},${b.miCol}:bs${b.bsize}(${b.bw}x${b.bh})`).join(' ')}`)
        }
        differentRefFound = true
        if (candidate.refFrame === refFrame) add(mvAt(candidate, 0))
        else if ((candidate.refFrame2 ?? -1) === refFrame) add(mvAt(candidate, 1))
        if (done) break
      }
    }
    if (!done && state.usePrevFrameMvs && state.prevFrameMvs) {
      const prev = state.prevFrameMvs[mi.miRow * miCols + mi.miCol]
      if (prev) {
        if (prev.refFrame[0] === refFrame) add(prev.mv[0])
        else if (prev.refFrame[1] === refFrame) add(prev.mv[1])
      }
    }
    if (!done && differentRefFound) {
      for (i = 0; i < 8; i++) {
        const pos = mvRefSearch[i]!
        if (!isInside(tile, mi.miRow, mi.miCol, pos[0]!, pos[1]!)) continue
        const candidate = miGrid[(mi.miRow + pos[0]!) * miCols + mi.miCol + pos[1]!]!
        if (!candidate.isInter) continue
        if (candidate.refFrame !== refFrame) add(scaleMv(candidate, 0, refFrame))
        if (done) break
        if ((candidate.refFrame2 ?? -1) > INTRA_FRAME && candidate.refFrame2 !== refFrame) {
          const m0 = mvAt(candidate, 0)
          const m1 = mvAt(candidate, 1)
          if (m0.row !== m1.row || m0.col !== m1.col) add(scaleMv(candidate, 1, refFrame))
        }
        if (done) break
      }
    }
    if (!done && state.usePrevFrameMvs && state.prevFrameMvs) {
      const prev = state.prevFrameMvs[mi.miRow * miCols + mi.miCol]
      if (prev) {
        if (prev.refFrame[0] !== refFrame && prev.refFrame[0] > INTRA_FRAME) {
          const mv = { ...prev.mv[0] }
          const sb = header.refSignBias[prev.refFrame[0] - 1] ?? 0
          const tb = header.refSignBias[refFrame - 1] ?? 0
          if (sb !== tb) { mv.row = -mv.row; mv.col = -mv.col }
          add(mv)
        }
        if (!done && prev.refFrame[1] > INTRA_FRAME && prev.refFrame[1] !== refFrame) {
          const m0 = prev.mv[0]
          const m1 = prev.mv[1]
          if (m0.row !== m1.row || m0.col !== m1.col) {
            const mv = { ...m1 }
            const sb = header.refSignBias[prev.refFrame[1] - 1] ?? 0
            const tb = header.refSignBias[refFrame - 1] ?? 0
            if (sb !== tb) { mv.row = -mv.row; mv.col = -mv.col }
            add(mv)
          }
        }
      }
    }
    if (!done) count = mode === NEARMV ? 2 : 1
    for (let j = 0; j < count; j++) list[j] = clampMvRef(list[j]!, mi.bw, mi.bh, mi.miRow, mi.miCol)
    return { list, count }
  }

  const appendSub8x8Mv = (
    tile: TileState,
    mi: Vp9DecodedBlock,
    bMode: number,
    block: number,
    ref: number,
  ): { row: number; col: number } => {
    const mvList = () => findMvRefs(tile, mi, bMode, ref === 0 ? mi.refFrame : (mi.refFrame2 ?? -1), block)
    const bmi = ref === 0 ? mi.bmiMvs : mi.bmiMvs2
    if (block === 0) {
      const { list, count } = mvList()
      return { ...list[count - 1]! }
    }
    if (block === 1 || block === 2) {
      if (bMode === NEARESTMV) return { ...(bmi[0] ?? { row: 0, col: 0 }) }
      const { list } = mvList()
      for (let n = 0; n < 2; n++) {
        const candidate = list[n]!
        const base = bmi[0] ?? { row: 0, col: 0 }
        if (candidate.row !== base.row || candidate.col !== base.col) return { ...candidate }
      }
      return { row: 0, col: 0 }
    }
    if (bMode === NEARESTMV) return { ...(bmi[2] ?? { row: 0, col: 0 }) }
    const b2 = bmi[2] ?? { row: 0, col: 0 }
    const b1 = bmi[1] ?? { row: 0, col: 0 }
    const b0 = bmi[0] ?? { row: 0, col: 0 }
    if (b2.row !== b1.row || b2.col !== b1.col) return { ...b1 }
    if (b2.row !== b0.row || b2.col !== b0.col) return { ...b0 }
    const { list } = mvList()
    for (let n = 0; n < 2; n++) {
      const candidate = list[n]!
      if (candidate.row !== b2.row || candidate.col !== b2.col) return { ...candidate }
    }
    return { row: 0, col: 0 }
  }

  const readMvComponent = (
    tile: TileState,
    comp: import('./state').Vp9NmvComponent,
    useHp: boolean,
    context: string,
  ): number => {
    const sign = tile.dec.decision(comp.sign, `${context} sign`)
    const mvClass = tile.dec.tree(VP9_MV_CLASS_TREE, comp.classes, `${context} class`)
    const class0 = mvClass === 0
    let d = 0
    let mag = 0
    if (class0) {
      d = tile.dec.decision(comp.class0[0]!, `${context} class0 bit`)
    } else {
      const n = mvClass
      for (let i = 0; i < n; i++) d |= tile.dec.decision(comp.bits[i]!, `${context} bit ${i}`) << i
      mag = 2 << (mvClass + 2)
    }
    const fpProbs = class0 ? comp.class0Fp[d]! : comp.fp
    const fr = tile.dec.tree(VP9_MV_FP_TREE, fpProbs, `${context} fp`)
    const hp = useHp ? tile.dec.decision(class0 ? comp.class0Hp : comp.hp, `${context} hp`) : 1
    mag += ((d << 3) | (fr << 1) | hp) + 1
    return sign ? -mag : mag
  }

  const readMv = (
    tile: TileState,
    ref: { row: number; col: number },
    context: string,
  ): { row: number; col: number } => {
    const joint = tile.dec.tree(VP9_MV_JOINT_TREE, fc.nmv.joints, `${context} joint`)
    const useHp = header.allowHighPrecisionMv && Math.abs(ref.row) < 64 && Math.abs(ref.col) < 64
    const diff = { row: 0, col: 0 }
    if (joint === 2 || joint === 3) diff.row = readMvComponent(tile, fc.nmv.comps[0]!, useHp, `${context} row`)
    if (joint === 1 || joint === 3) diff.col = readMvComponent(tile, fc.nmv.comps[1]!, useHp, `${context} col`)
    incrementVp9MvCounts(counts, joint, diff)
    return { row: ref.row + diff.row, col: ref.col + diff.col }
  }

  const assignMv = (
    tile: TileState,
    mode: number,
    refMvs: { row: number; col: number }[],
    nearNearest: { row: number; col: number }[],
    isCompound: boolean,
    context: string,
  ): { mv: { row: number; col: number }[]; ok: boolean } => {
    const out = [{ row: 0, col: 0 }, { row: 0, col: 0 }]
    if (mode === NEWMV) {
      for (let ref = 0; ref < 1 + (isCompound ? 1 : 0); ref++) {
        out[ref] = readMv(tile, refMvs[ref]!, `${context} ref${ref}`)
        if (out[ref]!.row <= -16384 || out[ref]!.row >= 16383 || out[ref]!.col <= -16384 || out[ref]!.col >= 16383) {
          return { mv: out, ok: false }
        }
      }
    } else if (mode === NEARMV || mode === NEARESTMV) {
      for (let ref = 0; ref < 2; ref++) out[ref] = { ...nearNearest[ref]! }
    } else if (mode === ZEROMV) {
      out[0] = { row: 0, col: 0 }
      out[1] = { row: 0, col: 0 }
    } else {
      return { mv: out, ok: false }
    }
    return { mv: out, ok: true }
  }

  const readInterSegment = (
    tile: TileState,
    miRow: number,
    miCol: number,
    xMis: number,
    yMis: number,
    rec: Vp9ValueRecorder,
  ): { segmentId: number; segIdPredicted: boolean } => {
    const seg = header.segmentation
    if (!seg.enabled) return { segmentId: 0, segIdPredicted: false }
    let predicted = 0
    if (state.lastSegmentMap) {
      let min = 7
      for (let y = 0; y < yMis; y++) {
        for (let x = 0; x < xMis; x++) {
          min = Math.min(min, state.lastSegmentMap[(miRow + y) * miCols + miCol + x] ?? 0)
        }
      }
      predicted = min
    }
    if (!seg.updateMap) {
      for (let y = 0; y < yMis; y++) {
        for (let x = 0; x < xMis; x++) {
          segmentMap[(miRow + y) * miCols + miCol + x] = state.lastSegmentMap?.[(miRow + y) * miCols + miCol + x] ?? 0
        }
      }
      return { segmentId: predicted, segIdPredicted: false }
    }
    let segmentId = predicted
    let segIdPredicted = false
    if (seg.temporalUpdate) {
      const above = getAboveMi(miRow, miCol)
      const left = getLeftMi(tile, miRow, miCol)
      const ctx = (above?.segIdPredicted ? 1 : 0) + (left?.segIdPredicted ? 1 : 0)
      const start = rec.start()
      segIdPredicted = tile.dec.decision(seg.predProbs[ctx]!, `segment predicted ${ctx}`) === 1
      rec.push('segment predicted', `${segIdPredicted}`, `temporal segment context ${ctx}`, start)
      if (!segIdPredicted) {
        const start2 = rec.start()
        segmentId = tile.dec.tree(
          [2, 4, 6, 8, 10, 12, 0, -1, -2, -3, -4, -5, -6, -7],
          seg.treeProbs,
          'segment id',
        )
        rec.push('segment', `${segmentId}`, 'segment-tree read', start2)
      }
    } else {
      const start = rec.start()
      segmentId = tile.dec.tree(
        [2, 4, 6, 8, 10, 12, 0, -1, -2, -3, -4, -5, -6, -7],
        seg.treeProbs,
        'segment id',
      )
      rec.push('segment', `${segmentId}`, 'segment-tree read', start)
    }
    for (let y = 0; y < yMis; y++) {
      for (let x = 0; x < xMis; x++) segmentMap[(miRow + y) * miCols + miCol + x] = segmentId
    }
    return { segmentId, segIdPredicted }
  }

  const readRefFrames = (
    tile: TileState,
    mi: Vp9DecodedBlock,
    above: Vp9DecodedBlock | null,
    left: Vp9DecodedBlock | null,
    rec: Vp9ValueRecorder,
  ): { refFrame: number; refFrame2: number } => {
    const seg = header.segmentation
    if (segFeatureActive(seg, mi.segmentId, SEG_LVL_REF_FRAME)) {
      return { refFrame: segFeatureValue(seg, mi.segmentId, SEG_LVL_REF_FRAME), refFrame2: -1 }
    }
    const comp = vp9CompoundReferences(header.refSignBias)
    let mode = options.compressed.referenceMode
    if (mode === 2) {
      const ctx = referenceModeContext(above, left, comp.fixed)
      const start = rec.start()
      mode = tile.dec.decision(fc.compInterProb[ctx]!, `reference mode ${ctx}`)
      counts.compInter[ctx]![mode]!++
      rec.push('reference mode', mode ? 'compound' : 'single', `comp inter context ${ctx}`, start)
    }
    if (mode === 1) {
      const ctx = compRefContext(above, left, header.refSignBias, comp.fixed, comp.variable)
      const start = rec.start()
      const bit = tile.dec.decision(fc.compRefProb[ctx]!, `compound ref ${ctx}`)
      counts.compRef[ctx]![bit]!++
      rec.push('compound ref', `${bit}`, `comp ref context ${ctx}`, start)
      const idx = header.refSignBias[comp.fixed - 1] ?? 0
      const refs = [0, 0]
      refs[idx] = comp.fixed
      refs[idx ? 0 : 1] = comp.variable[bit]!
      return { refFrame: refs[0]!, refFrame2: refs[1]! }
    }
    const ctx0 = singleRefContextP1(above, left)
    const start0 = rec.start()
    const bit0 = tile.dec.decision(fc.singleRefProb[ctx0]![0]!, `single ref p1 ${ctx0}`)
    counts.singleRef[ctx0]![0]![bit0]!++
    rec.push('single ref', bit0 ? 'not last' : 'last', `single ref p1 context ${ctx0}`, start0)
    if (!bit0) return { refFrame: LAST, refFrame2: -1 }
    const ctx1 = singleRefContextP2(above, left)
    const start1 = rec.start()
    const bit1 = tile.dec.decision(fc.singleRefProb[ctx1]![1]!, `single ref p2 ${ctx1}`)
    counts.singleRef[ctx1]![1]![bit1]!++
    rec.push('single ref', bit1 ? 'altref' : 'golden', `single ref p2 context ${ctx1}`, start1)
    return { refFrame: bit1 ? ALTREF : GOLDEN, refFrame2: -1 }
  }

  const readInterMode = (
    tile: TileState,
    ctx: number,
    context: string,
  ): number => {
    const mode = tile.dec.tree(VP9_INTER_MODE_TREE, fc.interModeProbs[ctx]!, context) + NEARESTMV
    counts.interMode[ctx]![mode - NEARESTMV]!++
    return mode
  }

  const getModeContext = (
    tile: TileState,
    miRow: number,
    miCol: number,
    bsize: number,
  ): number => {
    const search = VP9_MV_REF_BLOCKS[bsize]!
    let counter = 0
    for (let i = 0; i < 2; i++) {
      const pos = search[i]!
      if (!isInside(tile, miRow, miCol, pos[0]!, pos[1]!)) continue
      const candidate = miGrid[(miRow + pos[0]!) * miCols + miCol + pos[1]!]
      if (candidate) counter += VP9_MODE_2_COUNTER[candidate.mode] ?? 0
    }
    return VP9_COUNTER_TO_CONTEXT[counter] ?? 0
  }

  const readInterBlockModeInfo = (
    tile: TileState,
    mi: Vp9DecodedBlock,
    above: Vp9DecodedBlock | null,
    left: Vp9DecodedBlock | null,
    rec: Vp9ValueRecorder,
  ): void => {
    const bsize = mi.bsize
    const refs = readRefFrames(tile, mi, above, left, rec)
    mi.refFrame = refs.refFrame
    mi.refFrame2 = refs.refFrame2
    mi.isInter = true
    const isCompound = refs.refFrame2 > INTRA_FRAME
    const interModeCtx = getModeContext(tile, mi.miRow, mi.miCol, bsize)
    if (segFeatureActive(header.segmentation, mi.segmentId, SEG_LVL_SKIP)) {
      mi.mode = ZEROMV
      if (bsize < 3) throw new Error('VP9 segment skip feature on a sub-8×8 block')
    } else if (bsize >= 3) {
      const start = rec.start()
      mi.mode = readInterMode(tile, interModeCtx, 'inter mode')
      rec.push('inter mode', ['NEARESTMV', 'NEARMV', 'ZEROMV', 'NEWMV'][mi.mode - NEARESTMV] ?? `${mi.mode}`, `mode context ${interModeCtx}`, start)
    }
    if (header.interpolationFilter === 4) {
      const ctx = switchableInterpContext(above, left)
      const start = rec.start()
      mi.interpolationFilter = tile.dec.tree(VP9_SWITCHABLE_INTERP_TREE, fc.switchableInterpProb[ctx]!, 'switchable interp')
      counts.switchableInterp[ctx]![mi.interpolationFilter]!++
      rec.push('interpolation', ['eighttap', 'smooth', 'sharp', 'bilinear'][mi.interpolationFilter] ?? `${mi.interpolationFilter}`, `switchable context ${ctx}`, start)
    } else {
      mi.interpolationFilter = header.interpolationFilter
    }
    if (bsize < 3) {
      const num4x4w = mi.bsize === 0 || mi.bsize === 1 ? 1 : 2
      const num4x4h = mi.bsize === 0 || mi.bsize === 2 ? 1 : 2
      let bMode = NEARESTMV
      let gotMvRefsForNew = false
      const bestRefMvs = [{ row: 0, col: 0 }, { row: 0, col: 0 }]
      const bestSub8 = [{ row: 0, col: 0 }, { row: 0, col: 0 }]
      for (let idy = 0; idy < 2; idy += num4x4h) {
        for (let idx = 0; idx < 2; idx += num4x4w) {
          const j = idy * 2 + idx
          const start = rec.start()
          bMode = readInterMode(tile, interModeCtx, `inter mode sub ${j}`)
          mi.bmiModes[j] = bMode
          rec.push(`inter mode #${j}`, ['NEARESTMV', 'NEARMV', 'ZEROMV', 'NEWMV'][bMode - NEARESTMV] ?? `${bMode}`, `sub-block ${j}`, start)
          if (bMode === NEARESTMV || bMode === NEARMV) {
            for (let ref = 0; ref < 1 + (isCompound ? 1 : 0); ref++) {
              bestSub8[ref] = appendSub8x8Mv(tile, mi, bMode, j, ref)
            }
          } else if (bMode === NEWMV && !gotMvRefsForNew) {
            for (let ref = 0; ref < 1 + (isCompound ? 1 : 0); ref++) {
              const refFrame = ref === 0 ? mi.refFrame : (mi.refFrame2 ?? -1)
              const { list } = findMvRefs(tile, mi, NEWMV, refFrame, -1)
              bestRefMvs[ref] = lowerMvPrecision(list[0]!)
            }
            gotMvRefsForNew = true
          }
          const assigned = assignMv(tile, bMode, bestRefMvs, bestSub8, isCompound, `sub ${j}`)
          if (!assigned.ok) throw new Error('VP9 invalid sub-8×8 motion vector')
          mi.bmiMvs[j] = assigned.mv[0]!
          mi.bmiMvs2[j] = assigned.mv[1]!
          if (num4x4h === 2) {
            mi.bmiMvs[j + 2] = { ...assigned.mv[0]! }
            mi.bmiMvs2[j + 2] = { ...assigned.mv[1]! }
          }
          if (num4x4w === 2) {
            mi.bmiMvs[j + 1] = { ...assigned.mv[0]! }
            mi.bmiMvs2[j + 1] = { ...assigned.mv[1]! }
          }
        }
      }
      mi.mode = bMode
      mi.mv = { ...mi.bmiMvs[3]! }
      mi.mv2 = { ...mi.bmiMvs2[3]! }
    } else {
      const bestRefMvs = [{ row: 0, col: 0 }, { row: 0, col: 0 }]
      if (mi.mode !== ZEROMV) {
        for (let ref = 0; ref < 1 + (isCompound ? 1 : 0); ref++) {
          const refFrame = ref === 0 ? mi.refFrame : (mi.refFrame2 ?? -1)
          const { list, count } = findMvRefs(tile, mi, mi.mode, refFrame, -1)
          bestRefMvs[ref] = lowerMvPrecision(list[count - 1]!)
        }
      }
      const assigned = assignMv(tile, mi.mode, bestRefMvs, bestRefMvs, isCompound, 'block')
      if (!assigned.ok) throw new Error('VP9 invalid motion vector')
      mi.mv = assigned.mv[0]!
      mi.mv2 = assigned.mv[1]!
    }
  }

  const readIntraInInterFrame = (
    tile: TileState,
    mi: Vp9DecodedBlock,
    rec: Vp9ValueRecorder,
  ): void => {
    if (mi.bsize < 3) {
      if (mi.bsize === 0) {
        for (let i = 0; i < 4; i++) {
          const start = rec.start()
          mi.bmiModes[i] = tile.dec.tree(VP9_INTRA_MODE_TREE, fc.yModeProbs[0]!, `intra y ${i}`)
          counts.yMode[0]![mi.bmiModes[i]!]++
          rec.push(`Y mode #${i}`, INTRA_MODE_NAMES[mi.bmiModes[i]!] ?? `${mi.bmiModes[i]}`, `4×4 sub-block ${i}`, start)
        }
        mi.mode = mi.bmiModes[3]!
      } else if (mi.bsize === 1) {
        let start = rec.start()
        const m0 = tile.dec.tree(VP9_INTRA_MODE_TREE, fc.yModeProbs[0]!, 'intra y left')
        counts.yMode[0]![m0]++
        mi.bmiModes[0] = m0
        mi.bmiModes[2] = m0
        rec.push('Y mode left', INTRA_MODE_NAMES[m0] ?? `${m0}`, '4×8 left', start)
        start = rec.start()
        const m1 = tile.dec.tree(VP9_INTRA_MODE_TREE, fc.yModeProbs[0]!, 'intra y right')
        counts.yMode[0]![m1]++
        rec.push('Y mode right', INTRA_MODE_NAMES[m1] ?? `${m1}`, '4×8 right', start)
        mi.bmiModes = [m0, m1, m0, m1]
        mi.mode = m1
      } else {
        let start = rec.start()
        const m0 = tile.dec.tree(VP9_INTRA_MODE_TREE, fc.yModeProbs[0]!, 'intra y top')
        counts.yMode[0]![m0]++
        mi.bmiModes[0] = m0
        mi.bmiModes[1] = m0
        rec.push('Y mode top', INTRA_MODE_NAMES[m0] ?? `${m0}`, '8×4 top', start)
        start = rec.start()
        const m1 = tile.dec.tree(VP9_INTRA_MODE_TREE, fc.yModeProbs[0]!, 'intra y bottom')
        counts.yMode[0]![m1]++
        rec.push('Y mode bottom', INTRA_MODE_NAMES[m1] ?? `${m1}`, '8×4 bottom', start)
        mi.bmiModes = [m0, m0, m1, m1]
        mi.mode = m1
      }
    } else {
      const sizeGroup = VP9_SIZE_GROUP_LOOKUP[mi.bsize] ?? 0
      const start = rec.start()
      mi.mode = tile.dec.tree(VP9_INTRA_MODE_TREE, fc.yModeProbs[sizeGroup]!, 'intra y')
      counts.yMode[sizeGroup]![mi.mode]++
      mi.bmiModes = [mi.mode, mi.mode, mi.mode, mi.mode]
      rec.push('Y mode', INTRA_MODE_NAMES[mi.mode] ?? `${mi.mode}`, `size group ${sizeGroup}`, start)
    }
    const start = rec.start()
    mi.uvMode = tile.dec.tree(VP9_INTRA_MODE_TREE, fc.uvModeProbs[mi.mode]!, 'intra uv')
    counts.uvMode[mi.mode]![mi.uvMode]++
    rec.push('UV mode', INTRA_MODE_NAMES[mi.uvMode] ?? `${mi.uvMode}`, 'chroma mode', start)
    mi.interpolationFilter = 3
    mi.refFrame = INTRA_FRAME
    mi.refFrame2 = -1
    mi.isInter = false
  }

  const decodeBlock = (
    tile: TileState,
    miRow: number,
    miCol: number,
    bsize: number,
    bwl: number,
    bhl: number,
  ): void => {
    const bw = 1 << (bwl - 1)
    const bh = 1 << (bhl - 1)
    const xMis = Math.min(bw, miCols - miCol)
    const yMis = Math.min(bh, miRows - miRow)
    const above = getAboveMi(miRow, miCol)
    const left = getLeftMi(tile, miRow, miCol)
    const blockIndex = blocks.length
    const rec = new Vp9ValueRecorder(tile.dec)
    const intraSyntax = isKey || header.intraOnly
    let segmentId: number
    let segIdPredicted = false
    if (intraSyntax) {
      segmentId = readSegment(tile, miRow, miCol, xMis, yMis, rec)
    } else {
      const seg = readInterSegment(tile, miRow, miCol, xMis, yMis, rec)
      segmentId = seg.segmentId
      segIdPredicted = seg.segIdPredicted
    }
    const skip = readSkip(tile, segmentId, above, left, rec)
    let isInter = false
    if (!intraSyntax) {
      if (segFeatureActive(header.segmentation, segmentId, SEG_LVL_REF_FRAME)) {
        isInter = segFeatureValue(header.segmentation, segmentId, SEG_LVL_REF_FRAME) !== INTRA_FRAME
      } else {
        const ctx = intraInterContext(above, left)
        const start = rec.start()
        isInter = tile.dec.decision(fc.intraInterProb[ctx]!, `intra/inter ${ctx}`) === 1
        counts.intraInter[ctx]![isInter ? 1 : 0]!++
        rec.push('block type', isInter ? 'inter' : 'intra', `intra/inter context ${ctx}`, start)
      }
    }
    const txSize = readTxSize(
      tile,
      { bsize } as Vp9DecodedBlock,
      above,
      left,
      !skip || !isInter,
    )
    const modeInfo: Vp9DecodedBlock = {
      miRow,
      miCol,
      bsize,
      bw,
      bh,
      segmentId,
      skip,
      txSize,
      txType: 0,
      isInter,
      refFrame: isInter ? LAST : INTRA_FRAME,
      refFrame2: NO_REF_FRAME,
      mode: 0,
      uvMode: 0,
      mv: { row: 0, col: 0 },
      mv2: { row: 0, col: 0 },
      interpolationFilter: 3,
      blockIndex,
      bmiModes: [0, 0, 0, 0],
      bmiMvs: [],
      bmiMvs2: [],
      segIdPredicted,
      dequant: dequantForSegment(segmentId),
      residuals: [],
      modeStepIndex: steps.length,
      tokenStepIndex: steps.length,
    }

    if (intraSyntax) {
    if (bsize < 3) {
      if (bsize === 0) {
        for (let i = 0; i < 4; i++) {
          const start = rec.start()
          const m = readIntraMode(
            tile,
            VP9_KF_Y_MODE_PROB[aboveBlockMode(modeInfo, above, i)]![leftBlockMode(modeInfo, left, i)]!,
            `luma mode 4×4 #${i}`,
          )
          modeInfo.bmiModes[i] = m
          rec.push(`Y mode #${i}`, INTRA_MODE_NAMES[m] ?? `${m}`, `4×4 sub-block ${i}`, start)
        }
        modeInfo.mode = modeInfo.bmiModes[3]!
      } else if (bsize === 1) {
        let start = rec.start()
        const m0 = readIntraMode(
          tile,
          VP9_KF_Y_MODE_PROB[aboveBlockMode(modeInfo, above, 0)]![leftBlockMode(modeInfo, left, 0)]!,
          'luma mode 4×8 left',
        )
        modeInfo.bmiModes[0] = m0
        modeInfo.bmiModes[2] = m0
        rec.push('Y mode left', INTRA_MODE_NAMES[m0] ?? `${m0}`, '4×8 left pair', start)
        start = rec.start()
        const m1 = readIntraMode(
          tile,
          VP9_KF_Y_MODE_PROB[aboveBlockMode(modeInfo, above, 1)]![leftBlockMode(modeInfo, left, 1)]!,
          'luma mode 4×8 right',
        )
        rec.push('Y mode right', INTRA_MODE_NAMES[m1] ?? `${m1}`, '4×8 right pair', start)
        modeInfo.bmiModes = [m0, m1, m0, m1]
        modeInfo.mode = m1
      } else {
        let start = rec.start()
        const m0 = readIntraMode(
          tile,
          VP9_KF_Y_MODE_PROB[aboveBlockMode(modeInfo, above, 0)]![leftBlockMode(modeInfo, left, 0)]!,
          'luma mode 8×4 top',
        )
        modeInfo.bmiModes[0] = m0
        modeInfo.bmiModes[1] = m0
        rec.push('Y mode top', INTRA_MODE_NAMES[m0] ?? `${m0}`, '8×4 top pair', start)
        start = rec.start()
        const m1 = readIntraMode(
          tile,
          VP9_KF_Y_MODE_PROB[aboveBlockMode(modeInfo, above, 2)]![leftBlockMode(modeInfo, left, 2)]!,
          'luma mode 8×4 bottom',
        )
        rec.push('Y mode bottom', INTRA_MODE_NAMES[m1] ?? `${m1}`, '8×4 bottom pair', start)
        modeInfo.bmiModes = [m0, m0, m1, m1]
        modeInfo.mode = m1
      }
    } else {
      const start = rec.start()
      const aboveMode = aboveBlockMode(modeInfo, above, 0)
      const leftMode = leftBlockMode(modeInfo, left, 0)
      modeInfo.mode = readIntraMode(
        tile,
        VP9_KF_Y_MODE_PROB[aboveMode]![leftMode]!,
        'luma mode',
      )
      modeInfo.bmiModes = [modeInfo.mode, modeInfo.mode, modeInfo.mode, modeInfo.mode]
      rec.push(
        'Y mode',
        INTRA_MODE_NAMES[modeInfo.mode] ?? `${modeInfo.mode}`,
        `above ${INTRA_MODE_NAMES[aboveMode] ?? aboveMode}, left ${INTRA_MODE_NAMES[leftMode] ?? leftMode}`,
        start,
      )
    }
    const uvStart = rec.start()
    modeInfo.uvMode = readIntraMode(
      tile,
      VP9_KF_UV_MODE_PROB[modeInfo.mode]!,
      'chroma mode',
    )
    rec.push(
      'UV mode',
      INTRA_MODE_NAMES[modeInfo.uvMode] ?? `${modeInfo.uvMode}`,
      `chroma mode (luma ${INTRA_MODE_NAMES[modeInfo.mode] ?? modeInfo.mode})`,
      uvStart,
    )
    modeInfo.txType = intraModeToTxType(modeInfo.mode)
    } else if (modeInfo.isInter) {
      readInterBlockModeInfo(tile, modeInfo, above, left, rec)
      modeInfo.txType = 0
    } else {
      readIntraInInterFrame(tile, modeInfo, rec)
      modeInfo.txType = 0
    }

    // Fill the MI grid cells this block owns.
    for (let y = 0; y < yMis; y++) {
      for (let x = 0; x < xMis; x++) miGrid[(miRow + y) * miCols + miCol + x] = modeInfo
    }

    // The mode step's byte span is the bytes its bools pulled.
    const modeStep: Vp9BlockStep = {
      type: 'vp9:block',
      category: 'vp9',
      ...tile.dec.collectedSpan(),
      miRow,
      miCol,
      bsize,
      segmentId,
      skip,
      txSize,
      txType: modeInfo.txType,
      isInter: modeInfo.isInter,
      refFrame: modeInfo.refFrame,
      refFrame2: (modeInfo.refFrame2 ?? -1) > 0 ? modeInfo.refFrame2 : undefined,
      mode: modeInfo.mode,
      uvMode: modeInfo.uvMode,
      mv: modeInfo.mv,
      mv2: modeInfo.mv2,
      interpolationFilter: modeInfo.interpolationFilter,
      subModes: bsize < 3 ? [...modeInfo.bmiModes] : undefined,
      values: rec.rows.map((r) => ({ ...r })),
      bools: [],
    }
    const withBoolStep = withBools(modeStep, tile.dec)
    modeInfo.modeStepIndex = steps.length
    steps.push(withBoolStep)
    modeInfo.tokenStepIndex = steps.length

    if (skip) {
      // A skipped block clears the entropy contexts over its full
      // plane footprint.
      for (let plane = 0; plane < 3; plane++) {
        const ss = plane > 0 ? 1 : 0
        const aboveBase = (miCol * 2) >> ss
        const leftBase = ((miRow * 2) & 15) >> ss
        const n4w = (bw << 1) >> ss
        const n4h = (bh << 1) >> ss
        aboveContext[plane]!.fill(0, aboveBase, aboveBase + n4w)
        tile.leftContext[plane]!.fill(0, leftBase, leftBase + n4h)
      }
    } else {
      const captureBools = options.tokenBoolTarget?.blockIndex === blockIndex
      tile.dec.quiet = !captureBools
      modeInfo.tokenStepIndex = steps.length
      modeInfo.residuals = decodeVp9BlockTokens({
        dec: tile.dec,
        coefProbs: fc.coefProbs,
        aboveContext,
        leftContext: tile.leftContext,
        miRow,
        miCol,
        miRows,
        miCols,
        bsize,
        segmentId,
        isInter: modeInfo.isInter,
        lossless: header.quant.lossless,
        txSize,
        mode: modeInfo.mode,
        uvMode: modeInfo.uvMode ?? 0,
        bmiModes: modeInfo.bmiModes,
        dequant: modeInfo.dequant,
        blockIndex,
        steps,
        counts,
        onToken: captureBools ? options.tokenBoolTarget!.onToken : undefined,
      })
      tile.dec.quiet = false
      residuals.push(...modeInfo.residuals)
    }
    blocks.push(modeInfo)
  }

  const decodePartition = (
    tile: TileState,
    miRow: number,
    miCol: number,
    bsize: number,
    n4x4L2: number,
  ): void => {
    if (miRow >= miRows || miCol >= miCols) return
    const n8x8L2 = n4x4L2 - 1
    const num8 = 1 << n8x8L2
    const hbs = num8 >> 1
    const hasRows = miRow + hbs < miRows
    const hasCols = miCol + hbs < miCols
    const { partition, context } = readPartition(tile, miRow, miCol, hasRows, hasCols, n8x8L2)
    const subsize = VP9_SUBSIZE_LOOKUP[partition]?.[bsize] ?? 13
    const partStep: Vp9PartitionStep = {
      type: 'vp9:partition',
      category: 'vp9',
      ...tile.dec.collectedSpan(),
      miRow,
      miCol,
      bsize,
      partition,
      context,
      values: [{
        field: 'partition',
        value: PARTITION_NAMES[partition] ?? `${partition}`,
        meaning: `context ${context}, ${hasRows ? 'rows' : 'bottom'}${hasCols ? '+cols' : ' right'} available`,
        boolStart: 0,
        boolEnd: 0,
      }],
      bools: [],
    }
    const partitionWithBools = withBools(partStep, tile.dec)
    if (partitionWithBools.values?.[0]) {
      partitionWithBools.values[0].boolEnd = partitionWithBools.bools.length
    }
    steps.push(partitionWithBools)
    if (hbs === 0) {
      decodeBlock(tile, miRow, miCol, subsize, 1, 1)
    } else {
      switch (partition) {
        case PARTITION_NONE:
          decodeBlock(tile, miRow, miCol, subsize, n4x4L2, n4x4L2)
          break
        case PARTITION_HORZ:
          decodeBlock(tile, miRow, miCol, subsize, n4x4L2, n8x8L2)
          if (hasRows) decodeBlock(tile, miRow + hbs, miCol, subsize, n4x4L2, n8x8L2)
          break
        case PARTITION_VERT:
          decodeBlock(tile, miRow, miCol, subsize, n8x8L2, n4x4L2)
          if (hasCols) decodeBlock(tile, miRow, miCol + hbs, subsize, n8x8L2, n4x4L2)
          break
        case PARTITION_SPLIT:
          decodePartition(tile, miRow, miCol, subsize, n8x8L2)
          decodePartition(tile, miRow, miCol + hbs, subsize, n8x8L2)
          decodePartition(tile, miRow + hbs, miCol, subsize, n8x8L2)
          decodePartition(tile, miRow + hbs, miCol + hbs, subsize, n8x8L2)
          break
      }
    }
    if (bsize >= 3 && (bsize === 3 || partition !== PARTITION_SPLIT)) {
      updatePartitionContext(tile, miRow, miCol, subsize, num8)
    }
  }

  // libvpx decodes in (tile row, superblock row, tile column, superblock
  // column) order: left contexts reset per tile per SB row, above
  // contexts are frame-global per column.
  for (let tr = 0; tr < header.tileInfo.tileRows; tr++) {
    const rowStart = header.tileInfo.miRowStarts[tr]!
    const rowEnd = header.tileInfo.miRowEnds[tr]!
    for (let miRow = rowStart; miRow < rowEnd; miRow += 8) {
      for (let tc = 0; tc < header.tileInfo.tileCols; tc++) {
        const tile = tiles[tr * header.tileInfo.tileCols + tc]!
        tile.leftSeg.fill(0)
        for (const plane of tile.leftContext) plane.fill(0)
        for (let miCol = tile.miColStart; miCol < tile.miColEnd; miCol += 8) {
          decodePartition(tile, miRow, miCol, 12, 4)
        }
      }
    }
  }

  return { blocks, miGrid, segmentMap, residuals, tileBuffers, steps, counts }
}

// Inter-frame reference/loop-filter constants are named here for the
// mode-info shape; the inter branch uses them as it lands.
void LAST_FRAME
void GOLDEN_FRAME
void ALTREF_FRAME
void SEG_LVL_ALT_LF
void SEG_LVL_REF_FRAME