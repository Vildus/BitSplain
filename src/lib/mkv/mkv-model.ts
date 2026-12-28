/**
 * Matroska/EBML (MKV/WebM): the container decode. The same box-walk
 * spirit as MP4 — every major element is a step anchored to exact
 * file bytes — but EBML-shaped: variable-length integers (IDs keep
 * their marker bits, sizes drop theirs), master elements containing
 * children, and a Segment whose size is often "unknown" (all-ones —
 * it ends where its parent ends).
 *
 * The model carries one SAMPLE TABLE per track, built from the
 * clusters (the fragmented-mp4 precedent): byte ranges + timestamps +
 * keyframe flags. A supported track's codec capability comes from the
 * registry; its CodecPrivate is the codec's config record — and for
 * AVC it IS an avcC record, for Opus an OpusHead (the CodecPrivate
 * gold the decoders reuse unchanged).
 */
import type { DecodeStep } from '../steps'
import { mkvCodecIdCodec, type MediaCodec } from '../../formats/media-codecs'
import { parseAvcCRecord } from '../mp4/decode-mp4'
import { decodeFlac, type FlacFileModel } from '../flac/flac-model'
import { aacConfigStep, aacModelFromUnits, type AacFileModel } from '../aac/aac-model'
import { parseAudioSpecificConfig } from '../aac/config'
import { peekVp9Sample } from '../vp9/peek'
import { parseAv1C, type Av1CodecConfig } from '../av1/config'
import { av1SequenceFromConfig, peekAv1Sample, type Av1FrameKind } from '../av1/peek'
import { findAv1SequenceHeader, type Av1SequenceHeader } from '../av1/sequence-header'
import { readXiphLacedSizes } from '../ogg/xiph-lacing'
import { parseVorbisHeaders } from '../vorbis/vorbis-model'
import { sourceFromRange } from '../vorbis/source'
import type { VorbisFileModel, VorbisPacketInfo } from '../vorbis/vorbis-model'
import { rawVorbisSampleCount, warmVorbisTiming } from '../vorbis/decode-pcm'

export interface MkvSample {
  index: number
  byteStart: number
  size: number
  /** The block's absolute timestamp, in the SEGMENT's nanoseconds ÷
   *  the TimestampScale — the model keeps MILLISECONDS (the mp4
   *  model's timeStart is ticks; the mkv model normalizes to ms so
   *  the UI reads one clock). */
  timeStart: number
  /** Duration in ms where derivable (the track's DefaultDuration);
   *  else 0. */
  duration: number
  /** Matroska DiscardPadding (signed ns) attached to this block, if
   *  present. Audio decoders trim these samples from the packet end. */
  discardPaddingNs?: number
  /** The SimpleBlock's keyframe bit (the sync-sample analog). */
  sync: boolean
  /** The picture's slice kind for video tracks (from the first
   *  NAL's peek — the same 24-byte read mp4 does; AVC tracks only). */
  sliceKind?: import('../avc/nal').AvcSliceKind
  /** VP8 only: the frame tag's show_frame bit. A show_frame=0 frame
   *  is a reference-only alt-ref: decoded and used, never displayed
   *  (ffmpeg's I420 oracle omits it). */
  vp8ShowFrame?: boolean
  /** VP8 only: the frame tag's version bits (bit 0 selects the
   *  interpolation filter; version 3 = full-pel chroma MVs). */
  vp8Version?: number
  /** AV1 only: the frame header's picture kind (the bitstream truth,
   *  never the muxer's sync bit). */
  av1FrameType?: Av1FrameKind
  /** AV1 only: this sample produces a display event (show_frame or
   *  show_existing_frame). False = reference-only. */
  av1ShowFrame?: boolean
  /** AV1 only: the sample displays an already-decoded reference slot. */
  av1ShowExisting?: boolean
  av1ShowExistingIndex?: number
  av1ErrorResilient?: boolean
  av1Profile?: number
  /** VP9 only: the bitstream frame type (the keyframe truth — a
   *  muxer's sync bit can disagree). */
  vp9FrameType?: 'key' | 'inter'
  /** VP9 only: the sample displays a frame (a superframe's visible
   *  member, or a show_existing frame). False = reference-only. */
  vp9ShowFrame?: boolean
  /** VP9 only: the sample displays an already-decoded reference
   *  (show_existing_frame) rather than a fresh picture. */
  vp9ShowExisting?: boolean
  vp9ShowExistingIndex?: number
  vp9IntraOnly?: boolean
  vp9Profile?: number
  vp9ErrorResilient?: boolean
  idr: boolean
  /** Lacing produced multiple FRAMES inside one block payload: the
   *  frames' byte ranges (equal to the block itself for a single
   *  frame). The DECODE unit is the frame. */
  frames: { byteStart: number; size: number }[]
}

export interface MkvTrack {
  trackNumber: number
  trackType: 'video' | 'audio' | 'subtitles' | 'other'
  codecId: string
  codec: MediaCodec
  /** AVC tracks only: the CodecPrivate IS an avcC record — the
   *  container revolution reuses the mp4 parser for it byte-for-byte. */
  avcC?: import('../mp4/decode-mp4').Mp4AvcC
  /** AV1 tracks only: the CodecPrivate is an AV1CodecConfigurationRecord. */
  av1C?: Av1CodecConfig
  /** The sequence header from av1C's config OBUs or the first sample. */
  av1Sequence?: Av1SequenceHeader
  name?: string
  language?: string
  /** The codec's config record — avcC for AVC, OpusHead for Opus,
   *  the metadata blocks for FLAC, AudioSpecificConfig for AAC. */
  codecPrivate?: Uint8Array
  /** Absolute file offset of codecPrivate (step anchoring). */
  codecPrivateOffset?: number
  /** Video: the pixel dimensions. */
  width?: number
  height?: number
  /** Audio: the sampling frequency and channel count. */
  sampleRate?: number
  channels?: number
  /** The track's DefaultDuration, in ns per frame. */
  defaultDurationNs?: number
  /** The frames, in the file's decode order. */
  samples: MkvSample[]
  /** The PRESENTATION order (the player's domain): Matroska blocks
   *  arrive in decode order and B-frame codecs can display in a
   *  different one; the order sorts by composition timestamp. For
   *  typical webm content this is the identity. */
  presentationOrder: number[]
}

export interface MkvFileModel {
  kind: 'mkv'
  fileName: string
  fileSize: number
  steps: DecodeStep[]
  /** The DocType string from the EBML header ('webm' or 'matroska'). */
  docType: string
  docTypeVersion: number
  /** The segment's Title element, when present. */
  title?: string
  /** TimestampScale, in ns per tick (default 1e6 = 1 ms). */
  timestampScaleNs: number
  /** The segment duration element, in ms (when present). */
  durationMs?: number
  tracks: MkvTrack[]
  /** The EBML element tree (the sidebar's expandable walk). */
  elementTree: MkvElement[]
  error?: string
}

// ---------------------------------------------------------------------------
// EBML primitives.
// ---------------------------------------------------------------------------

/** The length of an EBML vint at `at` (the leading-ones/zeros rule:
 *  the number of leading 1 bits of the first byte, + 1). Returns 0
 *  past the data. */
function vintLength(bytes: Uint8Array, at: number, end: number): number {
  if (at >= end) return 0
  const b = bytes[at]!
  if (b === 0) return 0 // invalid: an 8-byte vint is beyond EBML
  let len = 1
  let mask = 0x80
  while (len < 8 && (b & mask) === 0) {
    mask >>= 1
    len++
  }
  return at + len <= end ? len : 0
}

/** An ID vint: the marker bit KEPT (IDs are compared as raw values). */
function readId(bytes: Uint8Array, at: number, end: number): { id: number; length: number } {
  const len = vintLength(bytes, at, end)
  if (len === 0) return { id: -1, length: 0 }
  let v = 0
  for (let i = 0; i < len; i++) v = v * 256 + bytes[at + i]!
  return { id: v, length: len }
}

/** A size vint: the marker bit DROPPED. The UNKNOWN form is every
 *  byte of the vint being 0xff (a real regression read an 8-byte
 *  size vint with a nonzero value as unknown because the check only
 *  saw the first byte's contribution — zero for len 8 — and the
 *  whole Segment vanished). */
function readSize(bytes: Uint8Array, at: number, end: number): { size: number; length: number; unknown: boolean } {
  const len = vintLength(bytes, at, end)
  if (len === 0) return { size: 0, length: 0, unknown: false }
  const marker = 1 << (8 - len)
  let unknown = bytes[at]! === 0xff
  for (let i = 1; i < len; i++) if (bytes[at + i]! !== 0xff) unknown = false
  let v = bytes[at]! & (marker - 1)
  for (let i = 1; i < len; i++) {
    v = v * 256 + bytes[at + i]!
  }
  return { size: v, length: len, unknown }
}

/** Unsigned big-endian integer of any length (1..8). */
function readUint(bytes: Uint8Array, at: number, len: number): number {
  let v = 0
  for (let i = 0; i < len; i++) v = v * 256 + bytes[at + i]!
  return v
}

/** Signed big-endian integer of any length (1..8). */
function readSint(bytes: Uint8Array, at: number, len: number): number {
  let v = 0
  for (let i = 0; i < len; i++) v = v * 256 + bytes[at + i]!
  const range = 2 ** (len * 8)
  return v >= range / 2 ? v - range : v
}

/** IEEE-754 float, big-endian (4 or 8 bytes). */
function readFloat(bytes: Uint8Array, at: number, len: number): number {
  const view = new DataView(bytes.buffer, bytes.byteOffset + at, len)
  return len === 4 ? view.getFloat32(0) : view.getFloat64(0)
}

// ---------------------------------------------------------------------------
// The element walk.
// ---------------------------------------------------------------------------

const EBML_HEADER = 0x1a45dfa3
const SEGMENT = 0x18538067
const INFO = 0x1549a966
const TRACKS = 0x1654ae6b
const TRACK_ENTRY = 0xae
const TRACK_NUMBER = 0xd7
const TRACK_TYPE = 0x83
const TRACK_NAME = 0x536e
const TRACK_LANGUAGE = 0x22b59c
const TRACK_CODEC_ID = 0x86
const TRACK_CODEC_PRIVATE = 0x63a2
const TRACK_DEFAULT_DURATION = 0x23e383
const VIDEO = 0xe0
const PIXEL_WIDTH = 0xb0
const PIXEL_HEIGHT = 0xba
const AUDIO = 0xe1
const SAMPLING_FREQUENCY = 0xb5
const CHANNELS = 0x9f
const CLUSTER = 0x1f43b675
const CLUSTER_TIMECODE = 0xe7
const SIMPLE_BLOCK = 0xa3
const BLOCK_GROUP = 0xa0
const BLOCK = 0xa1
const DISCARD_PADDING = 0x75a2
/** A NonSimpleBlock's relative timecode is int16. */
const TIMESTAMP_SCALE = 0x2ad7b1
const DURATION = 0x4489
const TITLE = 0x7ba9

export interface MkvElement {
  id: number
  /** The element's header start (the ID vint's first byte). */
  headerStart: number
  /** Payload byte offset (after the ID+size header). */
  byteStart: number
  size: number
  /** Unknown-size master elements (the common Segment). */
  unknownSize: boolean
  children: MkvElement[]
  /** The step that describes this element (the sidebar tree jumps
   *  to it); -1 for elements the step walk does not emit (a cluster's
   *  inner blocks — the sample table carries them). */
  stepIndex: number
}

/** The element's human name (the sidebar tree reads it too). */
export function elementNameOf(id: number): string {
  return elementName(id)
}

function elementName(id: number): string {
  switch (id) {
    case EBML_HEADER: return 'EBML header'
    case SEGMENT: return 'Segment'
    case INFO: return 'Info'
    case TRACKS: return 'Tracks'
    case TRACK_ENTRY: return 'TrackEntry'
    case TRACK_NUMBER: return 'TrackNumber'
    case TRACK_TYPE: return 'TrackType'
    case TRACK_CODEC_ID: return 'CodecID'
    case TRACK_CODEC_PRIVATE: return 'CodecPrivate'
    case TRACK_NAME: return 'Name'
    case TRACK_LANGUAGE: return 'Language'
    case TRACK_DEFAULT_DURATION: return 'DefaultDuration'
    case VIDEO: return 'Video'
    case PIXEL_WIDTH: return 'PixelWidth'
    case PIXEL_HEIGHT: return 'PixelHeight'
    case AUDIO: return 'Audio'
    case SAMPLING_FREQUENCY: return 'SamplingFrequency'
    case CHANNELS: return 'Channels'
    case CLUSTER: return 'Cluster'
    case CLUSTER_TIMECODE: return 'Timecode'
    case SIMPLE_BLOCK: return 'SimpleBlock'
    case BLOCK_GROUP: return 'BlockGroup'
    case BLOCK: return 'Block'
    case DISCARD_PADDING: return 'DiscardPadding'
    case TIMESTAMP_SCALE: return 'TimestampScale'
    case DURATION: return 'Duration'
    case TITLE: return 'Title'
    default: return `element 0x${id.toString(16)}`
  }
}

/** Walk the EBML tree rooted at [start, end), collecting the element
 *  structure (masters nest; unknown-size masters extend to `end`). */
export function walkElements(bytes: Uint8Array, start: number, end: number, depth: number): { elements: MkvElement[]; error?: string } {
  const elements: MkvElement[] = []
  let at = start
  while (at + 2 <= end) {
    const { id, length: idLen } = readId(bytes, at, end)
    if (idLen === 0) return { elements, error: `invalid element ID at byte ${at}` }
    const { size, length: sizeLen, unknown } = readSize(bytes, at + idLen, end)
    if (sizeLen === 0) return { elements, error: `invalid element size at byte ${at + idLen}` }
    const byteStart = at + idLen + sizeLen
    const payloadEnd = unknown ? end : Math.min(byteStart + size, end)
    const el: MkvElement = {
      id,
      headerStart: at,
      byteStart,
      size: payloadEnd - byteStart,
      unknownSize: unknown,
      children: [],
      stepIndex: -1,
    }
    // Masters: containers whose children we walk (to a sane depth).
    const isMaster =
      id === EBML_HEADER || id === SEGMENT || id === INFO || id === TRACKS ||
      id === TRACK_ENTRY || id === VIDEO || id === AUDIO || id === CLUSTER ||
      id === BLOCK_GROUP
    if (isMaster && depth < 6) {
      const child = walkElements(bytes, byteStart, payloadEnd, depth + 1)
      el.children = child.elements
    }
    elements.push(el)
    at = unknown ? end : byteStart + size
    if (unknown) break
  }
  return { elements }
}

/** Lacing: how one block's payload splits into FRAMES. Returns the
 *  frame byte ranges relative to the payload start. */
function laceFrames(
  bytes: Uint8Array,
  payloadStart: number,
  payloadEnd: number,
  flags: number,
): { byteStart: number; size: number }[] {
  const laceType = (flags >> 1) & 3
  if (laceType === 0) {
    // No lacing: the payload is one frame.
    return [{ byteStart: payloadStart, size: payloadEnd - payloadStart }]
  }
  // All laced forms start with the frame count − 1.
  if (payloadStart >= payloadEnd) return [{ byteStart: payloadStart, size: payloadEnd - payloadStart }]
  const count = bytes[payloadStart]! + 1
  let at = payloadStart + 1
  const frames: { byteStart: number; size: number }[] = []
  if (laceType === 1) {
    // Xiph lacing: N−1 sizes, each a 255-run + remainder (NOT one
    // byte — a 255-byte frame is `ff 00`, a 300-byte one `ff 2d`).
    // The last frame takes the remainder of the payload.
    const parsed = readXiphLacedSizes(bytes, at, count - 1, payloadEnd)
    if (!parsed) return [{ byteStart: payloadStart, size: payloadEnd - payloadStart }]
    let cursor = parsed.at
    for (let i = 0; i < count - 1; i++) {
      const size = parsed.sizes[i]!
      if (cursor + size > payloadEnd) {
        return [{ byteStart: payloadStart, size: payloadEnd - payloadStart }]
      }
      frames.push({ byteStart: cursor, size })
      cursor += size
    }
    frames.push({ byteStart: cursor, size: payloadEnd - cursor })
  } else if (laceType === 2) {
    // Fixed-size lacing: every frame the same size.
    const total = payloadEnd - at
    const each = Math.floor(total / count)
    for (let i = 0; i < count; i++) {
      frames.push({ byteStart: at + i * each, size: each })
    }
  } else {
    // EBML lacing (rare): the first frame's size as a vint, then the
    // remaining frames as SIGNED deltas to the previous frame's size
    // (two's complement over the vint's value bits — the spec's
    // bit-6 sign rule) — ALL the sizes first, then the packed frames.
    let at = payloadStart + 1
    const first = readSize(bytes, at, payloadEnd)
    at += first.length
    const sizes = [first.size]
    let prev = first.size
    for (let i = 1; i < count - 1; i++) {
      const d = readSize(bytes, at, payloadEnd)
      at += d.length
      const bits = 7 * d.length - 1
      let delta = d.size
      if (delta >= 1 << (bits - 1)) delta -= 1 << bits
      prev += delta
      sizes.push(prev)
    }
    let cursor = at
    for (const size of sizes) {
      frames.push({ byteStart: cursor, size })
      cursor += size
    }
    frames.push({ byteStart: cursor, size: payloadEnd - cursor })
  }
  return frames
}

/** A SimpleBlock/BlockGroup-Block payload: track-number vint, int16
 *  relative timecode, flags u8, then laced frames. The block's track
 *  vint carries the track number with its marker bit KEPT (track 1 =
 *  0x81 in a 1-byte vint) — the number is the marker-dropped value. */
function parseBlockPayload(
  bytes: Uint8Array,
  payloadStart: number,
  payloadEnd: number,
): { trackNumber: number; relTimecode: number; keyframe: boolean; frames: { byteStart: number; size: number }[] } | null {
  const { length: trackLen } = readId(bytes, payloadStart, payloadEnd)
  if (trackLen === 0 || trackLen > 4) return null
  if (payloadStart + trackLen + 3 > payloadEnd) return null
  let trackNumber = 0
  for (let i = 0; i < trackLen; i++) trackNumber = trackNumber * 256 + (bytes[payloadStart + i]! & (i === 0 ? (0xff >> trackLen) : 0xff))
  const relRaw = (bytes[payloadStart + trackLen]! << 8) | bytes[payloadStart + trackLen + 1]!
  // int16 SIGNED — a B frame's block may carry a NEGATIVE relative
  // timecode (it composes before the cluster's own timestamp).
  const relTimecode = relRaw >= 0x8000 ? relRaw - 0x10000 : relRaw
  const flags = bytes[payloadStart + trackLen + 2]!
  const keyframe = (flags & 0x80) !== 0
  const framesStart = payloadStart + trackLen + 3
  const frames = laceFrames(bytes, framesStart, payloadEnd, flags)
  return { trackNumber, relTimecode, keyframe, frames }
}

// ---------------------------------------------------------------------------
// The model builder.
// ---------------------------------------------------------------------------

interface TrackDraft {
  trackNumber: number
  trackType: 'video' | 'audio' | 'subtitles' | 'other'
  codecId: string
  name?: string
  language?: string
  codecPrivate?: Uint8Array
  codecPrivateOffset?: number
  width?: number
  height?: number
  sampleRate?: number
  channels?: number
  defaultDurationNs?: number
}

function trackTypeName(v: number): MkvTrack['trackType'] {
  return v === 1 ? 'video' : v === 2 ? 'audio' : v === 17 ? 'subtitles' : 'other'
}

/** The container decode: the element walk, the tracks, the sample
 *  tables. Throws on structural breakage (named, like every format). */
export function decodeMkv(bytes: Uint8Array, fileName: string): MkvFileModel {
  const steps: DecodeStep[] = []
  let error: string | undefined

  // The EBML header: DocType + version.
  const top = walkElements(bytes, 0, bytes.length, 0)
  const header = top.elements.find((e) => e.id === EBML_HEADER)
  if (!header) throw new Error('not an MKV/WebM file (no EBML header element)')
  let docType = ''
  let docTypeVersion = 0
  for (const child of header.children) {
    if (child.id === 0x4282) docType = String.fromCharCode(...bytes.subarray(child.byteStart, child.byteStart + child.size))
    if (child.id === 0x4287) docTypeVersion = readUint(bytes, child.byteStart, Math.min(child.size, 8))
  }
  if (docType !== 'matroska' && docType !== 'webm') {
    throw new Error(`the EBML DocType is "${docType}" — not matroska/webm`)
  }

  const segment = top.elements.find((e) => idIn(e, SEGMENT))
  if (!segment) throw new Error('no Segment element — an EBML header without media')

  let timestampScaleNs = 1_000_000
  let durationMs: number | undefined
  let title: string | undefined
  const trackDrafts = new Map<number, TrackDraft>()
  const clusterTimecode = new Map<number, number>()

  for (const el of segment.children) {
    if (el.id === INFO) {
      for (const f of el.children) {
        if (f.id === TIMESTAMP_SCALE) timestampScaleNs = readUint(bytes, f.byteStart, Math.min(f.size, 8))
        if (f.id === DURATION) {
          const v = readFloat(bytes, f.byteStart, f.size === 4 ? 4 : 8)
          durationMs = (v * timestampScaleNs) / 1e6
        }
        if (f.id === TITLE) title = new TextDecoder().decode(bytes.subarray(f.byteStart, f.byteStart + f.size))
      }
    } else if (el.id === TRACKS) {
      for (const entry of el.children) {
        if (entry.id !== TRACK_ENTRY) continue
        const draft: TrackDraft = { trackNumber: 0, trackType: 'other', codecId: '' }
        for (const f of entry.children) {
          if (f.id === TRACK_NUMBER) draft.trackNumber = readUint(bytes, f.byteStart, Math.min(f.size, 8))
          else if (f.id === TRACK_TYPE) draft.trackType = trackTypeName(readUint(bytes, f.byteStart, Math.min(f.size, 8)))
          else if (f.id === TRACK_CODEC_ID) draft.codecId = new TextDecoder().decode(bytes.subarray(f.byteStart, f.byteStart + f.size))
          else if (f.id === TRACK_CODEC_PRIVATE) {
            draft.codecPrivate = bytes.slice(f.byteStart, f.byteStart + f.size)
            draft.codecPrivateOffset = f.byteStart
          }
          else if (f.id === TRACK_NAME) draft.name = new TextDecoder().decode(bytes.subarray(f.byteStart, f.byteStart + f.size))
          else if (f.id === TRACK_LANGUAGE) draft.language = new TextDecoder().decode(bytes.subarray(f.byteStart, f.byteStart + f.size))
          else if (f.id === TRACK_DEFAULT_DURATION) draft.defaultDurationNs = readUint(bytes, f.byteStart, Math.min(f.size, 8))
          else if (f.id === VIDEO) {
            for (const v of f.children) {
              if (v.id === PIXEL_WIDTH) draft.width = readUint(bytes, v.byteStart, Math.min(v.size, 8))
              if (v.id === PIXEL_HEIGHT) draft.height = readUint(bytes, v.byteStart, Math.min(v.size, 8))
            }
          } else if (f.id === AUDIO) {
            for (const a of f.children) {
              if (a.id === SAMPLING_FREQUENCY) draft.sampleRate = readFloat(bytes, a.byteStart, a.size === 4 ? 4 : 8)
              if (a.id === CHANNELS) draft.channels = readUint(bytes, a.byteStart, Math.min(a.size, 8))
            }
          }
        }
        if (draft.trackNumber > 0 && draft.codecId) trackDrafts.set(draft.trackNumber, draft)
      }
    } else if (el.id === CLUSTER) {
      let clusterTc = 0
      for (const f of el.children) {
        if (f.id === CLUSTER_TIMECODE) clusterTc = readUint(bytes, f.byteStart, Math.min(f.size, 8))
      }
      clusterTimecode.set(el.byteStart, clusterTc)
    }
  }

  // The clusters, in file order: each block's absolute timestamp =
  // (cluster Timecode + block relative) × TimestampScale.
  const samplesByTrack = new Map<number, MkvSample[]>()
  const walk = (elements: MkvElement[]): void => {
    for (const el of elements) {
      if (el.id === CLUSTER) {
        let clusterTc = 0
        for (const f of el.children) if (f.id === CLUSTER_TIMECODE) clusterTc = readUint(bytes, f.byteStart, Math.min(f.size, 8))
        for (const f of el.children) {
          if (f.id === SIMPLE_BLOCK) {
            const block = parseBlockPayload(bytes, f.byteStart, f.byteStart + f.size)
            if (block && trackDrafts.has(block.trackNumber)) {
              pushBlock(block.trackNumber, block, clusterTc, bytes)
            }
          } else if (f.id === BLOCK_GROUP) {
            let blockPayload: { start: number; end: number } | null = null
            let discardPaddingNs = 0
            for (const g of f.children) {
              if (g.id === BLOCK) blockPayload = { start: g.byteStart, end: g.byteStart + g.size }
              else if (g.id === DISCARD_PADDING) {
                discardPaddingNs = readSint(bytes, g.byteStart, Math.min(g.size, 8))
              }
            }
            if (blockPayload) {
              const block = parseBlockPayload(bytes, blockPayload.start, blockPayload.end)
              if (block && trackDrafts.has(block.trackNumber)) {
                pushBlock(block.trackNumber, block, clusterTc, bytes, discardPaddingNs)
              }
            }
          }
        }
      } else if (el.children.length > 0) {
        walk(el.children)
      }
    }
  }
  const pushBlock = (
    trackNumber: number,
    block: { trackNumber: number; relTimecode: number; keyframe: boolean; frames: { byteStart: number; size: number }[] },
    clusterTc: number,
    bytesArg: Uint8Array,
    discardPaddingNs = 0,
  ): void => {
    const draft = trackDrafts.get(trackNumber)!
    let list = samplesByTrack.get(trackNumber)
    if (!list) {
      list = []
      samplesByTrack.set(trackNumber, list)
    }
    const timeStartMs = ((clusterTc + block.relTimecode) * timestampScaleNs) / 1e6
    const durationMs = draft.defaultDurationNs ? draft.defaultDurationNs / 1e6 : 0
    for (const [frameIndex, frame] of block.frames.entries()) {
      const index = list.length
      const sample: MkvSample = {
        index,
        byteStart: frame.byteStart,
        size: frame.size,
        timeStart: timeStartMs,
        duration: durationMs,
        sync: block.keyframe,
        idr: block.keyframe,
        frames: [{ byteStart: frame.byteStart, size: frame.size }],
        // DiscardPadding belongs to the block; for a laced block it is
        // the trailing frame that carries the padding.
        ...(discardPaddingNs !== 0 && frameIndex === block.frames.length - 1
          ? { discardPaddingNs }
          : {}),
      }
      // The picture kind for AVC video tracks: the same 24-byte peek
      // mp4 does, over the frame's bytes (a length-prefixed NAL run).
      if (draft.codecId === 'V_MPEG4/ISO/AVC' && draft.codecPrivate) {
        sample.sliceKind = peekMkvAvcSliceKind(bytesArg, draft, frame)
        sample.idr = sample.sliceKind === 'I'
      } else if (draft.codecId === 'V_VP8' && frame.size > 0) {
        // VP8: the picture kind IS the frame tag's bit 0 (0 = keyframe)
        // — a one-byte read. `sync` stays the muxer's keyframe bit; a
        // disagreement (the tag vs the muxer) is the AVC convention's
        // named-lie case.
        const tag = bytesArg[frame.byteStart]!
        const keyframe = (tag & 1) === 0
        sample.sliceKind = keyframe ? 'I' : 'P'
        sample.vp8ShowFrame = (tag & 0x10) !== 0
        sample.vp8Version = (tag >> 1) & 7
        sample.idr = keyframe
      } else if (draft.codecId === 'V_VP9' && frame.size > 0) {
        // VP9: the frame header's own keyframe bit (never the muxer's
        // hint), plus the superframe/show-existing facts. A block can
        // carry several coded frames, so the sample-level display
        // truth comes from every constituent's header.
        const peek = peekVp9Sample(bytesArg, frame.byteStart, frame.byteStart + frame.size)
        const first = peek.first
        if (first) {
          sample.vp9FrameType = first.frameType
          sample.vp9ShowFrame = peek.shown
          sample.vp9ShowExisting = peek.showExisting
          sample.vp9ShowExistingIndex =
            peek.showExistingIndex >= 0 ? peek.showExistingIndex : undefined
          sample.vp9IntraOnly = first.intraOnly
          sample.vp9Profile = first.profile
          sample.vp9ErrorResilient = first.errorResilient
          sample.sliceKind = first.frameType === 'key' ? 'I' : 'P'
          sample.idr = first.frameType === 'key'
        }
        sample.frames = peek.ranges.map((r) => ({ byteStart: r.start, size: r.end - r.start }))
      }
      list.push(sample)
    }
  }
  walk(segment.children)

  // The tracks: drafts → MkvTrack with the registry capability. AVC
  // CodecPrivate parses as avcC (the CodecPrivate gold — the mp4
  // parser reused byte-for-byte).
  const tracks: MkvTrack[] = []
  for (const [trackNumber, draft] of trackDrafts) {
    const codec = mkvCodecIdCodec(draft.codecId)
    const mkvTrack: MkvTrack = {
      trackNumber,
      trackType: draft.trackType,
      codecId: draft.codecId,
      codec,
      name: draft.name,
      language: draft.language,
      codecPrivate: draft.codecPrivate,
      codecPrivateOffset: draft.codecPrivateOffset,
      width: draft.width,
      height: draft.height,
      sampleRate: draft.sampleRate,
      channels: draft.channels,
      defaultDurationNs: draft.defaultDurationNs,
      samples: samplesByTrack.get(trackNumber) ?? [],
      presentationOrder: [],
    }
    if (draft.codecId === 'V_MPEG4/ISO/AVC' && draft.codecPrivate && draft.codecPrivate.length > 6) {
      try {
        mkvTrack.avcC = parseAvcCRecord(draft.codecPrivate, 0, draft.codecPrivate.length)
      } catch {
        // A broken CodecPrivate: the chip stays unsupported-decodable —
        // an open attempt names it.
      }
    }
    if (draft.codecId === 'V_AV1' && draft.codecPrivate && draft.codecPrivate.length >= 4) {
      try {
        // Parse at the CodecPrivate's ABSOLUTE file offset so the
        // config-OBU range (and every step anchored in it) indexes the
        // file, not a detached copy.
        const base = draft.codecPrivateOffset ?? 0
        mkvTrack.av1C = parseAv1C(bytes, base, base + draft.codecPrivate.length).config
        mkvTrack.av1Sequence =
          av1SequenceFromConfig(
            bytes,
            mkvTrack.av1C.configObusStart,
            mkvTrack.av1C.configObusEnd,
          ) ?? undefined
      } catch {
        // A broken av1C: the track stays visible, and an open attempt
        // names the exact failure (the AVC/VP9 convention).
      }
    }
    if (mkvTrack.av1C) {
      // The sequence header may be in the config OBUs or in the first
      // sample; find it once so the frame-id prefix can be skipped.
      if (!mkvTrack.av1Sequence) {
        for (const s of mkvTrack.samples) {
          const found = findAv1SequenceHeader(bytes, s.byteStart, s.byteStart + s.size)
          if (found) {
            mkvTrack.av1Sequence = found.header
            break
          }
        }
      }
      for (const s of mkvTrack.samples) {
        const peek = peekAv1Sample(
          bytes,
          s.byteStart,
          s.byteStart + s.size,
          mkvTrack.av1Sequence ?? null,
        )
        if (!mkvTrack.av1Sequence && peek.sequence) mkvTrack.av1Sequence = peek.sequence
        if (peek.frameType) s.av1FrameType = peek.frameType
        s.av1ShowFrame = peek.showFrame
        s.av1ShowExisting = peek.showExisting
        s.av1ShowExistingIndex =
          peek.showExistingIndex >= 0 ? peek.showExistingIndex : undefined
        s.av1ErrorResilient = peek.errorResilient
        s.av1Profile = mkvTrack.av1C.profile
        if (peek.frameType === 'key') {
          s.idr = true
          s.sliceKind = 'I'
        } else if (peek.frameType === 'intra-only') {
          s.sliceKind = 'I'
        } else if (peek.frameType) {
          s.sliceKind = 'P'
        }
      }
    }
    // The presentation order: sort by composition timestamp (the
    // model's clock is already ms). VP8/VP9 never reorder, and their
    // hidden reference-only pictures are excluded from the player.
    mkvTrack.presentationOrder =
      draft.codecId === 'V_VP8'
        ? mkvTrack.samples.filter((s) => s.vp8ShowFrame !== false).map((s) => s.index)
        : draft.codecId === 'V_VP9'
          ? mkvTrack.samples
              .filter((s) => s.vp9ShowFrame !== false)
              .map((s) => s.index)
          : draft.codecId === 'V_AV1'
            ? mkvTrack.samples
                .filter((s) => s.av1ShowFrame !== false)
                .map((s) => s.index)
            : mkvTrack.samples
                .map((_, i) => i)
                .sort((a, b) => mkvTrack.samples[a]!.timeStart - mkvTrack.samples[b]!.timeStart)
    tracks.push(mkvTrack)
  }
  tracks.sort((a, b) => a.trackNumber - b.trackNumber)

  // The steps: the element tree (the top three levels — deep enough
  // to read, shallow enough to stay a list).
  // The steps: the framing walk. A CLUSTER gets ONE step (its blocks
  // live in the sample table the sidebar lists — a real file carries
  // tens of thousands of blocks; a step each would drown the
  // timeline in framing noise, exactly the mp4 precedent of
  // box-level steps over a separate sample table). Known containers
  // recurse; their leaf fields read values.
  let stepCounter = 0
  const RECURSE_INTO = new Set([
    EBML_HEADER, SEGMENT, INFO, TRACKS, TRACK_ENTRY, VIDEO, AUDIO,
  ])
  const blockCountOf = (el: MkvElement): number => {
    let n = 0
    for (const f of el.children) {
      if (f.id === SIMPLE_BLOCK) n++
      else if (f.id === BLOCK_GROUP) n += f.children.filter((g) => g.id === BLOCK).length
    }
    return n
  }
  const emit = (elements: MkvElement[], depth: number): void => {
    for (const el of elements) {
      const name = elementName(el.id)
      if (el.id === CLUSTER) {
        el.stepIndex = stepCounter++
        let t = 0
        for (const f of el.children) if (f.id === CLUSTER_TIMECODE) t = readUint(bytes, f.byteStart, Math.min(f.size, 8))
        const blocks = blockCountOf(el)
        steps.push({
          type: 'mkv:element',
          category: 'mkvContainer',
          bitStart: el.headerStart * 8,
          bitEnd: (el.headerStart + (el.byteStart - el.headerStart) + el.size) * 8,
          elementId: el.id,
          elementName: name,
          size: el.size,
          depth,
          description: `Cluster: timecode ${t.toLocaleString()} (t=${(((t) * timestampScaleNs) / 1e6).toFixed(0)} ms) · ${blocks} block${blocks === 1 ? '' : 's'} — the blocks are the tracks' samples`,
        })
        continue
      }
      el.stepIndex = stepCounter++
      const value = el.children.length === 0 && el.size > 0 && el.size <= 8 ? readUint(bytes, el.byteStart, el.size) : undefined
      steps.push({
        type: 'mkv:element',
        category: 'mkvContainer',
        bitStart: el.headerStart * 8,
        bitEnd: (el.headerStart + (el.byteStart - el.headerStart) + el.size) * 8,
        elementId: el.id,
        elementName: name,
        size: el.size,
        depth,
        value,
        description: `${name}: ${el.size.toLocaleString()} B${value !== undefined ? ` = ${value.toLocaleString()}` : ''}`,
      })
      if (RECURSE_INTO.has(el.id) && el.children.length > 0) emit(el.children, depth + 1)
    }
  }
  emit(top.elements, 0)

  return {
    kind: 'mkv',
    fileName,
    fileSize: bytes.length,
    steps,
    docType,
    docTypeVersion,
    title,
    timestampScaleNs,
    durationMs,
    tracks,
    elementTree: top.elements,
    error,
  }
}

function idIn(el: MkvElement, id: number): boolean {
  return el.id === id
}

/** The AVC picture kind for one MKV frame: the frame's bytes are a
 *  length-prefixed NAL run (lengthSizeMinusOne from the avcC in the
 *  CodecPrivate). The peek walks to the first slice NAL and reads
 *  slice_type — the same 24-byte read the mp4 model does. */
function peekMkvAvcSliceKind(
  bytes: Uint8Array,
  draft: TrackDraft,
  frame: { byteStart: number; size: number },
): import('../avc/nal').AvcSliceKind | undefined {
  const priv = draft.codecPrivate
  if (!priv || priv.length < 7) return undefined
  const lengthSize = (priv[4]! & 3) + 1
  const kinds = ['P', 'B', 'I', 'SP', 'SI']
  let at = frame.byteStart
  const end = frame.byteStart + frame.size
  while (at + lengthSize <= end) {
    let len = 0
    for (let i = 0; i < lengthSize; i++) len = len * 256 + bytes[at + i]!
    const header = at + lengthSize
    if (len === 0 || header + len > end) break
    const h = bytes[header]!
    const nalType = h & 0x1f
    if (nalType === 1 || nalType === 5) {
      // The slice header: first_mb_in_slice (ue) then slice_type (ue).
      const window: number[] = []
      let zeros = 0
      for (let i = header + 1; i < header + len && window.length < 24; i++) {
        const b = bytes[i]!
        if (zeros >= 2 && b === 0x03) {
          zeros = 0
          continue
        }
        zeros = b === 0 ? zeros + 1 : 0
        window.push(b)
      }
      let bit = 0
      const readBit = (): number | undefined => {
        if (bit >= window.length * 8) return undefined
        const v = (window[bit >> 3]! >>> (7 - (bit & 7))) & 1
        bit++
        return v
      }
      const readUE = (): number | undefined => {
        let lead = 0
        for (;;) {
          const b = readBit()
          if (b === undefined) return undefined
          if (b === 1) break
          lead++
          if (lead > 31) return undefined
        }
        let v = 0
        for (let i = 0; i < lead; i++) {
          const b = readBit()
          if (b === undefined) return undefined
          v = v * 2 + b
        }
        return (1 << lead) - 1 + v
      }
      if (readUE() === undefined) return undefined
      const sliceType = readUE()
      if (sliceType === undefined) return undefined
      const kind = kinds[sliceType % 5] as import('../avc/nal').AvcSliceKind | undefined
      return kind
    }
    at = header + len
  }
  return undefined
}

// ---------------------------------------------------------------------------
// The codec adapters (the container revolution's plumbing: a supported
// track's decode produces a REAL format model, the zip inner pattern).
// ---------------------------------------------------------------------------

/** An MKV Opus track AS an OpusFileModel: the head parsed from the
 *  CodecPrivate (which IS an OpusHead), the audio packets at their
 *  file byte ranges. `openOpusPacket` reads packets by byte range in
 *  the file bytes, so the Ogg page layer is bypassed entirely and the
 *  same decoder serves the track. */
export function mkvAacModel(
  mkv: MkvFileModel,
  track: MkvTrack,
  bytes: Uint8Array,
): AacFileModel {
  const priv = track.codecPrivate
  if (!priv || priv.length === 0) {
    throw new Error('the AAC track carries no CodecPrivate (AudioSpecificConfig)')
  }
  const at = track.codecPrivateOffset ?? 0
  const parsed = parseAudioSpecificConfig(bytes, at, at + priv.length)
  if (parsed.unsupported) throw new Error(parsed.unsupported)
  const accessUnits: { index: number; byteStart: number; byteEnd: number; config: typeof parsed.config }[] = []
  let index = 0
  for (const sample of track.samples) {
    const frames = sample.frames.length > 0 ? sample.frames : [{ byteStart: sample.byteStart, size: sample.size }]
    for (const frame of frames) {
      accessUnits.push({
        index: index++,
        byteStart: frame.byteStart,
        byteEnd: frame.byteStart + frame.size,
        config: parsed.config,
      })
    }
  }
  return aacModelFromUnits(mkv.fileName, mkv.fileSize, parsed.config, accessUnits, {
    steps: [aacConfigStep(parsed.config, parsed.bitFields)],
  })
}

/** An MKV Vorbis track AS a VorbisFileModel: the CodecPrivate holds
 *  the three Xiph-laced header packets, and each block/frame is one
 *  audio packet at its real file range (no Ogg page layer). */
export function mkvVorbisModel(
  mkv: MkvFileModel,
  track: MkvTrack,
  bytes: Uint8Array,
): VorbisFileModel {
  const priv = track.codecPrivate
  if (!priv || priv.length < 2) {
    throw new Error('the Vorbis track carries no CodecPrivate (the three headers)')
  }
  const base = track.codecPrivateOffset ?? 0
  const packetCount = priv[0]! + 1
  if (packetCount !== 3) {
    throw new Error(`unsupported Vorbis CodecPrivate packet count ${packetCount} (expected 3)`)
  }
  const sizes = readXiphLacedSizes(priv, 1, packetCount - 1, priv.length)
  if (!sizes) throw new Error('the Vorbis CodecPrivate header lacing is truncated')
  let cursor = sizes.at
  const headerSources = []
  for (let i = 0; i < packetCount; i++) {
    const size = i < packetCount - 1 ? sizes.sizes[i]! : priv.length - cursor
    if (size < 0 || cursor + size > priv.length) {
      throw new Error('the Vorbis CodecPrivate header sizes exceed the private data')
    }
    headerSources.push(sourceFromRange(bytes, base + cursor, base + cursor + size, i))
    cursor += size
  }
  const headers = parseVorbisHeaders(headerSources)
  const packets: VorbisPacketInfo[] = headerSources.map((source, index) => ({
    index,
    audioIndex: -1,
    source,
  }))
  let index = packetCount
  let audioOrdinal = 0
  for (const sample of track.samples) {
    const frames = sample.frames.length > 0 ? sample.frames : [{ byteStart: sample.byteStart, size: sample.size }]
    for (const frame of frames) {
      const isAudio = frame.size > 0 && (bytes[frame.byteStart]! & 1) === 0
      packets.push({
        index,
        audioIndex: isAudio ? audioOrdinal++ : -1,
        source: sourceFromRange(bytes, frame.byteStart, frame.byteStart + frame.size, index),
      })
      index++
    }
  }
  const audioPackets = packets.slice(packetCount).filter((info) => info.audioIndex >= 0)
  const model: VorbisFileModel = {
    kind: 'vorbis',
    fileName: mkv.fileName,
    fileSize: mkv.fileSize,
    transport: 'mkv',
    initialSampleOffset: 0,
    steps: headers.steps,
    pages: [],
    packets,
    audioPackets,
    identification: headers.identification,
    comments: headers.comments,
    setup: headers.setup,
    sampleRateHz: headers.identification.sampleRate,
    totalSamples: 0,
  }
  warmVorbisTiming(model)
  // Matroska has no Ogg granule. The raw packet timing gives the full
  // decoded length; DiscardPadding on the final block(s) trims the
  // encoder's delay/padding. The container Duration is NOT a sample
  // count (it may be the video's length or a rounded millisecond
  // value), so it must never truncate or extend the PCM.
  const discardSamples = track.samples.reduce(
    (sum, sample) =>
      sum + Math.round(((sample.discardPaddingNs ?? 0) * headers.identification.sampleRate) / 1e9),
    0,
  )
  model.totalSamples = Math.max(0, rawVorbisSampleCount(model) - discardSamples)
  return model
}

/** An MKV FLAC track AS a FlacFileModel: the CodecPrivate IS the
 *  FLAC metadata blocks (STREAMINFO first), so the native stream is
 *  `'fLaC' + metadata + frames` — the frames are the track's block
 *  bytes concatenated in decode order (FLAC frames are independent;
 *  only the metadata header needs to precede them). The last
 *  metadata block's last-flag is FORCED (a muxer may have cleared
 *  it) so the decoder stops reading metadata where the frames begin.
 *  The reconstruction COPIES the frames into one buffer — the
 *  decoder scans the stream; a lazy-range adapter is a later
 *  refinement. */
export function mkvFlacModel(
  mkv: MkvFileModel,
  track: MkvTrack,
  bytes: Uint8Array,
): { model: FlacFileModel; bytes: Uint8Array } {
  return flacStreamFromTrack(
    track.codecPrivate,
    track.samples,
    bytes,
    `${mkv.fileName} · track ${track.trackNumber}`,
  )
}

/** The structural shape both containers' FLAC tracks satisfy. */
export interface FlacFrameRange {
  byteStart: number
  size: number
}

/** The CodecPrivate gold for any container: 'fLaC' + the metadata
 *  blocks (the CodecPrivate) + the frames (independent) → the native
 *  stream the existing FLAC decoder reads. */
export function flacStreamFromTrack(
  priv: Uint8Array | undefined,
  samples: readonly FlacFrameRange[],
  bytes: Uint8Array,
  label: string,
): { model: FlacFileModel; bytes: Uint8Array } {
  if (!priv || priv.length < 4 + 34) {
    throw new Error('the FLAC track carries no CodecPrivate (no STREAMINFO)')
  }
  if (!priv || priv.length < 4 + 34) {
    throw new Error('the FLAC track carries no CodecPrivate (no STREAMINFO)')
  }
  // Two muxer forms exist in the wild: the CodecPrivate is the
  // metadata blocks alone (STREAMINFO first), or the whole native
  // header INCLUDING the 'fLaC' marker (ffmpeg's muxer).
  const hasMagic = priv[0] === 0x66 && priv[1] === 0x4c && priv[2] === 0x61 && priv[3] === 0x43
  const metaStart = hasMagic ? 4 : 0
  if ((priv[metaStart]! & 0x7f) !== 0) {
    throw new Error('the FLAC CodecPrivate does not start with a STREAMINFO block')
  }
  // The prefix the decoder sees: 'fLaC' + the metadata blocks.
  const prefix = new Uint8Array((hasMagic ? 0 : 4) + priv.length)
  let po = 0
  if (!hasMagic) {
    prefix.set([0x66, 0x4c, 0x61, 0x43], 0)
    po = 4
  }
  prefix.set(priv, po)
  // Walk the metadata blocks and force the LAST block's last-flag —
  // a muxer may have cleared it, and the decoder would otherwise
  // keep reading metadata into the frame bytes.
  let at = po + metaStart
  let lastHeader = at
  let blocks = 0
  while (at + 4 <= prefix.length) {
    lastHeader = at
    const len = (prefix[at + 1]! << 16) | (prefix[at + 2]! << 8) | prefix[at + 3]!
    at += 4 + len
    blocks++
    if (at > prefix.length) break
  }
  if (blocks === 0) throw new Error('the FLAC CodecPrivate carries no metadata blocks')
  prefix[lastHeader] = prefix[lastHeader]! | 0x80

  const metaLen = prefix.length
  let framesLen = 0
  for (const s of samples) framesLen += s.size
  const out = new Uint8Array(metaLen + framesLen)
  out.set(prefix, 0)
  let o = metaLen
  for (const s of samples) {
    out.set(bytes.subarray(s.byteStart, s.byteStart + s.size), o)
    o += s.size
  }
  const model = decodeFlac(out, label)
  return { model, bytes: out }
}

const vorbisDurationCache = new WeakMap<MkvTrack, number>()

/** Exact presented duration of a Matroska Vorbis track in seconds.
 *  Cached per track so the sidebar does not re-scan packet headers on
 *  every render. Falls back to 0 (unknown) on a malformed track. */
export function mkvVorbisDurationSec(
  mkv: MkvFileModel,
  track: MkvTrack,
  bytes: Uint8Array,
): number {
  const cached = vorbisDurationCache.get(track)
  if (cached !== undefined) return cached
  try {
    const model = mkvVorbisModel(mkv, track, bytes)
    const seconds = model.totalSamples / Math.max(1, model.sampleRateHz)
    vorbisDurationCache.set(track, seconds)
    return seconds
  } catch {
    vorbisDurationCache.set(track, 0)
    return 0
  }
}
