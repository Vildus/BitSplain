/**
 * The Opus decoder chunk's entry point.
 *
 * Everything the app needs from Opus at runtime is re-exported here, and
 * `src/formats/lazy-codecs.ts` is the ONLY module allowed to import this
 * file (through a dynamic import). Keeping the container adapters here
 * means MP4/MKV can describe an Opus track without statically pulling
 * the packet/CELT/SILK decoder into the initial bundle.
 */
import type { MkvFileModel, MkvTrack } from '../mkv/mkv-model'
import type { Mp4Track } from '../mp4/decode-mp4'
import {
  decodeOpus,
  opusModelFromTrack,
  opusPacketSampleCount,
  parseOpusHeadInfo,
  type OpusFileModel,
} from './opus-model'

export {
  decodeOpus,
  opusModelFromTrack,
  opusPacketSampleCount,
  parseOpusHeadInfo,
}
export type {
  OpusFileModel,
  OpusPacketModel,
  OpusTrackSample,
} from './opus-model'
export {
  decodeOpusSegment,
  decodeOpusSegmentSteps,
  opusDecodedSamples,
  opusDecodedSegments,
  startOpusStreamDecode,
} from './decode-pcm'
export type {
  OpusSegment,
  OpusSegmentScope,
  OpusStreamDecode,
} from './decode-pcm'
export type { OpusContainer, OpusPacketInfo } from './decode-opus'
export { opusConfig } from './config'

/** Build a native OpusHead packet from an MP4 `dOps` box. The dOps
 *  fields are the OpusHead fields in big-endian order without the
 *  magic; OpusHead is little-endian (RFC 7845 §5.1), so the adapter
 *  byte-swaps each field and appends the multistream mapping. */
function opusHeadFromDops(dops: Uint8Array): Uint8Array {
  if (dops.length < 11) throw new Error('the Opus track\'s dOps box is truncated')
  const channels = dops[1]!
  const family = dops[10]!
  const mappingBytes = family !== 0 ? 2 + channels : 0
  if (dops.length < 11 + mappingBytes) throw new Error('the Opus track\'s dOps channel mapping is truncated')
  const head = new Uint8Array(19 + mappingBytes)
  const put = (at: number, text: string): void => {
    for (let i = 0; i < text.length; i++) head[at + i] = text.charCodeAt(i)
  }
  const le16 = (at: number, v: number): void => {
    head[at] = v & 0xff
    head[at + 1] = (v >>> 8) & 0xff
  }
  const le32 = (at: number, v: number): void => {
    head[at] = v & 0xff
    head[at + 1] = (v >>> 8) & 0xff
    head[at + 2] = (v >>> 16) & 0xff
    head[at + 3] = (v >>> 24) & 0xff
  }
  put(0, 'OpusHead')
  head[8] = 1 // version
  head[9] = channels
  le16(10, (dops[2]! << 8) | dops[3]!)
  le32(12, ((dops[4]! << 24) | (dops[5]! << 16) | (dops[6]! << 8) | dops[7]!) >>> 0)
  le16(16, (dops[8]! << 8) | dops[9]!)
  head[18] = family
  if (family !== 0) {
    head[19] = dops[11]!
    head[20] = dops[12]!
    head.set(dops.subarray(13, 13 + channels), 21)
  }
  return head
}

/** An MP4 Opus track AS an OpusFileModel (the dOps box is the codec
 *  configuration; the sample table supplies the packets). */
export function mp4OpusModel(
  track: Mp4Track,
  bytes: Uint8Array,
  fileName: string,
  fileSize: number,
): OpusFileModel {
  if (!track.dOps) throw new Error('the Opus track carries no dOps box')
  const headBytes = opusHeadFromDops(track.dOps)
  const head = parseOpusHeadInfo(headBytes, 0, headBytes.length)
  return opusModelFromTrack(
    fileName,
    fileSize,
    head,
    track.samples,
    `mp4 track ${track.id}`,
    bytes,
  )
}

/** An MKV Opus track AS an OpusFileModel: the CodecPrivate IS an
 *  OpusHead (RFC 7845), and the blocks are the packets at their real
 *  file ranges. */
export function mkvOpusModel(
  mkv: MkvFileModel,
  track: MkvTrack,
  bytes: Uint8Array,
): OpusFileModel {
  const priv = track.codecPrivate
  if (!priv) throw new Error('the Opus track carries no CodecPrivate (no OpusHead)')
  if (priv.length < 19 || priv[0] !== 0x4f || priv[1] !== 0x70) {
    throw new Error('the Opus track\'s CodecPrivate is not an OpusHead')
  }
  const head = parseOpusHeadInfo(priv, 0, priv.length)
  return opusModelFromTrack(
    mkv.fileName,
    mkv.fileSize,
    head,
    track.samples,
    `matroska track ${track.trackNumber}`,
    bytes,
  )
}

/** The registry's lazy decode entry for a native Ogg Opus file. */
export function decode(bytes: Uint8Array, fileName: string): OpusFileModel {
  return decodeOpus(bytes, fileName)
}