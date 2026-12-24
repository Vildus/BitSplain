/**
 * The media-codec capability registry — the container revolution's
 * heart: every container (MP4, Matroska, …) maps its tracks' codec
 * identifiers onto the SAME capability view, so the sidebar, the
 * breadcrumb bar and the player render identically across containers
 * and "supporting a codec" is a one-line flip that makes every
 * container's chip clickable.
 *
 * `supported` is an honest claim: true means the app decodes the
 * stream (verified byte-exact somewhere); false means the chip is a
 * badge with a named reason — "not decoded yet" for codecs on the
 * roadmap, "rejected" for ones we will not do.
 */
export type MediaCodecFamily =
  // Video
  | 'avc'
  | 'hevc'
  | 'av1'
  | 'vp9'
  | 'vp8'
  | 'mpeg2'
  // Audio
  | 'aac'
  | 'opus'
  | 'flac'
  | 'mp3'
  | 'vorbis'
  | 'pcm'

export type MediaKind = 'video' | 'audio'

export interface CodecInfo {
  family: MediaCodecFamily
  /** The display label — the codec's proper name. */
  label: string
  kind: MediaKind
  /** We decode this codec. */
  supported: boolean
  /** The badge's honest note for an unsupported codec. */
  note?: string
}

const INFO: Record<MediaCodecFamily, CodecInfo> = {
  avc: { family: 'avc', label: 'H.264 / AVC', kind: 'video', supported: true },
  hevc: { family: 'hevc', label: 'H.265 / HEVC', kind: 'video', supported: false, note: 'not decoded yet' },
  av1: { family: 'av1', label: 'AV1', kind: 'video', supported: false, note: 'not decoded yet' },
  vp9: { family: 'vp9', label: 'VP9', kind: 'video', supported: false, note: 'not decoded yet' },
  vp8: {
    family: 'vp8',
    label: 'VP8',
    kind: 'video',
    supported: true,
    note: 'keyframes and inter frames decode (motion compensation, last/golden/alt-ref, SPLITMV) with Image, Motion and Playback tabs',
  },
  mpeg2: { family: 'mpeg2', label: 'MPEG-2', kind: 'video', supported: false, note: 'not decoded yet' },
  aac: { family: 'aac', label: 'AAC', kind: 'audio', supported: false, note: 'not decoded yet — the audio decoder is next' },
  opus: { family: 'opus', label: 'Opus', kind: 'audio', supported: true },
  flac: { family: 'flac', label: 'FLAC', kind: 'audio', supported: true },
  mp3: { family: 'mp3', label: 'MP3', kind: 'audio', supported: true },
  vorbis: { family: 'vorbis', label: 'Vorbis', kind: 'audio', supported: false, note: 'not decoded yet' },
  pcm: { family: 'pcm', label: 'PCM', kind: 'audio', supported: false, note: 'not decoded yet' },
}

export const codecInfo = (family: MediaCodecFamily): CodecInfo => INFO[family]

/** An unknown codec identifier (a container lists a codec this
 *  registry has no mapping for) — named honestly, never guessed. */
export interface UnknownCodec {
  family: null
  identifier: string
  label: string
  supported: false
  note: string
}

export type MediaCodec = CodecInfo | UnknownCodec

export const unknownCodec = (identifier: string): UnknownCodec => ({
  family: null,
  identifier,
  label: identifier,
  supported: false,
  note: 'unknown codec identifier — the container lists it, the registry has no mapping',
})

export const isSupported = (c: MediaCodec): boolean => c.supported

// ---------------------------------------------------------------------------
// MP4: the sample-entry fourcc → codec family.
// ---------------------------------------------------------------------------

/** The MP4 sample-entry fourccs mapped to their codec family. A
 *  fourcc this table lacks falls back to `unknownCodec(fourcc)`. */
const MP4_FOURCC: Record<string, MediaCodecFamily> = {
  avc1: 'avc',
  avc2: 'avc',
  avc3: 'avc',
  avc4: 'avc',
  av01: 'av1',
  hvc1: 'hevc',
  hev1: 'hevc',
  mp4v: 'mpeg2', // MPEG-4 Visual part 2
  mp4a: 'aac',
  fLaC: 'flac',
  Opus: 'opus',
  '.mp3': 'mp3',
  'mp3 ': 'mp3',
  alac: 'pcm',
  samr: 'pcm', // AMR — narrowband speech; not PCM, but unsupported-audio
  skeg: 'mpeg2',
}

/** MP4: the codec capability of one sample entry's fourcc. A fourcc
 *  the table lacks (vvc1, dvhe, encv, …) falls back to
 *  `unknownCodec(fourcc)` — named honestly, never guessed. */
export function mp4SampleEntryCodec(fourcc: string): MediaCodec {
  const family = MP4_FOURCC[fourcc]
  if (family) return INFO[family]
  return unknownCodec(fourcc)
}

// ---------------------------------------------------------------------------
// Matroska: the CodecID string → codec family (stage 2's mapper, here
// so the registry is the single home of codec knowledge).
// ---------------------------------------------------------------------------

const MKV_CODECID: Record<string, MediaCodecFamily> = {
  'V_MPEG4/ISO/AVC': 'avc',
  'V_MPEGH/ISO/HEVC': 'hevc',
  'V_AV1': 'av1',
  'V_VP9': 'vp9',
  'V_VP8': 'vp8',
  'V_MPEG2': 'mpeg2',
  'A_AAC': 'aac',
  'A_OPUS': 'opus',
  'A_FLAC': 'flac',
  'A_MPEG/L3': 'mp3',
  'A_VORBIS': 'vorbis',
  'A_PCM/INT/LIT': 'pcm',
}

/** Matroska: the codec capability of one track's CodecID. */
export function mkvCodecIdCodec(codecId: string): MediaCodec {
  const family = MKV_CODECID[codecId]
  if (family) return INFO[family]
  return unknownCodec(codecId)
}
