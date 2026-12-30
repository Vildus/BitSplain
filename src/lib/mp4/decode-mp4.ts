/**
 * The MP4 container (ISO BMFF) — S1 of the AVC epic: the nested box
 * tree parsed with field-level steps, the sample tables resolved into
 * per-track samples (classic stsc/stco/stsz + fragmented moof/trun),
 * and the avcC record extracted (the SPS/PPS NALs + the NAL length
 * size) so the video track's samples can be handed to the AVC decoder.
 *
 * Boxes are BIG-endian and byte-aligned; fields render as REAL bit
 * layouts in the bit stream view. The generator follows the project
 * pattern: one step per box + one step per meaningful field.
 */
import type { DecodeStep, StepBitField } from '../steps'
import { splitNals, nalStep, peekSliceType, peekIsIdr, sliceKindOf, type AvcSliceKind } from '../avc/nal'
import { parseSps, parsePps, type AvcSps, type AvcPps } from '../avc/param-sets'
import { parseAv1C, type Av1CodecConfig } from '../av1/config'
import { peekAv1Sample, type Av1FrameKind } from '../av1/peek'
import { findAv1SequenceHeader, type Av1SequenceHeader } from '../av1/sequence-header'
import {
  AVIF_ALPHA_URN,
  createAvifItemParseState,
  finishAvifItems,
  parseAvifItemBox,
  type AvifItemParseResult,
} from '../avif/avif-container'

// ---------------------------------------------------------------------------
// The container model types
// ---------------------------------------------------------------------------

/** One extracted sample of a track. */
export interface Mp4Sample {
  index: number
  byteStart: number
  size: number
  /** Duration in the track's timescale. */
  duration: number
  /** Presentation time (in the track's timescale). */
  timeStart: number
  /** The ctts composition offset (in the track's timescale): the
   *  sample's display time is timeStart + compositionOffset. B-frame
   *  streams decode in a different order than they display — this is
   *  what puts them back. Zero when the file carries no ctts (no
   *  B frames, or a fragmented stream). */
  compositionOffset: number
  /** A sync sample (an I-frame, for video tracks). The CONTAINER's
   *  hint — it can legitimately list only a subset of the IDRs, so
   *  the keyframe highlight keys on the bitstream's `idr` instead. */
  sync: boolean
  /** The bitstream's random-access truth: the first VCL NAL is an
   *  IDR (type 5), or the AV1 frame header says KEY_FRAME. What the
   *  keyframe highlight keys on. */
  idr: boolean
  /** The picture's slice kind (I/P/B — the sidebar's label), from the
   *  slice header's slice_type; undefined when the peek failed on a
   *  non-sync sample. Filled in after the avcC is known. */
  sliceKind?: AvcSliceKind
  /** AV1 picture kind from the frame header (never the muxer's hint). */
  av1FrameType?: Av1FrameKind
  /** AV1: this sample produces a display event (show_frame or
   *  show_existing_frame). False = reference-only. */
  av1ShowFrame?: boolean
  /** AV1: the sample displays an already-decoded reference slot. */
  av1ShowExisting?: boolean
  av1ShowExistingIndex?: number
  av1ErrorResilient?: boolean
  av1Profile?: number
  /** From a fragmented track (moof/trun) rather than stsc/stco. */
  fragmented: boolean
}

/** The avcC decoder configuration record (ISO 14496-15). */
export interface Mp4AvcC {
  /** The NAL length size minus one (usually 3 → 4-byte prefixes). */
  lengthSizeMinusOne: number
  /** The sequence parameter sets, as NAL byte ranges. */
  sps: { byteStart: number; byteEnd: number }[]
  /** The picture parameter sets. */
  pps: { byteStart: number; byteEnd: number }[]
  configurationVersion: number
  profileIndication: number
  profileCompat: number
  levelIndication: number
  /** The parsed SPSs, in avcC order. */
  parsedSps: AvcSps[]
  /** The parsed PPSs, in avcC order. */
  parsedPps: AvcPps[]
}

export interface Mp4EditEntry {
  /** Segment duration in the MOVIE timescale. */
  segmentDuration: number
  /** Start in the media's own timescale; -1 = an empty edit. */
  mediaTime: number
  /** 16.16 fixed-point rate (1.0 = normal playback). */
  mediaRate: number
}

export interface Mp4TrackReference {
  /** The track-reference type (the child box name: `auxl`, `cdsc`, …). */
  type: string
  /** Referenced track ids, in the order the box stores them. */
  trackIds: number[]
}

export interface Mp4Track {
  id: number
  /** The mdia media handler: 'vide', 'soun', 'meta', … (QuickTime's
   *  minf data handler — `alis`, `url ` — is deliberately not stored). */
  handler: string
  /** The track's timescale (ticks per second). */
  timescale: number
  /** Presentation dimensions (tkhd, 16.16 fixed point), video only. */
  width: number
  height: number
  /** The sample description fourcc ('avc1', 'mp4a', …). */
  sampleType: string
  /** The video track's decoder config, when the track is AVC. */
  avcC?: Mp4AvcC
  /** The AV1 configuration record from an `av01` sample entry. */
  av1C?: Av1CodecConfig
  /** The sequence header from av1C's config OBUs, when present. */
  av1Sequence?: Av1SequenceHeader
  /** The FLAC metadata blocks (STREAMINFO first) of a `fLaC` sample
   *  entry — the dfLa box payload after its version/flags. The
   *  container revolution's CodecPrivate gold: 'fLaC' + this +
   *  frames reconstructs the native stream. */
  flacC?: Uint8Array
  /** The ES descriptor's objectTypeIndication for an `mp4a` sample
   *  entry (0x40 = AAC, 0x6B = MP3 …) — mp4a alone does not name the
   *  codec. */
  audioObjectType?: number
  /** The Opus-in-MP4 `dOps` box payload (the OpusHead fields, big-
   *  endian and without the magic). */
  dOps?: Uint8Array
  /** AAC's DecoderSpecificInfo (AudioSpecificConfig) from esds. */
  aacConfig?: Uint8Array
  /** Absolute byte offset of aacConfig in the file. */
  aacConfigAt?: number
  /** The track's edit list (media priming/padding), when present. */
  editList?: Mp4EditEntry[]
  /** Track references from `tref` (auxiliary-track links, content
   *  descriptions, …). AVIF image sequences use `auxl` from an `auxv`
   *  alpha track to the color track it belongs to. */
  references: Mp4TrackReference[]
  /** The `auxi` sample-entry auxiliary type, when this is an auxv
   *  track (the alpha URN for an AVIF alpha sequence). */
  auxiliaryType?: string
  /** A color track with an alpha auxiliary track referencing it. The
   *  decoder does not composite avis alpha, so this is a named
   *  rejection rather than a silently opaque picture. */
  hasAlpha?: boolean
  /** The alpha auxiliary track id, when `hasAlpha` is set. */
  alphaTrackId?: number
  samples: Mp4Sample[]
  /** The PRESENTATION order: sample indices sorted by their
   *  composition timestamp (decode time + the ctts composition
   *  offset). B-frame streams decode in a different order than they
   *  display; the player walks THIS order (the sample table's own
   *  order stays the decode order everywhere else). */
  presentationOrder: number[]
}

export interface Mp4BoxNode {
  type: string
  /** Payload byte offset (after the header). */
  byteStart: number
  /** Total box size in bytes (header included). */
  size: number
  /** Byte offset just past the box. */
  payloadEnd: number
  /** Header bytes before the payload (8, or 16 for a 64-bit size). */
  headerSize: number
  children: Mp4BoxNode[] | null
  stepIndex: number
}

export interface Mp4Container {
  /** The major brand from ftyp. */
  brand: string
  /** Movie timescale + duration (from mvhd). */
  timescale: number
  duration: number
  boxes: Mp4BoxNode[]
  tracks: Mp4Track[]
  /** Present when the walk ran in AVIF item mode. */
  avif?: AvifItemParseResult
}

// ---------------------------------------------------------------------------
// Reading helpers (big-endian, byte-aligned)
// ---------------------------------------------------------------------------

const fourCC = (bytes: Uint8Array, at: number): string =>
  String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!)

const be16 = (bytes: Uint8Array, at: number): number =>
  (bytes[at]! << 8) | bytes[at + 1]!

const be24 = (bytes: Uint8Array, at: number): number =>
  (bytes[at]! << 16) | (bytes[at + 1]! << 8) | bytes[at + 2]!

const be32 = (bytes: Uint8Array, at: number): number =>
  ((bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0

const be64 = (bytes: Uint8Array, at: number): number =>
  be32(bytes, at) * 0x1_0000_0000 + be32(bytes, at + 4)

/** Boxes that contain other boxes (recursed into). */
const CONTAINER_BOXES = new Set([
  'moov', 'trak', 'edts', 'mdia', 'minf', 'dinf', 'stbl', 'mvex',
  'moof', 'traf', 'udta', 'mfra', 'sinf', 'schi', 'iprp', 'ipco',
  // Track references (auxl from an AVIF alpha auxv track to its color
  // track) are a plain container of per-type track-id arrays.
  'tref',
])
/** Full boxes (version + flags prefix) that are also containers. */
const FULL_CONTAINER_BOXES = new Set(['meta', 'iinf'])

/** A field step, with its real byte-aligned bit layout. The
 *  description IS the meaning — a full sentence with units — never a
 *  bare `box.field: value` (the "68785 of what?" lesson). */
function field(
  bytes: Uint8Array,
  boxType: string,
  at: number,
  len: number,
  field: string,
  value: number | string,
  meaning: string,
  description?: string,
): DecodeStep & { type: 'mp4:field' } {
  void bytes
  const bits: StepBitField[] = [{ group: 'mp4', role: 'structure', bitStart: at * 8, bitEnd: (at + len) * 8, label: `${field} = ${value}` }]
  return {
    type: 'mp4:field',
    category: 'mp4Container',
    bitStart: at * 8,
    bitEnd: (at + len) * 8,
    boxType,
    field,
    value: value as number,
    meaning,
    description: description ?? meaning,
    bitFields: bits,
  }
}

// ---------------------------------------------------------------------------
// The track builder (state threaded through the recursion)
// ---------------------------------------------------------------------------

interface TrackBuilder {
  id: number
  handler: string
  timescale: number
  width: number
  height: number
  sampleType: string
  avcC?: Mp4AvcC
  av1C?: Av1CodecConfig
  av1Sequence?: Av1SequenceHeader
  flacC?: Uint8Array
  audioObjectType?: number
  dOps?: Uint8Array
  aacConfig?: Uint8Array
  aacConfigAt?: number
  editList?: Mp4EditEntry[]
  references: Mp4TrackReference[]
  auxiliaryType?: string
  hasAlpha?: boolean
  alphaTrackId?: number
  // Classic sample tables.
  stts: { count: number; delta: number }[]
  stss: number[] // 1-based sample numbers
  stsc: { firstChunk: number; samplesPerChunk: number }[]
  stsz: number[] // per-sample sizes (0 = uniform via sampleSize)
  stszUniform: number
  /** ctts composition offsets, run-length compressed over samples. */
  ctts: { count: number; offset: number }[]
  chunkOffsets: number[]
  samples: Mp4Sample[]
  presentationOrder: number[]
}

const newTrack = (id: number): TrackBuilder => ({
  id,
  handler: '',
  timescale: 0,
  width: 0,
  height: 0,
  sampleType: '',
  stts: [],
  stss: [],
  stsc: [],
  stsz: [],
  stszUniform: 0,
  ctts: [],
  chunkOffsets: [],
  samples: [],
  presentationOrder: [],
  references: [],
})

/** The classic sample-table inputs (stsc + stco + stsz + stts + stss). */
export interface Mp4SampleTable {
  stsc: { firstChunk: number; samplesPerChunk: number }[]
  chunkOffsets: number[]
  stsz: number[]
  stszUniform: number
  stts: { count: number; delta: number }[]
  stss: number[]
  ctts: { count: number; offset: number }[]
}

/**
 * Resolve the classic sample table into per-sample byte ranges and
 * timestamps. `stsc` entries are sorted by first_chunk, so a forward
 * cursor finds the entry in effect for each chunk in O(chunks + stsc)
 * — the old reverse scan was O(chunks × stsc), which a real file with
 * 136,868 chunks and 119,760 stsc entries turned into ~8 billion
 * iterations (an 11 s container parse).
 */
export function resolveSampleTable(t: Mp4SampleTable): Mp4Sample[] {
  const samples: Mp4Sample[] = []
  if (t.stsz.length === 0 && t.stszUniform > 0 && t.stts.length > 0) {
    const total = t.stts.reduce((n, e) => n + e.count, 0)
    for (let i = 0; i < total; i++) t.stsz.push(t.stszUniform)
  }
  if (t.chunkOffsets.length === 0 || t.stsz.length === 0) return samples
  // stsc: which chunk holds which samples. Entries are (first_chunk,
  // samples_per_chunk, description); sample i lives in the chunk whose
  // range covers it.
  const sizes = t.stsz
  let sample = 0
  let time = 0
  let sttsEntry = 0
  let sttsLeft = t.stts.length > 0 ? t.stts[0]!.count : 0
  const durationOf = (): number => {
    while (sttsLeft === 0 && sttsEntry + 1 < t.stts.length) {
      sttsEntry++
      sttsLeft = t.stts[sttsEntry]!.count
    }
    if (sttsLeft > 0) {
      sttsLeft--
      return t.stts[sttsEntry]!.delta
    }
    return t.stts.length > 0 ? t.stts.at(-1)!.delta : 0
  }
  const syncSet = new Set(t.stss)
  // The ctts composition offset per sample — a second run-length walk
  // beside durationOf (offsetOf is not called after the samples are
  // built, so the state machines stay in lockstep).
  let cttsEntry = 0
  let cttsLeft = t.ctts.length > 0 ? t.ctts[0]!.count : 0
  const offsetOf = (): number => {
    while (cttsLeft === 0 && cttsEntry + 1 < t.ctts.length) {
      cttsEntry++
      cttsLeft = t.ctts[cttsEntry]!.count
    }
    if (cttsLeft > 0) {
      cttsLeft--
      return t.ctts[cttsEntry]!.offset
    }
    return 0
  }
  let stscIndex = 0
  for (let chunk = 0; chunk < t.chunkOffsets.length; chunk++) {
    // The stsc entry in effect for this chunk. Entries are sorted by
    // first_chunk, so the cursor only moves forward.
    const chunkNo = chunk + 1
    while (stscIndex + 1 < t.stsc.length && t.stsc[stscIndex + 1]!.firstChunk <= chunkNo) {
      stscIndex++
    }
    const stscEntry = t.stsc[stscIndex]
    const perChunk = stscEntry && stscEntry.firstChunk <= chunkNo ? stscEntry.samplesPerChunk : 0
    if (perChunk === 0) continue
    let offset = t.chunkOffsets[chunk]!
    for (let i = 0; i < perChunk && sample < sizes.length; i++) {
      const size = sizes[sample]!
      const duration = durationOf()
      const compositionOffset = offsetOf()
      samples.push({
        index: sample,
        byteStart: offset,
        size,
        duration,
        timeStart: time,
        compositionOffset,
        sync: syncSet.has(sample + 1),
        idr: false,
        fragmented: false,
      })
      offset += size
      time += duration
      sample++
    }
  }
  return samples
}

/** Append a resolved sample table to a track's samples. A loop, not
 *  `push(...resolved)`: a real track can carry 200k+ samples, and the
 *  spread would blow the argument limit ("Maximum call stack size
 *  exceeded"). */
export function appendSampleTable(target: Mp4Sample[], table: Mp4SampleTable): void {
  const resolved = resolveSampleTable(table)
  for (let i = 0; i < resolved.length; i++) target.push(resolved[i]!)
}

/** Resolve the classic sample table into the track builder's samples. */
function resolveClassicSamples(t: TrackBuilder): void {
  appendSampleTable(t.samples, t)
}

// ---------------------------------------------------------------------------
// The walk
// ---------------------------------------------------------------------------

/** An MPEG-4 descriptor's tag + payload bounds. Descriptor lengths
 *  are 1–4 seven-bit groups with the high bit as continuation (the
 *  0x80 0x80 0x80 long form ffmpeg writes for an ES descriptor). */
interface Mp4Descriptor {
  tag: number
  start: number
  end: number
}

function readMp4Descriptor(bytes: Uint8Array, at: number, limit: number): Mp4Descriptor | null {
  if (at >= limit) return null
  const tag = bytes[at++]!
  let size = 0
  for (let i = 0; i < 4 && at < limit; i++) {
    const b = bytes[at++]!
    size = (size << 7) | (b & 0x7f)
    if ((b & 0x80) === 0) break
  }
  if (at + size > limit) return null
  return { tag, start: at, end: at + size }
}

/** The ES_Descriptor's DecoderConfigDescriptor: the objectTypeIndication
 *  (which codec an mp4a sample entry carries) and, for AAC, the
 *  DecoderSpecificInfo payload — the AudioSpecificConfig. */
function parseEsdsDecoderConfig(
  bytes: Uint8Array,
  at: number,
  limit: number,
): { objectType: number; at: number; asc?: Uint8Array; ascAt?: number } | null {
  // esds is a FullBox: version/flags, then the ES_Descriptor.
  const es = readMp4Descriptor(bytes, at + 4, limit)
  if (!es || es.tag !== 0x03 || es.start + 3 > es.end) return null
  let p = es.start + 2 // ES_ID
  const flags = bytes[p++]!
  if (flags & 0x80) p += 2 // dependsOn_ES_ID
  if (flags & 0x40) {
    const urlLen = bytes[p++] ?? 0
    p += urlLen
  }
  if (flags & 0x20) p += 2 // OCR_ES_Id
  const dcd = readMp4Descriptor(bytes, p, es.end)
  if (!dcd || dcd.tag !== 0x04 || dcd.start >= dcd.end) return null
  const result: { objectType: number; at: number; asc?: Uint8Array; ascAt?: number } = {
    objectType: bytes[dcd.start]!,
    at: dcd.start,
  }
  // DecoderConfigDescriptor: objectType(1) streamType(1) bufferSizeDB(3)
  // maxBitrate(4) avgBitrate(4), then the DecoderSpecificInfo descriptor.
  const dsi = readMp4Descriptor(bytes, dcd.start + 13, dcd.end)
  if (dsi && dsi.tag === 0x05) {
    result.asc = bytes.slice(dsi.start, dsi.end)
    result.ascAt = dsi.start
  }
  return result
}

export interface Mp4WalkOptions {
  /** Parse AVIF's item tables (meta/pitm/iloc/iinf/iref/iprp) instead
   *  of treating the file as a track-only movie. */
  itemMode?: boolean
  /** The file declares the avis image-sequence brand. */
  sequenceBrand?: boolean
}

export function* decodeMp4Steps(
  bytes: Uint8Array,
  options: Mp4WalkOptions = {},
): Generator<DecodeStep, Mp4Container> {
  if (bytes.length < 12 || fourCC(bytes, 4) !== 'ftyp') {
    throw new Error('not an MP4 file (no ftyp box at the start)')
  }

  const trackList: TrackBuilder[] = []
  const tracksById = new Map<number, TrackBuilder>()
  let currentTrack: TrackBuilder | null = null
  let brand = ''
  let timescale = 0
  let duration = 0
  let idatPayloadStart: number | null = null
  const boxes: Mp4BoxNode[] = []
  const avifState = options.itemMode
    ? createAvifItemParseState(options.sequenceBrand ?? false)
    : null
  // Fragmented state.
  let moofBase = 0 // the current moof's start (default-base-is-moof)
  let trafTrackId = 0
  let trafBaseDataOffset: number | null = null
  let trafDefaultDuration = 0
  let trafDefaultSize = 0
  let trafDefaultSync = true
  let tfdtBase = 0
  let trafHasTfdt = false

  /** Parse one box (recursively); returns the box node. */
  const parseBox = function* (
    at: number,
    end: number,
    depth: number,
    parentType = '',
    propertyIndex = 0,
  ): Generator<DecodeStep, Mp4BoxNode | null> {
    if (at + 8 > end) return null
    let size = be32(bytes, at)
    const type = fourCC(bytes, at + 4)
    let headerSize = 8
    if (size === 1) {
      size = be64(bytes, at + 8)
      headerSize = 16
    } else if (size === 0) {
      size = end - at
    }
    if (size < headerSize || at + size > end) {
      throw new Error(`box ${type} at byte ${at} has an invalid size (${size})`)
    }
    const payloadStart = at + headerSize
    const payloadEnd = at + size
    const isContainer = CONTAINER_BOXES.has(type) || FULL_CONTAINER_BOXES.has(type)
    const step: DecodeStep = {
      type: 'mp4:box',
      category: avifState ? 'avifContainer' : 'mp4Container',
      bitStart: at * 8,
      bitEnd: payloadStart * 8,
      boxType: type,
      size,
      byteStart: payloadStart,
      depth,
      container: isContainer,
      description: `Box ${type} (depth ${depth}): ${size.toLocaleString()} B`,
    }
    yield step
    const node: Mp4BoxNode = {
      type,
      byteStart: payloadStart,
      size,
      payloadEnd,
      headerSize,
      children: isContainer ? [] : null,
      stepIndex: -1,
    }
    if (type === 'idat') idatPayloadStart = payloadStart
    if (avifState) {
      yield* parseAvifItemBox(bytes, type, payloadStart, payloadEnd, propertyIndex, avifState)
    }

    let cursor = payloadStart
    if (type === 'ftyp') {
      brand = fourCC(bytes, cursor)
      yield field(bytes, type, cursor, 4, 'major_brand', brand, `the file's major brand: ${brand}`)
      yield field(bytes, type, cursor + 4, 4, 'minor_version', be32(bytes, cursor + 4), "the brand's minor version")
      const compatCount = Math.floor((payloadEnd - cursor - 8) / 4)
      for (let i = 0; i < compatCount; i++) {
        const b = fourCC(bytes, cursor + 8 + i * 4)
        yield field(bytes, type, cursor + 8 + i * 4, 4, `compatible_brand`, b, `also compatible with ${b}`)
      }
    } else if (type === 'mdat') {
      // The payload's byte range is the node's; nothing to parse.
    } else if (type === 'mvhd') {
      const version = bytes[cursor]!
      cursor += 4
      // After version+flags: v0 = creation(4) modification(4) then
      // timescale(4) duration(4); v1 = creation(8) modification(8)
      // then timescale(4) duration(8).
      if (version === 1) {
        timescale = be32(bytes, cursor + 16)
        duration = be64(bytes, cursor + 20)
        yield field(bytes, type, cursor + 16, 4, 'timescale', timescale, `the movie's clock ticks ${timescale.toLocaleString()} times per second — every duration below is in these ticks`)
        yield field(bytes, type, cursor + 20, 8, 'duration', duration, `the whole movie lasts ${(duration / timescale).toFixed(3)} s (${duration.toLocaleString()} ticks)`)
      } else {
        timescale = be32(bytes, cursor + 8)
        duration = be32(bytes, cursor + 12)
        yield field(bytes, type, cursor + 8, 4, 'timescale', timescale, `the movie's clock ticks ${timescale.toLocaleString()} times per second — every duration below is in these ticks`)
        yield field(bytes, type, cursor + 12, 4, 'duration', duration, `the whole movie lasts ${(duration / timescale).toFixed(3)} s (${duration.toLocaleString()} ticks)`)
      }
    } else if (type === 'trak') {
      currentTrack = newTrack(trackList.length + 1)
      trackList.push(currentTrack)
    } else if (type === 'tkhd') {
      const version = bytes[cursor]!
      const trackIdAt = cursor + (version === 1 ? 20 : 12)
      const id = be32(bytes, trackIdAt)
      yield field(bytes, type, trackIdAt, 4, 'track_id', id, `track ${id}`)
      if (currentTrack) {
        currentTrack.id = id
        tracksById.set(id, currentTrack)
      }
      const dimsAt = payloadEnd - 8
      const w = be32(bytes, dimsAt) / 65536
      const h = be32(bytes, dimsAt + 4) / 65536
      yield field(bytes, type, dimsAt, 4, 'width', w, `this track is displayed ${w} pixels wide (16.16 fixed point)`)
      yield field(bytes, type, dimsAt + 4, 4, 'height', h, `this track is displayed ${h} pixels tall`)
      if (currentTrack) {
        currentTrack.width = w
        currentTrack.height = h
      }
    } else if (type === 'mdhd') {
      // After version+flags: v0 = creation(4) modification(4) then
      // timescale(4) duration(4); v1 = creation(8) modification(8)
      // then timescale(4) duration(8).
      const version = bytes[cursor]!
      const tsAt = cursor + (version === 1 ? 20 : 12)
      const durAt = tsAt + 4
      const ts = be32(bytes, tsAt)
      const dur = version === 1 ? be64(bytes, durAt) : be32(bytes, durAt)
      yield field(bytes, type, tsAt, 4, 'timescale', ts, `this track's clock ticks ${ts.toLocaleString()} times per second — its samples' durations are in these ticks`)
      yield field(bytes, type, durAt, version === 1 ? 8 : 4, 'duration', dur, `this track's media lasts ${(dur / ts).toFixed(3)} s (${dur.toLocaleString()} ticks)`)
      if (currentTrack) currentTrack.timescale = ts
    } else if (type === 'hdlr') {
      const handler = fourCC(bytes, cursor + 8)
      // The MEDIA handler lives in mdia. QuickTime also puts a data
      // handler (`alis`, `url `) in minf; it used to overwrite the
      // media handler and every track became unclickable.
      const isMediaHandler = parentType === 'mdia'
      yield field(
        bytes,
        type,
        cursor + 8,
        4,
        'handler_type',
        handler,
        isMediaHandler
          ? handler === 'vide'
            ? 'a video track'
            : handler === 'soun'
              ? 'an audio track'
              : `a ${handler} track`
          : avifState && handler === 'pict'
            ? 'the AVIF item handler (pict)'
            : `a ${handler} data handler (the media handler is in mdia)`,
      )
      if (currentTrack && isMediaHandler) currentTrack.handler = handler
    } else if (type === 'stsd') {
      cursor += 4 // version+flags, entry_count
      yield field(bytes, type, cursor, 4, 'entry_count', be32(bytes, cursor), 'how many sample descriptions follow')
      cursor += 4
      while (cursor + 8 <= payloadEnd) {
        const entrySize = be32(bytes, cursor)
        const entryType = fourCC(bytes, cursor + 4)
        const entryEnd = cursor + entrySize
        if (entryEnd > payloadEnd) break
        yield {
          type: 'mp4:box',
          category: 'mp4Container',
          bitStart: cursor * 8,
          bitEnd: (cursor + 8) * 8,
          boxType: entryType,
          size: entrySize,
          byteStart: cursor + 8,
          depth: depth + 1,
          container: true,
          description: `Sample description: ${entryType}${entryType === 'avc1' ? ' — an AVC (H.264) video sample entry' : ''}`,
        }
        if (entryType === 'fLaC') {
          if (currentTrack) currentTrack.sampleType = 'fLaC'
          // AudioSampleEntry: the 28-byte header may be followed by
          // QuickTime's version-1/2 extension, then the codec boxes.
          const version = be16(bytes, cursor + 16)
          const extra = version === 1 ? 16 : version === 2 ? 36 : 0
          yield* parseAudioConfigBoxes(
            Math.min(entryEnd, cursor + 8 + 28 + extra),
            entryEnd,
            depth + 2,
          )
        } else if (entryType === 'mp4a' || entryType === 'Opus' || entryType === 'alac') {
          if (currentTrack) currentTrack.sampleType = entryType
          // AudioSampleEntry: the 28-byte header may be followed by
          // QuickTime's version-1/2 extension, then the codec boxes
          // (esds for AAC/MP3, dOps for Opus, alac for ALAC), possibly
          // wrapped in `wave`.
          const version = be16(bytes, cursor + 16)
          const extra = version === 1 ? 16 : version === 2 ? 36 : 0
          yield* parseAudioConfigBoxes(
            Math.min(entryEnd, cursor + 8 + 28 + extra),
            entryEnd,
            depth + 2,
          )
        } else if (entryType === 'avc1' || entryType === 'av01') {
          const w = be16(bytes, cursor + 32)
          const h = be16(bytes, cursor + 34)
          if (currentTrack) {
            if (!currentTrack.width) currentTrack.width = w
            if (!currentTrack.height) currentTrack.height = h
            currentTrack.sampleType = entryType
          }
          // Walk the entry's sub-boxes to find the codec config record.
          let sub = cursor + 8 + 78
          while (sub + 8 <= entryEnd) {
            const subSize = be32(bytes, sub)
            const subType = fourCC(bytes, sub + 4)
            if (subSize < 8 || sub + subSize > entryEnd) break
            yield {
              type: 'mp4:box',
              category: 'mp4Container',
              bitStart: sub * 8,
              bitEnd: (sub + 8) * 8,
              boxType: subType,
              size: subSize,
              byteStart: sub + 8,
              depth: depth + 2,
              container: false,
              description:
                subType === 'avcC'
                  ? 'The AVC decoder configuration record: the SPS and PPS NALs'
                  : subType === 'av1C'
                    ? 'The AV1 codec configuration record: profile, bit depth and config OBUs'
                    : `Sample entry sub-box ${subType}`,
            }
            if (subType === 'avcC' && entryType === 'avc1') {
              const avcC = yield* parseAvcC(bytes, sub + 8, sub + subSize, depth + 3)
              if (currentTrack) currentTrack.avcC = avcC
            } else if (subType === 'av1C' && entryType === 'av01') {
              const parsed = parseAv1C(bytes, sub + 8, sub + subSize)
              if (currentTrack) {
                currentTrack.av1C = parsed.config
                const sequence = findAv1SequenceHeader(
                  bytes,
                  parsed.config.configObusStart,
                  parsed.config.configObusEnd,
                )
                if (sequence) {
                  currentTrack.av1Sequence = sequence.header
                  yield* sequence.steps
                }
              }
              yield* parsed.steps
            } else if (subType === 'auxi' && entryType === 'av01') {
              // Auxiliary image sequence sample entry: full-box
              // version/flags, then a null-terminated aux track type
              // URN (alpha for an AVIF image sequence).
              const textStart = sub + 8 + 4
              const textEnd = sub + subSize
              let end = textStart
              while (end < textEnd && bytes[end] !== 0) end++
              let auxType = ''
              for (let at = textStart; at < end; at++) auxType += String.fromCharCode(bytes[at]!)
              if (currentTrack) currentTrack.auxiliaryType = auxType
              yield field(
                bytes,
                'auxi',
                textStart,
                Math.max(0, end - textStart),
                'aux_track_type',
                auxType,
                `auxiliary track type ${auxType || '(empty)'}`,
              )
            }
            sub += subSize
          }
        } else if (currentTrack) {
          currentTrack.sampleType = currentTrack.sampleType || entryType
        }
        cursor = entryEnd
      }
    } else if (type === 'elst') {
      const version = bytes[cursor]!
      const entryCount = be32(bytes, cursor + 4)
      let at = cursor + 8
      const entries: Mp4EditEntry[] = []
      for (let i = 0; i < entryCount; i++) {
        if (version === 1) {
          if (at + 20 > payloadEnd) break
          const segmentDuration = be64(bytes, at)
          const mediaTime = be64(bytes, at + 8)
          const rate = be32(bytes, at + 16) / 65536
          entries.push({
            segmentDuration,
            mediaTime: mediaTime >= 2 ** 63 ? mediaTime - 2 ** 64 : mediaTime,
            mediaRate: rate,
          })
          yield field(bytes, type, at, 8, 'segment_duration', segmentDuration, `edit ${i}: ${segmentDuration.toLocaleString()} movie-timescale ticks of presentation`)
          yield field(bytes, type, at + 8, 8, 'media_time', mediaTime, `edit ${i}: media starts at ${mediaTime.toLocaleString()} track-timescale ticks`)
          at += 20
        } else {
          if (at + 12 > payloadEnd) break
          const segmentDuration = be32(bytes, at)
          const mediaTime = be32(bytes, at + 4) << 0
          const rate = be32(bytes, at + 8) / 65536
          entries.push({ segmentDuration, mediaTime, mediaRate: rate })
          yield field(bytes, type, at, 4, 'segment_duration', segmentDuration, `edit ${i}: ${segmentDuration.toLocaleString()} movie-timescale ticks of presentation`)
          yield field(bytes, type, at + 4, 4, 'media_time', mediaTime, `edit ${i}: media starts at ${mediaTime.toLocaleString()} track-timescale ticks${mediaTime < 0 ? ' (an empty edit)' : ''}`)
          at += 12
        }
      }
      if (currentTrack) currentTrack.editList = entries
    } else if (type === 'tref') {
      // Track references: one child box per reference type (`auxl`,
      // `cdsc`, …), payload = an array of 32-bit track ids. AVIF image
      // sequences put `auxl` on the auxv alpha track pointing at the
      // color track it belongs to.
      let refAt = payloadStart
      while (refAt + 8 <= payloadEnd) {
        const refSize = be32(bytes, refAt)
        const refType = fourCC(bytes, refAt + 4)
        if (refSize < 8 || refAt + refSize > payloadEnd) break
        const count = Math.floor((refSize - 8) / 4)
        const trackIds: number[] = []
        for (let i = 0; i < count; i++) trackIds.push(be32(bytes, refAt + 8 + i * 4))
        if (currentTrack) currentTrack.references.push({ type: refType, trackIds })
        yield field(
          bytes,
          type,
          refAt + 8,
          refSize - 8,
          `${refType}_track_ids`,
          trackIds.join(','),
          `track reference ${refType} → ${trackIds.length ? trackIds.map((id) => `#${id}`).join(', ') : 'no tracks'}`,
        )
        refAt += refSize
      }
    } else if (type === 'stts') {
      cursor += 4
      const count = be32(bytes, cursor)
      yield field(bytes, type, cursor, 4, 'entry_count', count, `the samples' durations, run-length compressed: ${count} entries of the form "N samples last D ticks each"`)
      cursor += 4
      let sampleBase = 0
      for (let i = 0; i < count && cursor + 8 <= payloadEnd; i++) {
        const cnt = be32(bytes, cursor)
        const delta = be32(bytes, cursor + 4)
        const ts = currentTrack?.timescale ?? 0
        const secs = ts > 0 ? ` (${(delta / ts).toFixed(3)} s each)` : ''
        yield field(
          bytes, type, cursor, 8, `entry_${i}`, cnt,
          `samples ${sampleBase.toLocaleString()}–${(sampleBase + cnt - 1).toLocaleString()} each last ${delta.toLocaleString()} ticks${secs}`,
        )
        sampleBase += cnt
        if (currentTrack) currentTrack.stts.push({ count: cnt, delta })
        cursor += 8
      }
    } else if (type === 'ctts') {
      // Composition offsets (ISO 14496-12): each sample's presentation
      // timestamp is its DECODE time plus this offset — B-frame
      // streams decode in a different order than they display, and
      // this table is what puts them back. Read SIGNED regardless of
      // the box version: version 1 says signed in the spec, but
      // version-0 boxes carrying negative bit patterns are all over
      // the wild (a real file's B frames shipped −1001 in a v0 box),
      // and ffmpeg's demuxer sign-extends unconditionally
      // (`int duration = avio_rb32`) — we match what players show.
      cursor += 4
      const count = be32(bytes, cursor)
      yield field(bytes, type, cursor, 4, 'entry_count', count, `the samples' composition offsets, run-length compressed: ${count} entries of the form "N samples display offset by D ticks"`)
      cursor += 4
      let sampleBase = 0
      for (let i = 0; i < count && cursor + 8 <= payloadEnd; i++) {
        const cnt = be32(bytes, cursor)
        const offset = be32(bytes, cursor + 4) | 0
        const ts = currentTrack?.timescale ?? 0
        const secs = ts > 0 ? ` (${(offset / ts).toFixed(3)} s)` : ''
        if (i < 8 || i === count - 1) {
          yield field(
            bytes, type, cursor, 8, `entry_${i}`, cnt,
            `samples ${sampleBase.toLocaleString()}–${(sampleBase + cnt - 1).toLocaleString()} display ${offset >= 0 ? '+' : '−'}${Math.abs(offset).toLocaleString()} ticks from their decode time${secs}`,
          )
        }
        sampleBase += cnt
        if (currentTrack) currentTrack.ctts.push({ count: cnt, offset })
        cursor += 8
      }
    } else if (type === 'stss') {
      cursor += 4
      const count = be32(bytes, cursor)
      yield field(bytes, type, cursor, 4, 'entry_count', count, `${count} sync samples (I-frames)`)
      cursor += 4
      for (let i = 0; i < count && cursor + 4 <= payloadEnd; i++) {
        const n = be32(bytes, cursor)
        if (i < 8 || i === count - 1) {
          yield field(
            bytes, type, cursor, 4, `sync_sample_${i}`, n,
            `sample ${n} is a sync sample — an I-frame, decodable without any other (the AVC decode target)`,
          )
        }
        if (currentTrack) currentTrack.stss.push(n)
        cursor += 4
      }
    } else if (type === 'stsc') {
      cursor += 4
      const count = be32(bytes, cursor)
      yield field(bytes, type, cursor, 4, 'entry_count', count, `how many samples sit in each chunk of mdat: ${count} rules of the form "from chunk K on, every chunk holds N samples"`)
      cursor += 4
      for (let i = 0; i < count && cursor + 12 <= payloadEnd; i++) {
        const firstChunk = be32(bytes, cursor)
        const per = be32(bytes, cursor + 4)
        const nextFrom = i + 1 < count ? be32(bytes, cursor + 12) : null
        yield field(
          bytes, type, cursor, 12, `entry_${i}`, firstChunk,
          `from chunk ${firstChunk.toLocaleString()} on${nextFrom !== null ? ` (until chunk ${nextFrom.toLocaleString()})` : ' (to the end)'}, every chunk holds ${per} samples`,
        )
        if (currentTrack) currentTrack.stsc.push({ firstChunk, samplesPerChunk: per })
        cursor += 12
      }
    } else if (type === 'stsz') {
      cursor += 4
      const uniform = be32(bytes, cursor)
      const count = be32(bytes, cursor + 4)
      yield field(bytes, type, cursor, 4, 'sample_size', uniform, uniform === 0 ? 'the samples have different sizes — one size field per sample follows' : `every sample is ${uniform.toLocaleString()} B (one size for all)`)
      yield field(bytes, type, cursor + 4, 4, 'sample_count', count, `the track holds ${count.toLocaleString()} samples in total`)
      if (currentTrack) currentTrack.stszUniform = uniform
      cursor += 8
      if (uniform === 0) {
        for (let i = 0; i < count && cursor + 4 <= payloadEnd; i++) {
          const s = be32(bytes, cursor)
          if (currentTrack) currentTrack.stsz.push(s)
          if (i < 4 || i === count - 1) {
            yield field(bytes, type, cursor, 4, `size_${i}`, s, `sample ${i + 1} is ${s.toLocaleString()} B`)
          }
          cursor += 4
        }
      }
    } else if (type === 'stco' || type === 'co64') {
      cursor += 4
      const count = be32(bytes, cursor)
      yield field(bytes, type, cursor, 4, 'entry_count', count, `${count} chunk offsets`)
      cursor += 4
      for (let i = 0; i < count && cursor + (type === 'stco' ? 4 : 8) <= payloadEnd; i++) {
        const off = type === 'stco' ? be32(bytes, cursor) : be64(bytes, cursor)
        if (currentTrack) currentTrack.chunkOffsets.push(off)
        if (i < 4 || i === count - 1) {
          yield field(bytes, type, cursor, type === 'stco' ? 4 : 8, `chunk_${i}`, off, `chunk ${i + 1}'s data starts at byte ${off.toLocaleString()} of the file`)
        }
        cursor += type === 'stco' ? 4 : 8
      }
    } else if (type === 'moof') {
      moofBase = at
    } else if (type === 'mfhd') {
      cursor += 4
      yield field(bytes, type, cursor, 4, 'sequence_number', be32(bytes, cursor), "the movie fragment's sequence number")
    } else if (type === 'tfhd') {
      cursor += 4
      const flags = be24(bytes, cursor - 3)
      trafTrackId = be32(bytes, cursor)
      yield field(bytes, type, cursor, 4, 'track_id', trafTrackId, `fragment of track ${trafTrackId}`)
      cursor += 4
      trafBaseDataOffset = null
      trafDefaultDuration = 0
      trafDefaultSize = 0
      trafHasTfdt = false
      trafDefaultSync = false // without flags info, assume non-sync
      if (flags & 0x000001) {
        trafBaseDataOffset = be64(bytes, cursor)
        yield field(bytes, type, cursor, 8, 'base_data_offset', trafBaseDataOffset, `the fragment's data starts at byte ${trafBaseDataOffset}`)
        cursor += 8
      }
      if (flags & 0x000008) {
        trafDefaultDuration = be32(bytes, cursor)
        yield field(bytes, type, cursor, 4, 'default_sample_duration', trafDefaultDuration, `${trafDefaultDuration} ticks per sample by default`)
        cursor += 4
      }
      if (flags & 0x000010) {
        trafDefaultSize = be32(bytes, cursor)
        yield field(bytes, type, cursor, 4, 'default_sample_size', trafDefaultSize, `${trafDefaultSize} B per sample by default`)
        cursor += 4
      }
      if (flags & 0x000020) {
        const f = be32(bytes, cursor)
        trafDefaultSync = (f & 0x01000000) === 0 // sample_is_non_sync_sample bit
        yield field(bytes, type, cursor, 4, 'default_sample_flags', f, trafDefaultSync ? 'sync samples by default' : 'non-sync samples by default')
        cursor += 4
      }
    } else if (type === 'tfdt') {
      const version = bytes[cursor]!
      cursor += 4
      trafHasTfdt = true
      tfdtBase = version === 1 ? be64(bytes, cursor) : be32(bytes, cursor)
      yield field(bytes, type, cursor, version === 1 ? 8 : 4, 'baseMediaDecodeTime', tfdtBase, `the fragment's first sample decodes at tick ${tfdtBase}`)
    } else if (type === 'trun') {
      cursor += 4
      const flags = be24(bytes, cursor - 3)
      const count = be32(bytes, cursor)
      yield field(bytes, type, cursor, 4, 'sample_count', count, `${count} samples in this fragment`)
      cursor += 4
      let dataOffset = 0
      if (flags & 0x000001) {
        dataOffset = be32(bytes, cursor) | 0
        yield field(bytes, type, cursor, 4, 'data_offset', dataOffset, `the samples start ${dataOffset} B from the fragment's base`)
        cursor += 4
      }
      // first_sample_flags (0x000004) is a SINGLE u32 after
      // data_offset (the first sample's flags); per-sample flags
      // are 0x000400.
      let firstSampleSync: boolean | null = null
      if (flags & 0x000004) {
        const f = be32(bytes, cursor)
        firstSampleSync = (f & 0x01000000) === 0
        yield field(bytes, type, cursor, 4, 'first_sample_flags', f, firstSampleSync ? 'the first sample is a sync sample' : 'the first sample is not a sync sample')
        cursor += 4
      }
      const perDuration = flags & 0x000100
      const perSize = flags & 0x000200
      const perFlags = flags & 0x000400
      const perCts = flags & 0x000800
      // Base: default-base-is-moof, or tfhd's base_data_offset.
      const base = trafBaseDataOffset !== null ? trafBaseDataOffset : moofBase
      const track = tracksById.get(trafTrackId) ?? (() => {
        const t = newTrack(trafTrackId)
        tracksById.set(trafTrackId, t)
        trackList.push(t)
        return t
      })()
      let offset = base + dataOffset
      let time = trafHasTfdt ? tfdtBase : 0
      const fragIndex = track.samples.length
      for (let i = 0; i < count; i++) {
        let dur = trafDefaultDuration
        let size = trafDefaultSize
        let sync = trafDefaultSync
        if (i === 0 && firstSampleSync !== null) sync = firstSampleSync
        if (perDuration) {
          dur = be32(bytes, cursor)
          cursor += 4
        }
        if (perSize) {
          size = be32(bytes, cursor)
          cursor += 4
        }
        if (perFlags) {
          const f = be32(bytes, cursor)
          sync = (f & 0x01000000) === 0
          cursor += 4
        }
        if (perCts) cursor += 4
        track.samples.push({
          index: fragIndex + i,
          byteStart: offset,
          size,
          duration: dur,
          timeStart: time,
          compositionOffset: 0,
          sync,
          idr: false,
          fragmented: true,
        })
        offset += size
        time += dur
      }
    }

    if (isContainer) {
      // 'meta' exists in TWO variants: the ISO full box (version+flags
      // before its children) and the QuickTime one (children directly —
      // Android phones write the latter into moov). Discriminate by
      // peeking: if the bytes 4 into the payload look like a box TYPE
      // (printable ASCII), the children start at the payload itself.
      let childStart = payloadStart
      if (type === 'iinf' && payloadStart + 6 <= payloadEnd) {
        // iinf is a full box with a 16-bit (v0) or 32-bit (v1) entry
        // count before its infe children.
        const version = bytes[payloadStart]!
        childStart = payloadStart + 4 + (version === 0 ? 2 : 4)
      } else if (type === 'meta' && payloadStart + 8 <= payloadEnd) {
        const peek = bytes.subarray(payloadStart + 4, payloadStart + 8)
        const looksLikeType =
          peek[0]! >= 0x20 && peek[0]! < 0x7f &&
          peek[1]! >= 0x20 && peek[1]! < 0x7f &&
          peek[2]! >= 0x20 && peek[2]! < 0x7f &&
          peek[3]! >= 0x20 && peek[3]! < 0x7f
        if (!looksLikeType) childStart += 4
      }
      cursor = childStart
      let childIndex = 0
      while (cursor + 8 <= payloadEnd) {
        const childStart = cursor
        const nextProperty = type === 'ipco' ? ++childIndex : 0
        const child = yield* parseBox(cursor, payloadEnd, depth + 1, type, nextProperty)
        if (!child) break
        node.children!.push(child)
        cursor = nextBoxEnd(childStart, bytes, payloadEnd)
      }
      // A trak's builder must not outlive its box (a later track's
      // boxes would otherwise inherit the previous track's state).
      if (type === 'trak') currentTrack = null
      // Say WHERE "below" is: the children's names, and that they are
      // the steps that immediately follow this one.
      const names = node.children!.map((c) => c.type)
      const unique = [...new Set(names)]
      step.description =
        `Box ${type} (depth ${depth}): ${size.toLocaleString()} B — a container; ` +
        `its ${names.length} sub-box${names.length === 1 ? '' : 'es'} (${unique.join(', ')}) are the steps that follow`
    } else if (type === 'mdat') {
      step.description = avifState
        ? `Box mdat (depth ${depth}): ${size.toLocaleString()} B — the coded item payloads (iloc says which byte ranges belong to which item)`
        : `Box mdat (depth ${depth}): ${size.toLocaleString()} B — the media payload: the samples' raw bytes (the sample tables in moov say which bytes belong to which sample)`
    }
    return node
  }

  /** Parse an AudioSampleEntry's codec-configuration boxes. ISO MP4
   *  puts esds/dOps directly after the 28-byte audio header; QuickTime
   *  adds 16 (version 1) or 36 (version 2) bytes and wraps the codec
   *  boxes in a `wave` atom. Both shapes are walked here so the same
   *  track model comes out. */
  const parseAudioConfigBoxes = function* (
    start: number,
    end: number,
    depth: number,
  ): Generator<DecodeStep, void> {
    let sub = start
    while (sub + 8 <= end) {
      const subSize = be32(bytes, sub)
      const subType = fourCC(bytes, sub + 4)
      if (subSize < 8 || sub + subSize > end) break
      const subPayload = sub + 8
      const subEnd = sub + subSize
      if (subType === 'wave') {
        yield {
          type: 'mp4:box',
          category: 'mp4Container',
          bitStart: sub * 8,
          bitEnd: subPayload * 8,
          boxType: subType,
          size: subSize,
          byteStart: subPayload,
          depth,
          container: true,
          description:
            'QuickTime wave wrapper — the codec configuration boxes inside the sound sample entry',
        }
        yield* parseAudioConfigBoxes(subPayload, subEnd, depth + 1)
        sub = subEnd
        continue
      }
      let description = `Sample entry sub-box ${subType}`
      if (subType === 'esds') {
        description = 'The ES descriptor: objectTypeIndication names the codec inside mp4a'
        if (currentTrack) {
          const parsed = parseEsdsDecoderConfig(bytes, subPayload, subEnd)
          if (parsed) {
            currentTrack.audioObjectType = parsed.objectType
            if (parsed.asc) {
              currentTrack.aacConfig = parsed.asc
              currentTrack.aacConfigAt = parsed.ascAt
            }
            yield field(
              bytes,
              'esds',
              parsed.at,
              1,
              'objectTypeIndication',
              `0x${parsed.objectType.toString(16).padStart(2, '0')}`,
              parsed.objectType === 0x6b || parsed.objectType === 0x69
                ? 'MPEG-1/2 audio (Layer III) — an MP3 track'
                : parsed.objectType === 0x40 || (parsed.objectType >= 0x66 && parsed.objectType <= 0x68)
                  ? 'MPEG-4 AAC — an AAC track'
                  : `codec object type 0x${parsed.objectType.toString(16)} — not decoded by this app`,
            )
          }
        }
      } else if (subType === 'dOps') {
        description = 'The Opus configuration: channels, pre-skip, input rate, gain and channel mapping'
        if (currentTrack) currentTrack.dOps = bytes.slice(subPayload, subEnd)
      } else if (subType === 'dfLa') {
        description = 'The FLAC configuration: version/flags, then the STREAMINFO metadata block'
        if (currentTrack) currentTrack.flacC = bytes.slice(subPayload + 4, subEnd)
      }
      yield {
        type: 'mp4:box',
        category: 'mp4Container',
        bitStart: sub * 8,
        bitEnd: subPayload * 8,
        boxType: subType,
        size: subSize,
        byteStart: subPayload,
        depth,
        container: false,
        description,
      }
      sub = subEnd
    }
  }

  let at = 0
  while (at + 8 <= bytes.length) {
    const node = yield* parseBox(at, bytes.length, 0)
    if (!node) break
    boxes.push(node)
    at = nextBoxEnd(at, bytes, bytes.length)
  }

  // Finish the classic sample tables.
  for (const t of trackList) resolveClassicSamples(t)
  // Sort each track's samples chronologically (fragmented files mix
  // classic prologue samples and fragments).
  for (const t of trackList) {
    t.samples.sort((a, b) => a.timeStart - b.timeStart)
    t.samples.forEach((s, i) => (s.index = i))
    // The PRESENTATION order (the player's domain): sort the (now
    // final) indices by composition timestamp. A stable sort keeps
    // same-timestamp samples in decode order; a track without ctts
    // (no B frames) yields the identity — decode order IS display
    // order.
    t.presentationOrder = t.samples
      .map((_, i) => i)
      .sort((a, b) => {
        const pa = t.samples[a]!.timeStart + t.samples[a]!.compositionOffset
        const pb = t.samples[b]!.timeStart + t.samples[b]!.compositionOffset
        return pa !== pb ? pa - pb : a - b
      })
  }

  // Label every AVC sample's picture kind (I/P/B) — the sidebar shows
  // real letters, not just "inter". A 24-byte peek per sample (the
  // slice header's first two fields need no parameter sets), so even
  // a 2 000-sample track costs microseconds. A failed peek falls back
  // to the container's sync flag (a sync sample is an I-frame).
  for (const t of trackList) {
    if (!t.avcC) continue
    const lengthSize = t.avcC.lengthSizeMinusOne + 1
    for (const s of t.samples) {
      s.sliceKind = sliceKindOf(peekSliceType(bytes, s.byteStart, s.byteStart + s.size, lengthSize), s.sync)
      s.idr = peekIsIdr(bytes, s.byteStart, s.byteStart + s.size, lengthSize)
    }
  }

  // AV1: label every sample from its frame header. The sequence header
  // may live in av1C's config OBUs or in the first sample; find it once
  // so the frame-id-length prefix can be skipped correctly. AV1 has no
  // B-frame reordering, so presentation order is the display events in
  // decode order (show_existing samples are display events too).
  for (const t of trackList) {
    if (!t.av1C) continue
    if (!t.av1Sequence) {
      for (const s of t.samples) {
        const found = findAv1SequenceHeader(bytes, s.byteStart, s.byteStart + s.size)
        if (found) {
          t.av1Sequence = found.header
          break
        }
      }
    }
    for (const s of t.samples) {
      const peek = peekAv1Sample(bytes, s.byteStart, s.byteStart + s.size, t.av1Sequence ?? null)
      if (!t.av1Sequence && peek.sequence) t.av1Sequence = peek.sequence
      if (peek.frameType) s.av1FrameType = peek.frameType
      s.av1ShowFrame = peek.showFrame
      s.av1ShowExisting = peek.showExisting
      s.av1ShowExistingIndex =
        peek.showExistingIndex >= 0 ? peek.showExistingIndex : undefined
      s.av1ErrorResilient = peek.errorResilient
      s.av1Profile = t.av1C.profile
      if (peek.frameType === 'key') {
        s.idr = true
        s.sliceKind = 'I'
      } else if (peek.frameType === 'intra-only') {
        s.sliceKind = 'I'
      } else if (peek.frameType) {
        s.sliceKind = 'P'
      }
    }
    t.presentationOrder = t.presentationOrder.filter(
      (i) => t.samples[i]!.av1ShowFrame !== false,
    )
  }

  // Resolve AVIF image-sequence alpha: an auxv track whose auxi URN is
  // the alpha type points at the color track through `tref/auxl`. The
  // color track is marked so the store can reject the sequence by name
  // instead of silently presenting it as opaque.
  const byId = new Map<number, TrackBuilder>()
  for (const t of trackList) byId.set(t.id, t)
  for (const t of trackList) {
    if (t.handler !== 'auxv' || t.auxiliaryType !== AVIF_ALPHA_URN) continue
    for (const ref of t.references) {
      if (ref.type !== 'auxl') continue
      for (const colorId of ref.trackIds) {
        const color = byId.get(colorId)
        if (!color) continue
        color.hasAlpha = true
        color.alphaTrackId = t.id
      }
    }
  }

  return {
    brand,
    timescale,
    duration,
    boxes,
    avif: avifState ? finishAvifItems(avifState, idatPayloadStart) : undefined,
    tracks: [...trackList]
      .sort((a, b) => a.id - b.id)
      .map((t) => ({
        id: t.id,
        handler: t.handler,
        timescale: t.timescale,
        width: t.width,
        height: t.height,
        sampleType: t.sampleType,
        avcC: t.avcC,
        av1C: t.av1C,
        av1Sequence: t.av1Sequence,
        flacC: t.flacC,
        audioObjectType: t.audioObjectType,
        dOps: t.dOps,
        aacConfig: t.aacConfig,
        aacConfigAt: t.aacConfigAt,
        editList: t.editList,
        references: t.references,
        auxiliaryType: t.auxiliaryType,
        hasAlpha: t.hasAlpha,
        alphaTrackId: t.alphaTrackId,
        samples: t.samples,
        presentationOrder: t.presentationOrder,
      })),
  }
}

/** The byte after the box starting at `at` (size + header). */
function nextBoxEnd(at: number, bytes: Uint8Array, limit: number): number {
  let size = be32(bytes, at)
  if (size === 1) {
    size = be64(bytes, at + 8)
  } else if (size === 0) {
    return limit
  }
  return at + size
}

/** The avcC record: the AVC configuration, its SPS and PPS fully
 *  parsed (the parameter sets are cold structural data — a few dozen
 *  bytes — and every later stage needs them). */
/** Parse one avcC record WITHOUT steps (the MKV CodecPrivate is an
 *  avcC record byte-for-byte — the container revolution reuses the
 *  parser for it). */
export function parseAvcCRecord(bytes: Uint8Array, start: number, end: number): Mp4AvcC {
  const gen = parseAvcC(bytes, start, end, 0)
  let r = gen.next()
  while (!r.done) r = gen.next()
  return r.value
}

function* parseAvcC(
  bytes: Uint8Array,
  start: number,
  end: number,
  depth: number,
): Generator<DecodeStep, Mp4AvcC> {
  const fields: (DecodeStep & { type: 'mp4:field' })[] = []
  const push = (
    at: number,
    len: number,
    field: string,
    value: number | string,
    meaning: string,
  ): void => {
    fields.push({
      type: 'mp4:field',
      category: 'mp4Container',
      bitStart: at * 8,
      bitEnd: (at + len) * 8,
      boxType: 'avcC',
      field,
      value: value as number,
      meaning,
      description: `avcC.${field}: ${value}`,
      bitFields: [{ group: 'mp4', role: 'structure', bitStart: at * 8, bitEnd: (at + len) * 8, label: `${field} = ${value}` }],
    })
  }
  void depth
  let at = start
  const configurationVersion = bytes[at]!
  push(at, 1, 'configurationVersion', configurationVersion, 'must be 1')
  const profileIndication = bytes[at + 1]!
  push(at + 1, 1, 'AVCProfileIndication', profileIndication, `the profile (${profileIndication === 66 ? 'baseline' : profileIndication === 77 ? 'main' : profileIndication === 100 ? 'high' : profileIndication})`)
  const profileCompat = bytes[at + 2]!
  push(at + 2, 1, 'profile_compatibility', profileCompat, "the profile's constraint flags")
  const levelIndication = bytes[at + 3]!
  push(at + 3, 1, 'levelIndication', levelIndication, `level ${levelIndication / 10}`)
  const lengthSizeMinusOne = bytes[at + 4]! & 0x03
  push(at + 4, 1, 'lengthSizeMinusOne', lengthSizeMinusOne, `each NAL is prefixed with ${lengthSizeMinusOne + 1} length bytes`)
  at += 5
  const numSps = bytes[at]! & 0x1f
  push(at, 1, 'numOfSequenceParameterSets', numSps, `${numSps} sequence parameter set${numSps === 1 ? '' : 's'}`)
  at += 1
  const sps: { byteStart: number; byteEnd: number }[] = []
  for (let i = 0; i < numSps && at + 2 <= end; i++) {
    const len = be16(bytes, at)
    const nalStart = at + 2
    sps.push({ byteStart: nalStart, byteEnd: nalStart + len })
    push(at, 2 + len, `sps_${i}`, len, `sequence parameter set ${i}: ${len} B — parsed by the AVC decoder`)
    at = nalStart + len
  }
  const numPps = bytes[at]!
  push(at, 1, 'numOfPictureParameterSets', numPps, `${numPps} picture parameter set${numPps === 1 ? '' : 's'}`)
  at += 1
  const pps: { byteStart: number; byteEnd: number }[] = []
  for (let i = 0; i < numPps && at + 2 <= end; i++) {
    const len = be16(bytes, at)
    const nalStart = at + 2
    pps.push({ byteStart: nalStart, byteEnd: nalStart + len })
    push(at, 2 + len, `pps_${i}`, len, `picture parameter set ${i}: ${len} B`)
    at = nalStart + len
  }
  // Emit the collected header fields, then decode each parameter-set
  // NAL in order (the SPSs first — the PPS syntax depends on the
  // referenced SPS's profile).
  for (const f of fields) yield f
  const avcCBase = { lengthSizeMinusOne, sps, pps, configurationVersion, profileIndication, profileCompat, levelIndication }
  // The avcC's parameter sets are stored with u16 length prefixes —
  // NOT the samples' lengthSizeMinusOne+1.
  const parsedSps: AvcSps[] = []
  const parsedPps: AvcPps[] = []
  for (const s of sps) {
    const nals = splitNals(bytes, s.byteStart - 2, s.byteEnd, 2)
    for (const nal of nals) {
      yield nalStep(nal, 'the sequence parameter set (from avcC)', 2)
      parsedSps.push(yield* parseSps(bytes, nal))
    }
  }
  const frext = parsedSps.some((s) => s.transform8x8Possible)
  for (const s of pps) {
    const nals = splitNals(bytes, s.byteStart - 2, s.byteEnd, 2)
    for (const nal of nals) {
      yield nalStep(nal, 'the picture parameter set (from avcC)', 2)
      parsedPps.push(yield* parsePps(bytes, nal, frext))
    }
  }
  return { ...avcCBase, parsedSps, parsedPps }
}
