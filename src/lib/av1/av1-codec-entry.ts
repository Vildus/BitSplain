/**
 * The AV1 decoder chunk's entry point. Core code reaches this module
 * only through the dynamic import in `src/formats/lazy-codecs.ts`;
 * the container parsers use the tiny core-safe `config.ts`, `obu.ts`,
 * `peek.ts` and `sequence-header.ts` and never pull the decoder into
 * the startup bundle.
 */
import { MsbBitReader } from '../msb-bit-reader'
import { AV1_OBU, walkAv1Obus } from './obu'
import { findAv1SequenceHeader, type Av1SequenceHeader } from './sequence-header'
import { decodeAv1FrameWithState } from './frame-decoder'
import { createAv1DecoderState } from './reference'
import { buildAv1VideoSampleModel, type Av1VideoSampleModel } from './model'
import type { Av1FrameKind } from './peek'

export type { Av1VideoSampleModel } from './model'
export type { Av1IntraFrame, Av1BlockInfo } from './frame-decoder'

export interface Av1SampleRef {
  byteStart: number
  size: number
  frameType?: Av1FrameKind
  showExisting?: boolean
  showExistingIndex?: number
}

function sequenceForSample(
  bytes: Uint8Array,
  start: number,
  end: number,
  sequence: Av1SequenceHeader | null,
  obus: ReturnType<typeof walkAv1Obus>,
): Av1SequenceHeader {
  // An in-band sequence header before the frame wins over the
  // container's copy (the peek uses the same rule).
  let seq = sequence
  for (const obu of obus) {
    if (obu.type === AV1_OBU.FRAME || obu.type === AV1_OBU.FRAME_HEADER) break
    if (obu.type !== AV1_OBU.SEQUENCE_HEADER) continue
    const parsed = findAv1SequenceHeader(bytes, obu.headerStart, obu.payloadEnd)
    if (parsed) seq = parsed.header
  }
  if (!seq) {
    const found = findAv1SequenceHeader(bytes, start, end)
    if (!found) {
      throw new Error('AV1 sample has no sequence header (config OBUs and sample OBUs both lack one)')
    }
    seq = found.header
  }
  return seq
}

function frameObuFor(bytes: Uint8Array, start: number, end: number) {
  const obus = walkAv1Obus(bytes, start, end)
  const frame = obus.find((obu) => obu.type === AV1_OBU.FRAME)
  if (!frame) {
    const frameHeader = obus.find((obu) => obu.type === AV1_OBU.FRAME_HEADER)
    if (frameHeader) {
      // show_existing_frame is the first bit of the frame header, and
      // frame_to_show_map_idx follows immediately — no sequence state
      // is needed to name the slot.
      let showExistingSlot: number | null = null
      try {
        const reader = new MsbBitReader(
          bytes,
          frameHeader.payloadStart,
          frameHeader.payloadEnd,
          'AV1 frame header',
        )
        if (reader.readBit() === 1) showExistingSlot = reader.readBits(3)
      } catch {
        // A truncated header: fall through to the structural error.
      }
      if (showExistingSlot !== null) {
        throw new Error(
          `AV1 show_existing_frame displays reference slot ${showExistingSlot} ` +
            '(a display event, not a coded picture); it is not implemented yet (named rejection)',
        )
      }
      throw new Error(
        'AV1 sample has a frame-header OBU but no OBU_FRAME (separate tile-group OBUs are not implemented yet)',
      )
    }
    throw new Error('AV1 sample has no OBU_FRAME or OBU_FRAME_HEADER (nothing to decode)')
  }
  return { obus, frame }
}

/** Decode one sample that is self-contained (a keyframe or an
 *  intra-only frame with its sequence header). Inter samples need the
 *  track's preceding reference state — use decodeAv1TrackSample. */
export function decodeAv1Sample(
  bytes: Uint8Array,
  start: number,
  end: number,
  sequence: Av1SequenceHeader | null,
  sampleIndex: number,
): Av1VideoSampleModel {
  const { obus, frame } = frameObuFor(bytes, start, end)
  const seq = sequenceForSample(bytes, start, end, sequence, obus)
  const decoded = decodeAv1FrameWithState(bytes, frame.payloadStart, frame.payloadEnd, seq, createAv1DecoderState())
  if (decoded.frame.header.frameType !== 'key' && decoded.frame.header.frameType !== 'intra-only') {
    throw new Error(
      `AV1 frame type ${decoded.frame.header.frameType} needs the track's reference state; ` +
        'open it from the sample list (named rejection)',
    )
  }
  return buildAv1VideoSampleModel(
    decoded.frame,
    sampleIndex,
    seq.use128x128Superblock ? 128 : 64,
    seq.color,
  )
}

/** Decode one sample with the reference state built from the nearest
 *  preceding keyframe. The first inter stage is a restricted
 *  single-reference/simple-translation subset; unsupported inter
 *  features fail with the decoder's named rejection. */
export function decodeAv1TrackSample(
  bytes: Uint8Array,
  samples: Av1SampleRef[],
  sequence: Av1SequenceHeader | null,
  targetIndex: number,
): Av1VideoSampleModel {
  const target = samples[targetIndex]
  if (!target) throw new Error(`AV1 sample ${targetIndex} is out of range`)
  if (target.showExisting) {
    const slot = target.showExistingIndex ?? '?'
    throw new Error(
      `AV1 show_existing_frame displays reference slot ${slot} ` +
        '(a display event, not a coded picture); it is not implemented yet (named rejection)',
    )
  }
  let start = targetIndex
  while (start >= 0 && samples[start]!.frameType !== 'key') start--
  if (start < 0) {
    // A track that starts with an intra-only frame needs no reference
    // state; it can seed the chain just like a keyframe.
    if (target.frameType === 'key' || target.frameType === 'intra-only') {
      return decodeAv1Sample(
        bytes,
        target.byteStart,
        target.byteStart + target.size,
        sequence,
        targetIndex,
      )
    }
    throw new Error('AV1 inter sample has no preceding keyframe in the track (named rejection)')
  }
  let state = createAv1DecoderState()
  let model: Av1VideoSampleModel | null = null
  for (let i = start; i <= targetIndex; i++) {
    const sample = samples[i]!
    if (sample.showExisting) continue
    const obus = walkAv1Obus(bytes, sample.byteStart, sample.byteStart + sample.size)
    const frame = obus.find((obu) => obu.type === AV1_OBU.FRAME)
    if (!frame) {
      throw new Error(
        `AV1 sample ${i} has no OBU_FRAME (separate tile-group OBUs are not implemented yet)`,
      )
    }
    const seq = sequenceForSample(
      bytes,
      sample.byteStart,
      sample.byteStart + sample.size,
      sequence,
      obus,
    )
    const decoded = decodeAv1FrameWithState(
      bytes,
      frame.payloadStart,
      frame.payloadEnd,
      seq,
      state,
    )
    state = decoded.state
    if (i === targetIndex) {
      model = buildAv1VideoSampleModel(
        decoded.frame,
        targetIndex,
        seq.use128x128Superblock ? 128 : 64,
        seq.color,
      )
    }
  }
  if (!model) throw new Error('AV1 sample did not decode')
  return model
}
