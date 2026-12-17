/**
 * The VP8 macroblock mode decoding (RFC 6386 §11, S2 of the lossy
 * WebP epic): per macroblock, in order — the segment id (if the
 * segment map updates), the coefficient-skip flag, the luma mode
 * (16×16 or 4×4-with-context), and the chroma mode. One step per
 * MACROBLOCK, the bool decisions inside as records.
 *
 * The luma 4×4 modes are context-coded: each sub-block's probability
 * table is picked by its above and left neighbors' modes — a
 * non-4×4 (or out-of-frame) neighbor counts as B_DC_PRED.
 */
import type { DecodeStep, Vp8MbStep } from '../../steps'
import type { Vp8FrameHeader, Vp8HeaderResult } from './frame-header'
import { decodeVp8FrameHeader } from './frame-header'
import { withBools } from './bool-decoder'
import {
  AC_QLOOKUP,
  BMODE_TREE,
  B_DC_PRED,
  B_HE_PRED,
  B_PRED,
  B_TM_PRED,
  B_VE_PRED,
  DC_QLOOKUP,
  H_PRED,
  KF_BMODE_PROBS,
  KF_UV_MODE_PROBS,
  KF_YMODE_PROBS,
  KF_YMODE_TREE,
  TM_PRED,
  UV_MODE_TREE,
  UV_MODE_NAMES,
  V_PRED,
  YMODE_NAMES,
  clampQIndex,
} from './tables'

/** One macroblock's parsed state — S3 (tokens) and S4 (pixels) build on this. */
export interface Vp8Mb {
  mbRow: number
  mbCol: number
  segmentId: number
  /** No residual tokens follow this MB in the DCT partitions. */
  skip: boolean
  ymode: number
  uvmode: number
  /** The 16 luma sub-block modes (meaningful when ymode is B_PRED). */
  bmodes: number[]
  /** The dequant factors for this MB (QIndex + segment + deltas). */
  ydc: number
  yac: number
  y2dc: number
  y2ac: number
  uvdc: number
  uvac: number
}

export interface Vp8KeyframeResult {
  header: Vp8FrameHeader
  /** The macroblocks, raster order (row-major). */
  mbs: Vp8Mb[]
  /** Partition-0 bytes consumed by header + mode decoding — a
   *  well-formed stream consumes (nearly) all of partition 0. */
  partition0BytesConsumed: number
}

/** The per-MB dequant factors (libvpx quant_common.c). */
function dequantFor(header: Vp8FrameHeader, segmentId: number): Pick<
  Vp8Mb,
  'ydc' | 'yac' | 'y2dc' | 'y2ac' | 'uvdc' | 'uvac'
> {
  const seg = header.segmentation
  let qidx = header.quant.yAc
  if (seg.enabled) {
    // featureMode 1 = absolute, 0 = delta from the base index.
    qidx =
      seg.featureMode === 1
        ? seg.quant[segmentId] ?? 0
        : header.quant.yAc + (seg.quant[segmentId] ?? 0)
    qidx = clampQIndex(qidx)
  }
  return {
    ydc: DC_QLOOKUP[clampQIndex(qidx + header.quant.yDc)]!,
    yac: AC_QLOOKUP[clampQIndex(qidx)]!,
    // Y2 (the Walsh–Hadamard DC path): double DC, ~155% AC (floored at 8).
    y2dc: DC_QLOOKUP[clampQIndex(qidx + header.quant.y2Dc)]! * 2,
    y2ac: Math.max(8, (AC_QLOOKUP[clampQIndex(qidx + header.quant.y2Ac)]! * 101581) >> 16),
    uvdc: Math.min(132, DC_QLOOKUP[clampQIndex(qidx + header.quant.uvDc)]!),
    uvac: AC_QLOOKUP[clampQIndex(qidx + header.quant.uvAc)]!,
  }
}

/**
 * Decode a whole VP8 keyframe's header + macroblock modes from a
 * chunk payload. S3 (token/residual decoding) continues from here.
 */
export function* decodeVp8Keyframe(
  bytes: Uint8Array,
  payloadStart: number,
  payloadEnd: number,
): Generator<DecodeStep, Vp8KeyframeResult> {
  const { header, decoder }: Vp8HeaderResult = yield* decodeVp8FrameHeader(
    bytes,
    payloadStart,
    payloadEnd,
  )

  const mbCols = (header.width + 15) >> 4
  const mbRows = (header.height + 15) >> 4
  const seg = header.segmentation

  /** Walk a tree: bit 0 goes left, bit 1 goes right; a positive
   *  entry is the next node's index, a negative one is -(leaf). */
  const readTree = (tree: readonly number[], probs: readonly number[], context: string): number => {
    let i = 0
    for (;;) {
      const bit = decoder.decision(probs[i >> 1]!, `${context}, node ${i >> 1}`)
      const v = bit === 1 ? tree[i + 1]! : tree[i]!
      if (v <= 0) return -v
      i = v
    }
  }

  const mbs: Vp8Mb[] = []
  /** A neighboring MB's context mode for a 4×4 sub-block: B_PRED
   *  contributes the neighbor sub-block's own mode; a 16×16 mode
   *  maps to its closest directional sub-block mode (libvpx's
   *  above_block_mode/left_block_mode). */
  const neighborCtx = (neighbor: Vp8Mb | undefined, sub: number): number => {
    if (!neighbor) return B_DC_PRED
    switch (neighbor.ymode) {
      case B_PRED:
        return neighbor.bmodes[sub]!
      case V_PRED:
        return B_VE_PRED
      case H_PRED:
        return B_HE_PRED
      case TM_PRED:
        return B_TM_PRED
      default:
        return B_DC_PRED
    }
  }
  for (let row = 0; row < mbRows; row++) {
    for (let col = 0; col < mbCols; col++) {
      // -- the segment id (only when the map updates this frame) --
      let segmentId = 0
      if (seg.enabled && seg.updateMap) {
        // libvpx read_mb_features: a hand-rolled 2-level tree over
        // the (up to) 4 segments, gated by treeProbs 0/1/2.
        if (decoder.decision(seg.treeProbs[0]!, `MB (${row},${col}) segment, node 0`) === 1) {
          segmentId = 2 + decoder.decision(seg.treeProbs[2]!, `MB (${row},${col}) segment, node 1`)
        } else {
          segmentId = decoder.decision(seg.treeProbs[1]!, `MB (${row},${col}) segment, node 1`)
        }
      }

      // -- the coefficient-skip flag --
      const skip = header.coeffSkipEnabled
        ? decoder.decision(header.coeffSkipFalse, `MB (${row},${col}) coefficient skip`) === 1
        : false

      // -- the luma mode: 16×16 (4 modes) or 4×4 (B_PRED + 16 sub-blocks) --
      const ymode = readTree(KF_YMODE_TREE, KF_YMODE_PROBS, `MB (${row},${col}) luma mode`)
      const bmodes: number[] = []
      if (ymode === B_PRED) {
        for (let i = 0; i < 16; i++) {
          // The context: the sub-block's above/left neighbors' modes,
          // crossing into the MB above (bottom row, +12) and the MB to
          // the left (right column, +3) — 16×16 neighbors contribute
          // their nearest directional sub-block mode instead.
          const above =
            i < 4
              ? row > 0
                ? neighborCtx(mbs[(row - 1) * mbCols + col], i + 12)
                : B_DC_PRED
              : bmodes[i - 4]!
          const left =
            i % 4 === 0
              ? col > 0
                ? neighborCtx(mbs[row * mbCols + col - 1], i + 3)
                : B_DC_PRED
              : bmodes[i - 1]!
          bmodes.push(
            readTree(
              BMODE_TREE,
              KF_BMODE_PROBS[above]![left]!,
              `MB (${row},${col}) 4×4 #${i} mode`,
            ),
          )
        }
      }

      // -- the chroma mode (one for both U and V) --
      const uvmode = readTree(UV_MODE_TREE, KF_UV_MODE_PROBS, `MB (${row},${col}) chroma mode`)

      const dequant = dequantFor(header, segmentId)
      const mb: Vp8Mb = {
        mbRow: row,
        mbCol: col,
        segmentId,
        skip,
        ymode,
        uvmode,
        bmodes,
        ...dequant,
      }
      mbs.push(mb)

      const ymodeText =
        ymode === B_PRED
          ? '4×4 B_PRED (16 sub-block modes)'
          : `16×16 ${YMODE_NAMES[ymode]}`
      const part = header.partition0End
      yield withBools(
        {
          type: 'vp8:mb',
          category: 'vp8',
          bitStart: (part - header.partitionSizes[0]!) * 8,
          bitEnd: part * 8,
          description:
            `MB (${row},${col}): ${ymodeText}, chroma ${UV_MODE_NAMES[uvmode]}` +
            (header.coeffSkipEnabled ? (skip ? ', no coefficients' : ', has coefficients') : '') +
            (segmentId !== 0 ? `, segment ${segmentId}` : '') +
            ` — dequant y AC ${dequant.yac}`,
          mbRow: row,
          mbCol: col,
          segmentId,
          skip,
          ymode,
          uvmode,
          ...(ymode === B_PRED ? { bmodes } : {}),
        } as Vp8MbStep,
        decoder,
      )
    }
  }

  return { header, mbs, partition0BytesConsumed: decoder.bytesConsumed }
}
