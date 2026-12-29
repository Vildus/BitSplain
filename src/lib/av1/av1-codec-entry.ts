/**
 * The AV1 decoder chunk's entry point. Core code reaches this module
 * only through the dynamic import in `src/formats/lazy-codecs.ts`;
 * the container parsers use the tiny core-safe `config.ts`, `obu.ts`,
 * `peek.ts` and `sequence-header.ts` and never pull the decoder into
 * the startup bundle.
 */
import { AV1_OBU, walkAv1Obus } from './obu'
import { findAv1SequenceHeader, type Av1SequenceHeader } from './sequence-header'
import { decodeAv1IntraFrame } from './frame-decoder'
import { buildAv1VideoSampleModel, type Av1VideoSampleModel } from './model'

export type { Av1VideoSampleModel } from './model'
export type { Av1IntraFrame, Av1BlockInfo } from './frame-decoder'

/** Decode one AV1 sample's OBU_FRAME payload. Keyframes are the first
 *  supported stage; inter samples and non-FRAME OBU layouts fail by
 *  name so the UI never shows a half-decoded picture. */
export function decodeAv1Sample(
  bytes: Uint8Array,
  start: number,
  end: number,
  sequence: Av1SequenceHeader | null,
  sampleIndex: number,
): Av1VideoSampleModel {
  const obus = walkAv1Obus(bytes, start, end)
  const frame = obus.find((obu) => obu.type === AV1_OBU.FRAME)
  if (!frame) {
    if (obus.some((obu) => obu.type === AV1_OBU.FRAME_HEADER)) {
      throw new Error(
        'AV1 sample has only a frame-header OBU (show_existing_frame or separate tile-group OBUs are not implemented yet)',
      )
    }
    throw new Error('AV1 sample has no OBU_FRAME or OBU_FRAME_HEADER (nothing to decode)')
  }
  // An in-band sequence header wins over the container's copy: the
  // sample may change operating parameters (the peek uses the same
  // rule for frame-id widths).
  let seq = sequence
  for (const obu of obus) {
    if (obu === frame) break
    if (obu.type !== AV1_OBU.SEQUENCE_HEADER) continue
    const parsed = findAv1SequenceHeader(bytes, obu.headerStart, obu.payloadEnd)
    if (parsed) seq = parsed.header
  }
  if (!seq) {
    const found = findAv1SequenceHeader(bytes, start, end)
    if (!found) throw new Error('AV1 sample has no sequence header (config OBUs and sample OBUs both lack one)')
    seq = found.header
  }
  const decoded = decodeAv1IntraFrame(bytes, frame.payloadStart, frame.payloadEnd, seq)
  return buildAv1VideoSampleModel(
    decoded,
    sampleIndex,
    seq.use128x128Superblock ? 128 : 64,
    seq.color,
  )
}
