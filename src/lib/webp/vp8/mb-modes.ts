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
import type { DecodeStep, Vp8MbStep, Vp8RowStep, Vp8TokenStep } from '../../steps'
import type { Vp8FrameHeader, Vp8HeaderResult } from './frame-header'
import { decodeVp8FrameHeader } from './frame-header'
import { Vp8BoolDecoder, withBools, type Vp8BoolSnapshot } from './bool-decoder'
import { Vp8ValueRecorder } from './values'

/** MB_PREDICTION_MODE SPLITMV (libvpx blockd.h) — an inter-only
 *  mode; it shares the 4×4 token shape with B_PRED (no Y2 block). */
const SPLITMV = 9
import { buildBands, parseResiduals, type Vp8MbData, type Vp8NzState } from './tokens'
import { planesToRgba, Vp8FrameReconstructor, type Vp8Planes } from './reconstruct'
import {
  AC_QLOOKUP,
  BMODE_NAMES,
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
  /** Inter frames: the reference frame (0 intra, 1 last, 2 golden,
   *  3 alt-ref). Undefined on a keyframe. */
  refFrame?: number
  /** Inter frames: the MB's motion vector (1/8 px). */
  mv?: { row: number; col: number }
  /** Inter frames: the 16 sub-block MVs (SPLITMV; 1/8 px). */
  mv4?: { row: number; col: number }[]
  /** Inter frames: chroma MVs (one per MB, or four for SPLITMV). */
  uvMvs?: { row: number; col: number }[]
  /** Inter frames: the inter mode (NEARESTMV…SPLITMV). */
  interMode?: number
  /** Inter frames: SPLITMV's partition shape (libvpx MB_SPLIT_CONFIG:
   *  0 = 16×8, 1 = 8×16, 2 = 8×8, 3 = 4×4). */
  splitConfig?: number
  /** Inter frames: the MV may cross the UMV border (clamped at
   *  prediction time). */
  needClamp?: boolean
  /** The dequant factors for this MB (QIndex + segment + deltas). */
  ydc: number
  yac: number
  y2dc: number
  y2ac: number
  uvdc: number
  uvac: number
}

/** Shared context strings for the mode bools (three million records
 *  on real files — a fresh template string per record cost ~150 MB of
 *  heap; the step itself says which macroblock, so the contexts carry
 *  no coordinates). */
const SEGMENT_CTX = ['segment, node 0', 'segment, node 1']
const SKIP_CTX = 'coefficient skip'
const LUMA_TREE_CTX = Array.from({ length: 4 }, (_, i) => `luma mode, node ${i}`)
const CHROMA_TREE_CTX = Array.from({ length: 3 }, (_, i) => `chroma mode, node ${i}`)
/** [sub-block][node] — sixteen sub-blocks, nine tree nodes each. */
const SUBBLOCK_CTX: string[][] = Array.from({ length: 16 }, (_, b) =>
  Array.from({ length: 9 }, (_, n) => `4×4 #${b}, node ${n}`),
)

/** A macroblock row's starting state for the EC replay: the token
 *  decoder snapshot plus the row's nz context. Cheap (one per row)
 *  and enough to re-derive ANY macroblock's tokens in that row in
 *  O(row): restore, quietly replay the earlier macroblocks of the
 *  row (feeding nz), then record the target. */
export interface Vp8RowSnapshot {
  mbRow: number
  decoder: Vp8BoolSnapshot
  above: Uint8Array
  aboveDc: Uint8Array
  left: number
  leftDc: number
}

export interface Vp8KeyframeResult {
  header: Vp8FrameHeader
  /** The macroblocks, raster order (row-major). */
  mbs: Vp8Mb[]
  /** Partition-0 bytes consumed by header + mode decoding — a
   *  well-formed stream consumes (nearly) all of partition 0. */
  partition0BytesConsumed: number
  /** Per-MB residual data (null where the skip bit spared the MB). */
  residuals: (Vp8MbData | null)[]
  /** Bytes of each DCT partition consumed by token decoding — a
   *  well-formed stream consumes (nearly) every partition. */
  tokenBytesConsumed: number[]
  /** The reconstructed Y/U/V planes (post loop filter). */
  planes: Vp8Planes
  /** The reconstruction output BEFORE the loop filter (the exact
   *  prediction inputs — the block views' ground truth). */
  preFilter: Vp8Planes
  /** The final RGBA pixels (fancy-upsamples chroma like dwebp). */
  pixels: Uint8Array
  /** Per-row EC replay snapshots (the EC tab re-derives token bools). */
  rowSnapshots: Vp8RowSnapshot[]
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
  const readTree = (tree: readonly number[], probs: readonly number[], nodeCtx: string[]): number => {
    let i = 0
    for (;;) {
      const bit = decoder.decision(probs[i >> 1]!, nodeCtx[i >> 1]!)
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
      const values = new Vp8ValueRecorder(decoder)
      // -- the segment id (only when the map updates this frame) --
      let valueStart = values.start()
      let segmentId = 0
      if (seg.enabled && seg.updateMap) {
        // libvpx read_mb_features: a hand-rolled 2-level tree over
        // the (up to) 4 segments, gated by treeProbs 0/1/2.
        if (decoder.decision(seg.treeProbs[0]!, SEGMENT_CTX[0]!) === 1) {
          segmentId = 2 + decoder.decision(seg.treeProbs[2]!, SEGMENT_CTX[1]!)
        } else {
          segmentId = decoder.decision(seg.treeProbs[1]!, SEGMENT_CTX[1]!)
        }
      }
      values.push(
        'segment',
        `${segmentId}`,
        seg.enabled
          ? seg.updateMap
            ? 'read from the frame’s segment map tree'
            : 'inherited: the frame does not update the segment map'
          : 'segmentation is disabled — segment 0',
        valueStart,
      )

      // -- the coefficient-skip flag --
      valueStart = values.start()
      const skip = header.coeffSkipEnabled
        ? decoder.decision(header.coeffSkipFalse, SKIP_CTX) === 1
        : false
      values.push(
        'coefficient skip',
        skip ? 'skip' : 'coded',
        header.coeffSkipEnabled
          ? 'the frame’s coeffSkipFalse probability codes this MB’s residual presence'
          : 'coefficient skipping is disabled — every MB has residuals',
        valueStart,
      )

      // -- the luma mode: 16×16 (4 modes) or 4×4 (B_PRED + 16 sub-blocks) --
      valueStart = values.start()
      const ymode = readTree(KF_YMODE_TREE, KF_YMODE_PROBS, LUMA_TREE_CTX)
      values.push(
        'luma mode',
        ymode === B_PRED ? 'B_PRED (4×4)' : (YMODE_NAMES[ymode] ?? `${ymode}`),
        ymode === B_PRED
          ? 'the 16×16 tree selected B_PRED; sixteen 4×4 mode trees follow'
          : 'one 16×16 luma predictor for the whole macroblock',
        valueStart,
      )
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
          const subStart = values.start()
          const bmode = readTree(BMODE_TREE, KF_BMODE_PROBS[above]![left]!, SUBBLOCK_CTX[i]!)
          bmodes.push(bmode)
          values.push(
            `4×4 #${i}`,
            BMODE_NAMES[bmode] ?? `${bmode}`,
            `sub-block row ${i >> 2}, column ${i & 3}; the tree is selected by the above/left modes (${BMODE_NAMES[above]} / ${BMODE_NAMES[left]})`,
            subStart,
          )
        }
      }

      // -- the chroma mode (one for both U and V) --
      valueStart = values.start()
      const uvmode = readTree(UV_MODE_TREE, KF_UV_MODE_PROBS, CHROMA_TREE_CTX)
      values.push(
        'chroma mode',
        UV_MODE_NAMES[uvmode] ?? `${uvmode}`,
        'one predictor for both 8×8 chroma planes',
        valueStart,
      )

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
      // The MB's own bytes: the span its mode bools' renormalization
      // pulled (not the whole partition).
      const span = decoder.collectedSpan()
      yield withBools(
        {
          type: 'vp8:mb',
          category: 'vp8',
          bitStart: span.bitStart,
          bitEnd: span.bitEnd,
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
          values: values.rows,
        } as Vp8MbStep,
        decoder,
      )
    }
  }

  const tokenResult = yield* decodeVp8FrameBody(bytes, payloadEnd, header, mbs)
  return {
    header,
    mbs,
    partition0BytesConsumed: decoder.bytesConsumed,
    residuals: tokenResult.residuals,
    tokenBytesConsumed: tokenResult.tokenBytesConsumed,
    planes: tokenResult.planes,
    preFilter: tokenResult.preFilter,
    pixels: tokenResult.pixels,
    rowSnapshots: tokenResult.rowSnapshots,
  }
}

/**
 * S3+S4: the coefficient tokens from the DCT partitions, then the
 * whole-frame reconstruction (prediction + transforms + the loop
 * filter) and the RGBA conversion. Emits one step per macroblock's
 * tokens, one per reconstructed row, one for the final conversion.
 */
export function* decodeVp8FrameBody(
  bytes: Uint8Array,
  payloadEnd: number,
  header: Vp8FrameHeader,
  mbs: Vp8Mb[],
  inter?: import('./reconstruct').Vp8InterReconstruct,
): Generator<
  DecodeStep,
  Pick<
    Vp8KeyframeResult,
    | 'residuals'
    | 'planes'
    | 'preFilter'
    | 'pixels'
    | 'tokenBytesConsumed'
    | 'rowSnapshots'
  >
> {
  const mbW = (header.width + 15) >> 4
  const mbH = (header.height + 15) >> 4

  // The DCT partitions: sizes from the table (the last runs to the
  // chunk end). Each macroblock row reads its own partition.
  const numParts = header.partitionCount
  const partDecoders = []
  {
    let at = header.partition0End + (numParts - 1) * 3
    for (let p = 0; p < numParts; p++) {
      const size = header.partitionSizes[p + 1]!
      const dec = new Vp8BoolDecoder(bytes, at, at + size)
      dec.quiet = true // the token bools are not recorded (yet)
      partDecoders.push(dec)
      at += size
    }
  }

  const bands = buildBands(header.tokenProbs)
  const nz: Vp8NzState = {
    above: new Uint8Array(mbW),
    aboveDc: new Uint8Array(mbW),
    left: 0,
    leftDc: 0,
  }
  const rowSnapshots: Vp8RowSnapshot[] = []

  // The mode info the reconstructor wants, derived from the MB parse.
  const residuals: (Vp8MbData | null)[] = new Array(mbW * mbH).fill(null)
  // The reconstructor, created up front: rows are reconstructed IN
  // ORDER, interleaved with their token decodes (the real decoder's
  // order — a row's pixels appear right after its coefficients).
  const modeInfo = mbs.map((mb) => ({
    // The loop filter's "inner edges always" class: 4x4 intra
    // B_PRED, and the inter SPLITMV (libvpx's mode_lf_lut: SPLIT = 3,
    // B_PRED = 0 — both keep the inner-edge filters regardless of
    // the skip bit).
    isI4x4: mb.ymode === B_PRED || mb.interMode === 9,
    imodes: mb.ymode === B_PRED ? mb.bmodes : [mb.ymode],
    uvmode: mb.uvmode,
    segment: mb.segmentId,
  }))
  const reconstructor = new Vp8FrameReconstructor({
    header,
    mbW,
    mbH,
    modeInfo,
    residuals,
    bitSkips: mbs.map((mb) => mb.skip),
    inter,
  })
  // VP8 versions 2 and 3 have NO loop filter (libvpx's no_lpf from
  // vp8_setup_version), regardless of the level the header carries.
  const filterType =
    header.version >= 2 ? 0 : header.filter.level === 0 ? 0 : header.filter.type === 1 ? 1 : 2
  for (let row = 0; row < mbH; row++) {
    nz.left = 0
    nz.leftDc = 0
    const tokenDec = partDecoders[row & (numParts - 1)]!
    // The row's EC replay snapshot: taken before its first
    // macroblock's tokens.
    rowSnapshots.push({
      mbRow: row,
      decoder: tokenDec.snapshot(),
      above: nz.above.slice(),
      aboveDc: nz.aboveDc.slice(),
      left: nz.left,
      leftDc: nz.leftDc,
    })
    for (let col = 0; col < mbW; col++) {
      const mb = mbs[row * mbW + col]!
      // The token walk's is_4x4: B_PRED and SPLITMV are both 4×4
      // (no Y2 block). SPLITMV is an INTER mode whose luma has no
      // second-order DC transform — treating it as 16×16 made the
      // token decoder read a phantom Y2 block and desynced the whole
      // DCT partition.
      const isI4x4 = mb.ymode === B_PRED || mb.interMode === SPLITMV
      let res: Vp8MbData | null = null
      if (!mb.skip) {
        res = parseResiduals(
          tokenDec,
          bands,
          {
            y1: [mb.ydc, mb.yac],
            y2: [mb.y2dc, mb.y2ac],
            uv: [mb.uvdc, mb.uvac],
          },
          isI4x4,
          nz,
          col,
        )
      } else {
        // A skipped macroblock still resets its nz context.
        nz.above[col] = 0
        nz.left = 0
        if (!isI4x4) {
          nz.aboveDc[col] = 0
          nz.leftDc = 0
        }
      }
      residuals[row * mbW + col] = res
      // The tokens, one step per event (the JPEG per-coefficient
      // treatment): hot steps, descriptions derived on demand. The
      // events become the steps and are then dropped — the model's
      // residuals keep only the coefficient arrays.
      if (res) {
        for (const ev of res.events) {
          yield {
            type: 'vp8:token',
            category: 'token',
            bitStart: ev.bitStart,
            bitEnd: ev.bitEnd,
            mbRow: row,
            mbCol: col,
            plane: ev.plane,
            block: ev.block,
            kind: ev.kind,
            position: ev.position,
            value: ev.value,
            ...(ev.dequant !== undefined ? { dequant: ev.dequant } : {}),
          } as Vp8TokenStep
        }
        res.events.length = 0
      }
    }

    // This row's coefficients are in: reconstruct it (predict, add
    // the IDCT of the residuals, deblock) — its 16 pixel rows appear
    // on the Image tab right here.
    reconstructor.reconstructRow(row)
    const step: Vp8RowStep = {
      type: 'vp8:row',
      category: 'vp8',
      bitStart: header.partition0End * 8,
      bitEnd: payloadEnd * 8,
      description:
        `Reconstruct row ${row}: each macroblock's prediction + the inverse DCT of its residuals, then ` +
        (filterType === 0
          ? 'no loop filter (level 0) — the rows are final'
          : `the in-loop deblocking filter (${filterType === 1 ? 'simple' : 'normal'}, level ${header.filter.level}) smooths the block edges — rows 0–${(row + 1) * 16} are now final`),
      mbRow: row,
      filterType,
      filterLevel: header.filter.level,
    }
    yield step
  }

  // The deblocked planes → RGBA (the fancy chroma upsampling).
  const planes = reconstructor.planes
  const preFilter = reconstructor.preFilter
  const tokenBytesConsumed = partDecoders.map((d) => d.bytesConsumed)
  const pixels = planesToRgba(planes, header.width, header.height)
  yield {
    type: 'vp8:field',
    category: 'vp8',
    bitStart: header.partition0End * 8,
    bitEnd: payloadEnd * 8,
    description: `Upsample chroma (fancy) and convert YUV → RGBA: ${header.width}×${header.height} pixels`,
    bools: [],
  }
  return { residuals, planes, preFilter, pixels, tokenBytesConsumed, rowSnapshots }
}
