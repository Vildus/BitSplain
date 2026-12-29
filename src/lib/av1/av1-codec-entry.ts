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

/** Read the show_existing slot from a frame-header OBU. Returns null
 *  when the OBU is a normal (non-show-existing) frame header. */
function showExistingSlotForObu(
  bytes: Uint8Array,
  obu: { payloadStart: number; payloadEnd: number },
): number | null {
  try {
    const reader = new MsbBitReader(
      bytes,
      obu.payloadStart,
      obu.payloadEnd,
      'AV1 frame header',
    )
    if (reader.readBit() !== 1) return null
    return reader.readBits(3)
  } catch {
    return null
  }
}

/** Append the display event to the referenced picture's decode. The
 *  source steps stay at their own indices (block steps point into this
 *  array), and the show-existing step is the final timeline event. */
function withShowExistingStep(
  model: Av1VideoSampleModel,
  slot: number,
  obu: { payloadStart: number; payloadEnd: number },
  sampleIndex: number,
): Av1VideoSampleModel {
  const step = {
    type: 'av1:show-existing' as const,
    category: 'av1' as const,
    bitStart: obu.payloadStart * 8,
    bitEnd: obu.payloadEnd * 8,
    slot,
  }
  const steps = [...model.steps, step]
  return { ...model, sampleIndex, steps, stepStart: 0, stepEnd: steps.length }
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
            '(a display event, not a coded picture); open it from the sample list (named rejection)',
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
 *  preceding keyframe. The inter decoder covers single/compound
 *  references, motion compensation, the post-filter pipeline and
 *  temporal-unit display events; unsupported features fail with the
 *  decoder's named rejection. `frameOrdinal` selects one coded frame
 *  inside the target temporal unit (show-existing source lookup).
 */
export function decodeAv1TrackSample(
  bytes: Uint8Array,
  samples: Av1SampleRef[],
  sequence: Av1SequenceHeader | null,
  targetIndex: number,
  frameOrdinal?: number,
): Av1VideoSampleModel {
  const target = samples[targetIndex]
  if (!target) throw new Error(`AV1 sample ${targetIndex} is out of range`)
  // Find a self-contained seed: a keyframe, or an intra-only frame
  // (which needs no references of its own).
  let start = -1
  for (let i = targetIndex; i >= 0; i--) {
    const kind = samples[i]!.frameType
    if (kind === 'key' || kind === 'intra-only') { start = i; break }
  }
  if (start < 0) {
    throw new Error('AV1 sample has no preceding keyframe or intra-only seed in the track (named rejection)')
  }
  let state = createAv1DecoderState()
  // Reference slot -> the sample and the coded frame within that
  // sample that produced the picture currently in the slot.
  // show_existing_frame displays a slot, and the only honest way to
  // rebuild its full interactive model is to re-decode that exact
  // coded frame (a temporal unit may contain several).
  const refOrigins: ({ sample: number; frame: number } | null)[] = Array(8).fill(null)
  let trackSequence = sequence
  let model: Av1VideoSampleModel | null = null
  let targetCodedModel: Av1VideoSampleModel | null = null
  let targetDisplaySeen = false
  for (let i = start; i <= targetIndex; i++) {
    const sample = samples[i]!
    const obus = walkAv1Obus(bytes, sample.byteStart, sample.byteStart + sample.size)
    let decodedInSample = 0
    let frameOrdinalInSample = 0
    let sawShowExisting = false
    let sawUnsupportedPictureObu = false
    let lastDisplayWasShow = false
    let showSlot: number | null = null
    let showObu: { payloadStart: number; payloadEnd: number } | null = null
    // Models for frames coded earlier in the target sample, keyed by
    // the reference slots they refreshed. A show-existing OBU later in
    // the same temporal unit may display one of them.
    const targetSlotModels: (Av1VideoSampleModel | null)[] = Array(8).fill(null)
    for (const obu of obus) {
      if (obu.type === AV1_OBU.SEQUENCE_HEADER) {
        const parsed = findAv1SequenceHeader(bytes, obu.headerStart, obu.payloadEnd)
        if (parsed) trackSequence = parsed.header
        continue
      }
      if (obu.type === AV1_OBU.FRAME_HEADER) {
        const slot = showExistingSlotForObu(bytes, obu)
        if (slot !== null) {
          sawShowExisting = true
          if (i === targetIndex) {
            lastDisplayWasShow = true
            targetDisplaySeen = true
            showSlot = slot
            showObu = obu
          }
        } else {
          // A separate frame header means the picture uses a separate
          // tile-group OBU, which this decoder does not walk yet.
          sawUnsupportedPictureObu = true
        }
        continue
      }
      if (
        obu.type === AV1_OBU.TILE_GROUP ||
        obu.type === AV1_OBU.REDUNDANT_FRAME_HEADER ||
        obu.type === AV1_OBU.TILE_LIST
      ) {
        sawUnsupportedPictureObu = true
        continue
      }
      if (obu.type !== AV1_OBU.FRAME) continue
      if (!trackSequence) {
        throw new Error('AV1 sample has no sequence header (config OBUs and sample OBUs both lack one)')
      }
      const decoded = decodeAv1FrameWithState(
        bytes,
        obu.payloadStart,
        obu.payloadEnd,
        trackSequence,
        state,
      )
      state = decoded.state
      const thisFrameOrdinal = frameOrdinalInSample++
      decodedInSample++
      for (let slot = 0; slot < 8; slot++) {
        if ((decoded.frame.header.refreshFrameFlags >> slot) & 1) {
          refOrigins[slot] = { sample: i, frame: thisFrameOrdinal }
        }
      }
      if (i === targetIndex) {
        const frameModel = buildAv1VideoSampleModel(
          decoded.frame,
          targetIndex,
          trackSequence.use128x128Superblock ? 128 : 64,
          trackSequence.color,
        )
        // With a requested ordinal, keep only that coded frame's model
        // and ignore later display events in the source sample.
        if (frameOrdinal !== undefined) {
          if (frameOrdinal === thisFrameOrdinal) model = frameModel
        } else {
          targetCodedModel = frameModel
          // Only a shown coded picture is a display event. A later
          // hidden frame in the same temporal unit must not replace an
          // earlier show_frame/show_existing display.
          if (decoded.frame.header.showFrame) {
            model = frameModel
            lastDisplayWasShow = false
            targetDisplaySeen = true
          }
        }
        for (let slot = 0; slot < 8; slot++) {
          if ((decoded.frame.header.refreshFrameFlags >> slot) & 1) targetSlotModels[slot] = frameModel
        }
      }
    }
    if (
      i === targetIndex &&
      frameOrdinal === undefined &&
      lastDisplayWasShow &&
      showSlot !== null
    ) {
      const origin = refOrigins[showSlot]
      if (origin === null || origin === undefined) {
        throw new Error(
          `AV1 show_existing_frame displays reference slot ${showSlot}, ` +
            'but that slot has not been decoded in this track (named rejection)',
        )
      }
      if (origin.sample === targetIndex) {
        const sameSample = targetSlotModels[showSlot]
        if (!sameSample) {
          throw new Error(
            `AV1 show_existing_frame displays slot ${showSlot} from this temporal unit, ` +
              'but its coded frame was not found (named rejection)',
          )
        }
        model = withShowExistingStep(sameSample, showSlot, showObu!, targetIndex)
      } else {
        const displayed = decodeAv1TrackSample(
          bytes, samples, sequence, origin.sample, origin.frame,
        )
        model = withShowExistingStep(displayed, showSlot, showObu!, targetIndex)
      }
    }
    if (decodedInSample === 0 && !sawShowExisting && (i === targetIndex || sawUnsupportedPictureObu)) {
      throw new Error(
        `AV1 sample ${i} has no decodable OBU_FRAME or show_existing display event ` +
          '(separate tile-group OBUs are not implemented yet)',
      )
    }
    if (i === targetIndex && frameOrdinal === undefined && !targetDisplaySeen) {
      // A hidden-only temporal unit still has coded pictures to inspect;
      // show the last one as a decode preview, but never let it replace a
      // real display event.
      model = targetCodedModel
    }
  }
  if (!model) throw new Error('AV1 sample did not decode')
  return model
}
