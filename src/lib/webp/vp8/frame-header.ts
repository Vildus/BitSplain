/**
 * The VP8 frame header (RFC 6386 §9): the uncompressed data chunk
 * (keyframe start code, dimensions, scale codes) followed by the
 * bool-coded compressed header (segmentation, loop filter, quant
 * indices, token-probability updates) — one step per FIELD, the bool
 * decisions carried inside as records, walkable on the EC tab.
 */
import type { DecodeStep, StepBitField, Vp8BoolRecord } from '../../steps'
import { withBools, Vp8BoolDecoder } from './bool-decoder'
import { COEF_UPDATE_PROBS, DEFAULT_TOKEN_PROBS } from './tables'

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
 * The semantic part a header bool belongs to (for the separate bit
 * meanings in the Bit Stream view): bools decode in order, and
 * consecutive bools of the same part merge into one colored field.
 * The decoder's context strings carry the semantics.
 */
function headerPart(context: string): string {
  let c = context.replace(/, node \d+$/, '').replace(/ sign$/, '')
  let m = /quantizer (?:update|value), segment (\d)/.exec(c)
  if (m) return `segment ${m[1]} quantizers`
  m = /loop filter (?:update|value), segment (\d)/.exec(c)
  if (m) return `segment ${m[1]} filter level`
  m = /segment tree prob(?:ability)? (?:update )?(\d)/.exec(c)
  if (m) return `segment tree probability ${m[1]}`
  m = /token prob(?:ability)? (?:update gate )?\[(\d)\]/.exec(c)
  if (m) return `block type ${m[1]} probability updates`
  m = /(yDc|y2Dc|y2Ac|uvDc|uvAc) delta(?: present)?/.exec(c)
  if (m) return `${m[1]} delta`
  m = /(ref|mode) delta (\d)(?: update)?/.exec(c)
  if (m) return `${m[1]} delta ${m[2]}`
  return c
}

/** Attach a header field's per-part bit fields AND its bool records:
 *  the Bit Stream view colors each semantic part separately. */
function withHeaderFields<T extends DecodeStep>(step: T, dec: Vp8BoolDecoder): T & { bools: Vp8BoolRecord[] } {
  const withFields = step as T & { bools: Vp8BoolRecord[]; fields?: StepBitField[] }
  withFields.fields = headerPartFields(dec.peekBools())
  return withBools(withFields, dec)
}

/** Per-part bit fields for a header step: its bool records, grouped
 *  into consecutive same-part spans (each part its own color). */
function headerPartFields(records: readonly Vp8BoolRecord[]): StepBitField[] {
  const fields: StepBitField[] = []
  for (const b of records) {
    const part = headerPart(b.context)
    const last = fields[fields.length - 1]
    if (last && last.label === part) {
      last.bitEnd = Math.max(last.bitEnd, b.bitEnd)
    } else {
      fields.push({
        group: `vp8-header:${part}`,
        role: 'argument',
        bitStart: b.bitStart,
        bitEnd: Math.max(b.bitEnd, b.bitStart + 1),
        label: part,
      })
    }
  }
  return fields
}

/**
 * Decode the VP8 frame header from a chunk payload.
 * Returns the header and the header steps.
 */
export function* decodeVp8FrameHeader(
  bytes: Uint8Array,
  payloadStart: number,
  payloadEnd: number,
): Generator<DecodeStep, Vp8HeaderResult> {
  // ---- the uncompressed data chunk (keyframe) ----
  if (payloadEnd - payloadStart < 10) {
    throw new Error('VP8 chunk too small for a keyframe header')
  }
  // The frame tag (3 bytes LE): bit 0 = keyframe (0 = yes), bits 1-3
  // = version, bit 4 = show_frame, bits 5-23 = first partition size.
  const tag =
    bytes[payloadStart]! | (bytes[payloadStart + 1]! << 8) | (bytes[payloadStart + 2]! << 16)
  const keyFrame = (tag & 1) === 0
  const version = (tag >> 1) & 7
  const showFrame = (tag >> 4) & 1
  const firstPartSize = tag >>> 5
  if (!keyFrame) {
    throw new Error('not a VP8 keyframe (bit 0 of the frame tag is 1 — an inter frame, only keyframes are valid in WebP)')
  }
  if (firstPartSize === 0 || payloadStart + 10 + firstPartSize > payloadEnd) {
    throw new Error(`VP8 first partition size ${firstPartSize} overruns the chunk`)
  }
  yield field(
    'vp8:uncompressed',
    payloadStart * 8,
    (payloadStart + 3) * 8,
    `VP8 frame tag: keyframe (v${version}), ${showFrame ? 'shown' : 'not shown'}, first partition ${firstPartSize} B`,
    {},
  )
  // Start code: 0x9d 0x01 0x2a.
  if (
    bytes[payloadStart + 3] !== 0x9d ||
    bytes[payloadStart + 4] !== 0x01 ||
    bytes[payloadStart + 5] !== 0x2a
  ) {
    throw new Error(
      `bad VP8 start code 0x${bytes[payloadStart + 3]!.toString(16)} 0x${bytes[payloadStart + 4]!.toString(16)} 0x${bytes[payloadStart + 5]!.toString(16)} (expected 9d 01 2a)`,
    )
  }
  yield field(
    'vp8:uncompressed',
    (payloadStart + 3) * 8,
    (payloadStart + 6) * 8,
    'VP8 start code 9d 01 2a — a keyframe',
    {},
  )

  // Width/height: 14 bits + 2-bit scale, little-endian.
  const wBits = bytes[payloadStart + 6]! | (bytes[payloadStart + 7]! << 8)
  const hBits = bytes[payloadStart + 8]! | (bytes[payloadStart + 9]! << 8)
  const width = wBits & 0x3fff
  const height = hBits & 0x3fff
  const horizontalScale = wBits >> 14
  const verticalScale = hBits >> 14
  if (width === 0 || height === 0) throw new Error(`VP8 frame is ${width}×${height}`)
  yield field(
    'vp8:uncompressed',
    (payloadStart + 6) * 8,
    (payloadStart + 10) * 8,
    `VP8 keyframe: ${width}×${height} (scale ${horizontalScale}/${verticalScale})`,
    { width, height },
  )

  // ---- the bool-coded compressed header ----
  // The first partition's bool data starts at byte 10 and runs for
  // firstPartSize bytes; the other partitions' sizes follow it. The
  // decoder is bounded by partition 0's end so a desync reads 0s
  // instead of wandering into the DCT partitions.
  const headerStart = payloadStart + 10
  const partition0End = headerStart + firstPartSize
  const dec = new Vp8BoolDecoder(bytes, headerStart, partition0End)
  /** The field's honest anchor: the bytes its bools' renormalization
   *  pulled (not just the decoder's final cursor position). */
  const pos = (): [number, number] => {
    const span = dec.collectedSpan()
    return [span.bitStart, span.bitEnd]
  }

  const colorSpace = dec.literal('color space')
  const clamping = dec.literal('clamping')
  yield withHeaderFields(
    field('vp8:field', ...pos(), `color space ${colorSpace}, clamping ${clamping}`, {}),
    dec,
  )

  // ---- segmentation ----
  const segEnabled = dec.literal('segmentation enabled') === 1
  const segmentation = {
    enabled: segEnabled,
    updateMap: false,
    featureMode: 0,
    quant: [0, 0, 0, 0],
    filter: [0, 0, 0, 0],
    treeProbs: [255, 255, 255],
    treeUpdated: [false, false, false],
  }
  if (segEnabled) {
    const updateMap = dec.literal('segmentation: update map') === 1
    const updateFeatures = dec.literal('segmentation: update features') === 1
    segmentation.updateMap = updateMap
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
    yield withHeaderFields(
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
    refDeltas: [0, 0, 0, 0],
    modeDeltas: [0, 0, 0, 0],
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
  yield withHeaderFields(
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
  yield withHeaderFields(
    field('vp8:field', ...pos(), `${partitionCount} DCT partition${partitionCount === 1 ? '' : 's'}`, {}),
    dec,
  )

  // ---- quantization ----
  const yAc = dec.literalBits(7, 'y AC quant index')
  const quantDeltas = { yDc: 0, y2Ac: 0, y2Dc: 0, uvDc: 0, uvAc: 0 }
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
  yield withHeaderFields(
    field('vp8:field', ...pos(), `quant indices: y AC ${yAc} (deltas y_dc ${quantDeltas.yDc}, y2_dc ${quantDeltas.y2Dc}, y2_ac ${quantDeltas.y2Ac}, uv_dc ${quantDeltas.uvDc}, uv_ac ${quantDeltas.uvAc})`, {}),
    dec,
  )

  // ---- entropy refresh + token probability updates ----
  const refreshEntropy = dec.literal('refresh entropy probs') === 1
  const tokenProbs = DEFAULT_TOKEN_PROBS.map((bt) => bt.map((band) => band.map((ctx) => [...ctx])))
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
  yield withHeaderFields(
    field('vp8:field', ...pos(), `token probabilities: ${tokenUpdates} update${tokenUpdates === 1 ? '' : 's'}${refreshEntropy ? ', entropy refreshed' : ''}`, {}),
    dec,
  )

  // ---- mb_no_coeff_skip ----
  const coeffSkipEnabled = dec.literal('mb no coeff skip') === 1
  let coeffSkipFalse = 0
  if (coeffSkipEnabled) {
    coeffSkipFalse = dec.literalBits(8, 'prob skip false')
  }
  yield withHeaderFields(
    field('vp8:field', ...pos(), `coefficient skip: ${coeffSkipEnabled ? `enabled, P(encode tokens) = ${coeffSkipFalse}/256` : 'disabled'}`, {}),
    dec,
  )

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
  }
  return { header, decoder: dec }
}
