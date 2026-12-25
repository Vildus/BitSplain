/**
 * Mp4FileModel: the container (box tree + tracks + samples), parsed
 * eagerly with field-level steps. The video track's samples decode
 * lazily through the AVC decoder (later stages); the avcC record
 * (SPS/PPS + the NAL length size) is carried for it.
 */
import type { DecodeStep } from '../steps'
import { decodeMp4Steps, type Mp4BoxNode, type Mp4Container, type Mp4Sample, type Mp4Track, type Mp4AvcC } from './decode-mp4'
import type { MkvFileModel } from '../mkv/mkv-model'
import { splitNals, nalStep } from '../avc/nal'
import { parseSlice, type AvcSliceHeader } from '../avc/slice'
import type { AvcMb } from '../avc/mb-layer'
import { reconstructIFrame, type AvcDecodedFrame, type AvcMbModes, type AvcSliceMbs, type AvcRefs } from '../avc/reconstruct'
import type { AvcSps } from '../avc/param-sets'
import { MotionField, newMotionCache } from '../avc/motion'
import { opusModelFromTrack, parseOpusHeadInfo, type OpusFileModel } from '../opus/opus-model'
import { aacConfigStep, aacModelFromUnits, type AacFileModel } from '../aac/aac-model'
import { parseAudioSpecificConfig } from '../aac/config'

export interface Mp4FileModel {
  kind: 'mp4'
  fileName: string
  fileSize: number
  steps: DecodeStep[]
  brand: string
  /** Movie duration, in seconds. */
  durationSec: number
  /** Movie timescale (ticks per second) — edit-list durations use it. */
  timescale: number
  boxes: Mp4BoxNode[]
  tracks: Mp4Track[]
  /** The first AVC video track (the decode target), if any. */
  videoTrack: Mp4Track | null
  error?: string
}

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

export function mp4AacModel(
  track: Mp4Track,
  bytes: Uint8Array,
  fileName: string,
  fileSize: number,
  movieTimescale: number,
): AacFileModel {
  if (!track.aacConfig || track.aacConfig.length === 0) {
    throw new Error('the AAC track carries no AudioSpecificConfig in its esds box')
  }
  const at = track.aacConfigAt ?? 0
  const parsed = parseAudioSpecificConfig(bytes, at, at + track.aacConfig.length)
  if (parsed.unsupported) throw new Error(parsed.unsupported)
  const config = parsed.config
  const accessUnits = track.samples.map((s, index) => ({
    index,
    byteStart: s.byteStart,
    byteEnd: s.byteStart + s.size,
    config,
  }))
  let trimStart = 0
  let trimEnd = accessUnits.length * config.frameLength
  const mediaEdits = track.editList?.filter((e) => e.mediaTime >= 0) ?? []
  if (mediaEdits.length > 1) {
    throw new Error('MP4 AAC edit lists with multiple media segments are not decoded — the trim would be discontinuous')
  }
  const edit = mediaEdits[0]
  if (edit && edit.mediaRate !== 1) {
    throw new Error(`MP4 AAC edit rate ${edit.mediaRate} is not decoded (only normal-rate playback)`)
  }
  if (edit && track.timescale > 0) {
    trimStart = Math.max(0, Math.round((edit.mediaTime * config.sampleRateHz) / track.timescale))
    if (movieTimescale > 0) {
      const duration = Math.round((edit.segmentDuration * config.sampleRateHz) / movieTimescale)
      trimEnd = Math.min(trimEnd, trimStart + Math.max(0, duration))
    }
  }
  return aacModelFromUnits(fileName, fileSize, config, accessUnits, {
    trimStart,
    trimEnd,
    steps: [aacConfigStepWithFields(config, parsed.bitFields)],
  })
}

function aacConfigStepWithFields(
  config: import('../aac/config').AacConfig,
  bitFields: import('../steps').StepBitField[],
): import('../steps').DecodeStep {
  return aacConfigStep(config, bitFields)
}

export function decodeMp4(bytes: Uint8Array, fileName: string): Mp4FileModel {
  const steps: DecodeStep[] = []
  let container: Mp4Container | null = null
  let globalError: string | undefined
  try {
    const gen = decodeMp4Steps(bytes)
    let next = gen.next()
    while (!next.done) {
      steps.push(next.value)
      next = gen.next()
    }
    container = next.value
  } catch (error) {
    globalError = error instanceof Error ? error.message : String(error)
    steps.push({
      type: 'decode:error',
      category: 'error',
      bitStart: 0,
      bitEnd: 0,
      stage: 'mp4 container',
      message: globalError,
      description: `MP4 decode error: ${globalError}`,
    })
  }

  const videoTrack =
    container?.tracks.find((t) => t.handler === 'vide' && t.sampleType === 'avc1') ?? null

  // The box nodes' step indices: the mp4:box steps were emitted in the
  // same pre-order as the tree — walk both together.
  if (container) {
    let i = 0
    const queue: Mp4BoxNode[] = [...container.boxes]
    const byDepth: Mp4BoxNode[][] = []
    while (queue.length) {
      byDepth.push([...queue])
      const next: Mp4BoxNode[] = []
      for (const n of queue) for (const c of n.children ?? []) next.push(c)
      queue.length = 0
      queue.push(...next)
    }
    void byDepth
    // Simplest correct approach: re-walk the steps in order; each
    // mp4:box step claims the next node from a pre-order queue.
    const preorder: Mp4BoxNode[] = []
    const build = (nodes: Mp4BoxNode[]): void => {
      for (const n of nodes) {
        preorder.push(n)
        if (n.children) build(n.children)
      }
    }
    build(container.boxes)
    for (const step of steps) {
      if (step.type === 'mp4:box') {
        const node = preorder[i]
        if (node) node.stepIndex = steps.indexOf(step)
        i++
      }
    }
  }

  return {
    kind: 'mp4',
    fileName,
    fileSize: bytes.length,
    steps,
    brand: container?.brand ?? '',
    durationSec: container && container.timescale > 0 ? container.duration / container.timescale : 0,
    timescale: container?.timescale ?? 0,
    boxes: container?.boxes ?? [],
    tracks: container?.tracks ?? [],
    videoTrack,
    error: globalError,
  }
}

/** The decoded-frame side of an open AVC sample: the reconstructed
 *  (pre-deblocking) picture plus the MB-row records the Image tab
 *  reveals by. */
export interface AvcFrameModel {
  kind: 'avcFrame'
  /** The display (cropped) size in pixels. */
  width: number
  height: number
  frame: AvcDecodedFrame
  /** After the deblocking filter — the final picture. */
  frameFiltered: AvcDecodedFrame
  /** What the intra modes predict with zero residuals (the Image
   *  tab's prediction pipeline view). */
  prediction: AvcDecodedFrame
  /** The dequantized, inverse-transformed residual signal — the
   *  signed delta the transform coding carried (the residual view). */
  residual: { y: Int16Array; cb: Int16Array; cr: Int16Array }
  /** Per-MB derived prediction structure (the Macroblocks tab). */
  modes: AvcMbModes[]
/** The macroblock steps, in decode order — the Macroblocks tab's fill
   *  extent and click-to-jump targets. */
  mbSteps: { mbIndex: number; stepIndex: number }[]
  /** The macroblock records (merged across slices, raster order) —
   *  their residual blocks' coefficient arrays feed the DCT tab. */
  mbs: AvcMb[]
  /** One record per macroblock row: the timeline step index at which
   *  the row's macroblocks are all constructed. */
  rows: { mbRow: number; stepIndex: number }[]
  /** The reference lists this frame predicted from (the Motion
   *  tab's DPB strip and reference-landing canvases): the DEBLOCKED
   *  pictures with their POCs, in list order. Undefined for
   *  I-slices (nothing was predicted). */
  refs?: {
    list0: { frame: AvcDecodedFrame; poc: number; sampleIndex: number }[]
    list1: { frame: AvcDecodedFrame; poc: number; sampleIndex: number }[]
    currentPoc: number
    isBSlice: boolean
  }
  /** The sample's index (which frame of the video this is). */
  sampleIndex: number
  /** The slice's entropy coder — which codes-tab view this frame
   *  gets (the codes tab dispatches on it). */
  entropy: 'cavlc' | 'cabac'
  /** CABAC only: the slice QP the contexts were initialized at (the
   *  Contexts tab's starting grid derives from it). */
  cabacSliceQp?: number
}

/** Open (decode) a video sample — its NAL units listed, the I-slice
 *  parsed field by field, the macroblocks walked, and the frame
 *  RECONSTRUCTED (pre-deblocking): the steps plus the decoded-frame
 *  model the Image tab paints row by row. */
/** One decoded picture of the sequence (the reference state). */
interface AvcSeqFrame {
  /** The DEBLOCKED picture — the MC source for later frames. */
  frame: AvcDecodedFrame
  sampleIndex: number
  frameNum: number
  /** The short-term picture number (§8.2.4.1's PicNum). */
  picNum: number
  poc: number
  isRef: boolean
  /** The finished per-4×4 motion field — the COLOCATED data the B
   *  slices' direct modes read (list 1's slot 0). */
  motionField?: MotionField
  /** This picture's list-0 slot POCs at ITS decode time — temporal
   *  direct maps a colocated block's refIdx (an index into the
   *  COLOCATED picture's list) back to a picture, then forward into
   *  the CURRENT picture's list 0. */
  list0Pocs: number[]
  /** This picture's list-1 slot POCs at its decode time. */
  list1Pocs: number[]
}

/** The per-file sequence state: the decoded pictures, the short-term
 *  reference buffer (the sliding window), and the POC/frame-number
 *  accumulators. Keyed on the container model — opening sample N
 *  silently decodes the frames N depends on (their steps are NOT
 *  kept: only their pictures; opening a frame re-runs its own decode
 *  verbosely against the same references). */
interface AvcSequenceState {
  frames: Map<number, AvcSeqFrame>
  shortRef: AvcSeqFrame[]
  decodedUpTo: number
  frameNumOffset: number
  prevFrameNum: number
  prevPocLsb: number
  pocMsb: number
  prevPocMsb: number
  /** Long-term references by LongTermFrameIdx. */
  longTerm: Map<number, AvcSeqFrame>
}

const sequences = new WeakMap<object, AvcSequenceState>()

/** One frame of the metadata simulation (the lazy-open machinery):
 *  everything needed to DECODE the frame on demand without decoding
 *  its neighbors first — the sequence-state scalars and the reference
 *  buffer as they stood in decode order just before this frame, plus
 *  the frame's own header facts for advancing the simulation. */
interface AvcSimFrame {
  sampleIndex: number
  isIdr: boolean
  /** The sequence-state scalars BEFORE this frame's header (the
   *  decode of this frame starts exactly from these). */
  stateBefore: {
    frameNumOffset: number
    prevFrameNum: number
    prevPocLsb: number
    pocMsb: number
    prevPocMsb: number
  }
  /** The reference buffer (metadata) before this frame. */
  dpbBefore: AvcSeqFrame[]
  /** The frame's own facts (advancing the simulation). */
  poc: number
  picNum: number
  frameNum: number
  nalRef: number
  mmco: { mmco: number; value: number }[]
  /** The frame's ACTIVE reference lists, as sample indices — the
   *  lazy decode only ever needs these pictures. */
  l0: number[]
  l1: number[]
}

/** The per-file simulation cache: the segment walk from its sync
 *  sample, extended lazily as opens demand farther frames. */
interface AvcSim {
  /** The sync sample the walk started at. */
  syncStart: number
  /** Sim records by sample index (syncStart..walkedTo). */
  frames: Map<number, AvcSimFrame>
  /** The walk's RUNNING state (scalars + metadata DPB) as it stood
   *  after the last walked frame — extensions resume from here, so
   *  a walk is continued, never replayed from a fresh state (a
   *  fresh state skipping the cached prefix built the lists against
   *  an EMPTY buffer — a real bug: the temporal fixture's B frames
   *  died with "the reference list is empty"). */
  stateAfter: AvcSequenceState
  /** The last walked sample index. */
  walkedTo: number
}

const sims = new WeakMap<object, AvcSim>()

/** The picture cache cap: decoded reference pictures (luma+chroma+
 *  the motion field) are the app's biggest per-frame allocation, and
 *  a long browsing session would otherwise cache every frame it ever
 *  touched. Eviction is SAFE by construction — a cache miss just
 *  re-decodes the picture on demand (the closure walks it again). */
const PICTURE_CACHE_CAP = 96

function newSequenceState(): AvcSequenceState {
  return {
    frames: new Map(),
    shortRef: [],
    decodedUpTo: -1,
    frameNumOffset: 0,
    prevFrameNum: -1,
    prevPocLsb: -1,
    pocMsb: 0,
    prevPocMsb: 0,
    longTerm: new Map<number, AvcSeqFrame>(),
  }
}

/** The current picture's POC (ffmpeg's ff_h264_init_poc). */
function computePoc(state: AvcSequenceState, sps: AvcSps, frameNum: number, isIdr: boolean, refIdc: number, pocLsb: number): number {
  const maxFrameNum = 1 << (sps.log2MaxFrameNumMinus4 + 4)
  if (isIdr) {
    state.frameNumOffset = 0
  } else if (frameNum < state.prevFrameNum) {
    state.frameNumOffset += maxFrameNum
  }
  if (sps.picOrderCntType === 0) {
    const maxPocLsb = 1 << (sps.log2MaxPicOrderCntLsbMinus4 + 4)
    if (isIdr) {
      state.prevPocLsb = -1
      state.pocMsb = 0
      state.prevPocMsb = 0
    }
    if (state.prevPocLsb < 0) state.prevPocLsb = pocLsb
    if (pocLsb < state.prevPocLsb && state.prevPocLsb - pocLsb >= maxPocLsb / 2) {
      state.pocMsb = state.prevPocMsb + maxPocLsb
    } else if (pocLsb > state.prevPocLsb && state.prevPocLsb - pocLsb < -maxPocLsb / 2) {
      state.pocMsb = state.prevPocMsb - maxPocLsb
    } else {
      state.pocMsb = state.prevPocMsb
    }
    const poc = state.pocMsb + pocLsb
    state.prevPocLsb = pocLsb
    state.prevPocMsb = state.pocMsb
    return poc
  }
  // Type 2 (type 1's formula needs the SPS cycle fields — a later
  // stage; x264 emits type 0 or 2).
  const poc = 2 * (state.frameNumOffset + frameNum)
  return refIdc === 0 ? poc - 1 : poc
}

/** ffmpeg's add_sorted (h264_refs.c): B-slice initial orders by POC —
 *  list 0 = the PASTS nearest-first (descending POC), then the
 *  futures ascending; list 1 the reverse. (A B frame's list-0 order
 *  is NOT picNum-descending: with reordering in decode order the
 *  display-order pasts and picNum order differ.) */
function pocSorted(frames: AvcSeqFrame[], curPoc: number, futuresFirst: boolean): AvcSeqFrame[] {
  const pasts = frames.filter((f) => f.poc <= curPoc).sort((a, b) => b.poc - a.poc)
  const futures = frames.filter((f) => f.poc > curPoc).sort((a, b) => a.poc - b.poc)
  return futuresFirst ? [...futures, ...pasts] : [...pasts, ...futures]
}

/** The reference list (§8.2.4/§8.3.1): the short-term pictures by
 *  picNum descending, then the reordering commands — ffmpeg's exact
 *  algorithm (h264_refs.c ff_h264_build_ref_list):
 *
 *  - The list has num_ref_idx_active SLOTS even when the buffer
 *    holds fewer pictures — the empty tail is filled with the NEWEST
 *    picture (ffmpeg's default_ref) AFTER the reordering.
 *  - Each command INSERTS its picture at slot = the command's index
 *    by shifting the later slots up (the last slot falls off) — it
 *    does NOT take the picture out of a pool. The same picture can
 *    land in TWO slots: x264 exploits this to weight one reference
 *    twice (the dev samples' frame 2: [f1, f1·weighted, f0]).
 *  - The arithmetic and matching both run on RAW frame numbers
 *    modulo MaxFrameNum (`pred &= max_pic_num − 1`) — a wrapped
 *    buffer matches by the wrapped value. The buffer lookup scans
 *    from the oldest entry (ffmpeg iterates short_ref downward).
 *  - `initial` overrides the pre-reorder order (B slices pass the
 *    POC-sorted form; the default is the P slice's picNum
 *    descending). */
function buildRefList(
  state: AvcSequenceState,
  sps: AvcSps,
  currentFrameNum: number,
  numRefIdx: number,
  reordering: { idc: number; value: number }[],
  initial?: AvcSeqFrame[],
): AvcSeqFrame[] {
  const sorted = initial ?? [...state.shortRef].sort((a, b) => b.picNum - a.picNum)
  if (numRefIdx > 32) throw new Error(`num_ref_idx_l0_active ${numRefIdx} exceeds the maximum list size (32)`)
  const list: (AvcSeqFrame | undefined)[] = []
  for (let i = 0; i < numRefIdx; i++) list.push(sorted[i])
  // The default fill for empty tail slots — captured BEFORE the
  // reordering (ffmpeg's default_ref = the initial list's slot 0).
  const newest = sorted[0]
  const maxFrameNum = 1 << (sps.log2MaxFrameNumMinus4 + 4)
  const mask = maxFrameNum - 1
  let pred = currentFrameNum
  for (let index = 0; index < reordering.length; index++) {
    const cmd = reordering[index]!
    if (cmd.idc === 0 || cmd.idc === 1) {
      pred = cmd.idc === 0 ? pred - cmd.value : pred + cmd.value
      pred &= mask
      // The named picture: the OLDEST buffer entry carrying this
      // wrapped frame_num (ffmpeg scans short_ref from the old end).
      let pic: AvcSeqFrame | undefined
      for (let i = sorted.length - 1; i >= 0; i--) {
        if ((sorted[i]!.frameNum & mask) === pred) {
          pic = sorted[i]!
          break
        }
      }
      if (!pic) throw new Error(`reordering references picture frame_num ${pred} (mod ${maxFrameNum}) — not in the buffer; buffer frame_nums: [${sorted.map((f) => f.frameNum).join(',')}], current frame_num ${currentFrameNum}`)
      // Find the picture's current slot at ≥ index (matching by the
      // wrapped frame_num), then shift [index, slot) up by one.
      let i = index
      for (; i + 1 < numRefIdx; i++) {
        const cur = list[i]
        if (cur && (cur.frameNum & mask) === pred) break
      }
      for (let j = Math.min(i, numRefIdx - 1); j > index; j--) list[j] = list[j - 1]
      list[index] = pic
    } else if (cmd.idc === 2) {
      throw new Error('reordering references a long-term picture — long-term references (MMCO) are not supported yet')
    } else {
      throw new Error(`unsupported reordering_of_pic_nums_idc ${cmd.idc} (POC-based)`)
    }
  }
  // The empty tail slots become the newest picture (ffmpeg: "Missing
  // reference picture" → default_ref).
  for (let i = 0; i < numRefIdx; i++) {
    if (!list[i]) {
      if (!newest) throw new Error('the reference list is empty — no reference picture to decode a P slice against')
      list[i] = newest
    }
  }
  return list as AvcSeqFrame[]
}


/** Apply the adaptive reference marking (§8.2.5.4) — the MMCO
 *  commands run against the sequence state's short-term buffer
 *  BEFORE the current picture is added (a real gap: the B test
 *  video's later GOPs mark two pictures unused per frame, and the
 *  unapplied commands left stale pictures in the lists — desyncing
 *  every prediction built on them). Only the commands our files use are
 *  implemented; the rest reject by name. */
function applyMmco(state: AvcSequenceState, currPicNum: number, commands: { mmco: number; value: number }[]): void {
  for (const c of commands) {
    if (c.mmco === 1) {
      // Mark a short-term picture unused: value = the picNum
      // difference (parsed as difference_of_pic_nums_minus1 + 1),
      // subtracted from the CURRENT picture's PicNum (§8.2.5.4).
      const target = currPicNum - c.value
      const idx = state.shortRef.findIndex((f) => f.picNum === target)
      if (idx >= 0) state.shortRef.splice(idx, 1)
    } else if (c.mmco === 2) {
      throw new Error('MMCO 2 (mark long-term unused) is not supported yet')
    } else if (c.mmco === 3) {
      throw new Error('MMCO 3 (assign long-term frame index) is not supported yet')
    } else if (c.mmco === 4) {
      // Max long-term frame index: 0 = no long-term pictures.
      if (c.value === 0) state.longTerm.clear()
      else throw new Error('MMCO 4 with a nonzero index is not supported yet')
    } else if (c.mmco === 5 || c.mmco === 6) {
      throw new Error(`MMCO ${c.mmco} (current picture becomes long-term) is not supported yet`)
    }
  }
}

export function openAvcSample(
  container: Mp4FileModel | MkvFileModel,
  bytes: Uint8Array,
  sampleIndex: number,
  track?: AvcTrackLike,
): { steps: DecodeStep[]; frame: AvcFrameModel } {
  const t = avcTrackOf(container, track)
  if (!t.avcC) throw new Error('no AVC video track to open samples of')
  const sample = t.samples[sampleIndex]
  if (!sample) throw new Error(`sample ${sampleIndex} does not exist (${t.samples.length} samples)`)
  const steps: DecodeStep[] = []
  const lengthSize = t.avcC.lengthSizeMinusOne + 1
  const nals = splitNals(bytes, sample.byteStart, sample.byteStart + sample.size, lengthSize)
  if (nals.length === 0) throw new Error(`sample ${sampleIndex + 1} contains no NAL units`)
  const sps = t.avcC.parsedSps[0]!
  const pps = t.avcC.parsedPps[0]!
  let state = sequences.get(t) ?? newSequenceState()

  // ---- The reference chain: frames this sample depends on decode
  //      SILENTLY (their pictures cached; their own steps open when
  //      THEY are clicked). An IDR needs NOTHING — it is a clean
  //      random-access point that starts a new coded sequence:
  //      nothing before it can be a reference and its own decode
  //      reads none, so the state RESETS at one (opening a keyframe
  //      mid-file behaves exactly like the file started there).
  //      Without this, the silent chain decoded the whole prior GOP
  //      pointlessly and died on frames the IDR never depends on —
  //      a real bug: a CAVLC video's second keyframe refused to
  //      open with a "CAVLC P slices" error about frames it does
  //      not reference. ----
  const idrSample = nals.some((n) => n.type === 5)
  if (idrSample) {
    state = newSequenceState()
    // Keep the shared PICTURE cache (opening frames before this IDR
    // cached their pictures; harmless — nothing after an IDR can
    // reference them, and a cache miss just re-decodes).
    state.frames = (sequences.get(t) ?? state).frames
  } else {
    // The lazy open (the metadata simulation + the reference
    // closure): the segment's frames are simulated HEADER-ONLY
    // (0.2 ms a frame — no pictures decoded), and only the pictures
    // the target actually references — recursively, exactly the
    // buffer it was encoded against — decode silently. The old
    // forward decode of every predecessor (350 ms a frame on a
    // 720p video — minutes for a far click) is gone, and the state
    // comes from the simulation rather than whatever was decoded
    // before, so a backward or repeated click can never see a stale
    // ahead-buffer (the lists are computed, not inherited).
    const sim = getSim(container, bytes, sampleIndex, t)
    const rec = sim.get(sampleIndex)!
    if (rec.isIdr) {
      state = newSequenceState()
      state.frames = (sequences.get(t) ?? state).frames
    } else {
      const shared = sequences.get(t)
      state = newSequenceState()
      state.frames = shared?.frames ?? state.frames
      Object.assign(state, rec.stateBefore)
      // Only the ACTIVE list members decode; the buffer's other
      // pictures ride along as metadata (see ensureDecoded).
      const active = new Set([...rec.l0, ...rec.l1])
      state.shortRef = rec.dpbBefore.map((e) => (active.has(e.sampleIndex) ? ensureDecoded(container, bytes, e.sampleIndex, sim, state.frames, t) : e))
    }
  }
  sequences.set(t, state)

  const refField = new MotionField(sps.picWidthInMbs, sps.picHeightInMapUnits)
  const cache = newMotionCache()

  // ---- The B pre-pass: the direct modes read the COLOCATED picture
  //      (list 1's slot 0) DURING the walk, but list 1 is only known
  //      once the header is parsed — so inter frames pre-parse the
  //      first slice's header (stopAfterHeader, a cheap throwaway),
  //      compute the POC and build the reference lists BEFORE the
  //      real parse, and thread the colocated through. ----
  const firstSliceNal = nals.find((n) => n.type === 1 || n.type === 5)!
  let preParsed: {
    poc: number
    picNum: number
    isB: boolean
    refList: AvcSeqFrame[]
    refList1: AvcSeqFrame[]
  } | undefined
  if (firstSliceNal.type === 1) {
    const preGen = parseSlice(bytes, firstSliceNal, sps, pps, {
      refField: new MotionField(sps.picWidthInMbs, sps.picHeightInMapUnits),
      cache: newMotionCache(),
      sliceId: 0,
      stopAfterHeader: true,
    })
    let r = preGen.next()
    while (!r.done) r = preGen.next()
    const h = r.value
    const poc = computePoc(state, sps, h.frameNum, false, firstSliceNal.refIdc, h.picOrderCntLsb)
    const picNum = state.frameNumOffset + h.frameNum
    const isB = h.sliceType % 5 === 1
    const isP = h.sliceType % 5 === 0
    const refList = isP || isB
      ? buildRefList(
          state, sps, h.frameNum, h.numRefIdxL0, h.refListReordering,
          isB ? pocSorted(state.shortRef, poc, false) : undefined,
        )
      : []
    const refList1 = isB
      ? buildRefList(
          state, sps, h.frameNum, h.numRefIdxL1, h.refListReorderingL1,
          pocSorted(state.shortRef, poc, true),
        )
      : []
    preParsed = { poc, picNum, isB, refList, refList1 }
  }

  const slices: AvcSliceMbs[] = []
  const sliceHeaders: AvcSliceHeader[] = []
  let sliceSeq = 0
  for (const nal of nals) {
    steps.push(
      nalStep(
        nal,
        `video sample ${sampleIndex + 1} of ${t.samples.length} — ${nal.type === 5 ? 'the keyframe (IDR)' : 'a slice'}`,
        lengthSize,
      ),
    )
    if (nal.type === 5 || nal.type === 1) {
      const gen = parseSlice(bytes, nal, sps, pps, {
        refField, cache, sliceId: sliceSeq++,
        colocatedField: preParsed?.isB ? preParsed.refList1[0]?.motionField : undefined,
        colocatedPoc: preParsed?.isB ? preParsed.refList1[0]?.poc : undefined,
        colocatedList0Poc: preParsed?.isB ? preParsed.refList1[0]?.list0Pocs : undefined,
        colocatedList1Poc: preParsed?.isB ? preParsed.refList1[0]?.list1Pocs : undefined,
        list0Poc: preParsed?.refList.map((f) => f.poc),
        currentPoc: preParsed?.poc,
      })
      let r = gen.next()
      while (!r.done) {
        steps.push(r.value)
        r = gen.next()
      }
      slices.push({ qpDelta: r.value.qpDelta, mbs: r.value.mbs, deblockIdc: r.value.deblockIdc, filterOffsetA: r.value.deblockAlphaOffset, filterOffsetB: r.value.deblockBetaOffset })
      sliceHeaders.push(r.value)
    }
  }
  // The picture's own POC/picNum state (BEFORE the reference update —
  // the reordering sees the pre-update buffer). Inter frames
  // pre-parsed (the POC is stateful — computed exactly once).
  const firstHeader = sliceHeaders[0]!
  const isIdr = nals.some((n) => n.type === 5)
  // nal_ref_idc comes from the SLICE NAL — a sample often starts with an
  // SEI whose refIdc is 0.
  const sliceNal = nals.find((n) => n.type === 5 || n.type === 1)!
  const poc = preParsed
    ? preParsed.poc
    : computePoc(state, sps, firstHeader.frameNum, isIdr, sliceNal.refIdc, firstHeader.picOrderCntLsb)
  const picNum = preParsed ? preParsed.picNum : state.frameNumOffset + firstHeader.frameNum
  const isPSliceFrame = sliceHeaders.some((h) => h.sliceType % 5 === 0)
  const isBSliceFrame = sliceHeaders.some((h) => h.sliceType % 5 === 1)
  // List 1 (B): futures nearest-first (ascending POC), then the
  // pasts descending — the display-order future relative to this
  // frame. The COLOCATED picture (list 1's slot 0, after
  // reordering) feeds the direct modes; its finished motion field
  // is cached in the sequence state when it decoded.
  const refList = preParsed ? preParsed.refList : isPSliceFrame
    ? buildRefList(state, sps, firstHeader.frameNum, firstHeader.numRefIdxL0, firstHeader.refListReordering)
    : []
  const refList1 = preParsed?.isB ? preParsed.refList1 : isBSliceFrame && !preParsed
    ? buildRefList(
        state, sps, firstHeader.frameNum, firstHeader.numRefIdxL1, firstHeader.refListReorderingL1,
        pocSorted(state.shortRef, poc, true),
      )
    : []

  // ---- The reconstruction (S4): the frame as constructed prior to
  //  the deblocking filter, plus one step per macroblock row placed
  //  right after the row's last VLC code — the Image tab reveals the
  //  rows with the timeline cursor.
  const refs: AvcRefs | undefined = isPSliceFrame || isBSliceFrame
    ? {
        list0: refList.map((f) => f.frame),
        list1: isBSliceFrame ? refList1.map((f) => f.frame) : undefined,
        weightTable: firstHeader.weightTable,
        list0Poc: refList.map((f) => f.poc),
        list1Poc: isBSliceFrame ? refList1.map((f) => f.poc) : undefined,
        currentPoc: poc,
        weightedBipredIdc: pps.weightedBipredIdc,
      }
    : undefined
  const { frame: framePre, frameFiltered, prediction, residual, modes, derivations } = reconstructIFrame(
    slices,
    sps.picWidthInMbs,
    sps.picHeightInMapUnits,
    pps,
    sps,
    refs,
  )

  // ---- The sequence state update: this picture becomes a
  //      reference (the sliding window), its picture cached for the
  //      frames that follow. ----
  const nalRef = sliceNal.refIdc
  state.decodedUpTo = Math.max(state.decodedUpTo, sampleIndex)
  state.prevFrameNum = firstHeader.frameNum
  if (nalRef !== 0) {
    // The adaptive marking runs against the PRE-current buffer
    // (§8.2.5.4), then this picture joins it.
    const seqFrame: AvcSeqFrame = { frame: frameFiltered, sampleIndex, frameNum: firstHeader.frameNum, picNum, poc, isRef: true, motionField: refField, list0Pocs: refList.map((f) => f.poc), list1Pocs: isBSliceFrame ? refList1.map((f) => f.poc) : [] }
    advanceSequenceState(state, sps, seqFrame, { isIdr, picNum, mmco: firstHeader.mmcoCommands })
  }

  // ---- The intra-mode codes' honest meanings: the derivation (the
  //  neighbors, the predicted min, the skip arithmetic) is captured
  //  where the reconstruction actually derives the mode — merge it
  //  into the avc:mb steps' code records now.
  for (const s of steps) {
    if (s.type !== 'avc:mb') continue
    for (const c of s.codes) {
      const m4 = /^intra4x4_pred_mode\[(\d+)\]$/.exec(c.field)
      const m8 = /^intra8x8_pred_mode\[(\d+)\]$/.exec(c.field)
      const key = m4 ? `${s.mbIndex}:4:${m4[1]}` : m8 ? `${s.mbIndex}:8:${m8[1]}` : null
      if (key === null) continue
      const d = derivations.get(key)
      if (!d) continue
      c.derivation = d
      const total = m4 ? 9 : 34
      c.meaning =
        d.rem < 0
          ? `the flag alone — uses the predicted mode, min(A,B) = ${d.pred}`
          : `rem ${d.rem} → mode ${d.mode} of ${total} (the ${d.rem}-th of the ${total - 1} that aren't the predicted ${d.pred})`
    }
  }
  // For each MB row: the LAST avc:mb of the row, then the end of its
  // VLC children. Insert from the last row backwards so earlier
  // insertions don't shift positions.
  for (let mbRow = sps.picHeightInMapUnits - 1; mbRow >= 0; mbRow--) {
    let last = -1
    for (let i = steps.length - 1; i >= 0; i--) {
      const s = steps[i]!
      if (s.type === 'avc:mb' && s.mbRow === mbRow) {
        last = i
        break
      }
      if (s.type === 'avc:mb' && s.mbRow < mbRow) break
    }
    if (last < 0) continue
    let end = last + 1
    while (end < steps.length && (steps[end]!.type === 'avc:cavlc' || steps[end]!.type === 'avc:cabac')) end++
    steps.splice(end, 0, {
      type: 'avc:row',
      category: 'avc',
      bitStart: steps[last]!.bitStart,
      bitEnd: steps[end - 1]!.bitEnd,
      mbRow,
      filter: false,
      description:
        `Macroblock row ${mbRow} reconstructed — its ${sps.picWidthInMbs} macroblocks are predicted, transformed, and summed; ` +
        'the row appears on the Image tab here (the deblocking filter runs after the whole picture is constructed)',
    })
  }

  // The rows' completion step indices (their own avc:row steps).
  const rows: { mbRow: number; stepIndex: number }[] = []
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]!
    if (s.type === 'avc:row') rows.push({ mbRow: s.mbRow, stepIndex: i })
  }
  // The macroblock steps, in decode order.
  const mbSteps: { mbIndex: number; stepIndex: number }[] = []
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]!
    if (s.type === 'avc:mb') mbSteps.push({ mbIndex: s.mbIndex, stepIndex: i })
  }

  return {
    steps,
    frame: {
      kind: 'avcFrame',
      width: sps.picWidthInMbs * 16 - sps.frameCropLeft - sps.frameCropRight,
      height: sps.picHeightInMapUnits * 16 - sps.frameCropTop - sps.frameCropBottom,
      frame: framePre,
      frameFiltered,
      prediction,
      residual,
      modes,
      mbSteps,
      mbs: slices.flatMap((s) => s.mbs).sort((a, b) => a.mbIndex - b.mbIndex),
      rows,
      refs: refs
        ? {
            list0: refList.map((f, i) => ({ frame: refs.list0[i]!, poc: f.poc, sampleIndex: f.sampleIndex })),
            list1: isBSliceFrame ? refList1.map((f, i) => ({ frame: refs.list1![i]!, poc: f.poc, sampleIndex: f.sampleIndex })) : [],
            currentPoc: poc,
            isBSlice: isBSliceFrame,
          }
        : undefined,
      sampleIndex,
      entropy: pps.entropyCodingMode === 1 ? 'cabac' : 'cavlc',
      cabacSliceQp:
        pps.entropyCodingMode === 1
          ? Math.min(51, Math.max(0, pps.picInitQpMinus26 + 26 + slices[0]!.qpDelta))
          : undefined,
    },
  }
}

/** Decode one frame of the reference chain silently: the slices
 *  parse (steps built then dropped — the honest fast path), the
 *  reconstruction runs against the same references, the picture
 *  cached. NO step of a silent frame is kept — opening IT re-runs
 *  its decode verbosely (the parity is the consistency check). */
function decodeFrameSilently(
  container: Mp4FileModel | MkvFileModel,
  bytes: Uint8Array,
  sampleIndex: number,
  state: AvcSequenceState,
  track?: AvcTrackLike,
): AvcDecodedFrame {
  const t = avcTrackOf(container, track)
  const sample = t.samples[sampleIndex]!
  const lengthSize = t.avcC!.lengthSizeMinusOne + 1
  const nals = splitNals(bytes, sample.byteStart, sample.byteStart + sample.size, lengthSize)
  const sps = t.avcC!.parsedSps[0]!
  const pps = t.avcC!.parsedPps[0]!
  const refField = new MotionField(sps.picWidthInMbs, sps.picHeightInMapUnits)
  const cache = newMotionCache()

  // The B pre-pass (see openAvcSample): the colocated must exist
  // before the walk runs.
  const firstSliceNal = nals.find((n) => n.type === 1 || n.type === 5)!
  let preParsed: { poc: number; picNum: number; isB: boolean; refList: AvcSeqFrame[]; refList1: AvcSeqFrame[] } | undefined
  if (firstSliceNal.type === 1) {
    const preGen = parseSlice(bytes, firstSliceNal, sps, pps, {
      refField: new MotionField(sps.picWidthInMbs, sps.picHeightInMapUnits),
      cache: newMotionCache(),
      sliceId: 0,
      stopAfterHeader: true,
    })
    let r = preGen.next()
    while (!r.done) r = preGen.next()
    const h = r.value
    const poc = computePoc(state, sps, h.frameNum, false, firstSliceNal.refIdc, h.picOrderCntLsb)
    const picNum = state.frameNumOffset + h.frameNum
    const isB = h.sliceType % 5 === 1
    const isP = h.sliceType % 5 === 0
    const refList = isP || isB
      ? buildRefList(
          state, sps, h.frameNum, h.numRefIdxL0, h.refListReordering,
          isB ? pocSorted(state.shortRef, poc, false) : undefined,
        )
      : []
    const refList1 = isB
      ? buildRefList(
          state, sps, h.frameNum, h.numRefIdxL1, h.refListReorderingL1,
          pocSorted(state.shortRef, poc, true),
        )
      : []
    preParsed = { poc, picNum, isB, refList, refList1 }
  }

  const slices: AvcSliceMbs[] = []
  const headers: AvcSliceHeader[] = []
  let sliceSeq = 0
  for (const nal of nals) {
    if (nal.type !== 5 && nal.type !== 1) continue
    const gen = parseSlice(bytes, nal, sps, pps, {
      refField, cache, sliceId: sliceSeq++,
      colocatedField: preParsed?.isB ? preParsed.refList1[0]?.motionField : undefined,
      colocatedPoc: preParsed?.isB ? preParsed.refList1[0]?.poc : undefined,
      colocatedList0Poc: preParsed?.isB ? preParsed.refList1[0]?.list0Pocs : undefined,
      colocatedList1Poc: preParsed?.isB ? preParsed.refList1[0]?.list1Pocs : undefined,
      list0Poc: preParsed?.refList.map((f) => f.poc),
      currentPoc: preParsed?.poc,
    })
    let r = gen.next()
    while (!r.done) r = gen.next()
    slices.push({ qpDelta: r.value.qpDelta, mbs: r.value.mbs, deblockIdc: r.value.deblockIdc, filterOffsetA: r.value.deblockAlphaOffset, filterOffsetB: r.value.deblockBetaOffset })
    headers.push(r.value)
  }
  const first = headers[0]
  if (!first) throw new Error(`sample ${sampleIndex + 1} carries no slice`)
  const isIdr = nals.some((n) => n.type === 5)
  const sliceNal = nals.find((n) => n.type === 5 || n.type === 1)!
  const poc = preParsed
    ? preParsed.poc
    : computePoc(state, sps, first.frameNum, isIdr, sliceNal.refIdc, first.picOrderCntLsb)
  const picNum = preParsed ? preParsed.picNum : state.frameNumOffset + first.frameNum
  const isPSliceFrame = first.sliceType % 5 === 0
  const isBSliceFrame = first.sliceType % 5 === 1
  const refList = preParsed ? preParsed.refList : isPSliceFrame
    ? buildRefList(state, sps, first.frameNum, first.numRefIdxL0, first.refListReordering)
    : []
  const refList1 = preParsed?.isB ? preParsed.refList1 : isBSliceFrame && !preParsed
    ? buildRefList(
        state, sps, first.frameNum, first.numRefIdxL1, first.refListReorderingL1,
        pocSorted(state.shortRef, poc, true),
      )
    : []
  const refs: AvcRefs | undefined = isPSliceFrame || isBSliceFrame
    ? {
        list0: refList.map((f) => f.frame),
        list1: isBSliceFrame ? refList1.map((f) => f.frame) : undefined,
        weightTable: first.weightTable,
        list0Poc: refList.map((f) => f.poc),
        list1Poc: isBSliceFrame ? refList1.map((f) => f.poc) : undefined,
        currentPoc: poc,
        weightedBipredIdc: pps.weightedBipredIdc,
      }
    : undefined
  const { frameFiltered } = reconstructIFrame(slices, sps.picWidthInMbs, sps.picHeightInMapUnits, pps, sps, refs)
  const nalRef = nals.find((n) => n.type === 5 || n.type === 1)!.refIdc
  state.decodedUpTo = Math.max(state.decodedUpTo, sampleIndex)
  state.prevFrameNum = first.frameNum
  if (nalRef !== 0) {
    applyMmco(state, picNum, first.mmcoCommands)
    const seqFrame: AvcSeqFrame = { frame: frameFiltered, sampleIndex, frameNum: first.frameNum, picNum, poc, isRef: true, motionField: refField, list0Pocs: refList.map((f) => f.poc), list1Pocs: first.sliceType % 5 === 1 ? refList1.map((f) => f.poc) : [] }
    advanceSequenceState(state, sps, seqFrame, { isIdr, picNum, mmco: first.mmcoCommands })
  }
  return frameFiltered
}

/** Advance the sequence state past one decoded reference picture:
 *  the adaptive marking, the push into the short-term buffer, the
 *  picNum sort, and the sliding-window eviction. Shared by the real
 *  decode and the metadata simulation (which passes a picture-less
 *  seqFrame). */
function advanceSequenceState(
  state: AvcSequenceState,
  sps: AvcSps,
  seqFrame: AvcSeqFrame,
  facts: { isIdr: boolean; picNum: number; mmco: { mmco: number; value: number }[] },
): void {
  if (facts.isIdr) state.shortRef = []
  else applyMmco(state, facts.picNum, facts.mmco)
  state.frames.set(seqFrame.sampleIndex, seqFrame)
  state.shortRef.push(seqFrame)
  state.shortRef.sort((a, b) => b.picNum - a.picNum)
  const maxRefs = sps.maxNumRefFrames
  while (state.shortRef.length > maxRefs) {
    let oldest = 0
    for (let i = 1; i < state.shortRef.length; i++) {
      if (state.shortRef[i]!.picNum < state.shortRef[oldest]!.picNum) oldest = i
    }
    state.shortRef.splice(oldest, 1)
  }
}

/** The metadata simulation for the segment containing `target`:
 *  walks the frames from the segment's sync sample, parsing ONLY the
 *  first slice header of each (0.2 ms a frame), and records per frame
 *  the sequence state + reference buffer as they stood before it and
 *  the frame's active reference lists. The LAZY-OPEN machinery: an
 *  open decodes only the pictures the target actually references
 *  (recursively), not the whole segment. */
/** The AVC decode's structural view of a track: the config record
 *  and the sample table — what the decoders read, from ANY container
 *  (an Mp4Track and an MKV AVC track both satisfy it). */
export interface AvcSampleLike {
  byteStart: number
  size: number
  /** A random-access point (the mp4 sync flag / the Matroska
   *  keyframe bit). */
  sync: boolean
}

export interface AvcTrackLike {
  /** The config record — the AVC functions throw their named error
   *  when a track reaches them without one. */
  avcC?: Mp4AvcC
  samples: AvcSampleLike[]
}

/** The AVC track a decode serves: an explicit track (the sidebar's
 *  track selection) or the container's first AVC video track — the
 *  historical single-track behavior. */
function avcTrackOf(container: Mp4FileModel | MkvFileModel, track?: AvcTrackLike): AvcTrackLike {
  if (track) return track
  const found = (container as Mp4FileModel).videoTrack
  if (!found || !found.avcC) throw new Error('no AVC video track to decode samples of')
  return found
}

function getSim(container: Mp4FileModel | MkvFileModel, bytes: Uint8Array, target: number, track?: AvcTrackLike): Map<number, AvcSimFrame> {
  const t = avcTrackOf(container, track)
  const sps = t.avcC!.parsedSps[0]!
  const pps = t.avcC!.parsedPps[0]!
  let start = target
  while (start > 0 && !t.samples[start]!.sync) start--
  let sim = sims.get(t)
  if (!sim || sim.syncStart !== start) {
    sim = { syncStart: start, frames: new Map(), stateAfter: newSequenceState(), walkedTo: start - 1 }
    sims.set(t, sim)
  }
  if (sim.frames.has(target)) return sim.frames
  const lengthSize = t.avcC!.lengthSizeMinusOne + 1
  // Resume the walk from where it left off (the persisted running
  // state carries the scalars + the metadata DPB — never a fresh
  // state, which would skip the cached prefix and build the lists
  // against an empty buffer).
  const state = sim.stateAfter
  for (let i = sim.walkedTo + 1; i <= target; i++) {
    const sample = t.samples[i]!
    const nals = splitNals(bytes, sample.byteStart, sample.byteStart + sample.size, lengthSize)
    const nal = nals.find((n) => n.type === 1 || n.type === 5)
    if (!nal) throw new Error(`sample ${i + 1} contains no slice NAL`)
    const isIdr = nal.type === 5
    const scalars = {
      frameNumOffset: state.frameNumOffset,
      prevFrameNum: state.prevFrameNum,
      prevPocLsb: state.prevPocLsb,
      pocMsb: state.pocMsb,
      prevPocMsb: state.prevPocMsb,
    }
    const dpbBefore = [...state.shortRef]
    const gen = parseSlice(bytes, nal, sps, pps, {
      refField: new MotionField(sps.picWidthInMbs, sps.picHeightInMapUnits),
      cache: newMotionCache(),
      sliceId: 0,
      stopAfterHeader: true,
    })
    let r = gen.next()
    while (!r.done) r = gen.next()
    const h = r.value
    const poc = computePoc(state, sps, h.frameNum, isIdr, nal.refIdc, h.picOrderCntLsb)
    const picNum = state.frameNumOffset + h.frameNum
    const isB = h.sliceType % 5 === 1
    const isP = h.sliceType % 5 === 0
    const refList = isP || isB
      ? buildRefList(
          state, sps, h.frameNum, h.numRefIdxL0, h.refListReordering,
          isB ? pocSorted(state.shortRef, poc, false) : undefined,
        )
      : []
    const refList1 = isB
      ? buildRefList(
          state, sps, h.frameNum, h.numRefIdxL1, h.refListReorderingL1,
          pocSorted(state.shortRef, poc, true),
        )
      : []
    sim.frames.set(i, {
      sampleIndex: i,
      isIdr,
      stateBefore: scalars,
      dpbBefore,
      poc,
      picNum,
      frameNum: h.frameNum,
      nalRef: nal.refIdc,
      mmco: h.mmcoCommands,
      l0: refList.map((f) => f.sampleIndex),
      l1: refList1.map((f) => f.sampleIndex),
    })
    if (nal.refIdc !== 0) {
      advanceSequenceState(state, sps, {
        frame: undefined as unknown as AvcDecodedFrame,
        sampleIndex: i,
        frameNum: h.frameNum,
        picNum,
        poc,
        isRef: true,
        motionField: undefined,
        list0Pocs: [],
        list1Pocs: [],
      }, { isIdr, picNum, mmco: h.mmcoCommands })
      state.frames.delete(i) // no picture decoded — the sim is metadata only
    }
    state.decodedUpTo = i
    state.prevFrameNum = h.frameNum
    sim.walkedTo = i
  }
  return sim.frames
}

/** Decode one picture of the reference closure on demand (memoized
 *  in the shared picture cache). The state for the decode comes from
 *  the simulation record — never from whatever was decoded before —
 *  so sparse opens see EXACTLY the reference buffer the frame was
 *  encoded against (the stale ahead-buffer bug class dies by
 *  construction). Only the ACTIVE list members decode — the rest of
 *  the buffer rides along as metadata (the list-building arithmetic
 *  reads picNum/POC only; pixels are read from active slots, which
 *  the simulation's list computation guarantees are covered). */
function ensureDecoded(
  container: Mp4FileModel | MkvFileModel,
  bytes: Uint8Array,
  sampleIndex: number,
  sim: Map<number, AvcSimFrame>,
  cache: Map<number, AvcSeqFrame>,
  track?: AvcTrackLike,
): AvcSeqFrame {
  const cached = cache.get(sampleIndex)
  if (cached) return cached
  const rec = sim.get(sampleIndex)
  if (!rec) throw new Error(`sample ${sampleIndex + 1} has no simulation record — open it directly`)
  if (rec.isIdr) {
    // A sync sample references nothing.
    const st = newSequenceState()
    st.frames = cache
    decodeFrameSilently(container, bytes, sampleIndex, st, track)
  } else {
    // Materialize the reference buffer: the ACTIVE members decoded,
    // the rest as the simulation's metadata.
    const st = newSequenceState()
    Object.assign(st, rec.stateBefore)
    st.frames = cache
    const active = new Set([...rec.l0, ...rec.l1])
    st.shortRef = rec.dpbBefore.map((e) => (active.has(e.sampleIndex) ? ensureDecoded(container, bytes, e.sampleIndex, sim, cache, track) : e))
    decodeFrameSilently(container, bytes, sampleIndex, st, track)
  }
  const made = cache.get(sampleIndex)
  if (!made) throw new Error(`sample ${sampleIndex + 1} produced no reference picture (not a reference frame)`)
  // The picture cache cap: evict the OLDEST entry (Map order) when
  // over — safe, a miss re-decodes on demand.
  if (cache.size > PICTURE_CACHE_CAP) {
    const oldest = cache.keys().next().value as number
    cache.delete(oldest)
  }
  return made
}

/** One display picture, decoded SILENTLY (no steps, no scope change)
 * — the playback API. Unlike ensureDecoded, the target may be a
 * NON-REFERENCE B frame (it never enters the picture cache; its
 * picture is returned directly). The state comes from the same
 * metadata simulation an open uses, so a picture decodes against
 * exactly the buffer it was encoded against, wherever it sits in
 * the file. Reference pictures land in the shared cache (a later
 * open or re-decode hits it); the CALLER keeps the returned picture
 * alive by reference. */
export function ensureAvcPicture(
  container: Mp4FileModel | MkvFileModel,
  bytes: Uint8Array,
  sampleIndex: number,
  track?: AvcTrackLike,
): AvcDecodedFrame {
  const t = avcTrackOf(container, track)
  const sample = t.samples[sampleIndex]
  if (!sample) throw new Error(`sample ${sampleIndex + 1} does not exist (${t.samples.length} samples)`)
  const sim = getSim(container, bytes, sampleIndex, t)
  const rec = sim.get(sampleIndex)!
  const shared = sequences.get(t)
  const cache = shared?.frames ?? new Map<number, AvcSeqFrame>()
  if (!shared) sequences.set(t, newSequenceState())
  const live = sequences.get(t)!
  if (live.frames !== cache) live.frames = cache
  const st = newSequenceState()
  st.frames = cache
  if (rec.isIdr) {
    // An IDR needs nothing before it (a clean random-access point —
    // exactly the open path's reset).
  } else {
    Object.assign(st, rec.stateBefore)
    const active = new Set([...rec.l0, ...rec.l1])
    st.shortRef = rec.dpbBefore.map((e) => (active.has(e.sampleIndex) ? ensureDecoded(container, bytes, e.sampleIndex, sim, cache, t) : e))
  }
  return decodeFrameSilently(container, bytes, sampleIndex, st, t)
}

/** The pictures the target's decode depends on, transitively — the
 *  reference closure, as sample indices in decode order (metadata
 *  only: the simulation walk plus cache lookups, no decoding). A
 *  far click in a video whose P frames carry a dozen references
 *  genuinely depends on a large ancestry — this makes the dependency
 *  set VISIBLE instead of freezing the UI over it. */
export function avcReferenceClosure(
  container: Mp4FileModel | MkvFileModel,
  bytes: Uint8Array,
  sampleIndex: number,
  track?: AvcTrackLike,
): number[] {
  const t = avcTrackOf(container, track)
  if (!t.avcC) return []
  const targetIsIdr = (() => {
    const sample = t.samples[sampleIndex]
    if (!sample) return false
    const lengthSize = t.avcC!.lengthSizeMinusOne + 1
    const nals = splitNals(bytes, sample.byteStart, sample.byteStart + sample.size, lengthSize)
    return nals.some((n) => n.type === 5)
  })()
  if (targetIsIdr) return []
  const sim = getSim(container, bytes, sampleIndex, t)
  const shared = sequences.get(t)
  const cache = shared?.frames ?? new Map<number, AvcSeqFrame>()
  const needed = new Set<number>()
  const visit = (idx: number): void => {
    if (idx < 0 || cache.has(idx) || needed.has(idx)) return
    const rec = sim.get(idx)
    if (!rec || rec.isIdr) return
    needed.add(idx)
    for (const d of [...rec.l0, ...rec.l1]) visit(d)
  }
  // The closure is the target's DEPENDENCIES — the target itself is
  // NEVER a member: it is decoded as the sample, not through
  // ensureDecoded, and a NON-REFERENCE target (B frames are
  // typically nal_ref_idc 0) never enters the picture cache —
  // including it made the chunked pre-decode throw "produced no
  // reference picture" on the FIRST click of a far B frame, while
  // the SECOND click worked only because the failed attempt had
  // already cached every dependency (the closure then collapsed to
  // the target alone and fell under the sync threshold).
  const target = sim.get(sampleIndex)!
  for (const d of [...target.l0, ...target.l1]) visit(d)
  return [...needed].sort((a, b) => a - b)
}

/** Decode the target's reference closure in CHUNKS, yielding to the
 *  event loop between frames so the UI stays responsive on the far
 *  clicks whose ancestry is genuinely large (a 720p video's P frames
 *  reference a dozen pictures each — the closure of a mid-GOP frame
 *  can be a hundred pictures; decoding them all in one synchronous
 *  click handler froze the app for its duration). `onProgress` rides
 *  each finished frame. */
export async function decodeAvcReferenceClosure(
  container: Mp4FileModel | MkvFileModel,
  bytes: Uint8Array,
  sampleIndex: number,
  onProgress?: (done: number, total: number) => void,
  track?: AvcTrackLike,
): Promise<void> {
  const t = avcTrackOf(container, track)
  if (!t.avcC) return
  const closure = avcReferenceClosure(container, bytes, sampleIndex, t)
  if (closure.length === 0) return
  const sim = getSim(container, bytes, sampleIndex, t)
  const shared = sequences.get(t)
  const cache = shared?.frames ?? new Map<number, AvcSeqFrame>()
  // Ensure the shared state exists so the cache survives the open.
  if (!shared) sequences.set(t, newSequenceState())
  const live = sequences.get(t)!
  if (live.frames !== cache) live.frames = cache
  let done = 0
  for (const idx of closure) {
    if (!cache.has(idx)) ensureDecoded(container, bytes, idx, sim, cache, t)
    done++
    onProgress?.(done, closure.length)
    // Yield every frame: one 720p decode is ~300 ms — a chunk of
    // more than one keeps the click handler past a frame's budget.
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
  }
}

/** The track's samples, for the sidebar's list. */
export function trackSamples(track: Mp4Track): Mp4Sample[] {
  return track.samples
}
