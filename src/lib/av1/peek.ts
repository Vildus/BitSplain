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
  let result: Av1SamplePeek = {
    frameType: null,
    showFrame: false,
    showExisting: false,
    showExistingIndex: -1,
    errorResilient: false,
    sequence: seq,
    multipleFrames: false,
  }
  for (const obu of walkAv1Obus(bytes, start, end)) {
    if (obu.type === AV1_OBU.SEQUENCE_HEADER) {
      const parsed = findAv1SequenceHeader(bytes, obu.headerStart, obu.payloadEnd)
      if (parsed) {
        seq = parsed.header
        result = { ...result, sequence: seq }
      }
      continue
    }
    if (obu.type !== AV1_OBU.FRAME && obu.type !== AV1_OBU.FRAME_HEADER) continue
    frameObus++
    if (frameObus > 1) {
      result = { ...result, multipleFrames: true }
      continue
    }
    const reader = new MsbBitReader(bytes, obu.payloadStart, obu.payloadEnd, 'AV1 frame header')
    if (seq?.reducedStillPictureHeader) {
      result = {
        ...result,
        frameType: 'key',
        showFrame: true,
        errorResilient: true,
      }
      continue
    }
    if (seq?.frameIdNumbersPresent) {
      const idLen = seq.additionalFrameIdLengthMinus1 + seq.deltaFrameIdLengthMinus2 + 3
      reader.readBits(idLen)
    }
    const showExisting = reader.readBit() === 1
    if (showExisting) {
      const index = reader.readBits(3)
      result = {
        ...result,
        frameType: null,
        showFrame: true,
        showExisting: true,
        showExistingIndex: index,
        errorResilient: false,
      }
      continue
    }
    const frameType = reader.readBits(2)
    const showFrame = reader.readBit() === 1
    if (showFrame) {
      // showable_frame is derived: key frames are shown once, other
      // frame types may be shown again through show_existing_frame.
    } else {
      reader.readBit() // showable_frame
    }
    const errorResilient =
      frameType === 3 || (frameType === 0 && showFrame) ? true : reader.readBit() === 1
    result = {
      ...result,
      frameType: FRAME_TYPE_NAMES[frameType] ?? null,
      showFrame,
      showExisting: false,
      showExistingIndex: -1,
      errorResilient,
    }
  }
  return result
}

/** The sequence header from a track's config OBUs, if present. */
export function av1SequenceFromConfig(
  bytes: Uint8Array,
  configObusStart: number,
  configObusEnd: number,
): Av1SequenceHeader | null {
  return findAv1SequenceHeader(bytes, configObusStart, configObusEnd)?.header ?? null
}