/**
 * Cheap AV1 sample peek: the picture kind and display facts a
 * container needs for its sample list, without decoding the frame.
 * It reads the first frame-header OBU's leading bits; the full header
 * (which needs reference state) stays in the decoder chunk.
 */
import { MsbBitReader } from '../msb-bit-reader'
import { AV1_OBU, walkAv1Obus } from './obu'
import { findAv1SequenceHeader, type Av1SequenceHeader } from './sequence-header'

export type Av1FrameKind = 'key' | 'inter' | 'intra-only' | 'switch'

export interface Av1SamplePeek {
  frameType: Av1FrameKind | null
  /** True when this sample produces a display event (show_frame or
   *  show_existing_frame). */
  showFrame: boolean
  showExisting: boolean
  showExistingIndex: number
  errorResilient: boolean
  /** The sequence header found in this sample or supplied by config. */
  sequence: Av1SequenceHeader | null
  /** More than one frame/frame-header OBU in the sample (spatial
   *  layers or a multi-frame temporal unit). */
  multipleFrames: boolean
}

const FRAME_TYPE_NAMES: Record<number, Av1FrameKind> = {
  0: 'key',
  1: 'inter',
  2: 'intra-only',
  3: 'switch',
}

/** Peek one sample's display/kind facts. `sequence` may come from the
 *  track's av1C config OBUs; if the sample carries its own sequence
 *  header, that one wins for the frame-id-length bit. */
export function peekAv1Sample(
  bytes: Uint8Array,
  start: number,
  end: number,
  sequence: Av1SequenceHeader | null = null,
): Av1SamplePeek {
  let seq = sequence
  let frameObus = 0
  let firstCoded: { frameType: Av1FrameKind | null; errorResilient: boolean } | null = null
  let lastDisplay: { showExisting: boolean; index: number } | null = null
  for (const obu of walkAv1Obus(bytes, start, end)) {
    if (obu.type === AV1_OBU.SEQUENCE_HEADER) {
      const parsed = findAv1SequenceHeader(bytes, obu.headerStart, obu.payloadEnd)
      if (parsed) seq = parsed.header
      continue
    }
    if (obu.type !== AV1_OBU.FRAME && obu.type !== AV1_OBU.FRAME_HEADER) continue
    frameObus++
    const reader = new MsbBitReader(bytes, obu.payloadStart, obu.payloadEnd, 'AV1 frame header')
    if (seq?.reducedStillPictureHeader) {
      // A reduced-still-picture header is an implicitly shown key frame.
      if (!firstCoded) firstCoded = { frameType: 'key', errorResilient: true }
      lastDisplay = { showExisting: false, index: -1 }
      continue
    }
    if (seq?.frameIdNumbersPresent) {
      const idLen = seq.additionalFrameIdLengthMinus1 + seq.deltaFrameIdLengthMinus2 + 3
      reader.readBits(idLen)
    }
    const showExisting = reader.readBit() === 1
    if (showExisting) {
      const index = reader.readBits(3)
      // show_existing_frame is a display event, not a coded picture. A
      // temporal unit may end with one, so the last display event wins
      // even when an earlier OBU carried the coded frame.
      lastDisplay = { showExisting: true, index }
      continue
    }
    const frameType = reader.readBits(2)
    const showFrame = reader.readBit() === 1
    if (!showFrame) reader.readBit() // showable_frame
    const errorResilient =
      frameType === 3 || (frameType === 0 && showFrame) ? true : reader.readBit() === 1
    if (!firstCoded) {
      firstCoded = { frameType: FRAME_TYPE_NAMES[frameType] ?? null, errorResilient }
    }
    if (showFrame) lastDisplay = { showExisting: false, index: -1 }
  }
  return {
    frameType: firstCoded?.frameType ?? null,
    showFrame: lastDisplay !== null,
    showExisting: lastDisplay?.showExisting ?? false,
    showExistingIndex: lastDisplay?.showExisting ? lastDisplay.index : -1,
    errorResilient: firstCoded?.errorResilient ?? false,
    sequence: seq,
    multipleFrames: frameObus > 1,
  }
}

/** The sequence header from a track's config OBUs, if present. */
export function av1SequenceFromConfig(
  bytes: Uint8Array,
  configObusStart: number,
  configObusEnd: number,
): Av1SequenceHeader | null {
  return findAv1SequenceHeader(bytes, configObusStart, configObusEnd)?.header ?? null
}