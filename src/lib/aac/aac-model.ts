/**
 * AAC file/segment model: configuration + access-unit index, lazy
 * per-segment decode with the filterbank/PNS state threaded through
 * cached snapshots (the MP3/FLAC pattern).
 */
import type { DecodeStep } from '../steps'
import type { AacConfig } from './config'
import { AAC_SAMPLE_RATES } from './tables'
import { decodeRawDataBlock, initialAacDecodeState, type AacChannelState, type AacDecodeState } from './syntax'
import { decodeAacFramePcm } from './frame'
import { aacOverlapRegion, type AacOverlapRegion, type AacOverlapTrace } from './filterbank'
import { id3v2PrefixLength, probeAdif, probeLatm, scanAdts } from './adts'

export interface AacAccessUnit {
  index: number
  byteStart: number
  byteEnd: number
  config: AacConfig
}

export interface AacFrameModel {
  kind: 'aacFrame'
  index: number
  memberIndex: number
  byteStart: number
  byteEnd: number
  config: AacConfig
  stepStart: number
  stepEnd: number
  outputStart: number
  outputEnd: number
  windowSequences: number[]
  /** Per coded channel, where the previous frame's tail enters this
   *  frame's output (the Audio tab's overlap overlay). */
  overlapRegions?: AacOverlapRegion[]
}

export interface AacSegmentModel {
  kind: 'aacSegment'
  index: number
  frameStart: number
  frameCount: number
  stepStart: number
  stepEnd: number
  steps: DecodeStep[]
  /** Interleaved little-endian s16le PCM for the segment's trimmed range. */
  pcm: Uint8Array
  frames: AacFrameModel[]
  sampleRateHz: number
  channels: number
  /** Per-channel sample count in this segment. */
  sampleCount: number
}

export interface AacFileModel {
  kind: 'aac'
  fileName: string
  fileSize: number
  /** Configuration/transport steps that precede the segment scope. */
  steps: DecodeStep[]
  config: AacConfig
  accessUnits: AacAccessUnit[]
  /** Presentation trim in samples (MP4 edit lists; 0/end for ADTS). */
  trimStart: number
  trimEnd: number
  totalSamples: number
  sampleRateHz: number
  segments: Map<number, AacSegmentModel>
  endStates: Map<number, AacDecodeState>
  error?: string
  /** Non-fatal transport notes (resync, dropped truncated tail). */
  warning?: string
}

export const AAC_SEGMENT_SIZES = [1, 4, 8, 32, 128] as const

export function aacConfigStep(config: AacConfig, bitFields?: import('../steps').StepBitField[]): DecodeStep {
  const bitStart = config.byteStart * 8
  const bitEnd = Math.max(bitStart, config.byteEnd * 8)
  const name =
    config.audioObjectType === 2
      ? 'AAC-LC'
      : config.audioObjectType === 1
        ? 'AAC Main'
        : config.audioObjectType === 3
          ? 'AAC SSR'
          : config.audioObjectType === 4
            ? 'AAC LTP'
            : `AAC object type ${config.audioObjectType}`
  return {
    type: 'aac:config',
    category: 'aacContainer',
    bitStart,
    bitEnd,
    audioObjectType: config.audioObjectType,
    sampleRateHz: config.sampleRateHz,
    sampleRateIndex: config.sampleRateIndex,
    channelConfiguration: config.channelConfiguration,
    channels: config.channels,
    frameLength: config.frameLength,
    frameLengthFlag: config.frameLengthFlag,
    sbr: config.sbr,
    ps: config.ps,
    dependsOnCoreCoder: config.dependsOnCoreCoder,
    source: config.source,
    ...(bitFields && bitFields.length > 0 ? { bitFields, localFieldColors: true } : {}),
    description: `${config.source === 'adts' ? 'ADTS configuration' : 'AudioSpecificConfig'}: ${name}, ${config.sampleRateHz.toLocaleString()} Hz, channel configuration ${config.channelConfiguration} (${config.channels} channel${config.channels === 1 ? '' : 's'}), ${config.frameLength}-sample frames${config.sbr ? ', SBR present' : ''}${config.ps ? ', Parametric Stereo present' : ''}`,
  }
}

export function aacModelFromUnits(
  fileName: string,
  fileSize: number,
  config: AacConfig,
  accessUnits: AacAccessUnit[],
  options: { trimStart?: number; trimEnd?: number; steps?: DecodeStep[]; error?: string; warning?: string } = {},
): AacFileModel {
  const trimStart = Math.max(0, options.trimStart ?? 0)
  const naturalEnd = accessUnits.length * config.frameLength
  const trimEnd = Math.max(trimStart, Math.min(naturalEnd, options.trimEnd ?? naturalEnd))
  return {
    kind: 'aac',
    fileName,
    fileSize,
    steps: options.steps ?? [aacConfigStep(config)],
    config,
    accessUnits,
    trimStart,
    trimEnd,
    totalSamples: trimEnd - trimStart,
    sampleRateHz: config.sampleRateHz,
    segments: new Map(),
    endStates: new Map(),
    error: options.error,
    warning: options.warning,
  }
}

export function aacDuration(model: AacFileModel): number {
  return model.sampleRateHz > 0 ? model.totalSamples / model.sampleRateHz : 0
}

function cloneChannel(ch: AacChannelState): AacChannelState {
  return {
    ...ch,
    ics: ch.ics
      ? { ...ch.ics, groupLengths: [...ch.ics.groupLengths] }
      : null,
    bandType: new Int16Array(ch.bandType),
    sfo: new Int16Array(ch.sfo),
    coeffs: new Float64Array(ch.coeffs),
    quantized: new Int32Array(ch.quantized),
    tnsFilters: ch.tnsFilters.map((filters) =>
      filters.map((f) => ({ ...f, coefficients: [...f.coefficients] })),
    ),
    window: {
      saved: new Float64Array(ch.window.saved),
      prevWindowSequence: ch.window.prevWindowSequence,
      prevWindowShape: ch.window.prevWindowShape,
    },
  }
}

export function cloneAacState(state: AacDecodeState): AacDecodeState {
  return {
    channels: new Map([...state.channels].map(([key, ch]) => [key, cloneChannel(ch)])),
    randomState: state.randomState,
    frameLength: state.frameLength,
    sampleRateIndex: state.sampleRateIndex,
  }
}

function boundMap<T>(map: Map<number, T>, cap: number): void {
  while (map.size > cap) {
    const oldest = map.keys().next().value as number | undefined
    if (oldest === undefined) break
    map.delete(oldest)
  }
}

function advanceSegmentSilently(
  bytes: Uint8Array,
  model: AacFileModel,
  state: AacDecodeState,
  segmentIndex: number,
  segmentSize: number,
): void {
  const frameStart = segmentIndex * segmentSize
  const frameCount = Math.min(segmentSize, model.accessUnits.length - frameStart)
  const scratch: DecodeStep[] = []
  for (let i = 0; i < frameCount; i++) {
    const unit = model.accessUnits[frameStart + i]!
    decodeRawDataBlock(bytes, unit.byteStart, unit.byteEnd, unit.config, state, unit.index, scratch)
    scratch.length = 0
  }
}

function ensureStateAfter(
  bytes: Uint8Array,
  model: AacFileModel,
  segmentIndex: number,
  segmentSize: number,
): AacDecodeState {
  if (segmentIndex < 0) return initialAacDecodeState()
  const cached = model.endStates.get(segmentIndex)
  if (cached) return cloneAacState(cached)

  let best = -1
  for (const key of model.endStates.keys()) {
    if (key < segmentIndex && key > best) best = key
  }
  const state = best >= 0 ? cloneAacState(model.endStates.get(best)!) : initialAacDecodeState()
  for (let si = best + 1; si <= segmentIndex; si++) {
    advanceSegmentSilently(bytes, model, state, si, segmentSize)
    model.endStates.set(si, cloneAacState(state))
  }
  boundMap(model.endStates, 128)
  return state
}

/** Decode a segment by index (frameStart = segmentIndex * segmentSize). */
export function decodeAacSegment(
  bytes: Uint8Array,
  model: AacFileModel,
  segmentIndex: number,
  segmentSize: number,
  stepsPrefix = 0,
): AacSegmentModel {
  const frameStart = segmentIndex * segmentSize
  const frameCount = Math.max(0, Math.min(segmentSize, model.accessUnits.length - frameStart))
  const state = ensureStateAfter(bytes, model, segmentIndex - 1, segmentSize)
  const steps: DecodeStep[] = []
  const frames: AacFrameModel[] = []
  const channels = model.config.channels
  const frameLength = model.config.frameLength
  const segmentFirstSample = frameStart * frameLength
  const segmentEndSample = (frameStart + frameCount) * frameLength
  const outStart = Math.max(model.trimStart, segmentFirstSample)
  const outEnd = Math.min(model.trimEnd, segmentEndSample)
  const sampleCount = Math.max(0, outEnd - outStart)
  const pcm = new Uint8Array(sampleCount * channels * 2)

  const segmentStep: DecodeStep = {
    type: 'aac:segment',
    category: 'aacContainer',
    bitStart: (model.accessUnits[frameStart]?.byteStart ?? 0) * 8,
    bitEnd: (model.accessUnits[frameStart + Math.max(0, frameCount - 1)]?.byteEnd ?? 0) * 8,
    segmentIndex,
    frameStart,
    frameCount,
    description: `AAC segment ${segmentIndex}: frames ${frameStart}–${frameStart + Math.max(0, frameCount - 1)} (${frameCount} frame${frameCount === 1 ? '' : 's'}, ${sampleCount.toLocaleString()} samples per channel after the presentation trim)`,
  }
  steps.push(segmentStep)

  let pcmByteOffset = 0
  for (let i = 0; i < frameCount; i++) {
    const unit = model.accessUnits[frameStart + i]!
    const frameStepStart = steps.length
    let decoded
    try {
      decoded = decodeAacFramePcm(bytes, unit.byteStart, unit.byteEnd, unit.config, state, unit.index, steps)
    } catch (error) {
      throw new Error(`AAC frame ${unit.index}: ${error instanceof Error ? error.message : String(error)}`)
    }
    const globalStart = (frameStart + i) * frameLength
    const from = Math.max(globalStart, model.trimStart)
    const to = Math.min(globalStart + frameLength, model.trimEnd)
    const count = Math.max(0, to - from)
    let framePcm = new Int16Array(0)
    if (count > 0) {
      const localStart = from - globalStart
      const full = decoded.pcm
      framePcm = full.slice(localStart * channels, (localStart + count) * channels)
      pcm.set(new Uint8Array(framePcm.buffer, framePcm.byteOffset, framePcm.byteLength), pcmByteOffset)
      steps.push({
        type: 'aac:synthesis',
        category: 'aac',
        bitStart: unit.byteStart * 8,
        bitEnd: unit.byteEnd * 8,
        frameIndex: unit.index,
        samplesPerChannel: count,
        channels,
        pcm: framePcm,
        outputStart: pcmByteOffset,
        windowSequences: decoded.windowSequences,
        spectra: decoded.spectra,
        description: `Frame ${unit.index}: ${count.toLocaleString()} samples/channel reconstructed by the IMDCT + window/overlap-add (${decoded.windowSequences.map((s) => ['only-long', 'long-start', 'eight-short', 'long-stop'][s]).join(', ')})`,
      })
      pcmByteOffset += framePcm.byteLength
    }
    frames.push({
      kind: 'aacFrame',
      index: unit.index,
      memberIndex: 0,
      byteStart: unit.byteStart,
      byteEnd: unit.byteEnd,
      config: unit.config,
      stepStart: stepsPrefix + frameStepStart,
      stepEnd: stepsPrefix + steps.length,
      outputStart: pcmByteOffset - framePcm.byteLength,
      outputEnd: pcmByteOffset,
      windowSequences: decoded.windowSequences,
      overlapRegions: decoded.windowSequences.map((sequence, channel) =>
        aacOverlapRegion(
          (decoded.previousWindowSequences[channel] ?? 0) as 0 | 1 | 2 | 3,
          sequence as 0 | 1 | 2 | 3,
          frameLength,
        ),
      ),
    })
  }

  model.endStates.set(segmentIndex, cloneAacState(state))
  boundMap(model.endStates, 128)
  return {
    kind: 'aacSegment',
    index: segmentIndex,
    frameStart,
    frameCount,
    stepStart: stepsPrefix,
    stepEnd: stepsPrefix + steps.length,
    steps,
    pcm,
    frames,
    sampleRateHz: model.sampleRateHz,
    channels,
    sampleCount,
  }
}

/** Open (or reuse) the segment containing `frameIndex`. */
/** Decode one frame's overlap-add decomposition on demand (the Audio
 *  tab's inspector). The frame's state is reconstructed exactly as the
 *  segment decoder would: the previous segments' cached end state, then
 *  the frames before it inside its own segment. Nothing is stored on the
 *  step log — only the requested frame's traces are returned. */
export function decodeAacFrameOverlaps(
  bytes: Uint8Array,
  model: AacFileModel,
  frameIndex: number,
  segmentSize: number,
): AacOverlapTrace[] {
  if (model.accessUnits.length === 0) return []
  const clamped = Math.max(0, Math.min(frameIndex, model.accessUnits.length - 1))
  const segmentIndex = Math.floor(clamped / Math.max(1, segmentSize))
  const state = ensureStateAfter(bytes, model, segmentIndex - 1, Math.max(1, segmentSize))
  const scratch: DecodeStep[] = []
  const first = segmentIndex * Math.max(1, segmentSize)
  for (let i = first; i < clamped; i++) {
    const unit = model.accessUnits[i]!
    decodeAacFramePcm(bytes, unit.byteStart, unit.byteEnd, unit.config, state, unit.index, scratch)
  }
  const unit = model.accessUnits[clamped]!
  const overlaps: AacOverlapTrace[] = []
  decodeAacFramePcm(
    bytes, unit.byteStart, unit.byteEnd, unit.config, state, unit.index, scratch, overlaps,
  )
  return overlaps
}

export function openAacSegment(
  bytes: Uint8Array,
  model: AacFileModel,
  frameIndex: number,
  segmentSize: number,
): AacSegmentModel | null {
  if (model.accessUnits.length === 0 || model.error) return null
  const clamped = Math.max(0, Math.min(frameIndex, model.accessUnits.length - 1))
  const segmentIndex = Math.floor(clamped / segmentSize)
  const cached = model.segments.get(segmentIndex)
  if (cached) return cached
  try {
    const segment = decodeAacSegment(bytes, model, segmentIndex, segmentSize, model.steps.length)
    model.segments.set(segmentIndex, segment)
    boundMap(model.segments, 8)
    return segment
  } catch (error) {
    model.error = error instanceof Error ? error.message : String(error)
    return null
  }
}

export function aacSampleRateName(index: number): string {
  return AAC_SAMPLE_RATES[index] ? `${AAC_SAMPLE_RATES[index]!.toLocaleString()} Hz` : `index ${index}`
}
/** Decode a raw ADTS .aac file's framing (audio payloads stay lazy). */
export function decodeAac(bytes: Uint8Array, fileName: string): AacFileModel {
  const transportAt = id3v2PrefixLength(bytes)
  const transportError = probeAdif(bytes, transportAt)
    ? 'ADIF (Audio Data Interchange Format) is not decoded — this build reads AAC-LC in ADTS and MP4/MKV access units'
    : probeLatm(bytes, transportAt)
      ? 'LATM/LOAS is not decoded — this build reads AAC-LC in ADTS and MP4/MKV access units'
      : null
  if (transportError) {
    const fallback: AacConfig = {
      audioObjectType: 2,
      sampleRateHz: 0,
      sampleRateIndex: 0,
      channelConfiguration: 0,
      channels: 0,
      frameLength: 1024,
      frameLengthFlag: 0,
      sbr: false,
      ps: false,
      dependsOnCoreCoder: false,
      extensionSampleRateHz: 0,
      extensionAudioObjectType: 0,
      configBits: 0,
      source: 'asc',
      byteStart: transportAt,
      byteEnd: transportAt,
    }
    return aacModelFromUnits(fileName, bytes.length, fallback, [], {
      steps: [],
      error: transportError,
    })
  }
  const scan = scanAdts(bytes)
  const fallback = scan.config ?? {
    audioObjectType: 2,
    sampleRateHz: 0,
    sampleRateIndex: 0,
    channelConfiguration: 0,
    channels: 0,
    frameLength: 1024 as const,
    frameLengthFlag: 0 as const,
    sbr: false,
    ps: false,
    dependsOnCoreCoder: false,
    extensionSampleRateHz: 0,
    extensionAudioObjectType: 0,
    configBits: 0,
    source: 'adts' as const,
    byteStart: 0,
    byteEnd: 0,
  }
  const accessUnits: AacAccessUnit[] = []
  let index = 0
  let configChanged = false
  for (const frame of scan.frames) {
    for (const block of frame.blocks) {
      if (
        frame.header.parsedConfig.config.sampleRateHz !== fallback.sampleRateHz ||
        frame.header.parsedConfig.config.sampleRateIndex !== fallback.sampleRateIndex ||
        frame.header.parsedConfig.config.channelConfiguration !== fallback.channelConfiguration ||
        frame.header.parsedConfig.config.channels !== fallback.channels ||
        frame.header.parsedConfig.config.frameLength !== fallback.frameLength ||
        frame.header.parsedConfig.config.audioObjectType !== fallback.audioObjectType
      ) {
        configChanged = true
      }
      accessUnits.push({
        index: index++,
        byteStart: block.byteStart,
        byteEnd: block.byteEnd,
        config: frame.header.parsedConfig.config,
      })
    }
  }
  const error =
    scan.error ??
    (configChanged
      ? 'ADTS configuration changes mid-stream are not decoded (sample rate/channel count must stay constant)'
      : undefined)
  if (scan.frames.length === 0) {
    return aacModelFromUnits(fileName, bytes.length, fallback, [], {
      steps: [],
      error,
      warning: scan.warning,
    })
  }
  const headerFields = scan.steps.find((s) => s.type === 'aac:adts-header')?.bitFields
  return aacModelFromUnits(fileName, bytes.length, fallback, accessUnits, {
    steps: [aacConfigStep(fallback, headerFields), ...scan.steps],
    error,
    warning: scan.warning,
  })
}

