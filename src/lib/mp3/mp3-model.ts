/**
 * Mp3FileModel: the container parsed eagerly (ID3 + frame index + Xing),
 * with lazy per-segment decoding — the FLAC pattern. MP3 frames chain
 * through the bit reservoir and the per-channel filter state, so a
 * segment decodes from a snapshot of the state after the previous
 * segment; snapshots are cached per segment index (the state is a few
 * kB, the step logs are not) and every silent re-walk re-anchors.
 */
import { replayOutput } from '../model'
import type { DecodeStep } from '../steps'
import type { FrameHeader, FrameIndexEntry, Id3Info } from './decode-mp3-container'
import { parseLameGapless, scanFrames } from './decode-mp3-container'
import {
  decodeMp3Segment,
  initialMp3State,
  snapshotState,
  type Mp3DecodeState,
  type Mp3OverlapTrace,
  type Mp3Spectrum,
} from './decode-mp3-segment'

/** A frame as a timeline block: step range + spectra + output range. */
export interface Mp3FrameModel {
  kind: 'mp3Frame'
  index: number
  memberIndex: number
  byteStart: number
  byteEnd: number
  header: FrameHeader
  granuleCount: number
  /** The frame's main_data_begin (0 when the frame failed earlier). */
  mainDataBegin: number
  /** Spectra indices into the segment model, [granule][channel]. */
  spectra: number[][]
  /** Byte range in the segment's replayed PCM output. */
  outputStart: number
  outputEnd: number
  stepStart: number
  stepEnd: number
  error?: string
}

/** The UI-facing segment: timeline scope + replayed PCM + frame blocks. */
export interface Mp3SegmentModel {
  kind: 'mp3Segment'
  index: number
  frameStart: number
  frameCount: number
  /** Step range in timeline coordinates (container steps + intro). */
  stepStart: number
  stepEnd: number
  steps: DecodeStep[]
  /** Replayed PCM (interleaved little-endian s16le) — from the steps. */
  pcm: Uint8Array
  /** Per-granule-channel spectra (spectra[spectrumIndex]). */
  spectra: Mp3Spectrum[]
  /** Frame blocks in this segment (step ranges in timeline coords). */
  frames: Mp3FrameModel[]
  sampleRateHz: number
  channels: number
}

export interface Mp3GaplessInfo {
  /** LAME tag encoder delay (samples of warm-up at the head). */
  delay: number
  /** LAME tag encoder padding (samples of flush at the tail). */
  padding: number
  /**
   * The audible region: the decoder's synthesis filterbank needs 528
   * samples of history before its output matches the original signal,
   * so every player skips delay + 529 samples at the head and keeps
   * through total − padding + 529 at the tail.
   */
  startSkip: number
  endKeep: number
}

/** A container track's frame byte range (MP4/MKV sample tables). */
export interface Mp3TrackSample {
  byteStart: number
  size: number
}

/** Reconstruct a native MP3 stream from a container track's frames.
 *  The frames are independent at the CONTAINER level, but MP3's bit
 *  reservoir is not: main_data_begin reaches BACK into earlier frames'
 *  main data. Concatenating the frames in decode order preserves that
 *  exact byte stream (there are no inter-frame container bytes in an
 *  MP4/MKV sample), so the existing scanFrames/segment decoder serves
 *  the track unchanged — the same CodecPrivate-style reconstruction
 *  FLAC uses. */
export function mp3StreamFromTrack(
  samples: readonly Mp3TrackSample[],
  bytes: Uint8Array,
  fileName: string,
): { bytes: Uint8Array; model: Mp3FileModel } {
  let total = 0
  for (const s of samples) total += s.size
  const out = new Uint8Array(total)
  let at = 0
  for (const s of samples) {
    out.set(bytes.subarray(s.byteStart, s.byteStart + s.size), at)
    at += s.size
  }
  return { bytes: out, model: decodeMp3(out, fileName) }
}

export interface Mp3FileModel {
  kind: 'mp3'
  fileName: string
  fileSize: number
  /** Container steps (ID3 + frame index summary) — always in scope. */
  steps: DecodeStep[]
  frames: FrameIndexEntry[]
  id3: Id3Info | null
  id3v1: ReturnType<typeof import('./decode-mp3-container')['parseId3v1']>
  /** LAME tag gapless info, when a Xing/Info frame carries one. */
  gapless?: Mp3GaplessInfo
  /** Cached decoded segments (bounded — step logs are heavy). */
  segments: Map<number, Mp3SegmentModel>
  /**
   * The decode state AFTER each segment index (small snapshots, used
   * to chain segment decodes without re-walking the whole file).
   */
  endStates: Map<number, Mp3DecodeState>
  error?: string
}

export const MP3_SEGMENT_SIZES = [1, 4, 8, 32] as const

/** Decode the whole file's container (eager, lazy frame payloads). */
export function decodeMp3(bytes: Uint8Array, fileName: string): Mp3FileModel {
  const steps: DecodeStep[] = []
  let frames: FrameIndexEntry[] = []
  let id3: Id3Info | null = null
  let id3v1: Mp3FileModel['id3v1'] = null
  let globalError: string | undefined
  try {
    const gen = scanFrames(bytes)
    let next = gen.next()
    while (!next.done) {
      steps.push(next.value)
      next = gen.next()
    }
    frames = next.value.frames
    id3 = next.value.id3
    id3v1 = next.value.id3v1
  } catch (error) {
    globalError = error instanceof Error ? error.message : String(error)
    steps.push({
      type: 'decode:error',
      category: 'error',
      bitStart: 0,
      bitEnd: 0,
      stage: 'mp3 container',
      message: globalError,
      description: `MP3 decode error: ${globalError}`,
    })
  }

  // The LAME gapless tag rides in the first Xing/Info frame.
  let gapless: Mp3GaplessInfo | undefined
  const xingFrame = frames.find((f) => f.xing)
  if (xingFrame?.xing) {
    const tag = parseLameGapless(bytes, xingFrame.xing)
    if (tag) {
      // Audio samples in the file: the tag frame is metadata (decoded
      // as silence), every other frame contributes its sample count.
      let audioSamples = 0
      for (const f of frames) {
        if (f === xingFrame) continue
        audioSamples += f.header.frameSamples
      }
      gapless = {
        delay: tag.delay,
        padding: tag.padding,
        startSkip: tag.delay + 529,
        endKeep: Math.max(0, audioSamples - tag.padding + 529),
      }
    }
  }

  if (frames.length === 0 && !globalError) {
    globalError = 'No MPEG audio Layer III frames found — Layer I/II streams are not supported.'
    steps.push({
      type: 'decode:error',
      category: 'error',
      bitStart: 0,
      bitEnd: 0,
      stage: 'mp3 container',
      message: globalError,
      description: `MP3 decode error: ${globalError}`,
    })
  }

  return {
    kind: 'mp3',
    fileName,
    fileSize: bytes.length,
    steps,
    frames,
    id3,
    id3v1,
    gapless,
    segments: new Map(),
    endStates: new Map(),
    error: globalError,
  }
}

/** Number of frames in the segment containing the given frame index. */
export function segmentFrameCount(model: Mp3FileModel, segmentIndex: number, segmentSize: number): number {
  const start = segmentIndex * segmentSize
  return Math.min(segmentSize, Math.max(0, model.frames.length - start))
}

/** Whole-file duration in seconds (0 when unknown). */
export function mp3Duration(model: Mp3FileModel): number {
  if (model.frames.length === 0) return 0
  const rate = model.frames[0]!.header.sampleRateHz
  if (!rate) return 0
  let samples = 0
  for (const f of model.frames) samples += f.header.frameSamples
  return samples / rate
}

function channelsOf(model: Mp3FileModel): number {
  return model.frames[0]?.header.channelMode === 'mono' ? 1 : 2
}

function boundEndStates(model: Mp3FileModel): void {
  while (model.endStates.size > 128) {
    const oldest = model.endStates.keys().next().value as number | undefined
    if (oldest === undefined) break
    model.endStates.delete(oldest)
  }
}

/**
 * The decode state after segment `si` — a fresh snapshot the caller may
 * mutate. Walks forward from the closest cached anchor, decoding
 * silently; every segment the walk crosses is anchored, so later walks
 * start nearby.
 */
function ensureStateAfter(
  bytes: Uint8Array,
  model: Mp3FileModel,
  si: number,
  segmentSize: number,
): Mp3DecodeState {
  if (si < 0) return initialMp3State(channelsOf(model))
  const cached = model.endStates.get(si)
  if (cached) return snapshotState(cached)

  // An anchor at `a` holds the state after segment a — the walk starts
  // at segment a+1. Without any anchor, decode from the file start.
  let best = -1
  for (const key of model.endStates.keys()) {
    if (key < si && key > best) best = key
  }
  const state =
    best >= 0 ? snapshotState(model.endStates.get(best)!) : initialMp3State(channelsOf(model))
  for (let k = best + 1; k <= si; k++) {
    const start = k * segmentSize
    const count = segmentFrameCount(model, k, segmentSize)
    if (count <= 0) break
    // Silent walk: the steps decode and are discarded — only the state
    // (bit reservoir + filter memories) carries forward.
    decodeMp3Segment(bytes, model.frames, start, count, state, 0)
    model.endStates.set(k, snapshotState(state))
    boundEndStates(model)
  }
  return snapshotState(state)
}

/** Decode one frame's IMDCT overlap decomposition on demand (the Audio
 *  tab's inspector). The state is reconstructed exactly as the segment
 *  decoder would: the previous segments' cached anchor, then the frames
 *  before the target inside its own segment. Only the target's traces
 *  are returned; nothing is added to the step log. */
export function decodeMp3FrameOverlaps(
  bytes: Uint8Array,
  model: Mp3FileModel,
  frameIndex: number,
  segmentSize: number,
): Mp3OverlapTrace[] {
  if (model.frames.length === 0) return []
  const size = Math.max(1, segmentSize)
  const clamped = Math.max(0, Math.min(frameIndex, model.frames.length - 1))
  const segmentIndex = Math.floor(clamped / size)
  const state = ensureStateAfter(bytes, model, segmentIndex - 1, size)
  const first = segmentIndex * size
  if (clamped > first) {
    decodeMp3Segment(bytes, model.frames, first, clamped - first, state, 0)
  }
  const traces: Mp3OverlapTrace[] = []
  decodeMp3Segment(bytes, model.frames, clamped, 1, state, 0, {
    frameIndex: clamped,
    traces,
  })
  return traces
}

/**
 * Decode (or fetch from cache) the segment containing `frameIndex`.
 * Mutates the model's segment and anchor caches.
 */
export function openMp3Segment(
  bytes: Uint8Array,
  model: Mp3FileModel,
  frameIndex: number,
  segmentSize: number,
): Mp3SegmentModel | null {
  if (model.frames.length === 0) return null
  const clamped = Math.max(0, Math.min(frameIndex, model.frames.length - 1))
  const segmentIndex = Math.floor(clamped / segmentSize)
  const cached = model.segments.get(segmentIndex)
  if (cached) return cached

  const frameStart = segmentIndex * segmentSize
  const frameCount = segmentFrameCount(model, segmentIndex, segmentSize)
  const state = ensureStateAfter(bytes, model, segmentIndex - 1, segmentSize)
  // Timeline coordinates: the intro step sits at model.steps.length, the
  // driver's steps follow at +1. The segment's stepStart anchors the
  // intro, so segment.steps[i] lands at stepStart + i.
  const introIndex = model.steps.length
  const resultOffset = introIndex + 1
  const result = decodeMp3Segment(bytes, model.frames, frameStart, frameCount, state, resultOffset)

  // Per-frame block models from the step log: steps are in frame order,
  // so one pass assigns each frame its step range, spectra and output
  // span. Indices are segment-local until the shift below.
  const frames: Mp3FrameModel[] = []
  let current: Mp3FrameModel | null = null
  for (let i = 0; i < result.steps.length; i++) {
    const step = result.steps[i]!
    const fi = (step as { frameIndex?: number }).frameIndex
    if (typeof fi !== 'number') continue
    if (!current || current.index !== fi) {
      if (current) current.stepEnd = i
      const entry: FrameIndexEntry = model.frames[fi]!
      const prev = frames[frames.length - 1]
      current = {
        kind: 'mp3Frame',
        index: fi,
        memberIndex: 0,
        byteStart: entry.byteStart,
        byteEnd: entry.byteEnd,
        header: entry.header,
        granuleCount: 0,
        mainDataBegin: 0,
        spectra: [],
        outputStart: prev ? prev.outputEnd : 0,
        outputEnd: prev ? prev.outputEnd : 0,
        stepStart: i,
        stepEnd: i,
      }
      frames.push(current)
    }
    switch (step.type) {
      case 'mp3:reservoir':
        current.mainDataBegin = step.mainDataBegin
        break
      case 'mp3:granule': {
        while (current.spectra.length <= step.granule) current.spectra.push([])
        current.spectra[step.granule]![step.channel] = step.spectrumIndex
        current.granuleCount = Math.max(current.granuleCount, step.granule + 1)
        break
      }
      case 'mp3:synthesis':
        current.outputEnd = Math.max(current.outputEnd, step.outputStart + step.pcm.byteLength)
        break
      case 'decode:error':
        current.error = step.message
        break
    }
  }
  if (current) current.stepEnd = result.steps.length
  // Shift into timeline coordinates (container steps + the intro step).
  for (const frame of frames) {
    frame.stepStart += resultOffset
    frame.stepEnd += resultOffset
  }

  const segmentSteps: DecodeStep[] = [
    {
      type: 'mp3:segment',
      category: 'mp3Container',
      bitStart: model.frames[frameStart]!.byteStart * 8,
      bitEnd: model.frames[frameStart]!.byteStart * 8,
      segmentIndex,
      frameStart,
      frameCount: result.model.frameCount,
      description: `Segment ${segmentIndex + 1}: frames ${frameStart}–${frameStart + result.model.frameCount - 1} (${(model.frames[frameStart]!.header.frameSamples * result.model.frameCount).toLocaleString()} samples, ${((model.frames[frameStart]!.header.frameSamples * result.model.frameCount) / (result.model.sampleRateHz || 44100)).toFixed(2)}s)`,
    },
    ...result.steps,
  ]

  // The step log is the single source of truth: the PCM the UI shows is
  // replayed from the synthesis steps.
  const segment: Mp3SegmentModel = {
    kind: 'mp3Segment',
    index: segmentIndex,
    frameStart,
    frameCount: result.model.frameCount,
    stepStart: introIndex,
    stepEnd: introIndex + result.steps.length + 1,
    steps: segmentSteps,
    pcm: replayOutput(bytes, segmentSteps),
    spectra: result.model.spectra,
    frames,
    sampleRateHz: result.model.sampleRateHz,
    channels: result.model.channels,
  }
  model.segments.set(segmentIndex, segment)
  model.endStates.set(segmentIndex, snapshotState(state))
  boundEndStates(model)
  while (model.segments.size > 6) {
    const oldest = model.segments.keys().next().value as number | undefined
    if (oldest === undefined) break
    model.segments.delete(oldest)
  }
  return segment
}
