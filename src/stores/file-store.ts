/**
 * fileStore: owns the loaded file, its bytes, and the decoded model.
 *
 * For gzip the whole file decodes eagerly. For zip the container parses
 * eagerly (cheap) and entries decode lazily on demand — `openEntry` is the
 * only thing that triggers decompression, mirroring real unzip behaviour.
 */
import { defineStore } from 'pinia'
import { computed, ref, shallowRef, triggerRef, watch } from 'vue'

import { detectFormat, registry } from '@/formats/registry'
import type { BlockModel, OutputMeta } from '@/lib/model'
import type { ZstdBlockModel } from '@/lib/zstd/zstd-model'
import type { XzChunkModel } from '@/lib/xz/xz-model'
import type { FlacFrameModel } from '@/lib/flac/decode-segment'
import { openFlacSegment, type FlacSegmentModel } from '@/lib/flac/flac-model'
import type { BzBlockModel } from '@/lib/bzip2/bzip2-model'
import type { BrMetablockModel } from '@/lib/brotli/brotli-model'
import type { Lz4BlockModel } from '@/lib/lz4/lz4-model'
import { openWebpFrame, type WebpFileModel, type WebpGroupModel } from '@/lib/webp/webp-model'
import { avcReferenceClosure, decodeAvcReferenceClosure, ensureAvcPicture, mp4AacModel, openAvcSample } from '@/lib/mp4/mp4-model'
import type { AvcDecodedFrame } from '@/lib/avc/reconstruct'
import { mp4SampleEntryCodec } from '@/formats/media-codecs'
import { flacStreamFromTrack, mkvAacModel, mkvFlacModel, mkvVorbisModel, type MkvFileModel } from '@/lib/mkv/mkv-model'
import {
  loadOpusCodec,
  loadedOpusCodec,
  loadAv1Codec,
  loadedAv1Codec,
  loadVp9Codec,
  loadedVp9Codec,
} from '@/formats/lazy-codecs'
import { decodeVp8VideoFrame } from '@/lib/webp/vp8/video-frame'
import type { Mp4FileModel } from '@/lib/mp4/mp4-model'
import { openGifFrame, type GifFrameModel } from '@/lib/gif/gif-model'
import { openApngDefaultFrame, openApngFrame } from '@/lib/png/apng'
import type { PngFrameModel } from '@/lib/png/apng-types'
import { openSevenzFolder, type SevenzFolderModel } from '@/lib/7z/7z-model'
import type { OpusPacketModel } from '@/lib/opus/opus-model'
import type { Mp3FrameModel, Mp3SegmentModel } from '@/lib/mp3/mp3-model'
import { mp3StreamFromTrack, openMp3Segment } from '@/lib/mp3/mp3-model'
import { openAacSegment, type AacFrameModel, type AacSegmentModel } from '@/lib/aac/aac-model'
import { decodeVorbisSegment, type VorbisSegment, type VorbisPcmPacket } from '@/lib/vorbis/decode-pcm'
import type {
  OpusSegment,
  OpusSegmentScope,
  OpusStreamDecode,
} from '@/lib/opus/decode-pcm'
import { openJpegScan, type JpegScanModel } from '@/lib/jpeg/jpeg-model'
import { buildOutputMeta, type LoadedFileModel } from '@/lib/model'
import { LAZY_NOTE_BYTES, MAX_COMPRESSED_BYTES, WARN_UNCOMPRESSED_BYTES } from '@/lib/limits'
import type { DecodeStep } from '@/lib/steps'
import type { ZipEntryModel } from '@/lib/zip/zip-model'
import { decodeZipEntry } from '@/lib/zip/zip-model'
import { fetchSampleBytes, getSample } from '@/samples'
import {
  avifAlphaFor,
  avifItemByteRanges,
  avifItemDimensions,
  avifItemIsAlpha,
  avifPrimaryItem,
  composeAvifAlpha,
  composeAvifYuv,
  parseAvifGrid,
  type AvifComposedImage,
  type AvifFileModel,
} from '@/lib/avif/avif-model'

export type LoadStatus = 'idle' | 'loading' | 'ready' | 'error'

export const useFileStore = defineStore('file', () => {
  /** Monotonic generations for async loads and lazy track opens: a
   *  newer request supersedes an older one, so a slow codec chunk can
   *  never land on a file/scope the user has already left. */
  let loadGeneration = 0
  let audioTrackOpenToken = 0

  const status = ref<LoadStatus>('idle')
  const fileName = ref('')
  const bytes = ref<Uint8Array | null>(null)
  /**
   * The decoded model — a SHALLOW ref on purpose: the step log holds
   * millions of objects, and a deep ref would wrap every one in a
   * reactive Proxy as the UI touches it (the timeline's filter loop
   * reads them all), and give the Vue devtools extension a giant
   * reactive tree to walk. Only `model.value = …` assignments trigger
   * here; internal mutations (lazy decodes caching into the model, the
   * opus error paths) call triggerRef(model) explicitly.
   */
  const model = shallowRef<LoadedFileModel | null>(null)
  const error = ref<string | null>(null)
  /** Dismissible "this file is big" warning. */
  const warning = ref<string | null>(null)
  /** MP4 only: the last AVC sample-open failure. This is a real ref
   *  (not a field on the shallow model) on purpose: mutating
   *  `model.error` and triggerRef-ing does NOT re-render the
   *  sidebar — its computed re-evaluates to the SAME object
   *  identity, so Vue skips the update and the rose box never
   *  appears (the user saw literally nothing happen on a failed
   *  inter-frame click; the model field still rides along for
   *  fresh mounts). */
  const avcOpenError = ref<string | null>(null)
  /** MP4 only: an in-flight chunked reference-closure decode (a far
   *  click whose ancestry is genuinely large) — the picture count
   *  progress, shown while the open decodes. `token` identifies the
   *  owning open (a superseded open clears only its own progress). */
  const avcDecodeProgress = ref<{ done: number; total: number; sampleIndex: number; token: number } | null>(null)
  /** MP4/AVC only: the PLAYBACK state (the S5 player). The decoded
   *  window is a display-frame range [start, start+length) over the
   *  track's presentationOrder; the pictures are keyed by SAMPLE
   *  index (they outlive opens — they are the file's pictures, not a
   *  scope's). `avcPlayFrame` is the display index currently shown on
   *  the Image tab's canvas (−1 = the open frame's own decode is
   *  shown); any successful open or close resets it, and a FAILED
   *  open never touches it (nothing may visibly change on a failure).
   *  A SHALLOW ref for the picture map: the compose's hot loops must
   *  not read the planes through Vue's reactive proxies (§7) —
   *  triggerRef bumps after each decoded picture. */
  const avcPlayRange = ref<{ start: number; length: number } | null>(null)
  const avcPlayPictures = shallowRef(new Map<number, AvcDecodedFrame>())
  const avcPlayFrame = ref(-1)
  const avcPlayPlaying = ref(false)
  const avcPlayProgress = ref<{ done: number; total: number; token: number } | null>(null)
  /** MP4/AVC only: a playback decode failure (named, like opens). */
  const avcPlayError = ref<string | null>(null)
  /** Monotonic token: a newer playback request supersedes an in-flight
   *  one (its late pictures land only in the map, its progress is
   *  dropped). */
  let avcPlayToken = 0
  /** The picture-memory budget for the default decode window: the
   *  player holds whole planes, so the default length fits ~160 MiB
   *  (a 720p frame is ~0.6 MiB → ~250 frames; 4K caps at ~50). The
   *  range selector lets the user pick more — their call, honestly
   *  noted. */
  const PLAYBACK_PICTURE_BUDGET = 160_000_000
  /** ZIP only: the entry whose step log the timeline shows (null = container). */
  const activeEntry = ref<number | null>(null)

  /** FLAC only: frames per decoded segment (the segment selector). */
  const flacSegmentSize = ref(4)

  /** FLAC only: the currently decoded segment (null = none yet). */
  const activeFlacSegment = ref<FlacSegmentModel | null>(null)
  /** FLAC only: a lazy segment open failed (the sidebar shows it). */
  const flacOpenError = ref<string | null>(null)

  /** MP3 only: frames per decoded segment (the segment selector). */
  const mp3SegmentSize = ref(4)

  /** MP3 only: the currently decoded segment (null = none yet). */
  const activeMp3Segment = ref<Mp3SegmentModel | null>(null)
  /** AAC only: the currently decoded lazy segment. */
  const activeAacSegment = ref<AacSegmentModel | null>(null)
  /** AAC only: frames per decoded segment. */
  const aacSegmentSize = ref(8)

  /** GIF only: the currently decoded frame (null = none yet). */
  const activeGifFrame = ref<GifFrameModel | null>(null)

  /** APNG only: the open animation frame (or the separate default image,
   *  index -1), which role the Image tab shows, and lazy-open errors. */
  const activeApngFrame = ref<PngFrameModel | null>(null)
  const activeApngView = ref<'animation' | 'default'>('animation')
  const apngOpenError = ref<string | null>(null)

  /** Animated WebP only: the container model (frames open from it —
   *  the store's model IS the open frame's, GIF-inverted: every webp
   *  panel reads the frame's still data unchanged). */
  const webpContainer = ref<WebpFileModel | null>(null)

  /** MP4 only: the open video sample's AVC steps (spliced after the
   *  container's — the WebP-anim scope pattern). */
  const activeAvcSample = ref<import('@/lib/steps').DecodeStep[] | null>(null)
  const activeAvcFrame = ref<import('@/lib/mp4/mp4-model').AvcFrameModel | null>(null)
  const activeAvcSampleIndex = ref(-1)
  /** MP4/AVC only: WHICH video track the AVC decode serves (the
   *  sidebar's track selection, the player's and the AVC tabs'). The
   *  single-video-track files pin it to 0 at load; a multi-track file
   *  follows the sidebar's track clicks. */
  const activeAvcTrackIndex = ref(0)
  /** MP4 only: the Image tab's pinned REFERENCE view — which of the
   *  open frame's reference pictures the Image tab shows instead of
   *  the frame itself (the ref-role chips and the Motion tab's DPB
   *  strip pin it). Null = the open frame's own picture. Cleared by
   *  every open/close/load — a ref pin on a frame it doesn't belong
   *  to would be a lie. */
  const avcRefView = ref<{ list: 0 | 1; refIdx: number } | null>(null)
  /** Animated WebP only: the open frame's index. */
  const activeWebpFrameIndex = ref(0)

  // ---- The VP8 video scope (the container revolution, stage A:
  //      keyframes only — the same frame decoder the WebP lossy
  //      panels consume, over the track's frame byte range). ----
  /** The open sample's steps (the timeline replaces the container
   *  steps with these — the mp4 lesson). */
  const activeVp8Sample = ref<import('@/lib/steps').DecodeStep[] | null>(null)
  /** The open sample's decoded view (the panels' model). */
  const activeVp8SampleModel =
    shallowRef<import('@/lib/webp/vp8/video-frame').Vp8VideoSampleModel | null>(null)
  /** The VP8 decoder-state cache: state AFTER each decoded frame of
   *  the open video scope. Inter frames are not self-contained — a
   *  frame's decode starts from the nearest keyframe (or cached
   *  state) and walks forward, so repeated opens stay cheap. Cleared
   *  with the scope. */
  const vp8StateCache = new Map<number, import('@/lib/webp/vp8/state').Vp8DecoderState>()
  /** The cache holds whole reference planes; a long video must not
   *  retain every decoded frame. Eight is enough for the player's
   *  forward walk and a few re-opens; eviction is correctness-safe
   *  (a miss re-walks from the keyframe). */
  const VP8_STATE_CACHE_MAX = 8
  function rememberVp8State(
    index: number,
    state: import('@/lib/webp/vp8/state').Vp8DecoderState,
  ): void {
    vp8StateCache.delete(index)
    vp8StateCache.set(index, state)
    while (vp8StateCache.size > VP8_STATE_CACHE_MAX) {
      const oldest = vp8StateCache.keys().next().value
      if (oldest === undefined) break
      vp8StateCache.delete(oldest)
    }
  }
  const activeVp8SampleIndex = ref(-1)
  /** An in-flight async VP8 open: the forward state walk from the
   *  keyframe/cached state to the target frame. VP8 has no AVC-style
   *  random-access dependency closure — inter frames depend on the
   *  whole chain — so a far click walks frames in chunks with this
   *  progress state (never a silent freeze). `token` identifies the
   *  owning open; a newer open supersedes an older one. */
  const vp8DecodeProgress = ref<
    { done: number; total: number; sampleIndex: number; token: number } | null
  >(null)
  let vp8DecodeToken = 0
  /** The Image tab's pinned VP8 reference view (last/golden/alt-ref
   *  instead of the open frame). Null = the frame itself. Cleared by
   *  every open/close/load/track switch — a pin on a frame it does
   *  not belong to would be a lie. */
  const vp8RefView = ref<'last' | 'golden' | 'altref' | null>(null)
  /** MKV only: WHICH video track the VP8 decode serves (the AVC
   *  index's own space — the filtered VP8 track list). */
  const activeVp8TrackIndex = ref(0)
  /** Which kind of video track the sample section reads: the AVC,
   *  VP8 or VP9 list (a mixed container can have all three; the
   *  sidebar's track clicks move it). Null = the derived default. */
  const videoKindOverride = ref<'avc' | 'vp8' | 'vp9' | 'av1' | null>(null)

  // ---- The VP9 video scope (profile 0, 8-bit 4:2:0). Same lazy
  //      state-walk shape as VP8, with its own prefixed state. ----
  const activeVp9Sample = ref<import('@/lib/steps').DecodeStep[] | null>(null)
  const activeVp9SampleModel =
    shallowRef<import('@/lib/vp9/model').Vp9VideoSampleModel | null>(null)
  const vp9StateCache = new Map<number, import('@/lib/vp9/state').Vp9DecoderState>()
  const VP9_STATE_CACHE_MAX = 8
  function rememberVp9State(
    index: number,
    state: import('@/lib/vp9/state').Vp9DecoderState,
  ): void {
    vp9StateCache.delete(index)
    vp9StateCache.set(index, state)
    while (vp9StateCache.size > VP9_STATE_CACHE_MAX) {
      const oldest = vp9StateCache.keys().next().value
      if (oldest === undefined) break
      vp9StateCache.delete(oldest)
    }
  }
  const activeVp9SampleIndex = ref(-1)
  const vp9DecodeProgress = ref<
    { done: number; total: number; sampleIndex: number; token: number } | null
  >(null)
  let vp9DecodeToken = 0
  const vp9RefView = ref<'last' | 'golden' | 'altref' | null>(null)
  /** The pinned coded member of a superframe sample (null = follow
   *  the timeline). Shared by the Image/Macroblocks/Motion tabs; every
   *  sample change releases it — a pin on a member of another sample
   *  would be a lie. */
  const vp9MemberPin = ref<number | null>(null)
  watch(activeVp9SampleModel, () => {
    vp9MemberPin.value = null
  })
  const activeVp9TrackIndex = ref(0)

  // ---- The AV1 video scope (keyframes, inter and post-filter tools). The
  //      decoder is lazy; container track/sample metadata is already
  //      parsed. ----
  const activeAv1Sample = ref<import('@/lib/steps').DecodeStep[] | null>(null)
  const activeAv1SampleModel =
    shallowRef<import('@/lib/av1/model').Av1VideoSampleModel | null>(null)
  /** The matching alpha auxiliary sample for an avis color sequence
   *  (monochrome AV1 decoded through the internal alpha path). */
  const activeAv1AlphaSampleModel =
    shallowRef<import('@/lib/av1/model').Av1VideoSampleModel | null>(null)
  const activeAv1SampleIndex = ref(-1)
  /** Position in the filtered AV1 track list (its `.index` is the
   *  container track index the sidebar row carries). */
  const activeAv1TrackIndex = ref(0)
  /** The pinned reference type (1..7) shown in the Image tab, or null
   *  for the open frame. Cleared by every sample/file change. */
  const av1RefView = ref<number | null>(null)
  /** The pinned coded frame of a temporal unit (null = follow the
   *  timeline). Shared by Image/Macroblocks/DCT/EC/Motion. */
  const av1MemberPin = ref<number | null>(null)
  watch(activeAv1SampleModel, () => {
    av1MemberPin.value = null
    av1RefView.value = null
  })
  /** A failed open is a real ref so the sidebar can show it (the
   *  shallow-model mutation lesson). */
  const av1OpenError = ref<string | null>(null)
  let av1DecodeToken = 0
  /** A far AV1 open decodes its dependent state chain asynchronously;
   *  this drives the visible progress banner. */
  const av1DecodeProgress = ref<
    { done: number; total: number; sampleIndex: number; token: number } | null
  >(null)

  // ---- AVIF still-image scope. The item graph is core metadata; the
  //      selected item's AV1 decode is lazy and replaces the container
  //      steps, exactly like an opened video sample. ----
  const activeAvifItemModel =
    shallowRef<import('@/lib/av1/model').Av1VideoSampleModel | null>(null)
  const activeAvifComposed = shallowRef<AvifComposedImage | null>(null)
  const activeAvifItemId = ref<number | null>(null)
  const activeAvifItemIndex = ref(-1)
  const avifOpenError = ref<string | null>(null)
  const avifColorNote = ref<string | null>(null)
  /** Set when an item open should land on its final decoded picture
   *  (an image is expected to be visible, not a blank step 0). The
   *  Image panel consumes it once it is mounted. */
  const avifRevealEndPending = ref(false)
  let avifDecodeToken = 0
  watch(activeAvifItemModel, () => {
    av1MemberPin.value = null
    av1RefView.value = null
  })

  function clearAvifItem(): void {
    activeAvifItemModel.value = null
    activeAvifComposed.value = null
    activeAvifItemId.value = null
    activeAvifItemIndex.value = -1
    avifOpenError.value = null
    avifColorNote.value = null
    avifRevealEndPending.value = false
  }

  function clearAvifRevealEnd(): void {
    avifRevealEndPending.value = false
  }

  function cancelAvifItem(): void {
    avifDecodeToken++
    clearAvifItem()
  }

  function clearAv1Sample(): void {
    activeAv1Sample.value = null
    activeAv1SampleModel.value = null
    activeAv1AlphaSampleModel.value = null
    activeAv1SampleIndex.value = -1
    av1RefView.value = null
    av1MemberPin.value = null
    av1DecodeProgress.value = null
    // A stale AV1 error must not outlive the scope it described (the
    // other video opens call this too).
    av1OpenError.value = null
  }

  /** Clear the scope AND invalidate an in-flight open, so a slow AV1
   *  chunk cannot land after the user chose another codec/track. */
  function cancelAv1Sample(): void {
    av1DecodeToken++
    clearAv1Sample()
  }

  /** 7z only: the currently decoded folder (null = none yet). */
  const activeSevenzFolder = ref<SevenzFolderModel | null>(null)

  /** JPEG only: the currently decoded scan (null = none yet). */
  const activeJpegScan = ref<JpegScanModel | null>(null)
  const activeOpusPacket = ref<OpusPacketModel | null>(null)

  /**
   * Opus only: the incremental segment decode (lazily, on the Audio tab).
   * A SHALLOW ref: the decode's hot loops must not run through Vue's
   * reactive proxies (10–100× slowdown) — `opusDecodeVersion` is bumped
   * after each mutation so computeds can depend on the change.
   */
  const opusDecode = shallowRef<OpusStreamDecode | null>(null)
  /** Bumped every time the decode grows (reactivity for the shallow ref). */
  const opusDecodeVersion = ref(0)
  /** Opus only: packets per decoded segment (the Audio tab's window). */
  const opusSegmentSize = ref(20)
  /** Opus only: the segment the Audio tab shows. */
  const activeOpusSegment = ref<OpusSegment | null>(null)

  /** Opus only: the segment scope — a segment's steps as the timeline. */
  const activeOpusScope = ref<OpusSegmentScope | null>(null)

  /** Opus only: the segment-scopes cache (steps are ~500/packet). */
  const opusScopeCache = new Map<string, OpusSegmentScope>()
  /** Vorbis only: packet/segment state. A segment is the timeline scope
   *  (its steps replace the Ogg/setup steps); the Audio tab reads the
   *  active segment's PCM. */
  const vorbisSegmentSize = ref(20)
  const activeVorbisSegment = ref<VorbisSegment | null>(null)
  const activeVorbisScope = ref<VorbisSegment | null>(null)
  const vorbisOpenError = ref<string | null>(null)
  const vorbisScopeCache = new Map<number, VorbisSegment>()

  const isZip = computed(() => model.value?.kind === 'zip')

  /** True when the loaded file is a zstd archive. */
  const isZstd = computed(() => model.value?.kind === 'zstd')

  /** True when the loaded file is a PNG image. */
  const isPng = computed(() => model.value?.kind === 'png')
  /** True for an APNG (a PNG with a valid acTL animation). */
  const isAnimatedPng = computed(
    () => model.value?.kind === 'png' && model.value.animation !== undefined,
  )

  /** True when the loaded file is an .lzma stream. */
  const isLzma = computed(() => model.value?.kind === 'lzma')

  /** True when the loaded file is an .xz archive. */
  const isXz = computed(() => model.value?.kind === 'xz')

  /** True when the loaded file is a FLAC stream. */
  const isFlac = computed(() => model.value?.kind === 'flac' || scopeModel.value?.kind === 'flac')

  /** True when the loaded file is an MP3 stream — directly, or an
   *  MP4/MKV audio track opened as its own MP3 scope. */
  const isMp3 = computed(() => model.value?.kind === 'mp3' || scopeModel.value?.kind === 'mp3')

  /** True when the loaded file is AAC — directly, or an MP4/MKV audio
   *  track opened as its own AAC scope. */
  const isAac = computed(() => model.value?.kind === 'aac' || scopeModel.value?.kind === 'aac')

  /** The AAC model in scope (direct file or container track). */
  const aacScopeModel = computed(() => {
    const scope = scopeModel.value
    return scope?.kind === 'aac' ? scope : null
  })

  /** True when the loaded file is an Ogg Opus stream. */
  const isOpus = computed(() => model.value?.kind === 'opus' || scopeModel.value?.kind === 'opus')
  /** True when the loaded file is Ogg Vorbis — directly, or an MKV
   *  audio track opened as its own Vorbis scope. */
  const isVorbis = computed(
    () => model.value?.kind === 'vorbis' || scopeModel.value?.kind === 'vorbis',
  )
  /** The Vorbis model in scope (direct file or MKV track). */
  const vorbisScopeModel = computed(() => {
    const scope = scopeModel.value
    return scope?.kind === 'vorbis' ? scope : null
  })

  /** Opus only: total decoded samples across segments (the coverage). */
  const opusProgress = computed(() => {
    void opusDecodeVersion.value // re-run when the decode grows
    const d = opusDecode.value
    const codec = loadedOpusCodec()
    return d && codec ? codec.opusDecodedSamples(d) : 0
  })

  /** Opus only: every decoded segment, in index order. */
  const opusDecoded = computed(() => {
    void opusDecodeVersion.value
    const d = opusDecode.value
    const codec = loadedOpusCodec()
    return d && codec ? codec.opusDecodedSegments(d) : []
  })

  /** True when the loaded file is a bzip2 stream. */
  const isBzip2 = computed(() => model.value?.kind === 'bzip2')

  /** True when the loaded file is a GIF. */
  const isGif = computed(() => model.value?.kind === 'gif')

  /** True when the loaded file is a 7z archive. */
  const is7z = computed(() => model.value?.kind === '7z')

  /** True when the loaded file is a JPEG. */
  const isJpeg = computed(() => model.value?.kind === 'jpeg')

  /** True when the loaded file is a Brotli stream. */
  const isBrotli = computed(() => model.value?.kind === 'brotli')

  /** True when the loaded file is an LZ4 frame file. */
  const isLz4 = computed(() => model.value?.kind === 'lz4')

  /** True when the loaded file is a WebP (lossless) image. */
  const isWebp = computed(() => model.value?.kind === 'webp')

  /** True when the loaded WebP is lossy (a decoded VP8 keyframe). */
  const isLossyWebp = computed(() => isWebp.value && model.value?.kind === 'webp' && model.value.lossy)
  /** True when the loaded file is an MP4 container. */
  const isMp4 = computed(() => model.value?.kind === 'mp4')

  /** True when the loaded file is an MKV/WebM (Matroska). */
  const isMkv = computed(() => model.value?.kind === 'mkv')
  /** MP4 only: the file carries an AVC video track to play — the
   *  Playback tab's gate. A FILE-level truth (no sample needs to be
   *  open): the tab exists right after the file loads. */
  /** MKV only: the opened AUDIO track's scope (the zip inner
   *  pattern): its model presents as the track's format (an Opus
   *  file model built from the track's CodecPrivate + packets), so
   *  the format's own tabs serve it. Null = no track scope. */
  const activeMediaTrackScope = ref<LoadedFileModel | null>(null)
  /** The bytes the audio scope's decode reads: an mkv FLAC scope
   *  RECONSTRUCTS a native stream ('fLaC' + CodecPrivate + the
   *  frames) — that buffer is the scope's data; for a direct FLAC
   *  file the file bytes are (null here). */
  const activeMediaTrackBytes = shallowRef<Uint8Array | null>(null)
  /** MKV only: the open audio track's index in `MkvFileModel.tracks`
   *  (its OWN index space — activeAvcTrackIndex counts the VIDEO
   *  tracks, a different list). */
  const activeMkvAudioTrackIndex = ref(-1)
  /** MP4 only: the open FLAC audio track's index in `Mp4FileModel.tracks`
   *  (the same role activeMkvAudioTrackIndex plays for MKV). */
  const activeFlacAudioTrackIndex = ref(-1)
  const avcTrackPresent = computed(() => {
    if (isMp4.value) return !!(model.value?.kind === 'mp4' && model.value.videoTrack?.avcC)
    const m = model.value
    return !!(m?.kind === 'mkv' && m.tracks.some((t) => t.trackType === 'video' && !!t.avcC))
  })
  /** True when the loaded WebP is lossy WITH an ALPH alpha channel —
   *  it carries a whole VP8L sub-image (codes, pixels, rows). */
  const isLossyWebpWithAlpha = computed(
    () => isLossyWebp.value && model.value?.kind === 'webp' && !!model.value.alphaPlane,
  )

  const activeZipEntry = computed<ZipEntryModel | null>(() => {
    const m = model.value
    if (m?.kind !== 'zip' || activeEntry.value === null) return null
    return m.entries[activeEntry.value] ?? null
  })

  /**
   * The model of the current timeline scope: the top-level file, or —
   * for a zip entry compressed with an inner codec (bzip2/zstd/LZMA/xz) —
   * that codec's aggregate model built over the entry's step log. The
   * format-specific sidebars and panels read this exactly like a
   * top-level file's model.
   */
  const scopeModel = computed<LoadedFileModel | null>(() => {
    const m = model.value
    if (m?.kind === 'zip') {
      const inner = activeZipEntry.value?.decoded?.inner
      return inner ? inner.model : m
    }
    if (m?.kind === 'mkv') {
      // An opened AUDIO track presents as its format (the zip inner
      // pattern): the Opus/FLAC decoders serve the track's packets
      // through the same tabs.
      return activeMediaTrackScope.value ?? m
    }
    if (m?.kind === 'mp4' && activeFlacAudioTrackIndex.value >= 0) {
      // The FLAC-in-MP4 scope (the fLaC sample entry's dfLa metadata
      // + the sample table's frames): the same shape as the mkv
      // flac scope.
      return activeMediaTrackScope.value ?? m
    }
    return m
  })

  /**
   * The format kind of the current scope — `zip` for the container (and
   * stored/DEFLATE entries), an inner codec's kind when such an entry is
   * open, the top-level format otherwise. Drives tab visibility.
   */
  const scopeKind = computed<LoadedFileModel['kind'] | null>(() => scopeModel.value?.kind ?? null)

  /** Steps of the current scope: the whole file for single-stream formats. */
  const timelineSteps = computed<DecodeStep[]>(() => {
    const m = model.value
    if (!m) return []
    if (m.kind === 'gzip' || m.kind === 'zstd' || m.kind === 'lzma' || m.kind === 'xz' || m.kind === 'bzip2' || m.kind === 'brotli' || m.kind === 'lz4' || m.kind === 'webp') {
      return m.steps
    }
    if (m.kind === 'png') {
      const frame = activeApngFrame.value
      return frame?.appended ? [...m.steps, ...frame.steps] : m.steps
    }
    if (m.kind === 'flac') {
      return activeFlacSegment.value ? [...m.steps, ...activeFlacSegment.value.steps] : m.steps
    }
    if (m.kind === 'mp3') {
      return activeMp3Segment.value ? [...m.steps, ...activeMp3Segment.value.steps] : m.steps
    }
    if (m.kind === 'aac') {
      return activeAacSegment.value ? [...m.steps, ...activeAacSegment.value.steps] : m.steps
    }
    if (m.kind === 'gif') {
      return activeGifFrame.value ? [...m.steps, ...activeGifFrame.value.steps] : m.steps
    }
    if (m.kind === 'avif') {
      // A sequence sample replaces the container/still walk exactly
      // like an MP4/MKV video sample. A still item replaces it too.
      if (activeAv1Sample.value) return activeAv1Sample.value
      return activeAvifItemModel.value?.steps ?? m.steps
    }
    if (m.kind === 'mp4') {
      // An open sample REPLACES the container steps (the Opus
      // segment lesson): walking a slice means walking ITS steps, not
      // clicking past every box first. The sidebar's breadcrumb
      // returns to the container scope. A FLAC audio scope (the fLaC
      // sample entry) shows its own decode walk.
      if (activeFlacAudioTrackIndex.value >= 0) {
        const scope = activeMediaTrackScope.value
        if (scope?.kind === 'mp3') {
          return activeMp3Segment.value ? [...scope.steps, ...activeMp3Segment.value.steps] : scope.steps
        }
        if (scope?.kind === 'aac') {
          return activeAacSegment.value ? [...scope.steps, ...activeAacSegment.value.steps] : scope.steps
        }
        if (scope?.kind === 'flac') {
          return activeFlacSegment.value ? [...scope.steps, ...activeFlacSegment.value.steps] : scope.steps
        }
        return activeFlacSegment.value ? [...m.steps, ...activeFlacSegment.value.steps] : m.steps
      }
      if (activeAv1Sample.value) return activeAv1Sample.value
      return activeAvcSample.value ?? m.steps
    }
    if (m.kind === 'mkv') {
      // The same lesson: an opened video sample (either codec)
      // replaces the container steps; an opened AUDIO track's decode
      // walk replaces them too (the opus segment scope, or the flac
      // segment — the track scope presents as its format).
      if (activeAvcSample.value) return activeAvcSample.value
      if (activeAv1Sample.value) return activeAv1Sample.value
      if (activeVp8Sample.value) return activeVp8Sample.value
      if (activeVp9Sample.value) return activeVp9Sample.value
      if (activeMediaTrackScope.value) {
        const scope = activeMediaTrackScope.value
        if (scope.kind === 'flac') {
          return activeFlacSegment.value ? [...scope.steps, ...activeFlacSegment.value.steps] : scope.steps
        }
        if (scope.kind === 'mp3') {
          return activeMp3Segment.value ? [...scope.steps, ...activeMp3Segment.value.steps] : scope.steps
        }
        if (scope.kind === 'aac') {
          return activeAacSegment.value ? [...scope.steps, ...activeAacSegment.value.steps] : scope.steps
        }
        if (scope.kind === 'vorbis') {
          return activeVorbisScope.value
            ? [...scope.steps, ...activeVorbisScope.value.steps]
            : scope.steps
        }
        return activeOpusScope.value?.steps ?? m.steps
      }
      return m.steps
    }
    if (m.kind === '7z') {
      return activeSevenzFolder.value ? [...m.steps, ...activeSevenzFolder.value.steps] : m.steps
    }
    if (m.kind === 'jpeg') {
      return activeJpegScan.value ? [...m.steps, ...activeJpegScan.value.steps] : m.steps
    }
    if (m.kind === 'opus') {
      // A segment open REPLACES the container steps: walking a CELT
      // decode means walking that segment's packets, in order — not
      // clicking past every page and packet step first. The breadcrumb
      // returns to the container scope.
      return activeOpusScope.value ? activeOpusScope.value.steps : m.steps
    }
    if (m.kind === 'vorbis') {
      // Same rule as Opus: opening a packet segment walks THAT
      // segment's steps, not every Ogg page and header first.
      return activeVorbisScope.value ? activeVorbisScope.value.steps : m.steps
    }
    return activeZipEntry.value?.decoded?.steps ?? m.steps
  })

  /** Decoded output of the current scope (empty for the zip container). */
  const scopeOutput = computed<Uint8Array>(() => {
    const m = model.value
    if (!m) return new Uint8Array(0)
    if (m.kind === 'gzip' || m.kind === 'zstd' || m.kind === 'lzma' || m.kind === 'xz' || m.kind === 'bzip2' || m.kind === 'brotli' || m.kind === 'lz4' || m.kind === 'webp') return m.output
    if (m.kind === 'mp4') {
      // An opened audio track's decoded segment is the scope's output;
      // the video opens have no byte output view.
      if (activeMediaTrackScope.value?.kind === 'mp3') {
        return activeMp3Segment.value?.pcm ?? new Uint8Array(0)
      }
      if (activeMediaTrackScope.value?.kind === 'aac') {
        return activeAacSegment.value?.pcm ?? new Uint8Array(0)
      }
      return activeFlacAudioTrackIndex.value >= 0
        ? activeFlacSegment.value?.pcm ?? new Uint8Array(0)
        : new Uint8Array(0)
    }
    if (m.kind === 'mkv') {
      // An opened audio track's decoded segment is the scope's output
      // (the direct-opus behavior); the container and video opens
      // have no byte output view.
      if (activeMediaTrackScope.value?.kind === 'flac') {
        return activeFlacSegment.value?.pcm ?? new Uint8Array(0)
      }
      if (activeMediaTrackScope.value?.kind === 'mp3') {
        return activeMp3Segment.value?.pcm ?? new Uint8Array(0)
      }
      if (activeMediaTrackScope.value?.kind === 'aac') {
        return activeAacSegment.value?.pcm ?? new Uint8Array(0)
      }
      if (activeMediaTrackScope.value?.kind === 'vorbis') {
        const seg = activeVorbisScope.value
        return seg ? new Uint8Array(seg.pcm.buffer, seg.pcm.byteOffset, seg.pcm.byteLength) : new Uint8Array(0)
      }
      const seg = activeMediaTrackScope.value ? activeOpusSegment.value : null
      return seg ? new Uint8Array(seg.pcm.buffer, seg.pcm.byteOffset, seg.pcm.byteLength) : new Uint8Array(0)
    }
    if (m.kind === 'opus') {
      const seg = activeOpusSegment.value
      return seg ? new Uint8Array(seg.pcm.buffer, seg.pcm.byteOffset, seg.pcm.byteLength) : new Uint8Array(0)
    }
    if (m.kind === 'vorbis') {
      const seg = activeVorbisScope.value
      return seg ? new Uint8Array(seg.pcm.buffer, seg.pcm.byteOffset, seg.pcm.byteLength) : new Uint8Array(0)
    }
    if (m.kind === 'png') return activeApngFrame.value?.filtered ?? m.filtered
    if (m.kind === 'flac') return activeFlacSegment.value?.pcm ?? new Uint8Array(0)
    if (m.kind === 'mp3') return activeMp3Segment.value?.pcm ?? new Uint8Array(0)
    if (m.kind === 'aac') return activeAacSegment.value?.pcm ?? new Uint8Array(0)
    if (m.kind === 'gif') return activeGifFrame.value?.indices ?? new Uint8Array(0)
    if (m.kind === '7z') return activeSevenzFolder.value?.output ?? new Uint8Array(0)
    if (m.kind === 'jpeg') return activeJpegScan.value?.serialized ?? new Uint8Array(0)
    return activeZipEntry.value?.decoded?.output ?? new Uint8Array(0)
  })

  const outputMeta = computed<OutputMeta | null>(() => {
    const output = scopeOutput.value
    if (output.length === 0) return null
    return buildOutputMeta(timelineSteps.value, output.length)
  })

  /** Blocks of the current scope (empty for the zip container). */
  const scopeBlocks = computed<
    (BlockModel | ZstdBlockModel | XzChunkModel | FlacFrameModel | BzBlockModel | GifFrameModel | SevenzFolderModel | JpegScanModel | BrMetablockModel | Lz4BlockModel | WebpGroupModel | Mp3FrameModel | AacFrameModel | VorbisPcmPacket)[]
  >(() => {
    const m = model.value
    if (!m) return []
    if (m.kind === 'gzip') return m.members.flatMap((member) => member.blocks)
    if (m.kind === 'zstd') return m.frames.flatMap((frame) => frame.blocks)
    if (m.kind === 'png') return activeApngFrame.value?.blocks ?? m.blocks
    if (m.kind === 'webp') return m.groups
    if (m.kind === 'xz') return m.streams.flatMap((stream) => stream.blocks.flatMap((block) => block.chunks))
    if (m.kind === 'lzma') return [] // .lzma has no block structure
    if (m.kind === 'flac') return activeFlacSegment.value?.frames ?? []
    if (m.kind === 'mp3') return activeMp3Segment.value?.frames ?? []
    if (m.kind === 'aac') return activeAacSegment.value?.frames ?? []
    if (m.kind === 'vorbis') return activeVorbisScope.value?.packets ?? []
    if (m.kind === 'bzip2') return m.blocks
    if (m.kind === 'brotli') return m.blocks
    if (m.kind === 'lz4') return m.blocks
    if (m.kind === 'avif') return []
    if (m.kind === 'gif') return activeGifFrame.value ? [activeGifFrame.value] : []
    if (m.kind === '7z') return activeSevenzFolder.value ? [activeSevenzFolder.value] : []
    if (m.kind === 'jpeg') return activeJpegScan.value ? [activeJpegScan.value] : []
    // A container-hosted FLAC scope (MP4/MKV): the active segment's
    // frames, exactly like a direct FLAC file. The frame step ranges
    // are in FLAC-scope coordinates (the scope's metadata steps + the
    // segment intro), so the timeline must use the scope's own steps.
    if (scopeModel.value?.kind === 'flac') return activeFlacSegment.value?.frames ?? []
    // A container-hosted MP3 scope (MP4/MKV): the reconstructed frame
    // stream's own blocks, exactly like a direct MP3 file.
    if (scopeModel.value?.kind === 'mp3') return activeMp3Segment.value?.frames ?? []
    // A container-hosted AAC scope: the access-unit frames.
    if (scopeModel.value?.kind === 'aac') return activeAacSegment.value?.frames ?? []
    if (scopeModel.value?.kind === 'vorbis') {
      const packets = activeVorbisScope.value?.packets ?? []
      const base = m?.kind === 'mkv' || m?.kind === 'mp4' ? scopeModel.value.steps.length : 0
      return base === 0
        ? packets
        : packets.map((p) => ({ ...p, stepStart: p.stepStart + base, stepEnd: p.stepEnd + base }))
    }
    // Zip: the entry's blocks — the inner codec's own aggregate when the
    // entry uses one (its step ranges line up with the entry scope).
    const inner = activeZipEntry.value?.decoded?.inner
    if (inner?.kind === 'zstd') return inner.model.frames.flatMap((frame) => frame.blocks)
    if (inner?.kind === 'bzip2') return inner.model.blocks
    if (inner?.kind === 'xz') return inner.model.streams.flatMap((s) => s.blocks.flatMap((b) => b.chunks))
    if (inner?.kind === 'lzma') return [] // a single LZMA run has no block structure
    return activeZipEntry.value?.decoded?.blocks ?? []
  })

  function clearWarning(): void {
    warning.value = null
  }

  function loadBytes(input: Uint8Array, name: string): Promise<void> {
    const generation = ++loadGeneration
    audioTrackOpenToken++
    status.value = 'loading'
    error.value = null
    warning.value = null
    model.value = null
    webpContainer.value = null
    activeApngFrame.value = null
    activeApngView.value = 'animation'
    apngOpenError.value = null
    activeAvcSample.value = null
    activeAvcFrame.value = null
    activeAvcSampleIndex.value = -1
    activeAvcTrackIndex.value = 0
    avcRefView.value = null
    // The per-file scope state (the container revolution): a NEW file
    // begins at the subfile selection — a stale track scope from the
    // previous file once presented the new file "as decoded" (the
    // scope-model read an MKV and returned the OLD opus model), and a
    // stale track index lit the wrong row.
    activeMediaTrackScope.value = null
    activeMediaTrackBytes.value = null
    activeMkvAudioTrackIndex.value = -1
    activeFlacAudioTrackIndex.value = -1
    activeFlacSegment.value = null
    flacOpenError.value = null
    activeAacSegment.value = null
    activeVp8Sample.value = null
    activeVp8SampleModel.value = null
    activeVp8SampleIndex.value = -1
    activeVp8TrackIndex.value = 0
    vp8StateCache.clear()
    vp8DecodeToken++
    vp8DecodeProgress.value = null
    vp8RefView.value = null
    activeVp9Sample.value = null
    activeVp9SampleModel.value = null
    activeVp9SampleIndex.value = -1
    clearAv1Sample()
    activeVp9TrackIndex.value = 0
    vp9StateCache.clear()
    vp9DecodeToken++
    vp9RefView.value = null
    activeAv1TrackIndex.value = 0
    av1DecodeToken++
    cancelAvifItem()
    videoKindOverride.value = null
    // The opus machinery is bound to ONE container — a stale decode
    // would decode the new bytes against the old container's state
    // (the ??= in ensureOpusAudio would happily reuse it).
    opusDecode.value = null
    opusDecodeVersion.value++
    activeOpusPacket.value = null
    activeOpusSegment.value = null
    activeOpusScope.value = null
    opusScopeCache.clear()
    activeVorbisSegment.value = null
    activeVorbisScope.value = null
    vorbisOpenError.value = null
    vorbisScopeCache.clear()
    // Late errors and in-flight opens belong to the OLD file: a stale
    // rose box must not greet the new file's sidebar, and a pending
    // async open must not land on it.
    avcOpenError.value = null
    avcDecodeProgress.value = null
    avcDecodeToken++
    avcPlayToken++
    avcPlayRange.value = null
    avcPlayPictures.value = new Map()
    avcPlayFrame.value = -1
    avcPlayPlaying.value = false
    avcPlayProgress.value = null
    avcPlayError.value = null
    activeEntry.value = null
    fileName.value = name

    if (input.length === 0) {
      status.value = 'error'
      error.value = 'The file is empty — nothing to decode.'
      return Promise.resolve()
    }
    const format = detectFormat(input)
    if (!format) {
      const tried = registry.map((p) => p.name.split(' (')[0]!).join(', ')
      status.value = 'error'
      error.value = `This does not look like a supported compressed file — no format matched (tried ${tried}). Detected first bytes: ${[...input.slice(0, 4)].map((b) => b.toString(16).padStart(2, '0')).join(' ')}`
      return Promise.resolve()
    }

    // The size refusal is OPT-IN: only formats that decode the whole
    // stream up front declare `eagerLimit`. Everything else is lazy by
    // default (Opus, ZIP, FLAC, GIF, APNG, animated WebP, JPEG, MP3,
    // AAC, Vorbis, MP4, MKV, 7z) — a new lazy format cannot be caught by
    // a forgotten allowlist entry.
    const eagerLimit =
      typeof format.eagerLimit === 'function'
        ? format.eagerLimit(input)
        : format.eagerLimit === true
    if (!eagerLimit && input.length > LAZY_NOTE_BYTES) {
      // Big but fine — the decode cost is what you open, not the file.
      // A dismissible note says so.
      warning.value =
        `Large file (${(input.length / (1024 * 1024)).toFixed(1)} MiB) — decoding is lazy: ` +
        'only the parts you open (entries, frames, samples, scans) decode; the rest is just bytes.'
    }
    if (eagerLimit && input.length > MAX_COMPRESSED_BYTES) {
      status.value = 'error'
      error.value =
        `File is too large for this visualizer (${(input.length / (1024 * 1024)).toFixed(1)} MiB compressed). ` +
        `${format.name} decodes the whole stream up front, so the limit stays at ${MAX_COMPRESSED_BYTES / (1024 * 1024)} MiB — ` +
        'formats that decode lazily have no limit.'
      return Promise.resolve()
    }

    const finishLoad = (decoded: LoadedFileModel): void => {
      if (generation !== loadGeneration) return
      bytes.value = input
      model.value = decoded
      if (decoded.kind === 'aac' && decoded.warning) {
        warning.value = warning.value ? `${warning.value} ${decoded.warning}` : decoded.warning
      }

      // FLAC: eagerly show the first segment (the rest decode on demand).
      // A malformed/unsupported subframe must not escape as an unhandled
      // rejection — that left the loader stuck on "Decoding…" forever.
      if (decoded.kind === 'flac') {
        try {
          activeFlacSegment.value = openFlacSegment(input, decoded, 0, flacSegmentSize.value)
          flacOpenError.value = null
        } catch (error) {
          activeFlacSegment.value = null
          flacOpenError.value = error instanceof Error ? error.message : String(error)
        }
      }

      // MP3: eagerly show the first segment (the rest decode on demand).
      if (decoded.kind === 'mp3') {
        activeMp3Segment.value = openMp3Segment(input, decoded, 0, mp3SegmentSize.value)
      }

      // AAC: eagerly show the first segment (the rest decode on demand).
      if (decoded.kind === 'aac') {
        activeAacSegment.value = openAacSegment(input, decoded, 0, aacSegmentSize.value)
      }
      // Vorbis: open segment 0 so the Audio tab and packet timeline are
      // immediately useful; closing the scope returns to the setup steps.
      if (decoded.kind === 'vorbis' && !decoded.error) {
        try {
          const segment = decodeVorbisSegment(decoded, 0, vorbisSegmentSize.value)
          if (!segment) throw new Error('the Vorbis stream has no audio packets')
          activeVorbisSegment.value = segment
          activeVorbisScope.value = segment
          vorbisOpenError.value = null
        } catch (error) {
          activeVorbisSegment.value = null
          activeVorbisScope.value = null
          vorbisOpenError.value = error instanceof Error ? error.message : String(error)
        }
      }

      // GIF: eagerly decode frame 0 (the rest decode on demand).
      if (decoded.kind === 'gif' && decoded.container.frames.length > 0) {
        try {
          activeGifFrame.value = openGifFrame(decoded, 0)
        } catch (error) {
          decoded.error = error instanceof Error ? error.message : String(error)
        }
      }

      // Animated WebP: open frame 0 (the store's model becomes the open
      // frame's model — every panel then works per-frame unchanged).
      if (decoded.kind === 'webp' && decoded.animated && decoded.animFrames!.length > 0) {
        webpContainer.value = decoded
        activeWebpFrameIndex.value = 0
        try {
          model.value = openWebpFrame(decoded, bytes.value!, 0)
        } catch (error) {
          decoded.error = error instanceof Error ? error.message : String(error)
        }
      }

      // APNG: open frame 0 so the Image tab shows the animation immediately;
      // the other fdAT frames decode on demand.
      if (decoded.kind === 'png' && decoded.animation && !decoded.error) {
        try {
          activeApngFrame.value = openApngFrame(decoded, 0)
          activeApngView.value = 'animation'
          apngOpenError.value = null
        } catch (error) {
          activeApngFrame.value = null
          apngOpenError.value = error instanceof Error ? error.message : String(error)
        }
      }

      // 7z: eagerly decode folder 0 (the rest decode on demand).
      if (decoded.kind === '7z' && decoded.info.streams?.folders.length) {
        try {
          activeSevenzFolder.value = openSevenzFolder(input, decoded, 0)
        } catch (error) {
          decoded.error = error instanceof Error ? error.message : String(error)
        }
      }

      // JPEG: eagerly decode scan 0 (the rest decode on demand).
      if (decoded.kind === 'jpeg' && decoded.container.scans.length > 0) {
        try {
          activeJpegScan.value = openJpegScan(input, decoded, 0)
        } catch (error) {
          decoded.error = error instanceof Error ? error.message : String(error)
        }
      }

      if (decoded.kind === 'gzip' && decoded.output.length > WARN_UNCOMPRESSED_BYTES) {
        warning.value = `Large file: ${decoded.output.length.toLocaleString()} bytes of output produce a very long step log — the UI may feel sluggish. You can dismiss this warning.`
      }

      status.value = 'ready'
      if (decoded.kind === 'avif') {
        const primary = avifPrimaryItem(decoded)
        if (primary) {
          const index = decoded.items.findIndex((item) => item.id === primary.id)
          if (index >= 0) void openAvifItemAt(index)
        }
      }
    }

    const failLoad = (caught: unknown): void => {
      if (generation !== loadGeneration) return
      status.value = 'error'
      error.value = `The ${format.name} decoder could not be loaded — ${
        caught instanceof Error ? caught.message : String(caught)
      }`
    }

    let decoded: LoadedFileModel | Promise<LoadedFileModel>
    try {
      decoded = format.decode(input, name)
    } catch (caught) {
      failLoad(caught)
      return Promise.resolve()
    }
    if (decoded instanceof Promise) {
      return decoded.then(
        (model) => finishLoad(model),
        (caught) => failLoad(caught),
      )
    }
    finishLoad(decoded)
    return Promise.resolve()
  }

  async function loadFile(file: File): Promise<void> {
    const buffer = await file.arrayBuffer()
    await loadBytes(new Uint8Array(buffer), file.name)
  }

  /** Load one of the built-in samples (fetched from public/samples/). */
  async function loadSample(id: string): Promise<void> {
    const sample = getSample(id)
    if (!sample) {
      status.value = 'error'
      error.value = `Unknown sample "${id}"`
      return
    }
    status.value = 'loading'
    error.value = null
    warning.value = null
    try {
      const sampleBytes = await fetchSampleBytes(id)
      if (!sampleBytes) throw new Error(`no file for "${id}"`)
      await loadBytes(sampleBytes, sample.fileName)
    } catch (caught) {
      status.value = 'error'
      error.value = `Sample "${sample.title}" could not be loaded — ${
        caught instanceof Error ? caught.message : String(caught)
      }. The files live in public/samples/ (run \`npm run samples\` to regenerate them); served deployments fetch them over HTTP.`
    }
  }

  /**
   * ZIP only: open an entry, lazily decoding it (once — the result is
   * cached on the entry). This is the ONLY trigger for decompression.
   */
  function openEntry(index: number): void {
    const m = model.value
    if (m?.kind !== 'zip') return
    const entry = m.entries[index]
    if (!entry) return
    decodeZipEntry(bytes.value!, entry)
    if (entry.decoded && entry.decoded.output.length > WARN_UNCOMPRESSED_BYTES) {
      warning.value = `Large entry: "${entry.name}" decompresses to ${entry.decoded.output.length.toLocaleString()} bytes — the step log is long and the UI may feel sluggish. You can dismiss this warning.`
    }
    activeEntry.value = index
  }

  /** ZIP only: return to the container (listing) scope. */
  function closeEntry(): void {
    activeEntry.value = null
  }

  /**
   * Opus only: open the segment containing this packet as the timeline
   * scope (its packets' decode steps, in order) — and position the
   * timeline at the packet's first step. The steps replay from the
   * segment's entry snapshot: the same state the audio decode used, so
   * the timeline matches the waveform exactly.
   */
  function openOpusPacketAt(packetIndex: number): void {
    const m = opusScopeModel.value
    const codec = loadedOpusCodec()
    if (!m || !codec) return
    try {
      openOpusSegmentAt(packetIndex)
      const d = opusDecode.value
      const segment = activeOpusSegment.value
      if (d && segment) {
        // Reuse the scope when it already shows this segment; generate it
        // (from the segment's entry snapshot) otherwise.
        if (activeOpusScope.value?.segment !== segment) {
          const cacheKey = `${opusContainerId(m.container)}:${segment.index}:${segment.packetStart}`
          const cached = opusScopeCache.get(cacheKey)
          if (cached && cached.segment === segment) {
            activeOpusScope.value = cached
          } else {
            const generated = codec.decodeOpusSegmentSteps(d, bytes.value!, m.container, segment.index)
            if (generated) {
              opusScopeCache.set(cacheKey, generated)
              if (opusScopeCache.size > 6) {
                const first = opusScopeCache.keys().next().value
                if (first !== undefined) opusScopeCache.delete(first)
              }
              activeOpusScope.value = generated
            }
          }
        }
      }
      // The caller positions the timeline (the scope's packetStepIndex).
    } catch (error) {
      m.error = error instanceof Error ? error.message : String(error)
      triggerRef(model)
    }
  }

  /** Opus only: close the open packet — back to the container steps. */
  function closeOpusPacket(): void {
    activeOpusPacket.value = null
    activeOpusScope.value = null
  }

  /**
   * Opus only: start (or reuse) the incremental decode and open segment 0.
   * The Audio tab's waveform + energy map render from the decoded segments.
   */
  /** The opus container in scope: a direct opus file, an mkv audio
   *  track's scope, or a zip inner — the same machinery serves all. */
  const opusScopeContainer = computed(() => opusScopeModel.value?.container ?? null)
  /** The opus MODEL in scope (null when the scope is not opus). */
  const opusScopeModel = computed(() => {
    const scope = scopeModel.value
    return scope?.kind === 'opus' ? scope : null
  })
  /** The FLAC model in scope (a direct FLAC file or an mkv FLAC
   *  track's scope) + the BYTES its decode reads: the direct file
   *  bytes for a FLAC file, the reconstructed 'fLaC'+frames buffer
   *  for an mkv track scope. */
  const flacScopeModel = computed(() => {
    const scope = scopeModel.value
    return scope?.kind === 'flac' ? scope : null
  })
  const flacScopeBytes = computed(() => {
    const m = model.value
    if (m?.kind === 'flac') return bytes.value
    return activeMediaTrackBytes.value
  })
  /** The MP3 model in scope: a direct MP3 file, or an MP4/MKV audio
   *  track's reconstructed frame stream. */
  const mp3ScopeModel = computed(() => {
    const scope = scopeModel.value
    return scope?.kind === 'mp3' ? scope : null
  })
  const mp3ScopeBytes = computed(() => {
    const m = model.value
    if (m?.kind === 'mp3') return bytes.value
    return activeMediaTrackBytes.value
  })
  /**
   * The byte buffer the CURRENT scope's step anchors index into. Most
   * scopes read the loaded file directly (a zip inner codec's steps are
   * rebased to the archive file, MP4/MKV AAC and Opus packets keep
   * their real container offsets). A container-hosted FLAC/MP3 track
   * is decoded from a rebuilt native stream ('fLaC' + metadata + frames,
   * or the concatenated MP3 frames) whose offsets are NOT the outer
   * container's — panels that display raw bytes must read THIS buffer.
   */
  const timelineBytes = computed<Uint8Array | null>(() => {
    const kind = scopeKind.value
    if (kind === 'flac') return flacScopeBytes.value
    if (kind === 'mp3') return mp3ScopeBytes.value
    return bytes.value
  })
  /** Stable per-container ids (the scope cache's keys must never
   *  collide across files or tracks). */
  const opusContainerIds = new WeakMap<object, number>()
  let opusContainerSeq = 0
  function opusContainerId(container: object): number {
    let id = opusContainerIds.get(container)
    if (id === undefined) {
      id = ++opusContainerSeq
      opusContainerIds.set(container, id)
    }
    return id
  }

  function ensureOpusAudio(): void {
    const container = opusScopeContainer.value
    const codec = loadedOpusCodec()
    if (!container || !codec) return
    try {
      opusDecode.value ??= codec.startOpusStreamDecode(container)
      opusDecodeVersion.value++
      if (!activeOpusSegment.value) {
        activeOpusSegment.value = codec.decodeOpusSegment(
          opusDecode.value, bytes.value!, container, 0, opusSegmentSize.value,
        )
      }
    } catch (error) {
      const m = model.value
      const msg = error instanceof Error ? error.message : String(error)
      if (m && (m.kind === 'opus' || m.kind === 'mkv')) {
        m.error = msg
        triggerRef(model)
      }
      // An mkv audio scope's errors surface in the breadcrumb'd
      // sidebar too (the late-mutation identity lesson: a store REF,
      // never a late field on the shallow model).
      if (activeMediaTrackScope.value) avcOpenError.value = msg
    }
  }

  /**
   * Opus only: open the segment containing the given audio-packet
   * position, decoding (in order, from the last snapshot) as needed.
   */
  function openOpusSegmentAt(packetPosition: number): void {
    const container = opusScopeContainer.value
    const codec = loadedOpusCodec()
    if (!container || !codec) return
    try {
      opusDecode.value ??= codec.startOpusStreamDecode(container)
      const size = opusSegmentSize.value
      const index = Math.max(0, Math.floor(packetPosition / size))
      opusDecodeVersion.value++
      activeOpusSegment.value = codec.decodeOpusSegment(
        opusDecode.value, bytes.value!, container, index, size,
      )
    } catch (error) {
      const m = model.value
      const msg = error instanceof Error ? error.message : String(error)
      if (m && (m.kind === 'opus' || m.kind === 'mkv')) {
        m.error = msg
        triggerRef(model)
      }
      // An mkv audio scope's errors surface in the breadcrumb'd
      // sidebar too (the late-mutation identity lesson: a store REF,
      // never a late field on the shallow model).
      if (activeMediaTrackScope.value) avcOpenError.value = msg
    }
  }

  /** Opus only: change the segment size — the decode restarts. */
  function setOpusSegmentSize(size: number): void {
    if (size === opusSegmentSize.value) return
    opusSegmentSize.value = size
    const wasOpen = activeOpusSegment.value !== null
    opusDecode.value = null
    opusDecodeVersion.value++
    activeOpusSegment.value = null
    activeOpusScope.value = null
    opusScopeCache.clear()
    if (wasOpen) ensureOpusAudio()
  }

  /** Vorbis only: open the segment containing this audio-packet position
   *  as the timeline scope (its steps replace the container/setup steps). */
  function openVorbisSegmentAt(packetPosition: number): void {
    const m = vorbisScopeModel.value
    if (!m) return
    try {
      const size = vorbisSegmentSize.value
      const index = Math.max(0, Math.floor(packetPosition / size))
      let segment = vorbisScopeCache.get(index)
      if (!segment) {
        segment = decodeVorbisSegment(m, index, size) ?? undefined
        if (segment) vorbisScopeCache.set(index, segment)
      }
      if (!segment) throw new Error('the Vorbis segment could not be decoded')
      activeVorbisSegment.value = segment
      activeVorbisScope.value = segment
      vorbisOpenError.value = null
    } catch (error) {
      activeVorbisSegment.value = null
      activeVorbisScope.value = null
      vorbisOpenError.value = error instanceof Error ? error.message : String(error)
    }
  }

  /** Vorbis only: open the segment containing a packet, leaving the
   *  caller to position the timeline via packetStepIndex. */
  function openVorbisPacketAt(packetIndex: number): void {
    openVorbisSegmentAt(packetIndex)
  }

  /** Vorbis only: back to the container/setup steps. */
  function closeVorbisScope(): void {
    activeVorbisScope.value = null
  }

  /** Vorbis only: change the segment size — decode state restarts. */
  function setVorbisSegmentSize(size: number): void {
    if (size === vorbisSegmentSize.value) return
    vorbisSegmentSize.value = size
    const wasOpen = activeVorbisScope.value !== null
    const hadAudio = activeVorbisSegment.value !== null
    activeVorbisSegment.value = null
    activeVorbisScope.value = null
    vorbisScopeCache.clear()
    if (wasOpen || hadAudio) openVorbisSegmentAt(0)
  }

  /**
   * FLAC only: decode (or fetch from cache) the segment containing the
   * given frame index and make it the timeline scope.
   */
  function openFlacSegmentAt(frameIndex: number): void {
    const m = flacScopeModel.value
    const raw = flacScopeBytes.value
    if (!m || !raw) return
    try {
      activeFlacSegment.value = openFlacSegment(raw, m, frameIndex, flacSegmentSize.value)
      flacOpenError.value = null
    } catch (error) {
      activeFlacSegment.value = null
      flacOpenError.value = error instanceof Error ? error.message : String(error)
    }
  }

  /**
   * MP4 only: pin one of the open frame's reference pictures as the
   * Image tab's view (the ref-role chips and the Motion tab's DPB
   * strip call this). Pinning the frame itself clears it.
   */
  function pinAvcRef(list: 0 | 1, refIdx: number): void {
    // One canvas, one source: pinning a reference takes the canvas
    // from the playback picture (playing stops; the decoded window
    // stays).
    avcPlayPlaying.value = false
    avcPlayFrame.value = -1
    avcRefView.value = { list, refIdx }
  }

  /** MP4 only: back to the open frame's own picture. */
  function clearAvcRefView(): void {
    avcRefView.value = null
  }

  /**
   * MP4 only: return to the container scope (an open sample REPLACES
   * the container steps; the sidebar's breadcrumb comes here).
   */
  function closeAvcSample(): void {
    avcDecodeToken++
    avcDecodeProgress.value = null
    avcOpenError.value = null
    avcPlayPlaying.value = false
    avcPlayFrame.value = -1
    activeAvcSample.value = null
    activeAvcFrame.value = null
    activeAvcFrame.value = null
    activeAvcSampleIndex.value = -1
    avcRefView.value = null
    const m = model.value
    if (m?.kind === 'mp4' && m.error) {
      m.error = undefined
      triggerRef(model)
    }
  }

  /**
   * MP4 only: decode (open) the given video sample's AVC data and
   * make it the timeline scope (REPLACING the container steps).
   * A click whose reference closure is small decodes synchronously;
   * a large closure (a far click in a video whose P frames reference
   * a dozen pictures — the ancestry is genuinely hundreds of
   * pictures) decodes in CHUNKS with the progress state, so the UI
   * stays responsive and says what it is doing.
   */
  function openAvcSampleAt(sampleIndex: number, trackIndex = activeAvcTrackIndex.value): void {
    const raw = bytes.value
    const entry = avcVideoTracks.value[trackIndex]
    if (!entry || !raw) return
    audioTrackOpenToken++
    const m = entry.container
    // The scopes are exclusive: an AVC open closes the VP8/VP9 ones,
    // and the sample section reads the AVC list.
    closeVp8Sample()
    activeVp9Sample.value = null
    activeVp9SampleModel.value = null
    activeVp9SampleIndex.value = -1
    cancelAv1Sample()
    vp9RefView.value = null
    videoKindOverride.value = 'avc'
    // The sample list is the ACTIVE track's: a track switch that
    // arrives with a pending open drops the old scope first.
    if (trackIndex !== activeAvcTrackIndex.value) {
      activeAvcSample.value = null
      activeAvcFrame.value = null
      activeAvcSampleIndex.value = -1
      avcRefView.value = null
      activeAvcTrackIndex.value = trackIndex
    }
    const track = entry.track
    let closureSize = 0
    try {
      closureSize = avcReferenceClosure(m, raw, sampleIndex, track).length
    } catch {
      closureSize = 0 // the closure walk itself failed — let the sync open report it
    }
    if (closureSize > SYNC_CLOSURE_LIMIT) {
      void openAvcSampleAtAsync(m, raw, sampleIndex, closureSize, track)
      return
    }
    // Any new open supersedes an in-flight chunked one (its late
    // completion is dropped; it clears only its own progress).
    avcDecodeToken++
    openAvcSampleAtSync(m, raw, sampleIndex, track)
  }

  /** The synchronous open (small closures; the historical behavior). */
  function openAvcSampleAtSync(
    m: Mp4FileModel | MkvFileModel,
    raw: Uint8Array,
    sampleIndex: number,
    track?: import('@/lib/mp4/mp4-model').AvcTrackLike,
  ): void {
    try {
      const opened = openAvcSample(m, raw, sampleIndex, track)
      activeAvcSample.value = opened.steps
      activeAvcFrame.value = opened.frame
      activeAvcSampleIndex.value = sampleIndex
      // The open's decode becomes the canvas — playback stops (its
      // decoded window stays for the next play).
      avcPlayPlaying.value = false
      avcPlayFrame.value = -1
      // The new frame's references are its own — a ref pin from the
      // previous open never survives the switch.
      avcRefView.value = null
      // A successful open clears a previous open's named error (the
      // rose box must not outlive its cause — a later click on a
      // CAVLC inter frame leaves the error, and a subsequent good
      // open must clear it, or every open after looks failed).
      avcOpenError.value = null
      if (m.error) {
        m.error = undefined
        triggerRef(model)
      }
    } catch (error) {
      reportOpenError(m, error)
    }
  }

  /** The chunked open for large closures: decode the ancestry with
   *  progress (the UI shows it), then the open itself — everything
   *  it needs is now cached, so it is fast. A newer click (or
   *  closing the sample) supersedes an in-flight open — its result
   *  is dropped. */
  async function openAvcSampleAtAsync(
    m: Mp4FileModel | MkvFileModel,
    raw: Uint8Array,
    sampleIndex: number,
    closureSize: number,
    track?: import('@/lib/mp4/mp4-model').AvcTrackLike,
  ): Promise<void> {
    const token = ++avcDecodeToken
    avcDecodeProgress.value = { done: 0, total: closureSize, sampleIndex, token }
    try {
      await decodeAvcReferenceClosure(m, raw, sampleIndex, (done, total) => {
        if (token === avcDecodeToken) avcDecodeProgress.value = { done, total, sampleIndex, token }
      }, track)
      if (token !== avcDecodeToken) {
        if (avcDecodeProgress.value?.token === token) avcDecodeProgress.value = null
        return // superseded
      }
      avcDecodeProgress.value = null
      openAvcSampleAtSync(m, raw, sampleIndex, track)
    } catch (error) {
      if (token !== avcDecodeToken) {
        if (avcDecodeProgress.value?.token === token) avcDecodeProgress.value = null
        return
      }
      avcDecodeProgress.value = null
      reportOpenError(m, error)
    }
  }

  function reportOpenError(m: Mp4FileModel | MkvFileModel, error: unknown): void {
    const msg = error instanceof Error ? error.message : String(error)
    activeAvcSample.value = null
    activeAvcFrame.value = null
    activeAvcSampleIndex.value = -1
    avcRefView.value = null
    avcOpenError.value = msg
    m.error = msg
    triggerRef(model)
  }

  // ---- The playback API (the S5 player) ----

  /** The default decode-window length for the loaded file: as many
   *  display frames as fit the picture budget (and never more than
   *  300) — the range selector offers more. 0 when there is no AVC
   *  track. */
  const avcDefaultPlayLength = computed(() => {
    // The ACTIVE video track (the container-aware shape — an mp4-only
    // guard once returned 0 for MKV files and the default decode
    // window collapsed to a single frame, which the play loop wraps
    // onto itself: the timer ticked, the position never moved).
    const track = activeAvcVideoTrack.value?.track
    const sps = track?.avcC?.parsedSps[0]
    if (!track || !sps) return 0
    const bytesPerFrame = sps.picWidthInMbs * 16 * sps.picHeightInMapUnits * 16 * 1.5
    return Math.max(1, Math.min(track.presentationOrder.length, 300, Math.floor(PLAYBACK_PICTURE_BUDGET / bytesPerFrame)))
  })

  /** Decode a window of display frames, SILENTLY (no steps, no scope
   *  change — only pictures cached, keyed by sample index). Manual by
   *  design: nothing decodes until the player asks. Chunked with a
   *  visible progress state; a newer request (or a load) supersedes
   *  an in-flight one. Already-decoded samples are skipped (cache
   *  hits), so extending a window only decodes what is new. */
  async function decodeAvcPlayRange(start: number, length: number): Promise<void> {
    const raw = bytes.value
    const entry = activeAvcVideoTrack.value
    if (!entry || !raw) return
    const m = entry.container
    const track = entry.track
    if (!('presentationOrder' in track) || !track.avcC) return
    const total = (track as { presentationOrder: number[] }).presentationOrder.length
    if (total === 0) return
    const s = Math.max(0, Math.min(start, total - 1))
    const len = Math.max(1, Math.min(length, total - s))
    const token = ++avcPlayToken
    avcPlayRange.value = { start: s, length: len }
    avcPlayProgress.value = { done: 0, total: len, token }
    avcPlayError.value = null
    try {
      for (let d = s; d < s + len; d++) {
        if (token !== avcPlayToken) return // superseded
        const sampleIndex = track.presentationOrder[d]!
        if (!avcPlayPictures.value.has(sampleIndex)) {
          avcPlayPictures.value.set(sampleIndex, ensureAvcPicture(m, raw, sampleIndex, track))
          triggerRef(avcPlayPictures)
        }
        avcPlayProgress.value = { done: d - s + 1, total: len, token }
        // Yield after every picture: one 720p decode is ~300 ms — a
        // chunk of more than one keeps the UI frozen for their
        // duration.
        await new Promise<void>((resolve) => setTimeout(resolve, 0))
      }
      // Land on the window's first frame when nothing is shown yet
      // (or the shown frame fell outside the new window).
      const shown = avcPlayFrame.value
      if (shown < s || shown >= s + len) avcPlayFrame.value = s
    } catch (error) {
      if (token !== avcPlayToken) return
      avcPlayError.value = error instanceof Error ? error.message : String(error)
    } finally {
      if (token === avcPlayToken && avcPlayProgress.value?.token === token) avcPlayProgress.value = null
    }
  }

  /** Show display frame `index` on the canvas (the scrubber's — and
   *  the play timer's — selection; it does not pause by itself: the
   *  scrubber pauses first, the timer keeps playing). Releases any
   *  pinned reference view (one canvas, one source — the pin and the
   *  playback picture are both "not the open frame"). */
  function avcPlayGo(index: number): void {
    // The ACTIVE video track (the player plays the selected track —
    // the container-aware decision); an mp4-only guard once returned
    // early for MKV files and the play timer ticked without ever
    // moving the frame.
    const track = activeAvcVideoTrack.value?.track
    if (!track) return
    avcRefView.value = null
    const range = avcPlayRange.value
    if (!range) return
    avcPlayFrame.value = Math.max(range.start, Math.min(index, range.start + range.length - 1))
  }

  /** Play/pause (the timer itself lives in the panel — the WebP/GIF
   *  precedent — so unmounting the tab stops it). */
  function avcPlaySetPlaying(on: boolean): void {
    avcPlayPlaying.value = on
    if (on) avcRefView.value = null
  }

  /** The sample index of the display frame currently shown (the
   *  frame strip's tint), −1 when playback shows nothing. */
  const avcPlaySampleIndex = computed(() => {
    const track = activeAvcVideoTrack.value?.track
    if (!track) return -1
    const d = avcPlayFrame.value
    if (d < 0) return -1
    return track.presentationOrder[d] ?? -1
  })

  /** Above this many reference pictures, the open goes chunked-async
   *  (each 720p picture decodes in ~300 ms — a click depending on
   *  more than a handful would freeze the UI for their duration). */
  const SYNC_CLOSURE_LIMIT = 6
  /** Monotonic token: a newer open supersedes an in-flight chunked
   *  one (its late completion is dropped). */
  let avcDecodeToken = 0

  /** MP4 only: did the current sample open decode cleanly? */
  const avcSampleOk = computed(() => activeAvcSampleIndex.value >= 0)
  /** MP4/AVC only: select a video track (the sidebar's track row
   *  click). Clears any open sample scope — the samples belong to
   *  the track. */
  /** Select a track by its index in the CONTAINER's track list
   *  (the sidebar's rows) — translated to the filtered AVC list's
   *  position. Unsupported tracks are simply not selectable (the
   *  sidebar's row is disabled). */
  function selectAvcTrack(trackIndex: number): void {
    const pos = avcVideoTracks.value.findIndex((e) => e.index === trackIndex)
    if (pos < 0) return
    if (pos === activeAvcTrackIndex.value) return
    videoKindOverride.value = 'avc'
    closeMkvAudioTrack()
    activeVp9Sample.value = null
    activeVp9SampleModel.value = null
    activeVp9SampleIndex.value = -1
    cancelAv1Sample()
    vp9RefView.value = null
    activeVp8Sample.value = null
    activeVp8SampleModel.value = null
    activeVp8SampleIndex.value = -1
    vp8RefView.value = null
    avcDecodeToken++
    avcDecodeProgress.value = null
    avcOpenError.value = null
    activeAvcSample.value = null
    activeAvcFrame.value = null
    activeAvcSampleIndex.value = -1
    avcRefView.value = null
    avcPlayPlaying.value = false
    avcPlayFrame.value = -1
    activeAvcTrackIndex.value = trackIndex
  }
  /** MKV/VP8 only: select a VP8 video track (the sidebar's row
   *  click) — the sample section reads the VP8 list; the AVC and
   *  audio scopes close (exclusive). The arg is the CONTAINER's
   *  track index, translated to the filtered VP8 list's position. */
  function selectVp8Track(trackIndex: number): void {
    const pos = vp8VideoTracks.value.findIndex((e) => e.index === trackIndex)
    if (pos < 0) return
    videoKindOverride.value = 'vp8'
    closeMkvAudioTrack()
    activeVp9Sample.value = null
    activeVp9SampleModel.value = null
    activeVp9SampleIndex.value = -1
    cancelAv1Sample()
    vp9RefView.value = null
    activeAvcSample.value = null
    activeAvcFrame.value = null
    activeAvcSampleIndex.value = -1
    avcRefView.value = null
    avcPlayPlaying.value = false
    avcPlayFrame.value = -1
    if (pos !== activeVp8TrackIndex.value) {
      activeVp8Sample.value = null
      activeVp8SampleModel.value = null
      activeVp8SampleIndex.value = -1
      vp8RefView.value = null
      vp8StateCache.clear()
      vp8DecodeToken++
      vp8DecodeProgress.value = null
      activeVp8TrackIndex.value = pos
    }
  }


  /** MKV only: open a SUPPORTED audio track as its format's scope
   *  (the zip-inner pattern): an Opus track becomes an OpusFileModel
   *  whose packets are the track's blocks at their file byte ranges —
   *  the Audio tab and the whole opus machinery serve it unchanged.
   *  Any open video-sample scope drops first (the tracks' scopes are
   *  exclusive — the timeline shows one payload at a time). */
  async function openMkvAudioTrack(trackIndex: number): Promise<void> {
    const m = model.value
    const raw = bytes.value
    if (m?.kind !== 'mkv' || !raw) return
    const openToken = ++audioTrackOpenToken
    const track = m.tracks[trackIndex]
    if (!track) return
    avcDecodeToken++
    avcDecodeProgress.value = null
    activeAvcSample.value = null
    activeAvcFrame.value = null
    activeAvcSampleIndex.value = -1
    avcRefView.value = null
    avcPlayPlaying.value = false
    avcPlayFrame.value = -1
    closeVp8Sample()
    closeVp9Sample()
    cancelAv1Sample()
    activeMkvAudioTrackIndex.value = trackIndex
    // A different track's codec machinery must not leak into this
    // scope: the stream decode is bound to ONE container.
    activeFlacSegment.value = null
    activeMp3Segment.value = null
    activeAacSegment.value = null
    activeVorbisSegment.value = null
    activeVorbisScope.value = null
    vorbisOpenError.value = null
    vorbisScopeCache.clear()
    opusDecode.value = null
    activeOpusSegment.value = null
    activeOpusScope.value = null
    opusDecodeVersion.value++
    try {
      if (track.codecId === 'A_OPUS') {
        const codec = await loadOpusCodec()
        // The user may have opened another file or track while the
        // chunk was in flight — a late module must not land on it.
        if (openToken !== audioTrackOpenToken || model.value !== m || bytes.value !== raw) return
        activeMediaTrackBytes.value = null
        activeMediaTrackScope.value = codec.mkvOpusModel(m, track, raw)
      } else if (track.codecId === 'A_FLAC') {
        // The CodecPrivate gold: 'fLaC' + CodecPrivate + the frames
        // (FLAC frames are independent) reconstructs a native FLAC
        // stream; the scope's decode reads THAT buffer.
        const built = mkvFlacModel(m, track, bytes.value!)
        activeMediaTrackBytes.value = built.bytes
        activeMediaTrackScope.value = built.model
        activeFlacSegment.value = openFlacSegment(built.bytes, built.model, 0, flacSegmentSize.value)
      } else if (track.codecId === 'A_MPEG/L3') {
        // MP3 frames carry their own headers, but the BIT RESERVOIR
        // reaches back into earlier frames — concatenate in decode
        // order so main_data_begin sees the same bytes as a native
        // file, then use the existing segment decoder.
        const built = mp3StreamFromTrack(
          track.samples,
          bytes.value!,
          `${m.fileName} · track ${track.trackNumber}`,
        )
        activeMediaTrackBytes.value = built.bytes
        activeMediaTrackScope.value = built.model
        activeMp3Segment.value = openMp3Segment(built.bytes, built.model, 0, mp3SegmentSize.value)
      } else if (track.codec.family === 'aac') {
        const aacModel = mkvAacModel(m, track, bytes.value!)
        activeMediaTrackBytes.value = null
        activeMediaTrackScope.value = aacModel
        activeAacSegment.value = openAacSegment(bytes.value!, aacModel, 0, aacSegmentSize.value)
        if (!activeAacSegment.value) throw new Error(aacModel.error ?? 'the AAC track could not be decoded')
      } else if (track.codec.family === 'vorbis') {
        const vorbisModel = mkvVorbisModel(m, track, bytes.value!)
        activeMediaTrackBytes.value = null
        activeMediaTrackScope.value = vorbisModel
        const segment = decodeVorbisSegment(vorbisModel, 0, vorbisSegmentSize.value)
        if (!segment) throw new Error('the Vorbis track has no audio packets')
        activeVorbisSegment.value = segment
        activeVorbisScope.value = segment
      } else {
        throw new Error(`the ${track.codec.label} audio track cannot be decoded yet (${track.codecId})`)
      }
      avcOpenError.value = null
    } catch (error) {
      activeMediaTrackScope.value = null
      activeMediaTrackBytes.value = null
      activeMkvAudioTrackIndex.value = -1
      avcOpenError.value = error instanceof Error ? error.message : String(error)
    }
  }

  /** MP4 only: open a supported AUDIO track as its format's scope
   *  (the same CodecPrivate/reconstruction gold as MKV): FLAC's dfLa
   *  metadata + frames, MP3's frame stream, or Opus's dOps config +
   *  packets. The scopes are exclusive: an open drops the video
   *  sample scopes. */
  async function openMp4AudioTrack(trackIndex: number): Promise<void> {
    const m = model.value
    const raw = bytes.value
    if (m?.kind !== 'mp4' || !raw) return
    const openToken = ++audioTrackOpenToken
    const track = m.tracks[trackIndex]
    if (!track || track.handler !== 'soun') return
    const entryCodec = mp4SampleEntryCodec(track.sampleType, track.audioObjectType)
    if (!entryCodec.supported) return
    activeAvcSample.value = null
    activeAvcFrame.value = null
    activeAvcSampleIndex.value = -1
    avcRefView.value = null
    avcPlayPlaying.value = false
    avcPlayFrame.value = -1
    closeVp8Sample()
    cancelAv1Sample()
    activeFlacSegment.value = null
    activeMp3Segment.value = null
    activeAacSegment.value = null
    opusDecode.value = null
    activeOpusSegment.value = null
    activeOpusScope.value = null
    opusDecodeVersion.value++
    try {
      if (entryCodec.family === 'flac') {
        if (!track.flacC) throw new Error('the FLAC track carries no dfLa metadata')
        const built = flacStreamFromTrack(
          track.flacC,
          track.samples,
          raw,
          `${m.fileName} · track ${track.id}`,
        )
        activeMediaTrackBytes.value = built.bytes
        activeMediaTrackScope.value = built.model
        activeFlacSegment.value = openFlacSegment(built.bytes, built.model, 0, flacSegmentSize.value)
      } else if (entryCodec.family === 'mp3') {
        const built = mp3StreamFromTrack(
          track.samples,
          raw,
          `${m.fileName} · track ${track.id}`,
        )
        activeMediaTrackBytes.value = built.bytes
        activeMediaTrackScope.value = built.model
        activeMp3Segment.value = openMp3Segment(built.bytes, built.model, 0, mp3SegmentSize.value)
      } else if (entryCodec.family === 'opus') {
        const codec = await loadOpusCodec()
        if (openToken !== audioTrackOpenToken || model.value !== m || bytes.value !== raw) return
        activeMediaTrackBytes.value = null
        activeMediaTrackScope.value = codec.mp4OpusModel(track, raw, m.fileName, m.fileSize)
      } else if (entryCodec.family === 'aac') {
        const aacModel = mp4AacModel(track, raw, m.fileName, m.fileSize, m.timescale)
        activeMediaTrackBytes.value = null
        activeMediaTrackScope.value = aacModel
        activeAacSegment.value = openAacSegment(raw, aacModel, 0, aacSegmentSize.value)
        if (!activeAacSegment.value) throw new Error(aacModel.error ?? 'the AAC track could not be decoded')
      } else {
        throw new Error(`the ${entryCodec.label} audio track cannot be decoded yet`)
      }
      activeFlacAudioTrackIndex.value = trackIndex
      avcOpenError.value = null
    } catch (error) {
      activeMediaTrackScope.value = null
      activeMediaTrackBytes.value = null
      activeFlacAudioTrackIndex.value = -1
      avcOpenError.value = error instanceof Error ? error.message : String(error)
    }
  }

  /** Back-compat name for the FLAC-only entry point (the sidebar and
   *  tests use it; MP3/Opus go through openMp4AudioTrack). */
  function openMp4FlacAudioTrack(trackIndex: number): void {
    const m = model.value
    if (m?.kind !== 'mp4') return
    const track = m.tracks[trackIndex]
    if (!track || track.sampleType !== 'fLaC' || !track.flacC) return
    openMp4AudioTrack(trackIndex)
  }

  /** MKV only: close the audio-track scope — back to the container. */
  function closeMkvAudioTrack(): void {
    audioTrackOpenToken++
    if (!activeMediaTrackScope.value) return
    activeMediaTrackScope.value = null
    activeMediaTrackBytes.value = null
    activeMkvAudioTrackIndex.value = -1
    activeFlacAudioTrackIndex.value = -1
    activeFlacSegment.value = null
    activeMp3Segment.value = null
    activeAacSegment.value = null
    activeVorbisSegment.value = null
    activeVorbisScope.value = null
    vorbisOpenError.value = null
    vorbisScopeCache.clear()
    opusDecode.value = null
    activeOpusSegment.value = null
    activeOpusScope.value = null
    opusDecodeVersion.value++
  }

  /** MKV/VP8 only: open a frame's decode. The steps REPLACE the
   *  container steps; the scopes are exclusive (an open drops the
   *  AVC sample and the audio-track scopes).
   *
   *  An INTER frame is not self-contained: the decoder state walks
   *  from the nearest keyframe (or a cached state) through the
   *  intermediate frames silently, then the target decodes with
   *  steps. The states cache per frame, so a forward walk is paid
   *  once per scope. */
  /** Where a frame's state walk starts: the keyframe, or the nearest
   *  cached state before the target (a keyframe needs none). */
  function vp8WalkStart(
    sampleIndex: number,
    trackIndex: number,
  ): {
    start: number
    state: import('@/lib/webp/vp8/state').Vp8DecoderState | undefined
  } {
    const raw = bytes.value
    const entry = vp8VideoTracks.value[trackIndex]
    if (!entry || !raw) return { start: sampleIndex, state: undefined }
    const track = entry.track
    const sample = track.samples[sampleIndex]
    if (!sample || sample.idr) return { start: sampleIndex, state: undefined }
    let key = sampleIndex - 1
    while (key >= 0 && !track.samples[key]!.idr) key--
    if (key < 0) throw new Error('no keyframe before this inter frame (VP8 streams start with one)')
    let state: import('@/lib/webp/vp8/state').Vp8DecoderState | undefined
    let start = key
    for (let i = sampleIndex - 1; i >= key; i--) {
      const cached = vp8StateCache.get(i)
      if (cached) {
        state = cached
        start = i + 1
        break
      }
    }
    return { start, state }
  }

  /** Resolve the decoder state a frame decodes against: a keyframe
   *  needs none; an inter frame walks silently from its keyframe (or
   *  the nearest cached state). Shared by the interactive open and
   *  the Playback tab's silent decode. */
  function vp8StateBefore(
    sampleIndex: number,
    trackIndex: number,
  ): import('@/lib/webp/vp8/state').Vp8DecoderState | undefined {
    const raw = bytes.value
    const entry = vp8VideoTracks.value[trackIndex]
    if (!entry || !raw) return undefined
    const { start, state: initialState } = vp8WalkStart(sampleIndex, trackIndex)
    let state = initialState
    for (let i = start; i < sampleIndex; i++) {
      const s = entry.track.samples[i]!
      const walked = decodeVp8VideoFrame(raw, s.byteStart, s.byteStart + s.size, state, i)
      state = walked.state
      rememberVp8State(i, state)
    }
    return state
  }

  /** Decode one frame WITHOUT making it the open scope. The Playback
   *  tab's silent decode: same threaded state and per-frame state
   *  cache as opening, but the timeline and the active sample stay
   *  where they are. */
  function decodeVp8FrameAt(
    sampleIndex: number,
    trackIndex = activeVp8TrackIndex.value,
  ): import('@/lib/webp/vp8/video-frame').Vp8VideoSampleResult | null {
    const raw = bytes.value
    const entry = vp8VideoTracks.value[trackIndex]
    if (!entry || !raw) return null
    const sample = entry.track.samples[sampleIndex]
    if (!sample) return null
    const state = vp8StateBefore(sampleIndex, trackIndex)
    const decoded = decodeVp8VideoFrame(
      raw,
      sample.byteStart,
      sample.byteStart + sample.size,
      state,
      sampleIndex,
    )
    rememberVp8State(sampleIndex, decoded.state)
    return decoded
  }

  /** Pin one of the open frame's reference pictures in the Image
   *  tab (the Motion tab's thumbnails and the ref-role chips). */
  function pinVp8Ref(view: 'last' | 'golden' | 'altref'): void {
    if (!activeVp8SampleModel.value?.referencePlanes) return
    vp8RefView.value = view
  }
  function clearVp8RefView(): void {
    vp8RefView.value = null
  }

  /** A track switch drops the old scope first (the AVC behavior). */
  function prepareVp8Open(trackIndex: number): void {
    if (trackIndex === activeVp8TrackIndex.value) return
    activeVp8Sample.value = null
    activeVp8SampleModel.value = null
    activeVp8SampleIndex.value = -1
    vp8StateCache.clear()
    vp8DecodeToken++
    vp8DecodeProgress.value = null
    activeVp8TrackIndex.value = trackIndex
  }

  function reportVp8OpenError(error: unknown): void {
    activeVp8Sample.value = null
    activeVp8SampleModel.value = null
    activeVp8SampleIndex.value = -1
    vp8RefView.value = null
    vp8DecodeProgress.value = null
    avcOpenError.value = error instanceof Error ? error.message : String(error)
  }

  function openVp8SampleAt(sampleIndex: number, trackIndex = activeVp8TrackIndex.value): void {
    const raw = bytes.value
    const entry = vp8VideoTracks.value[trackIndex]
    if (!entry || !raw) return
    audioTrackOpenToken++
    // A direct open supersedes any in-flight async walk.
    vp8DecodeToken++
    vp8DecodeProgress.value = null
    vp8RefView.value = null
    prepareVp8Open(trackIndex)
    const sample = entry.track.samples[sampleIndex]
    if (!sample) return
    try {
      const decoded = decodeVp8FrameAt(sampleIndex, trackIndex)
      if (!decoded) return
      activeVp8Sample.value = decoded.steps
      activeVp8SampleModel.value = decoded.sample
      activeVp8SampleIndex.value = sampleIndex
      vp8RefView.value = null
      // The exclusive scopes: the other video scope and the audio
      // track scope close (the timeline shows one payload at a time).
      closeMkvAudioTrack()
      activeVp9Sample.value = null
      activeVp9SampleModel.value = null
      activeVp9SampleIndex.value = -1
      cancelAv1Sample()
      vp9RefView.value = null
      avcOpenError.value = null
    } catch (error) {
      reportVp8OpenError(error)
    }
  }

  /** Open a frame without freezing the UI on the state walk. VP8
   *  inter frames depend on the whole chain from the keyframe, so a
   *  far first click walks every predecessor — in chunks, with a
   *  progress state (the AVC banner's VP8 sibling), never a silent
   *  freeze. Near/cached opens (<= 2 frames) stay synchronous. */
  async function openVp8SampleAtAsync(
    sampleIndex: number,
    trackIndex = activeVp8TrackIndex.value,
  ): Promise<boolean> {
    const raw = bytes.value
    const entry = vp8VideoTracks.value[trackIndex]
    if (!entry || !raw) return false
    audioTrackOpenToken++
    const sample = entry.track.samples[sampleIndex]
    if (!sample) return false
    // A track switch drops the old scope and its cache BEFORE the
    // walk plan reads that cache.
    prepareVp8Open(trackIndex)
    // A keyframe (or a cached state right before the target) needs no
    // walk; only a real chain is worth the progress UI.
    let plan: ReturnType<typeof vp8WalkStart>
    try {
      plan = sample.idr ? { start: sampleIndex, state: undefined } : vp8WalkStart(sampleIndex, trackIndex)
    } catch (error) {
      reportVp8OpenError(error)
      return false
    }
    const total = sampleIndex - plan.start
    if (total <= 2) {
      openVp8SampleAt(sampleIndex, trackIndex)
      return activeVp8SampleIndex.value === sampleIndex
    }
    const token = ++vp8DecodeToken
    vp8DecodeProgress.value = { done: 0, total, sampleIndex, token }
    avcOpenError.value = null
    try {
      let state = plan.state
      for (let i = plan.start; i < sampleIndex; i++) {
        if (token !== vp8DecodeToken) return false
        const s = entry.track.samples[i]!
        const walked = decodeVp8VideoFrame(raw, s.byteStart, s.byteStart + s.size, state, i)
        state = walked.state
        rememberVp8State(i, state)
        vp8DecodeProgress.value = { done: i - plan.start + 1, total, sampleIndex, token }
        // Yield: the banner and the pending chip must paint.
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
      if (token !== vp8DecodeToken) return false
      vp8DecodeProgress.value = null
      openVp8SampleAt(sampleIndex, trackIndex)
      return activeVp8SampleIndex.value === sampleIndex
    } catch (error) {
      if (token === vp8DecodeToken) reportVp8OpenError(error)
      return false
    }
  }

  /** MKV/VP8 only: close the open frame — back to the container. */
  function closeVp8Sample(): void {
    vp8DecodeToken++
    vp8DecodeProgress.value = null
    vp8RefView.value = null
    if (activeVp8SampleIndex.value < 0) return
    activeVp8Sample.value = null
    activeVp8SampleModel.value = null
    activeVp8SampleIndex.value = -1
    vp8StateCache.clear()
  }

  // ---- The VP9 video scope ----

  /** The VP9 video tracks (profile 0, 8-bit 4:2:0 — the registry
   *  gates the rest). */
  const vp9VideoTracks = computed(() => {
    const m = model.value
    if (m?.kind !== 'mkv') return []
    return m.tracks
      .map((track, index) => ({ track, index, container: m }))
      .filter(
        ({ track }) =>
          track.trackType === 'video' && track.codecId === 'V_VP9' && track.codec.supported,
      )
  })
  const activeVp9VideoTrack = computed(() => {
    const tracks = vp9VideoTracks.value
    if (tracks.length === 0) return null
    return tracks[Math.min(activeVp9TrackIndex.value, tracks.length - 1)]!
  })
  const vp9TrackPresent = computed(() => vp9VideoTracks.value.length > 0)
  const vp9SampleOk = computed(() => activeVp9SampleIndex.value >= 0)
  const vp9SampleInter = computed(
    () => activeVp9SampleModel.value?.blocks.some((block) => block.isInter) ?? false,
  )

  /** The loaded VP9 chunk — reached only after an open/playback has
   *  awaited `loadVp9Codec()`. A null here would mean a caller skipped
   *  the lazy boundary, so fail loudly rather than silently decoding
   *  with a missing module. */
  function vp9Codec(): NonNullable<ReturnType<typeof loadedVp9Codec>> {
    const codec = loadedVp9Codec()
    if (!codec) throw new Error('the VP9 decoder is not loaded')
    return codec
  }

  /** The sample's coded frames (a superframe's members, or the block
   *  itself). Metadata was parsed at container decode; fall back to
   *  the splitter when a synthetic track carries no frames list. */
  function vp9RangesForSample(
    raw: Uint8Array,
    sample: { byteStart: number; size: number; frames?: { byteStart: number; size: number }[] },
  ): { start: number; end: number }[] {
    const fromModel = sample.frames ?? []
    if (fromModel.length > 1) {
      return fromModel.map((f) => ({ start: f.byteStart, end: f.byteStart + f.size }))
    }
    return vp9Codec().splitVp9Superframe(raw, sample.byteStart, sample.byteStart + sample.size)
  }

  /** Decode one sample's coded frames with a state, combining their
   *  steps. The displayed model is the LAST frame that shows (a
   *  show_existing frame counts); a reference-only sample still has
   *  a model (the last coded frame) so its steps stay inspectable. */
  function decodeVp9SampleWithState(
    raw: Uint8Array,
    sampleIndex: number,
    sample: { byteStart: number; size: number; frames?: { byteStart: number; size: number }[] },
    initialState: import('@/lib/vp9/state').Vp9DecoderState | undefined,
  ): {
    steps: import('@/lib/steps').DecodeStep[]
    sample: import('@/lib/vp9/model').Vp9VideoSampleModel
    state: import('@/lib/vp9/state').Vp9DecoderState
  } {
    const ranges = vp9RangesForSample(raw, sample)
    return vp9Codec().decodeVp9SampleFrames(raw, ranges, initialState, sampleIndex)
  }

  function vp9WalkStart(
    sampleIndex: number,
    trackIndex: number,
  ): {
    start: number
    state: import('@/lib/vp9/state').Vp9DecoderState | undefined
  } {
    const raw = bytes.value
    const entry = vp9VideoTracks.value[trackIndex]
    if (!entry || !raw) return { start: sampleIndex, state: undefined }
    const sample = entry.track.samples[sampleIndex]
    if (!sample || sample.idr) return { start: sampleIndex, state: undefined }
    let key = sampleIndex - 1
    while (key >= 0 && !entry.track.samples[key]!.idr) key--
    if (key < 0) throw new Error('no VP9 keyframe before this frame')
    let state: import('@/lib/vp9/state').Vp9DecoderState | undefined
    let start = key
    for (let i = sampleIndex - 1; i >= key; i--) {
      const cached = vp9StateCache.get(i)
      if (cached) {
        state = cached
        start = i + 1
        break
      }
    }
    return { start, state }
  }

  function vp9StateBefore(
    sampleIndex: number,
    trackIndex: number,
  ): import('@/lib/vp9/state').Vp9DecoderState | undefined {
    const raw = bytes.value
    const entry = vp9VideoTracks.value[trackIndex]
    if (!entry || !raw) return undefined
    const { start, state: initialState } = vp9WalkStart(sampleIndex, trackIndex)
    let state = initialState
    for (let i = start; i < sampleIndex; i++) {
      const s = entry.track.samples[i]!
      const decoded = decodeVp9SampleWithState(raw, i, s, state)
      state = decoded.state
      rememberVp9State(i, state)
    }
    return state
  }

  function decodeVp9FrameAtLoaded(
    sampleIndex: number,
    trackIndex = activeVp9TrackIndex.value,
  ): {
    steps: import('@/lib/steps').DecodeStep[]
    sample: import('@/lib/vp9/model').Vp9VideoSampleModel
    state: import('@/lib/vp9/state').Vp9DecoderState
  } | null {
    const raw = bytes.value
    const entry = vp9VideoTracks.value[trackIndex]
    if (!entry || !raw) return null
    const sample = entry.track.samples[sampleIndex]
    if (!sample) return null
    const state = vp9StateBefore(sampleIndex, trackIndex)
    const decoded = decodeVp9SampleWithState(raw, sampleIndex, sample, state)
    rememberVp9State(sampleIndex, decoded.state)
    return decoded
  }

  /** Playback's silent decode: fetch the VP9 chunk on first use (the
   *  Playback tab can be opened before any sample), then decode. */
  async function decodeVp9FrameAt(
    sampleIndex: number,
    trackIndex = activeVp9TrackIndex.value,
  ): Promise<ReturnType<typeof decodeVp9FrameAtLoaded>> {
    await loadVp9Codec()
    return decodeVp9FrameAtLoaded(sampleIndex, trackIndex)
  }

  function pinVp9Ref(view: 'last' | 'golden' | 'altref'): void {
    if (!activeVp9SampleModel.value?.references) return
    vp9RefView.value = view
  }
  function clearVp9RefView(): void {
    vp9RefView.value = null
  }

  function prepareVp9Open(trackIndex: number): void {
    if (trackIndex === activeVp9TrackIndex.value) return
    activeVp9Sample.value = null
    activeVp9SampleModel.value = null
    activeVp9SampleIndex.value = -1
    cancelAv1Sample()
    vp9StateCache.clear()
    vp9DecodeToken++
    vp9DecodeProgress.value = null
    activeVp9TrackIndex.value = trackIndex
  }

  function reportVp9OpenError(error: unknown): void {
    activeVp9Sample.value = null
    activeVp9SampleModel.value = null
    activeVp9SampleIndex.value = -1
    cancelAv1Sample()
    vp9RefView.value = null
    vp9DecodeProgress.value = null
    avcOpenError.value = error instanceof Error ? error.message : String(error)
  }

  function selectVp9Track(trackIndex: number): void {
    const pos = vp9VideoTracks.value.findIndex((e) => e.index === trackIndex)
    if (pos < 0) return
    videoKindOverride.value = 'vp9'
    closeMkvAudioTrack()
    activeAvcSample.value = null
    activeAvcFrame.value = null
    activeAvcSampleIndex.value = -1
    avcRefView.value = null
    avcPlayPlaying.value = false
    avcPlayFrame.value = -1
    activeVp8Sample.value = null
    activeVp8SampleModel.value = null
    activeVp8SampleIndex.value = -1
    vp8RefView.value = null
    if (pos !== activeVp9TrackIndex.value) {
      activeVp9Sample.value = null
      activeVp9SampleModel.value = null
      activeVp9SampleIndex.value = -1
      cancelAv1Sample()
      vp9RefView.value = null
      vp9StateCache.clear()
      vp9DecodeToken++
      vp9DecodeProgress.value = null
      activeVp9TrackIndex.value = pos
    }
  }

  function openVp9SampleAtLoaded(
    sampleIndex: number,
    trackIndex = activeVp9TrackIndex.value,
  ): void {
    const raw = bytes.value
    const entry = vp9VideoTracks.value[trackIndex]
    if (!entry || !raw) return
    vp9DecodeToken++
    vp9DecodeProgress.value = null
    vp9RefView.value = null
    prepareVp9Open(trackIndex)
    const sample = entry.track.samples[sampleIndex]
    if (!sample) return
    try {
      const decoded = decodeVp9FrameAtLoaded(sampleIndex, trackIndex)
      if (!decoded) return
      activeVp9Sample.value = decoded.steps
      activeVp9SampleModel.value = decoded.sample
      activeVp9SampleIndex.value = sampleIndex
      vp9RefView.value = null
      closeMkvAudioTrack()
      activeVp8Sample.value = null
      activeVp8SampleModel.value = null
      activeVp8SampleIndex.value = -1
      vp8RefView.value = null
      activeAvcSample.value = null
      activeAvcFrame.value = null
      activeAvcSampleIndex.value = -1
      avcRefView.value = null
      avcOpenError.value = null
    } catch (error) {
      reportVp9OpenError(error)
    }
  }

  /** Direct open entry point: fetch the VP9 chunk first when this is
   *  the session's first VP9 decode. */
  async function openVp9SampleAt(
    sampleIndex: number,
    trackIndex = activeVp9TrackIndex.value,
  ): Promise<void> {
    const raw = bytes.value
    audioTrackOpenToken++
    const token = ++vp9DecodeToken
    await loadVp9Codec()
    if (token !== vp9DecodeToken || bytes.value !== raw) return
    openVp9SampleAtLoaded(sampleIndex, trackIndex)
  }

  async function openVp9SampleAtAsync(
    sampleIndex: number,
    trackIndex = activeVp9TrackIndex.value,
  ): Promise<boolean> {
    const raw = bytes.value
    const entry = vp9VideoTracks.value[trackIndex]
    if (!entry || !raw) return false
    const sample = entry.track.samples[sampleIndex]
    if (!sample) return false
    audioTrackOpenToken++
    prepareVp9Open(trackIndex)
    let plan: ReturnType<typeof vp9WalkStart>
    try {
      plan = sample.idr ? { start: sampleIndex, state: undefined } : vp9WalkStart(sampleIndex, trackIndex)
    } catch (error) {
      reportVp9OpenError(error)
      return false
    }
    const total = sampleIndex - plan.start
    const token = ++vp9DecodeToken
    if (total > 2) {
      vp9DecodeProgress.value = { done: 0, total, sampleIndex, token }
      avcOpenError.value = null
    } else {
      vp9DecodeProgress.value = null
    }
    try {
      // The first VP9 open of the session fetches the decoder chunk.
      // Progress is already visible for a far frame, and the token
      // lets a newer click supersede this load.
      await loadVp9Codec()
      if (token !== vp9DecodeToken) return false
      if (total <= 2) {
        openVp9SampleAtLoaded(sampleIndex, trackIndex)
        return activeVp9SampleIndex.value === sampleIndex
      }
      let state = plan.state
      for (let i = plan.start; i < sampleIndex; i++) {
        if (token !== vp9DecodeToken) return false
        const s = entry.track.samples[i]!
        const decoded = decodeVp9SampleWithState(raw, i, s, state)
        state = decoded.state
        rememberVp9State(i, state)
        vp9DecodeProgress.value = { done: i - plan.start + 1, total, sampleIndex, token }
        await new Promise((resolve) => setTimeout(resolve, 0))
      }
      if (token !== vp9DecodeToken) return false
      vp9DecodeProgress.value = null
      openVp9SampleAtLoaded(sampleIndex, trackIndex)
      return activeVp9SampleIndex.value === sampleIndex
    } catch (error) {
      if (token === vp9DecodeToken) reportVp9OpenError(error)
      return false
    }
  }

  function closeVp9Sample(): void {
    vp9DecodeToken++
    vp9DecodeProgress.value = null
    vp9RefView.value = null
    if (activeVp9SampleIndex.value < 0) return
    activeVp9Sample.value = null
    activeVp9SampleModel.value = null
    activeVp9SampleIndex.value = -1
    cancelAv1Sample()
    vp9StateCache.clear()
  }

  // ---- The AV1 video scope (keyframes, inter and post-filter
  //      tools; the remaining unsupported tools are named rejections). ----

  /** AV1 video tracks in MP4, Matroska and AVIF image sequences. The
   *  codec registry's profile note is what makes the rows clickable;
   *  inter samples decode through their reference chain. */
  const av1VideoTracks = computed(() => {
    const m = model.value
    if (m?.kind === 'mp4') {
      return m.tracks
        .map((track, index) => ({ track, index, container: m }))
        .filter(({ track }) => track.handler === 'vide' && track.sampleType === 'av01')
    }
    if (m?.kind === 'mkv') {
      return m.tracks
        .map((track, index) => ({ track, index, container: m }))
        .filter(({ track }) => track.trackType === 'video' && track.codecId === 'V_AV1')
    }
    if (m?.kind === 'avif') {
      // An avis image sequence is the `pict` track; `auxv` tracks are
      // the (unsupported) alpha auxiliary planes and never appear as
      // a playable color sequence.
      return m.tracks
        .map((track, index) => ({ track, index, container: m }))
        .filter(({ track }) => track.handler === 'pict' && track.sampleType === 'av01')
    }
    return []
  })
  const activeAv1VideoTrack = computed(() => {
    const tracks = av1VideoTracks.value
    if (tracks.length === 0) return null
    return tracks[Math.min(activeAv1TrackIndex.value, tracks.length - 1)]!
  })
  const av1TrackPresent = computed(() => av1VideoTracks.value.length > 0)
  /** The open avis color track's alpha is premultiplied (`prem` from
   *  color to alpha): RGB must be unpremultiplied for display. */
  const activeAv1AlphaPremultiplied = computed(() => {
    const entry = activeAv1VideoTrack.value
    if (!entry || entry.container.kind !== 'avif') return false
    if (!('hasAlpha' in entry.track) || !entry.track.hasAlpha) return false
    const color = entry.track as import('@/lib/mp4/decode-mp4').Mp4Track
    return color.references.some(
      (r) => r.type === 'prem' && r.trackIds.includes(color.alphaTrackId ?? -1),
    )
  })
  const av1SampleOk = computed(() => activeAv1SampleIndex.value >= 0)
  /** The AV1 model the Image/Macroblocks/DCT/EC panels inspect: an
   *  open video/sequence sample first, otherwise the still item. The
   *  two scopes are mutually exclusive, so this only picks the one
   *  that is actually open. */
  const av1PanelModel = computed(
    () => activeAv1SampleModel.value ?? activeAvifItemModel.value,
  )
  const avifItemOk = computed(() => activeAvifItemModel.value !== null)
  /** A real grid/derived image (more than one tile) uses the composite
   *  Image tab. A single av01 item is just an AV1 picture and uses the
   *  normal AV1 Image panel. */
  const avifGridOk = computed(() => {
    const c = activeAvifComposed.value
    return !!c && c.grid.rows * c.grid.columns > 1
  })
  const activeAvifItem = computed(() => {
    const file = model.value
    if (file?.kind !== 'avif' || activeAvifItemId.value === null) return null
    return file.items.find((item) => item.id === activeAvifItemId.value) ?? null
  })
  const av1SampleInter = computed(
    () => activeAv1SampleModel.value?.blocks.some((block) => block.isInter) ?? false,
  )
  function pinAv1Ref(refType: number): void {
    av1RefView.value = refType
  }
  function clearAv1RefView(): void {
    av1RefView.value = null
  }

  function closeOtherVideoForAv1(): void {
    activeVp8Sample.value = null
    activeVp8SampleModel.value = null
    activeVp8SampleIndex.value = -1
    vp8RefView.value = null
    activeVp9Sample.value = null
    activeVp9SampleModel.value = null
    activeVp9SampleIndex.value = -1
    clearAv1Sample()
    vp9RefView.value = null
    activeAvcSample.value = null
    activeAvcFrame.value = null
    activeAvcSampleIndex.value = -1
    avcRefView.value = null
    avcOpenError.value = null
    avcPlayPlaying.value = false
    avcPlayFrame.value = -1
  }

  /** Select an AV1 track by its CONTAINER track index (the sidebar
   *  row); the filtered-list position is what the samples use. */
  function selectAv1Track(trackIndex: number): void {
    const pos = av1VideoTracks.value.findIndex((e) => e.index === trackIndex)
    if (pos < 0) return
    if (model.value?.kind === 'avif') cancelAvifItem()
    videoKindOverride.value = 'av1'
    closeMkvAudioTrack()
    closeOtherVideoForAv1()
    av1DecodeToken++
    activeAv1TrackIndex.value = pos
  }

  function closeAv1Sample(): void {
    av1DecodeToken++
    clearAv1Sample()
    av1OpenError.value = null
  }

  /** Open one AV1 sample. The decoder chunk loads on the first open;
   *  the generation token makes a late load a no-op if the user moved
   *  to another file/track. Keyframes open; inter/other unsupported
   *  samples fail VISIBLY (the error is the decoder's named one). */
  async function openAv1SampleAt(
    sampleIndex: number,
    trackIndex = activeAv1TrackIndex.value,
  ): Promise<boolean> {
    const raw = bytes.value
    const entry = av1VideoTracks.value[trackIndex]
    if (!entry || !raw) return false
    const sample = entry.track.samples[sampleIndex]
    if (!sample) return false
    audioTrackOpenToken++
    const token = ++av1DecodeToken
    av1OpenError.value = null
    // The scopes are exclusive: leave the previous video/audio scope
    // NOW, so a failed open cannot leave an unrelated decode (and its
    // timeline) under an AV1 error. The sample itself is only set
    // after a successful decode.
    if (model.value?.kind === 'avif') cancelAvifItem()
    closeMkvAudioTrack()
    closeOtherVideoForAv1()
    activeAv1TrackIndex.value = trackIndex
    videoKindOverride.value = 'av1'
    av1DecodeProgress.value = { done: 0, total: 0, sampleIndex, token }
    try {
      await loadAv1Codec()
      if (token !== av1DecodeToken || bytes.value !== raw) return false
      const codec = loadedAv1Codec()
      if (!codec) throw new Error('the AV1 decoder is not loaded')
      const decoded = await codec.decodeAv1TrackSampleAsync(
        raw,
        entry.track.samples.map((s) => ({
          byteStart: s.byteStart,
          size: s.size,
          frameType: s.av1FrameType,
          showExisting: s.av1ShowExisting,
          showExistingIndex: s.av1ShowExistingIndex,
        })),
        entry.track.av1Sequence ?? null,
        sampleIndex,
        (done, total) => {
          if (token === av1DecodeToken) {
            av1DecodeProgress.value = { done, total, sampleIndex, token }
          }
        },
        () => token !== av1DecodeToken,
      )
      if (token !== av1DecodeToken || bytes.value !== raw) return false
      if (!decoded) throw new Error('the AV1 decode was cancelled')
      let alphaModel: import('@/lib/av1/model').Av1VideoSampleModel | null = null
      if (
        entry.container.kind === 'avif' &&
        'hasAlpha' in entry.track &&
        entry.track.hasAlpha
      ) {
        const colorTrack = entry.track as import('@/lib/mp4/decode-mp4').Mp4Track
        const alphaTrack = entry.container.tracks.find(
          (track) => track.id === colorTrack.alphaTrackId,
        )
        if (!alphaTrack) {
          throw new Error(
            `AVIF image sequence track #${colorTrack.id} names alpha track #${colorTrack.alphaTrackId}, which is missing (named rejection)`,
          )
        }
        alphaModel = await codec.decodeAv1TrackSampleAsync(
          raw,
          alphaTrack.samples.map((s) => ({
            byteStart: s.byteStart,
            size: s.size,
            frameType: s.av1FrameType,
            showExisting: s.av1ShowExisting,
            showExistingIndex: s.av1ShowExistingIndex,
            allowMonochrome: true,
          })),
          alphaTrack.av1Sequence ?? null,
          sampleIndex,
          undefined,
          () => token !== av1DecodeToken,
        )
        if (token !== av1DecodeToken || bytes.value !== raw) return false
        if (!alphaModel) throw new Error('the AVIF alpha decode was cancelled')
      }
      activeAv1Sample.value = decoded.steps
      activeAv1SampleModel.value = decoded
      activeAv1AlphaSampleModel.value = alphaModel
      activeAv1SampleIndex.value = sampleIndex
      av1DecodeProgress.value = null
      return true
    } catch (error) {
      if (token === av1DecodeToken) {
        clearAv1Sample()
        av1OpenError.value = error instanceof Error ? error.message : String(error)
      }
      return false
    }
  }

  /** Why an AVIF item cannot be opened in the color still-image
   *  milestone, or null when it is decodable. */
  function avifItemProblem(
    item: import('@/lib/avif/avif-container').AvifItem,
    _file: AvifFileModel,
    forAlpha = false,
  ): string | null {
    const isGrid = item.itemType === 'grid'
    const isAlpha = forAlpha || avifItemIsAlpha(item)
    if (!isGrid && item.itemType !== 'av01') {
      return `AVIF item ${item.id} is ${item.itemType}, not an AV1 coded image or grid (named rejection)`
    }
    if (!isGrid) {
      const av1c = item.properties.find((p) => p.data.type === 'av1C')?.data
      if (!av1c || av1c.type !== 'av1C') {
        return `AVIF item ${item.id} has no av1C configuration property (named rejection)`
      }
      const config = av1c.config
      if (config.profile > 1) {
        return `AVIF item ${item.id} uses AV1 profile ${config.profile}; only profiles 0 and 1 are implemented (named rejection)`
      }
      const depth = config.highBitDepth ? (config.twelveBit ? 12 : 10) : 8
      if (depth !== 8) {
        return `AVIF item ${item.id} is ${depth}-bit; only 8-bit images are implemented (named rejection)`
      }
      if (config.monochrome && !isAlpha) {
        return `AVIF item ${item.id} is monochrome; only color images and auxiliary alpha are implemented (named rejection)`
      }
      const is420 = config.chromaSubsamplingX === 1 && config.chromaSubsamplingY === 1
      const is444 = config.chromaSubsamplingX === 0 && config.chromaSubsamplingY === 0
      if (!isAlpha && !is420 && !is444) {
        return `AVIF item ${item.id} is not 4:2:0 or 4:4:4; only those 8-bit layouts are implemented (named rejection)`
      }
      if (isAlpha && !config.monochrome) {
        return `AVIF alpha item ${item.id} is not monochrome; alpha auxiliary images must be monochrome (named rejection)`
      }
    }
    const dimensions = avifItemDimensions(item)
    if (!dimensions || dimensions.width <= 0 || dimensions.height <= 0) {
      return `AVIF item ${item.id} has no valid ispe spatial extents (named rejection)`
    }
    const pixi = item.properties.find((p) => p.data.type === 'pixi')?.data
    if (pixi && pixi.type === 'pixi') {
      if (pixi.bitsPerChannel.some((bits) => bits !== 8)) {
        return `AVIF item ${item.id} pixi declares ${pixi.bitsPerChannel.join('/')} bits per channel; only 8 is implemented (named rejection)`
      }
      const expectedChannels = isAlpha ? 1 : 3
      if (pixi.bitsPerChannel.length !== expectedChannels) {
        return `AVIF item ${item.id} pixi declares ${pixi.bitsPerChannel.length} channels; ${isAlpha ? 'alpha is one monochrome plane' : 'the color decoder expects three'} (named rejection)`
      }
    }
    for (const property of item.properties) {
      if (property.data.type === 'clap') {
        return `AVIF item ${item.id} uses clean-aperture cropping (clap), which is not implemented yet (named rejection)`
      }
      if (property.type === 'a1op' || property.type === 'lsel') {
        return `AVIF item ${item.id} uses ${property.type} layered/progressive image selection, which is not implemented yet (named rejection)`
      }
      if (
        property.essential &&
        property.data.type === 'unknown' &&
        property.type !== 'av1C' &&
        property.type !== 'ispe' &&
        property.type !== 'pixi' &&
        property.type !== 'colr' &&
        property.type !== 'pasp' &&
        property.type !== 'irot' &&
        property.type !== 'imir' &&
        property.type !== 'auxC'
      ) {
        return `AVIF item ${item.id} requires unsupported essential property ${property.type} (named rejection)`
      }
    }
    const colr = isAlpha ? undefined : item.properties.find((p) => p.data.type === 'colr')?.data
    if (
      colr &&
      colr.type === 'colr' &&
      colr.colorType === 'nclx' &&
      (colr.colorPrimaries === 9 ||
        colr.transferCharacteristics === 16 ||
        colr.transferCharacteristics === 18 ||
        colr.matrixCoefficients === 9)
    ) {
      return `AVIF item ${item.id} uses HDR / BT.2020 colour metadata, which is not implemented yet (named rejection)`
    }
    const pasp = item.properties.find((p) => p.data.type === 'pasp')?.data
    if (pasp && pasp.type === 'pasp' && (pasp.hSpacing !== pasp.vSpacing || pasp.hSpacing === 0)) {
      return `AVIF item ${item.id} has non-square pixels (${pasp.hSpacing}:${pasp.vSpacing}); only 1:1 is supported (named rejection)`
    }
    return null
  }

  /** Decode the alpha auxiliary item associated with a color item.
   *  The alpha plane is straight (non-premultiplied) 8-bit monochrome;
   *  grid alpha items compose their own tiles first. */
  async function decodeAvifAlphaPlane(
    file: AvifFileModel,
    colorItem: import('@/lib/avif/avif-container').AvifItem,
    raw: Uint8Array,
    token: number,
  ): Promise<{ plane: Uint8Array; premultiplied: boolean } | null> {
    const alphaItem = avifAlphaFor(colorItem, file.items)
    if (!alphaItem) return null
    const problem = avifItemProblem(alphaItem, file, true)
    if (problem) throw new Error(`AVIF alpha item ${alphaItem.id}: ${problem}`)
    const codec = loadedAv1Codec()
    if (!codec) throw new Error('the AV1 decoder is not loaded')
    const decodeTile = (item: import('@/lib/avif/avif-container').AvifItem) =>
      codec.decodeAv1Item(raw, avifItemByteRanges(item, raw.length, file.idatPayloadStart), item.id, {
        captureUi: false,
        allowMonochrome: true,
      })
    let alpha: Uint8Array
    if (alphaItem.itemType === 'grid') {
      const ranges = avifItemByteRanges(alphaItem, raw.length, file.idatPayloadStart)
      const grid = parseAvifGrid(raw, ranges)
      const ispe = avifItemDimensions(alphaItem)
      if (!ispe || ispe.width !== grid.width || ispe.height !== grid.height) {
        throw new Error(
          `AVIF alpha grid ${alphaItem.id} ispe/grid dimensions disagree (named rejection)`,
        )
      }
      const dimg = alphaItem.references.find((r) => r.type === 'dimg')
      if (!dimg || dimg.toIds.length !== grid.rows * grid.columns) {
        throw new Error(`AVIF alpha grid ${alphaItem.id} has invalid dimg tile references (named rejection)`)
      }
      const tileItems = dimg.toIds.map((id) => {
        const tile = file.items.find((entry) => entry.id === id)
        if (!tile) throw new Error(`AVIF alpha grid ${alphaItem.id} references missing item ${id} (named rejection)`)
        if (tile.itemType !== 'av01') {
          throw new Error(`AVIF alpha grid ${alphaItem.id} tile ${tile.id} is ${tile.itemType}, not an AV1 image (named rejection)`)
        }
        const tileProblem = avifItemProblem(tile, file, true)
        if (tileProblem) throw new Error(`AVIF alpha grid ${alphaItem.id} tile ${tile.id}: ${tileProblem}`)
        return tile
      })
      const decoded: { itemId: number; model: import('@/lib/av1/model').Av1VideoSampleModel }[] = []
      for (const tile of tileItems) {
        if (token !== avifDecodeToken || bytes.value !== raw) return null
        const model = decodeTile(tile)
        const tileIspe = avifItemDimensions(tile)
        if (!tileIspe || model.width !== tileIspe.width || model.height !== tileIspe.height) {
          throw new Error(
            `AVIF alpha grid ${alphaItem.id} tile ${tile.id} ispe/decode dimensions disagree (named rejection)`,
          )
        }
        decoded.push({ itemId: tile.id, model })
      }
      const first = avifItemDimensions(tileItems[0]!)!
      if (decoded.some((tile) => tile.model.width !== first.width || tile.model.height !== first.height)) {
        throw new Error(`AVIF alpha grid ${alphaItem.id} tiles have different coded dimensions (named rejection)`)
      }
      const tiles = decoded.map((tile, i) => ({
        itemId: tile.itemId,
        x: (i % grid.columns) * first.width,
        y: Math.floor(i / grid.columns) * first.height,
        width: first.width,
        height: first.height,
        model: tile.model,
      }))
      alpha = composeAvifAlpha(alphaItem.id, grid, tiles)
    } else {
      if (alphaItem.itemType !== 'av01') {
        throw new Error(
          `AVIF alpha item ${alphaItem.id} is ${alphaItem.itemType}, not an AV1 coded image or grid (named rejection)`,
        )
      }
      alpha = decodeTile(alphaItem).y
    }
    if (token !== avifDecodeToken || bytes.value !== raw) return null
    const colorDims = avifItemDimensions(colorItem)
    const alphaDims = avifItemDimensions(alphaItem)
    if (
      !colorDims ||
      !alphaDims ||
      alphaDims.width !== colorDims.width ||
      alphaDims.height !== colorDims.height ||
      alpha.length !== colorDims.width * colorDims.height
    ) {
      throw new Error(
        `AVIF alpha item ${alphaItem.id} dimensions do not match color item ${colorItem.id} (named rejection)`,
      )
    }
    const premultiplied = colorItem.references.some(
      (r) => r.type === 'prem' && r.toIds.includes(alphaItem.id),
    )
    return { plane: alpha, premultiplied }
  }

  /** Decode a grid item's tiles, compose the YUV canvas, and build a
   *  combined timeline whose members are the tile decodes. */
  async function openAvifGridAt(
    file: AvifFileModel,
    item: import('@/lib/avif/avif-container').AvifItem,
    index: number,
    raw: Uint8Array,
    token: number,
    forAlpha = false,
  ): Promise<boolean> {
    const ranges = avifItemByteRanges(item, raw.length, file.idatPayloadStart)
    const grid = parseAvifGrid(raw, ranges)
    const ispe = avifItemDimensions(item)
    if (!ispe || ispe.width !== grid.width || ispe.height !== grid.height) {
      throw new Error(
        `AVIF grid ${item.id} ispe says ${ispe?.width ?? '?'}×${ispe?.height ?? '?'}, but its descriptor says ${grid.width}×${grid.height} (named rejection)`,
      )
    }
    const dimg = item.references.find((r) => r.type === 'dimg')
    if (!dimg) {
      throw new Error(`AVIF grid ${item.id} has no dimg tile references (named rejection)`)
    }
    if (dimg.toIds.length !== grid.rows * grid.columns) {
      throw new Error(
        `AVIF grid ${item.id} references ${dimg.toIds.length} tiles, expected ${grid.rows * grid.columns} (named rejection)`,
      )
    }
    const tileItems = dimg.toIds.map((id) => {
      const tile = file.items.find((entry) => entry.id === id)
      if (!tile) throw new Error(`AVIF grid ${item.id} references missing item ${id} (named rejection)`)
      return tile
    })
    for (const tile of tileItems) {
      if (tile.itemType !== 'av01') {
        throw new Error(
          `AVIF grid ${item.id} tile ${tile.id} is ${tile.itemType}; nested derived tiles are not implemented (named rejection)`,
        )
      }
      const problem = avifItemProblem(tile, file, forAlpha)
      if (problem) throw new Error(`AVIF grid ${item.id} tile ${tile.id}: ${problem}`)
      if (!forAlpha) {
        const tileAlpha = avifAlphaFor(tile, file.items)
        if (tileAlpha) {
          throw new Error(
            `AVIF grid ${item.id} tile ${tile.id} has its own alpha auxiliary item ${tileAlpha.id}; per-tile alpha composition is not implemented yet (named rejection)`,
          )
        }
      }
    }
    await loadAv1Codec()
    if (token !== avifDecodeToken || bytes.value !== raw) return false
    const codec = loadedAv1Codec()
    if (!codec) throw new Error('the AV1 decoder is not loaded')
    const decoded: { itemId: number; model: import('@/lib/av1/model').Av1VideoSampleModel }[] = []
    for (const tile of tileItems) {
      const tileRanges = avifItemByteRanges(tile, raw.length, file.idatPayloadStart)
      const model = codec.decodeAv1Item(raw, tileRanges, tile.id, {
        captureUi: true,
        allowMonochrome: forAlpha,
      })
      const tileIspe = avifItemDimensions(tile)
      if (!tileIspe || model.width !== tileIspe.width || model.height !== tileIspe.height) {
        throw new Error(
          `AVIF grid ${item.id} tile ${tile.id} ispe/decode dimensions disagree (named rejection)`,
        )
      }
      decoded.push({ itemId: tile.id, model })
    }
    if (token !== avifDecodeToken || bytes.value !== raw) return false
    const firstTile = avifItemDimensions(tileItems[0]!)!
    if (decoded.some((tile) => tile.model.width !== firstTile.width || tile.model.height !== firstTile.height)) {
      throw new Error(`AVIF grid ${item.id} tiles have different coded dimensions (named rejection)`)
    }
    const tileWidth = firstTile.width
    const tileHeight = firstTile.height
    const tileColor = decoded[0]!.model.color
    if (
      !tileColor.monoChrome &&
      (tileColor.subsamplingX || tileColor.subsamplingY) &&
      ((tileWidth & 1) !== 0 || (tileHeight & 1) !== 0)
    ) {
      throw new Error(
        `AVIF grid ${item.id} tiles are ${tileWidth}×${tileHeight}; odd tile dimensions are not supported for subsampled chroma composition (named rejection)`,
      )
    }
    const colr = item.properties.find((p) => p.data.type === 'colr')?.data
    let color = tileColor
    if (colr && colr.type === 'colr' && colr.colorType === 'nclx') {
      color = {
        ...color,
        colorPrimaries: colr.colorPrimaries,
        transferCharacteristics: colr.transferCharacteristics,
        matrixCoefficients: colr.matrixCoefficients,
        colorRange: colr.fullRange ? 1 : 0,
      }
    } else if (colr && colr.type === 'colr') {
      avifColorNote.value =
        'The grid carries an ICC profile; this view is not color-managed and uses the AV1 sequence color metadata.'
    }
    const tiles = decoded.map((tile, i) => ({
      itemId: tile.itemId,
      x: (i % grid.columns) * tileWidth,
      y: Math.floor(i / grid.columns) * tileHeight,
      width: tileWidth,
      height: tileHeight,
      model: tile.model,
    }))
    let composed: AvifComposedImage
    if (forAlpha) {
      const alpha = composeAvifAlpha(item.id, grid, tiles)
      const alphaColor = { ...color, subsamplingX: 0, subsamplingY: 0 }
      composed = {
        itemId: item.id,
        width: grid.width,
        height: grid.height,
        color: alphaColor,
        y: alpha,
        u: new Uint8Array(0),
        v: new Uint8Array(0),
        tiles,
        grid,
      }
    } else {
      composed = composeAvifYuv(item.id, grid, tiles, color)
      const alpha = await decodeAvifAlphaPlane(file, item, raw, token)
      if (token !== avifDecodeToken || bytes.value !== raw) return false
      if (alpha) {
        composed.alpha = alpha.plane
        composed.alphaPremultiplied = alpha.premultiplied
      }
    }
    const combined: import('@/lib/steps').DecodeStep[] = []
    const members: import('@/lib/av1/model').Av1VideoSampleModel[] = []
    for (let i = 0; i < tiles.length; i++) {
      const offset = combined.length
      const member = codec.offsetAv1SampleModel(tiles[i]!.model, offset, combined)
      combined.push(...tiles[i]!.model.steps)
      member.stepStart = offset
      member.stepEnd = combined.length
      member.memberOrdinal = i
      members.push(member)
    }
    const first = members[0]!
    const synthetic: import('@/lib/av1/model').Av1VideoSampleModel = {
      ...first,
      header: {
        ...first.header,
        frameWidth: grid.width,
        frameHeight: grid.height,
        upscaledWidth: grid.width,
      },
      width: grid.width,
      height: grid.height,
      y: composed.y,
      u: composed.u,
      v: composed.v,
      color,
      blocks: [],
      steps: combined,
      stepStart: 0,
      stepEnd: combined.length,
      sampleIndex: item.id,
      ui: undefined,
      references: [],
      members,
    }
    activeAvifComposed.value = composed
    activeAvifItemModel.value = synthetic
    activeAvifItemId.value = item.id
    activeAvifItemIndex.value = index
    avifRevealEndPending.value = true
    return true
  }

  /** Open one AVIF item (the sidebar's item index). The AV1 decoder
   *  loads on demand; the item's steps replace the container steps. */
  async function openAvifItemAt(index: number): Promise<boolean> {
    const raw = bytes.value
    const file = model.value
    if (!raw || file?.kind !== 'avif') return false
    const item = file.items[index]
    if (!item) return false
    const token = ++avifDecodeToken
    cancelAv1Sample()
    clearAvifItem()
    avifOpenError.value = null
    try {
      const problem = avifItemProblem(item, file)
      if (problem) throw new Error(problem)
      if (item.itemType === 'grid') {
        return await openAvifGridAt(file, item, index, raw, token, avifItemIsAlpha(item))
      }
      const dimensions = avifItemDimensions(item)!
      const ranges = avifItemByteRanges(item, raw.length, file.idatPayloadStart)
      await loadAv1Codec()
      if (token !== avifDecodeToken || bytes.value !== raw) return false
      const codec = loadedAv1Codec()
      if (!codec) throw new Error('the AV1 decoder is not loaded')
      const isAlpha = avifItemIsAlpha(item)
      const decoded = codec.decodeAv1Item(raw, ranges, item.id, {
        captureUi: true,
        allowMonochrome: isAlpha,
      })
      if (token !== avifDecodeToken || bytes.value !== raw) return false
      if (decoded.width !== dimensions.width || decoded.height !== dimensions.height) {
        throw new Error(
          `AVIF item ${item.id} ispe says ${dimensions.width}×${dimensions.height}, but the AV1 decode is ${decoded.width}×${decoded.height} (named rejection)`,
        )
      }
      const colr = item.properties.find((p) => p.data.type === 'colr')?.data
      if (colr && colr.type === 'colr' && colr.colorType === 'nclx') {
        decoded.color = {
          ...decoded.color,
          colorPrimaries: colr.colorPrimaries,
          transferCharacteristics: colr.transferCharacteristics,
          matrixCoefficients: colr.matrixCoefficients,
          colorRange: colr.fullRange ? 1 : 0,
        }
      } else if (colr && colr.type === 'colr') {
        avifColorNote.value =
          'The item carries an ICC profile; this view is not color-managed and uses the AV1 sequence color metadata.'
      }
      let alpha: Uint8Array | undefined
      let alphaPremultiplied = false
      if (!isAlpha) {
        const auxiliary = await decodeAvifAlphaPlane(file, item, raw, token)
        if (token !== avifDecodeToken || bytes.value !== raw) return false
        if (auxiliary) {
          alpha = auxiliary.plane
          alphaPremultiplied = auxiliary.premultiplied
        }
      }
      activeAvifComposed.value = {
        itemId: item.id,
        width: decoded.width,
        height: decoded.height,
        color: decoded.color,
        y: decoded.y,
        u: isAlpha ? new Uint8Array(0) : decoded.u,
        v: isAlpha ? new Uint8Array(0) : decoded.v,
        alpha,
        alphaPremultiplied,
        tiles: [{
          itemId: item.id,
          x: 0,
          y: 0,
          width: decoded.width,
          height: decoded.height,
          model: decoded,
        }],
        grid: {
          version: 0,
          flags: 0,
          rows: 1,
          columns: 1,
          width: decoded.width,
          height: decoded.height,
        },
      }
      activeAvifItemModel.value = decoded
      activeAvifItemId.value = item.id
      activeAvifItemIndex.value = index
      avifRevealEndPending.value = true
      return true
    } catch (error) {
      if (token === avifDecodeToken) {
        clearAvifItem()
        avifOpenError.value = error instanceof Error ? error.message : String(error)
      }
      return false
    }
  }

  function closeAvifItem(): void {
    avifDecodeToken++
    clearAvifItem()
  }

  /** Decode a playback window in one state walk, yielding to the UI
   *  between samples. The caller owns cancellation and progress. */
  async function decodeAv1PlaybackRange(
    startIndex: number,
    endIndex: number,
    onSample: (sampleIndex: number, model: import('@/lib/av1/model').Av1VideoSampleModel) => void,
    isCancelled?: () => boolean,
    onAlphaSample?: (sampleIndex: number, model: import('@/lib/av1/model').Av1VideoSampleModel) => void,
  ): Promise<Map<number, import('@/lib/av1/model').Av1VideoSampleModel> | null> {
    const raw = bytes.value
    const entry = activeAv1VideoTrack.value
    if (!entry || !raw) return null
    await loadAv1Codec()
    const codec = loadedAv1Codec()
    if (!codec) throw new Error('the AV1 decoder is not loaded')
    const color = codec.decodeAv1TrackRangeAsync(
      raw,
      entry.track.samples.map((s) => ({
        byteStart: s.byteStart,
        size: s.size,
        frameType: s.av1FrameType,
        showExisting: s.av1ShowExisting,
        showExistingIndex: s.av1ShowExistingIndex,
      })),
      entry.track.av1Sequence ?? null,
      startIndex,
      endIndex,
      onSample,
      isCancelled,
      undefined,
      false,
    )
    const alphaTrack =
      entry.container.kind === 'avif' &&
      'hasAlpha' in entry.track &&
      entry.track.hasAlpha &&
      onAlphaSample
        ? entry.container.tracks.find(
            (track) =>
              track.id ===
              (entry.track as import('@/lib/mp4/decode-mp4').Mp4Track).alphaTrackId,
          )
        : null
    if (alphaTrack && onAlphaSample) {
      const alpha = codec.decodeAv1TrackRangeAsync(
        raw,
        alphaTrack.samples.map((s) => ({
          byteStart: s.byteStart,
          size: s.size,
          frameType: s.av1FrameType,
          showExisting: s.av1ShowExisting,
          showExistingIndex: s.av1ShowExistingIndex,
          allowMonochrome: true,
        })),
        alphaTrack.av1Sequence ?? null,
        startIndex,
        endIndex,
        onAlphaSample,
        isCancelled,
        undefined,
        false,
      )
      const [colorModels] = await Promise.all([color, alpha])
      return colorModels
    }
    return color
  }

  /** The global breadcrumb trail (the ScopeTrail bar's crumbs) —
   *  the current scope path, most general first. The LAST crumb is
   *  where you are; clicking an earlier one pops the scope. */
  const scopeTrail = computed(() => {
    const m = model.value
    if (!m) return []
    const crumbs: { label: string; level: 'file' | 'container' | 'track' | 'sample'; sampleIndex: number }[] = [
      { label: m.fileName, level: 'file', sampleIndex: -1 },
    ]
    if (m.kind === 'avif') {
      if (activeAv1SampleIndex.value >= 0) {
        const entry = activeAv1VideoTrack.value
        const track = entry && 'id' in entry.track ? entry.track : null
        crumbs.push({
          label: `image sequence #${track?.id ?? '?'} (AV1)`,
          level: 'track',
          sampleIndex: -1,
        })
        crumbs.push({
          label: `frame ${activeAv1SampleIndex.value + 1}`,
          level: 'sample',
          sampleIndex: activeAv1SampleIndex.value,
        })
        return crumbs
      }
      if (activeAvifItemId.value !== null) {
        const item = m.items.find((entry) => entry.id === activeAvifItemId.value)
        crumbs.push({
          label: `item ${activeAvifItemId.value}${item ? ` (${item.itemType})` : ''}`,
          level: 'sample',
          sampleIndex: activeAvifItemIndex.value,
        })
      }
      return crumbs
    }
    if (m.kind === 'mkv' && activeMediaTrackScope.value) {
      // The AUDIO track scope: one track crumb (clicking the file
      // crumb closes it — the ScopeTrail's navigate handles that).
      const track = m.tracks[activeMkvAudioTrackIndex.value]
      if (track) {
        crumbs.push({
          label: `${track.trackType === 'video' ? 'Video' : track.trackType} track #${track.trackNumber} (${track.codec.label})`,
          level: 'track',
          sampleIndex: -1,
        })
      }
      return crumbs
    }
    if (m.kind === 'mp4' && activeFlacAudioTrackIndex.value >= 0) {
      const track = m.tracks[activeFlacAudioTrackIndex.value]
      if (track) {
        const codec = mp4SampleEntryCodec(track.sampleType, track.audioObjectType)
        crumbs.push({
          label: `Audio track #${track.id} (${codec.label})`,
          level: 'track',
          sampleIndex: -1,
        })
      }
      return crumbs
    }
    if (m.kind === 'mp4' || m.kind === 'mkv') {
      // The kind the sample section reads (the AVC list or the VP8
      // one — a mixed container has both; the sidebar's clicks move
      // the kind, the trail follows it).
      const kind = activeVideoKind.value
      const av1Entry = kind === 'av1' ? activeAv1VideoTrack.value : null
      if (av1Entry) {
        const track = av1Entry.track
        const label = 'sampleType' in track
          ? `Video track #${track.id} (${mp4SampleEntryCodec(track.sampleType).label})`
          : `Video track #${track.trackNumber} (${track.codec.label})`
        crumbs.push({ label, level: 'track', sampleIndex: -1 })
        if (activeAv1SampleIndex.value >= 0) {
          crumbs.push({ label: `sample ${activeAv1SampleIndex.value + 1}`, level: 'sample', sampleIndex: activeAv1SampleIndex.value })
        }
        return crumbs
      }
      const vp8Entry = kind === 'vp8' ? activeVp8VideoTrack.value : null
      if (vp8Entry) {
        crumbs.push({
          label: `Video track #${vp8Entry.track.trackNumber} (${vp8Entry.track.codec.label})`,
          level: 'track',
          sampleIndex: -1,
        })
        if (activeVp8SampleIndex.value >= 0) {
          crumbs.push({ label: `sample ${activeVp8SampleIndex.value + 1}`, level: 'sample', sampleIndex: activeVp8SampleIndex.value })
        }
        return crumbs
      }
      const vp9Entry = kind === 'vp9' ? activeVp9VideoTrack.value : null
      if (vp9Entry) {
        crumbs.push({
          label: `Video track #${vp9Entry.track.trackNumber} (${vp9Entry.track.codec.label})`,
          level: 'track',
          sampleIndex: -1,
        })
        if (activeVp9SampleIndex.value >= 0) {
          crumbs.push({ label: `sample ${activeVp9SampleIndex.value + 1}`, level: 'sample', sampleIndex: activeVp9SampleIndex.value })
        }
        return crumbs
      }
      const track = activeAvcVideoTrack.value?.track
      if (track) {
        if (m.kind === 'mp4' && 'sampleType' in track) {
          const codec = mp4SampleEntryCodec(track.sampleType)
          crumbs.push({
            label: `${track.handler === 'vide' ? 'Video' : 'Audio'} track #${track.id} (${codec.label})`,
            level: 'track',
            sampleIndex: -1,
          })
        } else if (m.kind === 'mkv' && 'codec' in track) {
          crumbs.push({
            label: `${track.trackType === 'video' ? 'Video' : track.trackType} track #${track.trackNumber} (${track.codec.label})`,
            level: 'track',
            sampleIndex: -1,
          })
        }
        if (activeAvcSampleIndex.value >= 0) {
          crumbs.push({ label: `sample ${activeAvcSampleIndex.value + 1}`, level: 'sample', sampleIndex: activeAvcSampleIndex.value })
        }
      }
    }
    return crumbs
  })

  const avcVideoTracks = computed(() => {
    const m = model.value
    if (m?.kind === 'mp4') {
      return m.tracks
        .map((track, index) => ({ track, index, container: m }))
        .filter(({ track }) => track.handler === 'vide' && !!track.avcC)
    }
    if (m?.kind === 'mkv') {
      return m.tracks
        .map((track, index) => ({ track, index, container: m }))
        .filter(({ track }) => track.trackType === 'video' && !!track.avcC && track.codec.supported)
    }
    return []
  })
  /** MP4/AVC only: the ACTIVE video track (the sidebar's selection;
   *  defaults to the first). Clamped at read time so a file change
   *  can never point past its tracks. */
  const activeAvcVideoTrack = computed(() => {
    const tracks = avcVideoTracks.value
    if (tracks.length === 0) return null
    return tracks[Math.min(activeAvcTrackIndex.value, tracks.length - 1)]!
  })

  // ---- The VP8 video tracks (the container revolution, stage A) ----
  /** MKV/WebM: the VP8 video tracks, in track order — the sidebar's
   *  track rows and the sample list. */
  const vp8VideoTracks = computed(() => {
    const m = model.value
    if (m?.kind !== 'mkv') return []
    return m.tracks
      .map((track, index) => ({ track, index, container: m }))
      .filter(({ track }) => track.trackType === 'video' && track.codecId === 'V_VP8' && track.codec.supported)
  })
  /** The ACTIVE VP8 video track (defaults to the first; clamped). */
  const activeVp8VideoTrack = computed(() => {
    const tracks = vp8VideoTracks.value
    if (tracks.length === 0) return null
    return tracks[Math.min(activeVp8TrackIndex.value, tracks.length - 1)]!
  })
  /** Which video kind the sample section reads (the sidebar's clicks
   *  move it; the derived default prefers AVC — the historical single
   *  kind — and falls to VP8 when the container has no AVC track). */
  const activeVideoKind = computed<'avc' | 'vp8' | 'vp9' | 'av1'>(() => {
    if (videoKindOverride.value) return videoKindOverride.value
    if (avcVideoTracks.value.length > 0) return 'avc'
    if (vp8VideoTracks.value.length > 0) return 'vp8'
    if (vp9VideoTracks.value.length > 0) return 'vp9'
    if (av1VideoTracks.value.length > 0) return 'av1'
    return 'avc'
  })
  /** True when a VP8 sample scope is open (the Image tab's gate and
   *  the VP8 codes tabs'). */
  const vp8SampleOk = computed(() => activeVp8SampleIndex.value >= 0)
  /** True when the open VP8 frame actually uses inter prediction
   *  (the Motion tab's gate — a keyframe references nothing). */
  const vp8SampleInter = computed(
    () => activeVp8SampleModel.value?.mbs.some((mb) => (mb.refFrame ?? 0) !== 0) ?? false,
  )
  /** MP4/MKV: the file has a VP8 video track (the Playback tab's
   *  gate — no sample needs to be open). */
  const vp8TrackPresent = computed(() => vp8VideoTracks.value.length > 0)

  /** MP4 only: is the open sample's slice CABAC-coded? (The codes tab
   *  dispatches on this — the arithmetic view vs the VLC view.) */
  const avcSampleCabac = computed(() => activeAvcFrame.value?.entropy === 'cabac')

  /** MP4 only: does the open sample predict from reference pictures
   *  (a P or B slice — the Motion tab's gate)? */
  const avcSampleInter = computed(() => !!activeAvcFrame.value?.refs)

  /**
   * Animated WebP only: decode (or fetch from cache) the given frame
   * and make it the model (and so the timeline scope).
   */
  function openWebpFrameAt(frameIndex: number): void {
    const container = webpContainer.value
    if (!container || !bytes.value) return
    try {
      const frameModel = openWebpFrame(container, bytes.value, frameIndex)
      activeWebpFrameIndex.value = frameIndex
      model.value = frameModel
    } catch (error) {
      const m = model.value
      if (m?.kind === 'webp') {
        m.error = error instanceof Error ? error.message : String(error)
        triggerRef(model)
      }
    }
  }

  /**
   * GIF only: decode (or fetch from cache) the given frame and make it
   * the timeline scope.
   */
  function openGifFrameAt(frameIndex: number): void {
    const m = model.value
    if (m?.kind !== 'gif') return
    try {
      activeGifFrame.value = openGifFrame(m, frameIndex)
    } catch (error) {
      m.error = error instanceof Error ? error.message : String(error)
      triggerRef(model)
    }
  }

  /** APNG only: open an animation frame (or the separate default image
   *  with index -1) and make its steps the timeline scope. */
  function openApngFrameAt(frameIndex: number): void {
    const m = model.value
    const raw = bytes.value
    if (m?.kind !== 'png' || !m.animation || !raw) return
    try {
      activeApngFrame.value =
        frameIndex < 0 ? openApngDefaultFrame(m) : openApngFrame(m, frameIndex)
      activeApngView.value = frameIndex < 0 ? 'default' : 'animation'
      apngOpenError.value = null
      triggerRef(model)
    } catch (error) {
      apngOpenError.value = error instanceof Error ? error.message : String(error)
    }
  }

  /** APNG only: show the IDAT default image (separate from the animation). */
  function openApngDefaultAt(): void {
    openApngFrameAt(-1)
  }

  /**
   * 7z only: decode (or fetch from cache) the given folder and make it
   * the timeline scope.
   */
  /**
   * JPEG only: decode (or fetch from cache) the given scan and make it
   * the timeline scope.
   */
  function openJpegScanAt(scanIndex: number): void {
    const m = model.value
    const raw = bytes.value
    if (m?.kind !== 'jpeg' || !raw) return
    try {
      activeJpegScan.value = openJpegScan(raw, m, scanIndex)
    } catch (error) {
      m.error = error instanceof Error ? error.message : String(error)
      triggerRef(model)
    }
  }

  function openSevenzFolderAt(folderIndex: number): void {
    const m = model.value
    const raw = bytes.value
    if (m?.kind !== '7z' || !raw) return
    try {
      activeSevenzFolder.value = openSevenzFolder(raw, m, folderIndex)
    } catch (error) {
      m.error = error instanceof Error ? error.message : String(error)
      triggerRef(model)
    }
  }

  /** FLAC only: change the segment size and re-open the current position. */
  function setFlacSegmentSize(size: number): void {
    const m = flacScopeModel.value
    const raw = flacScopeBytes.value
    if (!m || !raw) return
    flacSegmentSize.value = size
    m.segments.clear()
    const frame = activeFlacSegment.value?.frameStart ?? 0
    try {
      activeFlacSegment.value = openFlacSegment(raw, m, frame, size)
      flacOpenError.value = null
    } catch (error) {
      activeFlacSegment.value = null
      flacOpenError.value = error instanceof Error ? error.message : String(error)
    }
  }

  /**
   * MP3 only: decode (or fetch from cache) the segment containing the
   * given frame index and make it the timeline scope.
   */
  function openMp3SegmentAt(frameIndex: number): void {
    const m = mp3ScopeModel.value
    const raw = mp3ScopeBytes.value
    if (!m || !raw) return
    activeMp3Segment.value = openMp3Segment(raw, m, frameIndex, mp3SegmentSize.value)
  }

  /** MP3 only: change the segment size — the decode state cache resets. */
  function setMp3SegmentSize(size: number): void {
    const m = mp3ScopeModel.value
    const raw = mp3ScopeBytes.value
    if (!m || !raw) return
    mp3SegmentSize.value = size
    m.segments.clear()
    m.endStates.clear()
    const frame = activeMp3Segment.value?.frameStart ?? 0
    activeMp3Segment.value = openMp3Segment(raw, m, frame, size)
  }

  /** AAC only: decode (or fetch from cache) the segment containing the
   *  given access unit and make it the timeline scope. */
  function openAacSegmentAt(frameIndex: number): void {
    const m = aacScopeModel.value
    const raw = bytes.value
    if (!m || !raw) return
    activeAacSegment.value = openAacSegment(raw, m, frameIndex, aacSegmentSize.value)
    if (!activeAacSegment.value) {
      // openAacSegment records the named failure on the model; the
      // model is a shallowRef, so make the error box re-render.
      triggerRef(model)
    }
  }

  /** AAC only: change the segment size — the cached segments reset. */
  function setAacSegmentSize(size: number): void {
    const m = aacScopeModel.value
    const raw = bytes.value
    if (!m || !raw) return
    aacSegmentSize.value = size
    m.segments.clear()
    const frame = activeAacSegment.value?.frameStart ?? 0
    activeAacSegment.value = openAacSegment(raw, m, frame, size)
    if (!activeAacSegment.value) triggerRef(model)
  }

  function reset(): void {
    loadGeneration++
    audioTrackOpenToken++
    status.value = 'idle'
    fileName.value = ''
    bytes.value = null
    model.value = null
    error.value = null
    warning.value = null
    // The same per-file reset loadBytes does — "Load another file"
    // must leave NOTHING of the old file's scopes behind.
    activeEntry.value = null
    activeAvcSample.value = null
    activeAvcFrame.value = null
    activeAvcSampleIndex.value = -1
    activeAvcTrackIndex.value = 0
    avcRefView.value = null
    avcOpenError.value = null
    avcDecodeProgress.value = null
    avcDecodeToken++
    activeMediaTrackScope.value = null
    activeMediaTrackBytes.value = null
    activeMkvAudioTrackIndex.value = -1
    activeFlacAudioTrackIndex.value = -1
    activeVp8Sample.value = null
    activeVp8SampleModel.value = null
    activeVp8SampleIndex.value = -1
    activeVp8TrackIndex.value = 0
    vp8StateCache.clear()
    vp8DecodeToken++
    vp8DecodeProgress.value = null
    vp8RefView.value = null
    activeVp9Sample.value = null
    activeVp9SampleModel.value = null
    activeVp9SampleIndex.value = -1
    clearAv1Sample()
    activeVp9TrackIndex.value = 0
    vp9StateCache.clear()
    vp9DecodeToken++
    vp9RefView.value = null
    activeAv1TrackIndex.value = 0
    av1DecodeToken++
    cancelAvifItem()
    videoKindOverride.value = null
    activeFlacSegment.value = null
    flacOpenError.value = null
    activeMp3Segment.value = null
    activeAacSegment.value = null
    activeGifFrame.value = null
    activeApngFrame.value = null
    activeApngView.value = 'animation'
    apngOpenError.value = null
    activeSevenzFolder.value = null
    activeJpegScan.value = null
    activeOpusPacket.value = null
    opusDecode.value = null
    opusDecodeVersion.value++
    activeOpusSegment.value = null
    activeOpusScope.value = null
    opusScopeCache.clear()
    activeVorbisSegment.value = null
    activeVorbisScope.value = null
    vorbisOpenError.value = null
    vorbisScopeCache.clear()
    avcPlayToken++
    avcPlayRange.value = null
    avcPlayPictures.value = new Map()
    avcPlayFrame.value = -1
    avcPlayPlaying.value = false
    avcPlayProgress.value = null
    avcPlayError.value = null
  }

  return {
    status,
    fileName,
    bytes,
    timelineBytes,
    model,
    error,
    warning,
    activeEntry,
    isZip,
    isZstd,
    isPng,
    isAnimatedPng,
    isLzma,
    isXz,
    isFlac,
    isOpus,
    isVorbis,
    vorbisScopeModel,
    isMp3,
    isAac,
    aacScopeModel,
    isBzip2,
    isGif,
    is7z,
    isJpeg,
    isBrotli,
    isLz4,
    isWebp,
    isLossyWebp,
    isMp4,
    isMkv,
    avcTrackPresent,
    isLossyWebpWithAlpha,
    flacSegmentSize,
    activeFlacSegment,
    flacOpenError,
    openFlacSegmentAt,
    setFlacSegmentSize,
    mp3SegmentSize,
    activeMp3Segment,
    openMp3SegmentAt,
    setMp3SegmentSize,
    aacSegmentSize,
    activeAacSegment,
    openAacSegmentAt,
    setAacSegmentSize,
    activeGifFrame,
    activeApngFrame,
    activeApngView,
    apngOpenError,
    openApngFrameAt,
    openApngDefaultAt,
    openWebpFrameAt,
    activeWebpFrameIndex,
    openAvcSampleAt,
    avcDefaultPlayLength,
    avcPlayRange,
    avcPlayPictures,
    avcPlayFrame,
    avcPlayPlaying,
    avcPlayProgress,
    avcPlayError,
    avcPlaySampleIndex,
    decodeAvcPlayRange,
    avcPlayGo,
    avcPlaySetPlaying,
    avcVideoTracks,
    activeAvcVideoTrack,
    selectAvcTrack,
    selectVp8Track,
    openMkvAudioTrack,
    openMp4AudioTrack,
    openMp4FlacAudioTrack,
    closeMkvAudioTrack,
    openVp8SampleAt,
    openVp8SampleAtAsync,
    vp8DecodeProgress,
    decodeVp8FrameAt,
    closeVp8Sample,
    activeMediaTrackScope,
    activeMediaTrackBytes,
    activeMkvAudioTrackIndex,
    activeFlacAudioTrackIndex,
    activeVp8SampleModel,
    activeVp8SampleIndex,
    activeVp8TrackIndex,
    vp8RefView,
    pinVp8Ref,
    clearVp8RefView,
    vp8VideoTracks,
    activeVp8VideoTrack,
    activeVideoKind,
    vp8SampleOk,
    vp8SampleInter,
    vp8TrackPresent,
    selectVp9Track,
    openVp9SampleAt,
    openVp9SampleAtAsync,
    vp9DecodeProgress,
    decodeVp9FrameAt,
    closeVp9Sample,
    activeVp9SampleModel,
    activeVp9SampleIndex,
    activeVp9TrackIndex,
    vp9RefView,
    vp9MemberPin,
    pinVp9Ref,
    clearVp9RefView,
    vp9VideoTracks,
    activeVp9VideoTrack,
    vp9SampleOk,
    vp9SampleInter,
    vp9TrackPresent,
    av1VideoTracks,
    activeAv1VideoTrack,
    activeAv1SampleModel,
    activeAv1AlphaSampleModel,
    activeAv1AlphaPremultiplied,
    activeAv1SampleIndex,
    activeAv1TrackIndex,
    av1TrackPresent,
    av1SampleOk,
    av1SampleInter,
    av1OpenError,
    av1DecodeProgress,
    av1RefView,
    av1MemberPin,
    pinAv1Ref,
    clearAv1RefView,
    selectAv1Track,
    openAv1SampleAt,
    closeAv1Sample,
    decodeAv1PlaybackRange,
    activeAvifItemModel,
    activeAvifComposed,
    activeAvifItem,
    activeAvifItemId,
    activeAvifItemIndex,
    avifItemOk,
    avifGridOk,
    avifOpenError,
    avifColorNote,
    avifRevealEndPending,
    clearAvifRevealEnd,
    av1PanelModel,
    openAvifItemAt,
    closeAvifItem,
    scopeTrail,
    closeAvcSample,
    activeAvcFrame,
    activeAvcSampleIndex,
    activeAvcTrackIndex,
    avcRefView,
    pinAvcRef,
    clearAvcRefView,
    avcSampleOk,
    avcSampleCabac,
    avcSampleInter,
    avcDecodeProgress,
    avcOpenError,
    openGifFrameAt,
    activeSevenzFolder,
    openSevenzFolderAt,
    activeJpegScan,
    openJpegScanAt,
    activeVorbisSegment,
    activeVorbisScope,
    vorbisOpenError,
    vorbisSegmentSize,
    openVorbisSegmentAt,
    openVorbisPacketAt,
    closeVorbisScope,
    setVorbisSegmentSize,
    activeOpusPacket,
    activeOpusScope,
    opusDecode,
    opusDecodeVersion,
    opusSegmentSize,
    activeOpusSegment,
    opusProgress,
    opusDecoded,

    ensureOpusAudio,
    openOpusSegmentAt,
    setOpusSegmentSize,
    closeOpusPacket,
    openOpusPacketAt,
    activeZipEntry,
    scopeModel,
    scopeKind,
    timelineSteps,
    scopeOutput,
    outputMeta,
    scopeBlocks,
    loadBytes,
    loadFile,
    loadSample,
    openEntry,
    closeEntry,
    clearWarning,
    reset,
  }
})
