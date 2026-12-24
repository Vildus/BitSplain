/**
 * The VP8 frame header (RFC 6386 §9): the uncompressed data chunk
 * (keyframe start code, dimensions, scale codes) followed by the
 * bool-coded compressed header (segmentation, loop filter, quant
 * indices, token-probability updates) — one step per FIELD, the bool
 * decisions carried inside as records, walkable on the EC tab.
 */
import type { DecodeStep } from '../../steps'
import type { Vp8DecoderState } from './state'
import { withBools, Vp8BoolDecoder } from './bool-decoder'
import {
  COEF_UPDATE_PROBS,
  DEFAULT_TOKEN_PROBS,
  UV_MODE_PROBS,
  YMODE_PROBS,
} from './tables'
import { VP8_DEFAULT_MV_CONTEXT, VP8_MV_UPDATE_PROBS } from './inter-tables'

/** MV probabilities per component (RFC 6386: 1 short + 1 sign +
 *  7 short-tree + 10 long-bit). */
const MV_PROB_COUNT = 19
const DEFAULT_MV_CONTEXT = VP8_DEFAULT_MV_CONTEXT

/** The parsed header — everything S2+ needs. */
export interface Vp8FrameHeader {
  width: number
  height: number
  horizontalScale: number
  verticalScale: number
  colorSpace: number
  clamping: number
  segmentation: {
    enabled: boolean
    updateMap: boolean
    /** The feature data (quant/filter values) was rewritten this
     *  frame — otherwise it is INHERITED from the previous frame
     *  (inter only; a keyframe resets). */
    updateFeatures: boolean
    featureMode: number
    /** Per-segment quantizer deltas (or absolutes). */
    quant: number[]
    /** Per-segment loop-filter deltas (or absolutes). */
    filter: number[]
    /** The segment-tree probabilities (updated in-map). */
    treeProbs: number[]
    /** Whether treeProbs[i] was updated this frame. */
    treeUpdated: boolean[]
  }
  filter: {
    type: number
    level: number
    sharpness: number
    deltaEnabled: boolean
    refDeltas: number[]
    modeDeltas: number[]
  }
  /** log2 of the DCT partition count. */
  partitionLog: number
  partitionCount: number
  /** The partition sizes in bytes (partition 0 starts after the
   *  3×(count−1) size bytes; the caller verifies the sum). */
  partitionSizes: number[]
  quant: {
    yAc: number
    yDc: number
    y2Ac: number
    y2Dc: number
    uvDc: number
    uvAc: number
  }
  /** Token probabilities after the header's updates ([4][8][3][12]). */
  tokenProbs: number[][][][]
  /** How many token probs the header actually updated. */
  tokenUpdates: number
  refreshEntropy: boolean
  coeffSkipEnabled: boolean
  coeffSkipFalse: number
  /** Byte offset where partition 0 (header + mode data) ends —
   *  the DCT-partition size table starts here. */
  partition0End: number
  /** The frame tag (video scopes). Keyframes carry the 10-byte
   *  uncompressed header; inter frames only the 3-byte tag. */
  frameType: 'key' | 'inter'
  showFrame: boolean
  version: number
  /** Inter frames only: the reference-buffer controls (the
   *  compressed header's inter-only section). */
  refreshLast: boolean
  refreshGolden: boolean
  refreshAltref: boolean
  copyBufferToGf: number
  copyBufferToArf: number
  refFrameSignBias: [number, number]
  /** Inter frames only: reference-frame probabilities and the
   *  frame-header mode probabilities (carried across frames). */
  probIntra: number
  probLast: number
  probGf: number
  yModeProbs: number[]
  uvModeProbs: number[]
  mvProbs: number[][]
}

/** The header parse result: the parsed fields plus the decoder,
 *  positioned right after mb_no_coeff_skip — the per-MB mode
 *  decoding (S2) continues from this very state. */
export interface Vp8HeaderResult {
  header: Vp8FrameHeader
  decoder: Vp8BoolDecoder
}

const field = (
  type: 'vp8:uncompressed' | 'vp8:field',
  bitStart: number,
  bitEnd: number,
  description: string,
  extra: Record<string, unknown> = {},
): DecodeStep =>
  ({
    type,
    category: 'vp8Header',
    bitStart,
    bitEnd,
    description,
    bools: [],
    ...extra,
  }) as DecodeStep


/**
 * Decode the VP8 frame header from a frame payload.
 *
 * A KEYFRAME's tag is 3 bytes plus the 7-byte uncompressed data chunk
 * (start code + dimensions). An INTER frame has only the 3-byte tag —
 * the dimensions come from the stream state — and its compressed
 * header gains the inter-only sections (reference-buffer controls,
 * reference-frame probabilities, mode/MV probability updates). The
 * state carries what persists across frames.
 */
export function* decodeVp8FrameHeader(
  bytes: Uint8Array,
  payloadStart: number,
  payloadEnd: number,
  state?: Vp8DecoderState,
): Generator<DecodeStep, Vp8HeaderResult> {
  const isKey = !state
  // ---- the uncompressed data chunk (keyframe) ----
  if (payloadEnd - payloadStart < (isKey ? 10 : 3)) {
    throw new Error(
      isKey ? 'VP8 chunk too small for a keyframe header' : 'VP8 inter frame too small for its tag',
    )
  }
  // The frame tag (3 bytes LE): bit 0 = keyframe (0 = yes), bits 1-3
  // = version, bit 4 = show_frame, bits 5-23 = first partition size.
  const tag =
    bytes[payloadStart]! | (bytes[payloadStart + 1]! << 8) | (bytes[payloadStart + 2]! << 16)
  const keyFrame = (tag & 1) === 0
  const version = (tag >> 1) & 7
  const showFrame = (tag >> 4) & 1
  const firstPartSize = tag >>> 5
  if (keyFrame !== isKey) {
    // A keyframe where the state expects an inter frame (or the
    // reverse) is a named error — never a silent wrong-parse.
    throw new Error(
      keyFrame
        ? 'a keyframe where the VP8 stream state expects an inter frame'
        : 'not a VP8 keyframe (bit 0 of the frame tag is 1 — an inter frame, only keyframes are valid in WebP)',
    )
  }
  const headerBytes = isKey ? 10 : 3
  if (firstPartSize === 0 || payloadStart + headerBytes + firstPartSize > payloadEnd) {
    throw new Error(`VP8 first partition size ${firstPartSize} overruns the chunk`)
  }
  yield {
    ...field(
      'vp8:uncompressed',
      payloadStart * 8,
      (payloadStart + 3) * 8,
      `VP8 frame tag: keyframe (v${version}), ${showFrame ? 'shown' : 'not shown'}, first partition ${firstPartSize} B`,
    ),
    // The tag's bit layout (LSB-first): a real bit field, not EC.
    bitFields: [
      { group: 'vp8-tag', role: 'structure', bitStart: payloadStart * 8, bitEnd: payloadStart * 8 + 1, label: `keyframe (${keyFrame ? 'yes' : 'no — an inter frame'})` },
      { group: 'vp8-tag', role: 'argument', bitStart: payloadStart * 8 + 1, bitEnd: payloadStart * 8 + 4, label: `version ${version}` },
      { group: 'vp8-tag', role: 'structure', bitStart: payloadStart * 8 + 4, bitEnd: payloadStart * 8 + 5, label: `show frame (${showFrame ? 'yes' : 'no'})` },
      { group: 'vp8-tag', role: 'argument', bitStart: payloadStart * 8 + 5, bitEnd: (payloadStart + 3) * 8, label: `first partition size ${firstPartSize} B` },
    ],
    localFieldColors: true,
  } as DecodeStep
  // Start code + dimensions: KEYFRAME ONLY. An inter frame's size
  // comes from the stream state (its keyframe).
  let width: number
  let height: number
  let horizontalScale = 0
  let verticalScale = 0
  if (isKey) {
    if (
      bytes[payloadStart + 3] !== 0x9d ||
      bytes[payloadStart + 4] !== 0x01 ||
      bytes[payloadStart + 5] !== 0x2a
    ) {
      throw new Error(
        `bad VP8 start code 0x${bytes[payloadStart + 3]!.toString(16)} 0x${bytes[payloadStart + 4]!.toString(16)} 0x${bytes[payloadStart + 5]!.toString(16)} (expected 9d 01 2a)`,
      )
    }
    yield {
      ...field(
        'vp8:uncompressed',
        (payloadStart + 3) * 8,
        (payloadStart + 6) * 8,
        'VP8 start code 9d 01 2a — a keyframe',
      ),
      bitFields: [
        { group: 'vp8-start', role: 'structure', bitStart: (payloadStart + 3) * 8, bitEnd: (payloadStart + 6) * 8, label: 'the fixed start code 0x9d 0x01 0x2a' },
      ],
    } as DecodeStep

    // Width/height: 14 bits + 2-bit scale, little-endian.
    const wBits = bytes[payloadStart + 6]! | (bytes[payloadStart + 7]! << 8)
    const hBits = bytes[payloadStart + 8]! | (bytes[payloadStart + 9]! << 8)
    width = wBits & 0x3fff
    height = hBits & 0x3fff
    horizontalScale = wBits >> 14
    verticalScale = hBits >> 14
    if (width === 0 || height === 0) throw new Error(`VP8 frame is ${width}×${height}`)
  } else {
    width = state!.width
    height = state!.height
  }
  yield {
    ...field(
      'vp8:uncompressed',
      (payloadStart + 6) * 8,
      (payloadStart + 10) * 8,
      `VP8 keyframe: ${width}×${height} (scale ${horizontalScale}/${verticalScale})`,
      { width, height },
    ),
    // Two little-endian 16-bit words: 14 bits of size, 2 of scale.
    bitFields: [
      { group: 'vp8-dims', role: 'argument', bitStart: (payloadStart + 6) * 8, bitEnd: (payloadStart + 6) * 8 + 14, label: `width ${width}` },
      { group: 'vp8-dims', role: 'structure', bitStart: (payloadStart + 6) * 8 + 14, bitEnd: (payloadStart + 8) * 8, label: `horizontal scale ${horizontalScale}` },
      { group: 'vp8-dims', role: 'argument', bitStart: (payloadStart + 8) * 8, bitEnd: (payloadStart + 8) * 8 + 14, label: `height ${height}` },
      { group: 'vp8-dims', role: 'structure', bitStart: (payloadStart + 8) * 8 + 14, bitEnd: (payloadStart + 10) * 8, label: `vertical scale ${verticalScale}` },
    ],
    localFieldColors: true,
  } as DecodeStep

  // ---- the bool-coded compressed header ----
  // The first partition's bool data starts at byte 10 and runs for
  // firstPartSize bytes; the other partitions' sizes follow it. The
  // decoder is bounded by partition 0's end so a desync reads 0s
  // instead of wandering into the DCT partitions.
  const headerStart = payloadStart + headerBytes
  const partition0End = headerStart + firstPartSize
  const dec = new Vp8BoolDecoder(bytes, headerStart, partition0End)
  /** The field's honest anchor: the bytes its bools' renormalization
   *  pulled (not just the decoder's final cursor position). */
  const pos = (): [number, number] => {
    const span = dec.collectedSpan()
    return [span.bitStart, span.bitEnd]
  }

  // Color space + clamping: KEYFRAME ONLY bits (RFC 6386 §9.2) —
  // an inter frame has none.
  let colorSpace = 0
  let clamping = 0
  if (isKey) {
    colorSpace = dec.literal('color space')
    clamping = dec.literal('clamping')
    yield withBools(
      field('vp8:field', ...pos(), `color space ${colorSpace}, clamping ${clamping}`, {}),
      dec,
    )
  }

  // ---- segmentation ----
  const segEnabled = dec.literal('segmentation enabled') === 1
  const segmentation = {
    enabled: segEnabled,
    updateMap: false,
    updateFeatures: false,
    featureMode: 0,
    quant: [0, 0, 0, 0],
    filter: [0, 0, 0, 0],
    // The tree probs persist across inter frames (a keyframe starts
    // from the defaults); an update replaces individual entries.
    treeProbs: isKey ? [255, 255, 255] : [...(state!.segTreeProbs ?? [255, 255, 255])],
    treeUpdated: [false, false, false],
  }
  if (segEnabled) {
    const updateMap = dec.literal('segmentation: update map') === 1
    const updateFeatures = dec.literal('segmentation: update features') === 1
    segmentation.updateMap = updateMap
    segmentation.updateFeatures = updateFeatures
    if (updateMap) {
      // libvpx's update branch MEMSETS the tree probs to 255 before
      // reading the per-entry updates — an entry the frame does not
      // update is the default, NOT the previous frame's value. The
      // no-update branch is the one that keeps the inherited probs.
      segmentation.treeProbs = [255, 255, 255]
    }
    if (updateFeatures) {
      segmentation.featureMode = dec.literal('segmentation: feature mode (0=delta, 1=absolute)')
      for (let i = 0; i < 4; i++) {
        if (dec.literal(`quantizer update, segment ${i}`)) {
          segmentation.quant[i] = dec.signed(7, `quantizer value, segment ${i}`)
        } else segmentation.quant[i] = 0
      }
      for (let i = 0; i < 4; i++) {
        if (dec.literal(`loop filter update, segment ${i}`)) {
          segmentation.filter[i] = dec.signed(6, `loop filter value, segment ${i}`)
        } else segmentation.filter[i] = 0
      }
    }
    if (updateMap) {
      for (let i = 0; i < 3; i++) {
        if (dec.literal(`segment tree prob update ${i}`)) {
          segmentation.treeProbs[i] = dec.literalBits(8, `segment tree prob ${i}`)
          segmentation.treeUpdated[i] = true
        }
      }
    }
    yield withBools(
      field('vp8:field', ...pos(), `segmentation: enabled`, {}),
      dec,
    )
  }

  // ---- loop filter ----
  const filterType = dec.literal('filter type')
  const filterLevel = dec.literalBits(6, 'filter level')
  const sharpness = dec.literalBits(3, 'sharpness')
  const lfDeltaEnabled = dec.literal('lf delta enabled') === 1
  const filter = {
    type: filterType,
    level: filterLevel,
    sharpness,
    deltaEnabled: lfDeltaEnabled,
    // The deltas are PERSISTENT decoder state: a frame that enables
    // them without the update bit keeps the previous values (libvpx
    // leaves xd->ref_lf_deltas/mode_lf_deltas untouched).
    refDeltas: isKey ? [0, 0, 0, 0] : [...(state!.lfRefDeltas ?? [0, 0, 0, 0])],
    modeDeltas: isKey ? [0, 0, 0, 0] : [...(state!.lfModeDeltas ?? [0, 0, 0, 0])],
  }
  if (lfDeltaEnabled) {
    const lfDeltaUpdate = dec.literal('lf delta update') === 1
    if (lfDeltaUpdate) {
      for (let i = 0; i < 4; i++) {
        if (dec.literal(`ref delta ${i} update`)) {
          filter.refDeltas[i] = dec.signed(6, `ref delta ${i}`)
        }
      }
      for (let i = 0; i < 4; i++) {
        if (dec.literal(`mode delta ${i} update`)) {
          filter.modeDeltas[i] = dec.signed(6, `mode delta ${i}`)
        }
      }
    }
  }
  yield withBools(
    field(
      'vp8:field',
      ...pos(),
      `loop filter: ${['normal', 'simple'][filterType]}${segEnabled ? ' (segmented)' : ''}, level ${filterLevel}, sharpness ${sharpness}`,
    ),
    dec,
  )

  // ---- partitions ----
  const partitionLog = dec.literalBits(2, 'log2 partition count')
  const partitionCount = 1 << partitionLog
  yield withBools(
    field('vp8:field', ...pos(), `${partitionCount} DCT partition${partitionCount === 1 ? '' : 's'}`, {}),
    dec,
  )

  // ---- quantization ----
  const yAc = dec.literalBits(7, 'y AC quant index')
  // VP8_COMMON's delta_q fields persist across frames exactly like
  // the loop-filter deltas: get_delta_q reads a present flag and
  // leaves the old value when it is 0.
  const quantDeltas = isKey
    ? { yDc: 0, y2Ac: 0, y2Dc: 0, uvDc: 0, uvAc: 0 }
    : { ...(state!.quantDeltas ?? { yDc: 0, y2Ac: 0, y2Dc: 0, uvDc: 0, uvAc: 0 }) }
  const readDelta = (name: keyof typeof quantDeltas): void => {
    if (dec.literal(`${name} delta present`)) {
      quantDeltas[name] = dec.signed(4, `${name} delta`)
    }
  }
  readDelta('yDc')
  readDelta('y2Dc')
  readDelta('y2Ac')
  readDelta('uvDc')
  readDelta('uvAc')
  yield withBools(
    field('vp8:field', ...pos(), `quant indices: y AC ${yAc} (deltas y_dc ${quantDeltas.yDc}, y2_dc ${quantDeltas.y2Dc}, y2_ac ${quantDeltas.y2Ac}, uv_dc ${quantDeltas.uvDc}, uv_ac ${quantDeltas.uvAc})`, {}),
    dec,
  )

  // ---- the inter-only reference-buffer controls (they sit between
  //      quant and refresh-entropy in the compressed header) ----
  let refreshGolden = false
  let refreshAltref = false
  let copyBufferToGf = 0
  let copyBufferToArf = 0
  const refFrameSignBias: [number, number] = [0, 0]
  if (!isKey) {
    refreshGolden = dec.literal('refresh golden frame') === 1
    refreshAltref = dec.literal('refresh alt-ref frame') === 1
    if (!refreshGolden) copyBufferToGf = dec.literalBits(2, 'copy buffer to golden')
    if (!refreshAltref) copyBufferToArf = dec.literalBits(2, 'copy buffer to alt-ref')
    refFrameSignBias[0] = dec.literal('golden sign bias')
    refFrameSignBias[1] = dec.literal('alt-ref sign bias')
    yield withBools(
      field(
        'vp8:field',
        ...pos(),
        `reference buffers: golden ${refreshGolden ? 'refreshed' : copyBufferToGf ? `copy ${copyBufferToGf}` : 'kept'}, alt-ref ${refreshAltref ? 'refreshed' : copyBufferToArf ? `copy ${copyBufferToArf}` : 'kept'}, sign bias ${refFrameSignBias[0]}/${refFrameSignBias[1]}`,
        {},
      ),
      dec,
    )
  }

  // ---- entropy refresh + token probability updates ----
  // The probabilities are the frame's own copies of the carried
  // state's (an inter frame updates them in place; a keyframe resets
  // to the defaults).
  const refreshEntropy = dec.literal('refresh entropy probs') === 1
  // refresh_last is a bit only for inter frames — a keyframe always
  // refreshes the last buffer.
  const refreshLast = isKey ? true : dec.literal('refresh last frame') === 1
  const tokenProbs = isKey
    ? DEFAULT_TOKEN_PROBS.map((bt) => bt.map((band) => band.map((ctx) => [...ctx])))
    : state!.tokenProbs.map((bt) => bt.map((band) => band.map((ctx) => [...ctx])))
  let tokenUpdates = 0
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 8; j++) {
      for (let k = 0; k < 3; k++) {
        for (let l = 0; l < 11; l++) {
          const gate = dec.decision(COEF_UPDATE_PROBS[i]![j]![k]![l]!, `token prob update gate [${i}][${j}][${k}][${l}]`)
          if (gate === 1) {
            tokenProbs[i]![j]![k]![l] = dec.literalBits(8, `token prob [${i}][${j}][${k}][${l}]`)
            tokenUpdates++
          }
        }
      }
    }
  }
  yield withBools(
    field('vp8:field', ...pos(), `token probabilities: ${tokenUpdates} update${tokenUpdates === 1 ? '' : 's'}${refreshEntropy ? ', entropy refreshed' : ''}`, {}),
    dec,
  )

  // ---- mb_no_coeff_skip ----
  const coeffSkipEnabled = dec.literal('mb no coeff skip') === 1
  let coeffSkipFalse = 0
  if (coeffSkipEnabled) {
    coeffSkipFalse = dec.literalBits(8, 'prob skip false')
  }
  yield withBools(
    field('vp8:field', ...pos(), `coefficient skip: ${coeffSkipEnabled ? `enabled, P(encode tokens) = ${coeffSkipFalse}/256` : 'disabled'}`, {}),
    dec,
  )

  // ---- the inter-only mode-probability section (RFC 6386 §9.11):
  //      reference-frame probabilities, the intra y/uv mode
  //      probabilities, and the MV probability updates. ----
  let probIntra = 0
  let probLast = 0
  let probGf = 0
  const yModeProbs = isKey ? [...YMODE_PROBS] : [...state!.yModeProbs]
  const uvModeProbs = isKey ? [...UV_MODE_PROBS] : [...state!.uvModeProbs]
  const mvProbs = isKey
    ? DEFAULT_MV_CONTEXT.map((row) => [...row])
    : state!.mvProbs.map((row) => [...row])
  if (!isKey) {
    probIntra = dec.literalBits(8, 'probability of an intra macroblock')
    probLast = dec.literalBits(8, 'probability of the last reference')
    probGf = dec.literalBits(8, 'probability of the golden reference')
    if (dec.literal('y-mode prob update gate')) {
      for (let i = 0; i < 4; i++) yModeProbs[i] = dec.literalBits(8, `y-mode prob ${i}`)
    }
    if (dec.literal('uv-mode prob update gate')) {
      for (let i = 0; i < 3; i++) uvModeProbs[i] = dec.literalBits(8, `uv-mode prob ${i}`)
    }
    // The MV probability updates: each of the 2×19 contexts has its
    // own update gate; the new value is (literal7 << 1) | 1.
    for (let i = 0; i < 2; i++) {
      for (let j = 0; j < MV_PROB_COUNT; j++) {
        // The gate is a PROBABILITY read (vp8_mv_update_probs), not a
        // raw bit — a first cut read raw bits and shifted every MV
        // probability update in the frame (the mode walk then read
        // garbage motion vectors).
        if (dec.decision(VP8_MV_UPDATE_PROBS[i]![j]!, `mv prob update gate [${i}][${j}]`)) {
          const v = dec.literalBits(7, `mv prob [${i}][${j}]`)
          mvProbs[i]![j] = v ? v << 1 : 1
        }
      }
    }
    yield withBools(
      field(
        'vp8:field',
        ...pos(),
        `inter mode probs: P(intra)=${probIntra}, P(last)=${probLast}, P(golden)=${probGf}; y ${yModeProbs.join(',')}; uv ${uvModeProbs.join(',')}`,
        {},
      ),
      dec,
    )
  }

  // ---- the partition sizes ----
  // Partition 0's extent is the frame tag's firstPartSize; the DCT
  // partitions' 3-byte little-endian sizes follow it (one fewer than
  // the count — the last runs to the chunk's end, un-sized).
  const sizesAt = partition0End
  const partitionSizes: number[] = [firstPartSize]
  for (let p = 0; p < partitionCount - 1; p++) {
    const at = sizesAt + p * 3
    if (at + 3 > payloadEnd) {
      throw new Error('VP8 partition sizes overrun the chunk')
    }
    partitionSizes.push(bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16))
  }
  // The last DCT partition runs to the chunk's end (not size-coded).
  const lastStart =
    sizesAt + (partitionCount - 1) * 3 + partitionSizes.slice(1).reduce((n, s) => n + s, 0)
  partitionSizes.push(payloadEnd - lastStart)
  if (lastStart > payloadEnd || partitionSizes[partitionSizes.length - 1]! < 0) {
    throw new Error(
      `VP8 partition sizes overrun: header claims partitions past the chunk end (${lastStart} > ${payloadEnd})`,
    )
  }

  const header: Vp8FrameHeader = {
    width,
    height,
    horizontalScale,
    verticalScale,
    colorSpace,
    clamping,
    segmentation,
    filter,
    partitionLog,
    partitionCount,
    partitionSizes,
    quant: { yAc, ...quantDeltas },
    tokenProbs,
    tokenUpdates,
    refreshEntropy,
    coeffSkipEnabled,
    coeffSkipFalse,
    partition0End,
    frameType: isKey ? 'key' : 'inter',
    showFrame: showFrame !== 0,
    version,
    refreshLast,
    refreshGolden,
    refreshAltref,
    copyBufferToGf,
    copyBufferToArf,
    refFrameSignBias,
    probIntra,
    probLast,
    probGf,
    yModeProbs,
    uvModeProbs,
    mvProbs,
  }
  return { header, decoder: dec }
}
