/**
 * FlacFileModel: the container parsed eagerly (metadata + frame index),
 * with lazy per-segment decoding — the ZIP-entry pattern, because FLAC
 * files are far too large for a single step log.
 */
import { replayOutput } from '../model'
import type { DecodeStep } from '../steps'
import { parseFlacContainer, type FlacContainer } from './decode-flac'
import { decodeFlacSegment as decodeFlacSegmentGen, type FlacFrameModel } from './decode-segment'

export interface FlacSegmentModel {
  /** Segment number (frameStart / segmentSize). */
  index: number
  frameStart: number
  frameCount: number
  steps: DecodeStep[]
  frames: FlacFrameModel[]
  /** Interleaved signed little-endian PCM of this segment. */
  pcm: Uint8Array
  outputStart: number
  outputEnd: number
}

export interface FlacFileModel {
  kind: 'flac'
  fileName: string
  fileSize: number
  /** Container steps (signature + metadata blocks) — always in scope. */
  steps: DecodeStep[]
  container: FlacContainer
  /** Cached decoded segments (bounded — steps are heavy). */
  segments: Map<number, FlacSegmentModel>
  error?: string
}

export const FLAC_SEGMENT_SIZES = [1, 4, 8, 32, 128] as const

/** Decode a whole FLAC file's container (eager, step-free for the scan). */
export function decodeFlac(bytes: Uint8Array, fileName: string): FlacFileModel {
  const steps: DecodeStep[] = []
  let container: FlacContainer | null = null
  let globalError: string | undefined
  try {
    const gen = parseFlacContainer(bytes)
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
      stage: 'flac container',
      message: globalError,
      description: `FLAC decode error: ${globalError}`,
    })
  }

  return {
    kind: 'flac',
    fileName,
    fileSize: bytes.length,
    steps,
    container: container ?? {
      streamInfo: {
        minBlockSize: 0,
        maxBlockSize: 0,
        minFrameSize: 0,
        maxFrameSize: 0,
        sampleRate: 0,
        channels: 0,
        bitDepth: 0,
        totalSamples: 0,
        md5: new Uint8Array(16),
      },
      metadataBlocks: [],
      seekPoints: [],
      vorbisComments: { vendor: '', fields: [] },
      frames: [],
      audioStart: 0,
    },
    segments: new Map(),
    error: globalError,
  }
}

/** Number of frames in the segment containing the given frame index. */
export function segmentFrameCount(model: FlacFileModel, segmentIndex: number, segmentSize: number): number {
  const start = segmentIndex * segmentSize
  return Math.min(segmentSize, Math.max(0, model.container.frames.length - start))
}

/**
 * Decode (or fetch from cache) the segment containing `frameIndex`.
 * Mutates the model's segment cache; the caller sets the active segment.
 */
export function openFlacSegment(
  bytes: Uint8Array,
  model: FlacFileModel,
  frameIndex: number,
  segmentSize: number,
): FlacSegmentModel | null {
  if (model.container.frames.length === 0) return null
  const clamped = Math.max(0, Math.min(frameIndex, model.container.frames.length - 1))
  const segmentIndex = Math.floor(clamped / segmentSize)
  const cached = model.segments.get(segmentIndex)
  if (cached) return cached

  const frameStart = segmentIndex * segmentSize
  const gen = decodeFlacSegmentGen(bytes, model.container, frameStart, segmentSize)
  let next = gen.next()
  const steps: DecodeStep[] = []
  while (!next.done) {
    steps.push(next.value)
    next = gen.next()
  }
  const result = next.value

  // The frame models' step ranges are segment-local; shift them into
  // timeline coordinates (container steps + the segment intro step precede
  // them) so block selection follows the timeline.
  const stepOffset = model.steps.length + 1
  for (const frame of result.frames) {
    frame.stepStart += stepOffset
    frame.stepEnd += stepOffset
  }

  const segmentSteps: DecodeStep[] = [
    {
      type: 'flac:segment',
      category: 'flacContainer',
      bitStart: model.container.frames[frameStart]!.byteOffset * 8,
      bitEnd: model.container.frames[frameStart]!.byteOffset * 8,
      segmentIndex,
      frameStart,
      frameCount: result.frames.length,
      description: `Segment ${segmentIndex + 1}: frames ${frameStart}–${frameStart + result.frames.length - 1} (${result.frames.reduce((n, fr) => n + fr.blockSize, 0).toLocaleString()} samples, ${(result.frames.reduce((n, fr) => n + fr.blockSize, 0) / model.container.streamInfo.sampleRate).toFixed(2)}s)`,
    },
    ...steps,
  ]

  const pcm = replayOutput(bytes, segmentSteps)
  const segment: FlacSegmentModel = {
    index: segmentIndex,
    frameStart,
    frameCount: result.frames.length,
    steps: segmentSteps,
    frames: result.frames,
    pcm,
    outputStart: 0,
    outputEnd: pcm.length,
  }
  model.segments.set(segmentIndex, segment)
  // Bound the cache — step logs are heavy.
  while (model.segments.size > 6) {
    const oldest = model.segments.keys().next().value as number | undefined
    if (oldest === undefined) break
    model.segments.delete(oldest)
  }
  return segment
}

/** Duration of the whole file in seconds (0 when unknown). */
export function flacDuration(model: FlacFileModel): number {
  const info = model.container.streamInfo
  if (!info.sampleRate) return 0
  if (info.totalSamples > 0) return info.totalSamples / info.sampleRate
  // Fall back to summing the frame index.
  return model.container.frames.reduce((n, f) => n + f.blockSize, 0) / info.sampleRate
}
