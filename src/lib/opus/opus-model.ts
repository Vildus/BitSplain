/**
 * OpusFileModel: the eager container pass (Ogg pages, OpusHead/Tags,
 * packet index). Audio packets decode lazily, packet by packet (the CELT
 * machinery), like FLAC's segments.
 */
import type { DecodeStep } from '../steps'
import { opusMappingSupportError, type OpusHeadInfo, parseOpusContainer, type OpusContainer } from './decode-opus'
import { opusConfig, parseOpusPacket, type OpusPacketToc } from './decode-packet'
import type { CeltFrameResult, CeltOverlapTrace } from './celt/frame'

export interface OpusFileModel {
  kind: 'opus'
  fileName: string
  fileSize: number
  /** Container steps — the timeline's top-level scope. */
  steps: DecodeStep[]
  container: OpusContainer
  error?: string
}

/** One lazily decoded audio packet: the TOC + frame packing + (when the
 *  audio decode reached it) the full threaded CELT frame decode. */
export interface OpusPacketModel {
  /** Audio packet index (0 = first audio packet). */
  index: number
  steps: DecodeStep[]
  toc: OpusPacketToc | null
  /** The threaded CELT frame results, when decoded (PCM, energies, norms). */
  frames: CeltFrameResult[]
  /** The target packet's MDCT overlap decomposition, when decoded. */
  overlaps?: CeltOverlapTrace[]
  error?: string
}

/** Bounded cache of decoded packets (steps are heavy on big files). */
const PACKET_CACHE_LIMIT = 8

/** Parse the OpusHead's fields from `at` (the magic's start) — the
 *  shared shape for the Ogg stream's first packet AND the Matroska
 *  CodecPrivate (which IS an OpusHead; the container revolution's
 *  adapter feeds it to the same packet decoder). The fields are
 *  LITTLE-endian (RFC 7845 §5.1). */
export function parseOpusHeadInfo(bytes: Uint8Array, at: number, size: number): OpusHeadInfo {
  const headInfo: OpusHeadInfo = {
    version: 1,
    channels: 0,
    preSkip: 0,
    inputSampleRate: 48000,
    outputGain: 0,
    mappingFamily: 0,
  }
  if (size < 19) return headInfo
  headInfo.version = bytes[at + 8]!
  headInfo.channels = bytes[at + 9]!
  headInfo.preSkip = bytes[at + 10]! | (bytes[at + 11]! << 8)
  headInfo.inputSampleRate =
    (bytes[at + 12]! | (bytes[at + 13]! << 8) | (bytes[at + 14]! << 16) | (bytes[at + 15]! << 24)) >>> 0
  headInfo.outputGain = (bytes[at + 16]! | (bytes[at + 17]! << 8)) << 16 >> 16
  headInfo.mappingFamily = bytes[at + 18]!
  if (headInfo.mappingFamily === 1 || headInfo.mappingFamily === 2) {
    if (size >= 21) {
      headInfo.streamCount = bytes[at + 19]!
      headInfo.coupledCount = bytes[at + 20]!
      if (size - 21 >= headInfo.channels) {
        headInfo.channelMapping = [...bytes.subarray(at + 21, at + 21 + headInfo.channels)]
      }
    }
  }
  return headInfo
}

/** One container track's packet byte range (MP4/MKV sample tables). */
export interface OpusTrackSample {
  byteStart: number
  size: number
}

/** The packet's sample count from its TOC alone (no decode): the
 *  frame count × the frame duration at 48 kHz. Used for the
 *  track-scope duration estimate. */
export function opusPacketSampleCount(
  bytes: Uint8Array,
  start: number,
  end: number,
): number | null {
  if (end - start < 1) return null
  const toc = bytes[start]!
  const config = toc >> 3
  const { frameDurationMs } = opusConfig(config)
  const code = toc & 3
  let frameCount = 1
  if (code !== 0) {
    if (end - start < 2) return null
    frameCount = bytes[start + 1]! & 0x3f
  }
  if (frameCount === 0) return null
  const per = (frameDurationMs * 48) | 0
  if (per * frameCount > 5760) return null
  return per * frameCount
}

/** Build an OpusFileModel over a container track's packets at their
 *  file byte ranges. The Ogg page layer is bypassed; the packet
 *  decoder reads the file bytes directly (the MKV/MP4 adapter
 *  shared by both containers). */
export function opusModelFromTrack(
  fileName: string,
  fileSize: number,
  head: OpusHeadInfo,
  samples: readonly OpusTrackSample[],
  vendor: string,
  bytes: Uint8Array,
): OpusFileModel {
  let totalSamples = 0
  for (const pkt of samples) {
    const n = opusPacketSampleCount(bytes, pkt.byteStart, pkt.byteStart + pkt.size)
    if (n !== null) totalSamples += n
  }
  totalSamples = Math.max(0, totalSamples - head.preSkip)
  return {
    kind: 'opus',
    fileName,
    fileSize,
    steps: [],
    container: {
      pages: [],
      head,
      vendor,
      comments: [],
      packets: [],
      audioPackets: samples.map((s, i) => ({
        index: i,
        start: s.byteStart,
        end: s.byteStart + s.size,
        size: s.size,
        pageSpan: [0, 0] as [number, number],
        complete: true,
      })),
      totalSamples,
      headPacketSize: 0,
      tagsPacketSize: 0,
    },
  }
}

/** Decode the container (cheap — no audio decoding). */
export function decodeOpus(bytes: Uint8Array, fileName: string): OpusFileModel {
  const steps: DecodeStep[] = []
  let container: OpusContainer | null = null
  let globalError: string | undefined

  try {
    const gen = parseOpusContainer(bytes)
    let next = gen.next()
    while (!next.done) {
      steps.push(next.value)
      next = gen.next()
    }
    container = next.value.container
  } catch (error) {
    globalError = error instanceof Error ? error.message : String(error)
    steps.push({
      type: 'decode:error',
      category: 'error',
      bitStart: 0,
      bitEnd: 0,
      stage: 'opus container',
      message: globalError,
      description: `Opus container error: ${globalError}`,
    })
  }
  if (container) {
    const mappingError = opusMappingSupportError(container.head)
    if (mappingError) {
      globalError = mappingError
      steps.push({
        type: 'decode:error',
        category: 'error',
        bitStart: 0,
        bitEnd: 0,
        stage: 'opus mapping',
        message: mappingError,
        description: `Opus decode error: ${mappingError}`,
      })
    }
  }

  const errorStep = steps.find((s) => s.type === 'decode:error')
  return {
    kind: 'opus',
    fileName,
    fileSize: bytes.length,
    steps,
    container: container ?? {
      pages: [],
      head: { version: 0, channels: 0, preSkip: 0, inputSampleRate: 0, outputGain: 0, mappingFamily: 0 },
      vendor: '',
      comments: [],
      packets: [],
      audioPackets: [],
      totalSamples: 0,
      headPacketSize: 0,
      tagsPacketSize: 0,
    },
    error: globalError ?? (errorStep && errorStep.type === 'decode:error' ? errorStep.message : undefined),
  }
}

/**
 * Decode one audio packet on demand (idempotent — cached, bounded).
 * Even failed parses keep their steps for inspection.
 */
/** The cached packet model for this index, if one exists. */
export function cachedOpusPacket(model: OpusFileModel, packetIndex: number): OpusPacketModel | null {
  const cached = packetCache.get(model)
  return cached?.get(packetIndex) ?? null
}

export function openOpusPacket(
  bytes: Uint8Array,
  model: OpusFileModel,
  packetIndex: number,
  decoded?: { steps: DecodeStep[]; frames: CeltFrameResult[]; overlaps?: CeltOverlapTrace[] },
): OpusPacketModel | null {
  const packets = model.container.audioPackets
  if (packets.length === 0) return null
  const index = Math.max(0, Math.min(packetIndex, packets.length - 1))
  const cached = packetCache.get(model)
  if (cached) {
    const hit = cached.get(index)
    if (hit) return hit
  }

  const steps: DecodeStep[] = []
  let result: { toc: OpusPacketToc | null } = { toc: null }
  let error: string | undefined
  try {
    const gen = parseOpusPacket(bytes, packets[index]!)
    let next = gen.next()
    while (!next.done) {
      steps.push(next.value)
      next = gen.next()
    }
    result = next.value
    if (decoded) {
      // The pre-decoded, correctly-threaded frames: their steps (opening
      // + bands + synthesis) join the packet's scope after the packing.
      steps.push(...decoded.steps)
    }
    const errorStep = steps.find((s) => s.type === 'decode:error')
    if (errorStep && errorStep.type === 'decode:error') error = errorStep.message
  } catch (caught) {
    error = caught instanceof Error ? caught.message : String(caught)
    steps.push({
      type: 'decode:error',
      category: 'error',
      bitStart: packets[index]!.start * 8,
      bitEnd: packets[index]!.end * 8,
      stage: 'opus packet',
      message: error,
      description: `Opus packet error: ${error}`,
    })
  }

  const entry: OpusPacketModel = {
    index,
    steps,
    toc: result.toc,
    frames: decoded?.frames ?? [],
    overlaps: decoded?.overlaps,
    error,
  }
  let map = packetCache.get(model)
  if (!map) {
    map = new Map()
    packetCache.set(model, map)
  }
  if (map.size >= PACKET_CACHE_LIMIT && !map.has(index)) {
    // Drop the oldest entry (Map preserves insertion order).
    map.delete(map.keys().next().value as number)
  }
  map.set(index, entry)
  return entry
}

/** One cache per model — a WeakMap keeps it garbage-collected with the model. */
const packetCache = new WeakMap<OpusFileModel, Map<number, OpusPacketModel>>()
