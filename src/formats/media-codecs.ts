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
  | 'mpeg4'
  // Audio
  | 'aac'
  | 'opus'
  | 'flac'
  | 'mp3'
  | 'vorbis'
  | 'alac'
  | 'amr'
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
  av1: {
    family: 'av1',
    label: 'AV1',
    kind: 'video',
    supported: true,
    note: 'profiles 0/1, 8-bit 4:2:0/4:4:4; keyframes, inter and post-filter tools',
  },
  vp9: { family: 'vp9', label: 'VP9', kind: 'video', supported: true, note: 'profile 0, 8-bit 4:2:0' },
  vp8: {
    family: 'vp8',
    label: 'VP8',
    kind: 'video',
    supported: true,
    note: 'keyframes and inter frames decode (motion compensation, last/golden/alt-ref, SPLITMV) with Image, Motion and Playback tabs',
  },
  mpeg2: { family: 'mpeg2', label: 'MPEG-2', kind: 'video', supported: false, note: 'not decoded yet' },
  // MP4's `mp4v` sample entry is MPEG-4 Visual Part 2 (a different
  // codec from MPEG-2 video — the old label sent users looking for
  // the wrong decoder).
  mpeg4: { family: 'mpeg4', label: 'MPEG-4 Visual', kind: 'video', supported: false, note: 'not decoded yet' },
  aac: { family: 'aac', label: 'AAC', kind: 'audio', supported: true, note: 'AAC-LC; HE-AAC/SBR and other object types are rejected by name' },
  opus: { family: 'opus', label: 'Opus', kind: 'audio', supported: true },
  flac: { family: 'flac', label: 'FLAC', kind: 'audio', supported: true },
  mp3: { family: 'mp3', label: 'MP3', kind: 'audio', supported: true },
  vorbis: { family: 'vorbis', label: 'Vorbis', kind: 'audio', supported: true, note: 'Vorbis I (floor 1, residue 0/1/2, mapping 0)' },
  alac: { family: 'alac', label: 'ALAC', kind: 'audio', supported: false, note: 'not decoded yet' },
  amr: { family: 'amr', label: 'AMR', kind: 'audio', supported: false, note: 'not decoded yet' },
  pcm: { family: 'pcm', label: 'PCM', kind: 'audio', supported: false, note: 'not decoded yet' },
}

/** Every mapped codec family, so docs and tests can enumerate the
 *  capability registry instead of keeping a second hand-written list. */
export const MEDIA_CODECS: readonly CodecInfo[] = Object.values(INFO)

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
  mp4v: 'mpeg4',
  mp4a: 'aac',
  fLaC: 'flac',
  Opus: 'opus',
  '.mp3': 'mp3',
  'mp3 ': 'mp3',
  alac: 'alac',
  samr: 'amr',
}

/** MP4: the codec capability of one sample entry's fourcc. A fourcc
 *  the table lacks (vvc1, dvhe, encv, …) falls back to
 *  `unknownCodec(fourcc)` — named honestly, never guessed.
 *
 *  `mp4a` is a CONTAINER, not a codec: its ES descriptor's
 *  objectTypeIndication distinguishes AAC (0x40/0x66–0x68) from
 *  MPEG-1/2 Layer III (0x69/0x6B). Without the descriptor the
 *  default stays AAC (the common case), but an MP3 object type must
 *  never be labeled AAC. */
export function mp4SampleEntryCodec(fourcc: string, objectType?: number): MediaCodec {
  if (fourcc === 'mp4a' && objectType !== undefined) {
    if (objectType === 0x69 || objectType === 0x6b) return INFO.mp3
    // 0xDD is the ffmpeg-style Vorbis-in-MP4 object type. It must not
    // fall through to AAC (the old default) and be decoded as such.
    if (objectType === 0xdd) {
      return { ...INFO.vorbis, supported: false, note: 'Vorbis-in-MP4 is not decoded yet' }
    }
    if (objectType === 0x40 || objectType === 0x66 || objectType === 0x67 || objectType === 0x68) {
      return INFO.aac
    }
  }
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
  // The A_AAC family has profile/version suffixes in the wild
  // (A_AAC/MPEG-2, A_AAC/MPEG-4, A_AAC/MPEG-4/LC/SBR, …); they are
  // still AAC access units with an AudioSpecificConfig CodecPrivate.
  if (codecId === 'A_AAC' || codecId.startsWith('A_AAC/')) return INFO.aac
  return unknownCodec(codecId)
}
