/** Lazy Vorbis packet/segment decode with exact O(1) seeks.
 *
 *  Vorbis packets have no bit reservoir or cross-packet entropy state;
 *  only the overlap-add needs the preceding packet's windowed right
 *  tail. A segment starting at packet N decodes packet N-1 silently
 *  and is then exact — no prefix walk, no approximation badge. */
import type { DecodeStep } from '../steps'
import type { VorbisFileModel } from './vorbis-model'
import { VorbisBitReader } from './bit-reader'
import { decodeVorbisPacket, type VorbisDecodedPacket } from './packet'
import type { VorbisFloorResult } from './floor'

export interface VorbisPcmPacket {
  kind: 'vorbisPacket'
  memberIndex: 0
  /** Transport packet index (0..2 are headers in native Ogg). */
  index: number
  /** 0-based audio-packet position. */
  audioIndex: number
  mode: number
  blockSize: number
  longBlock: boolean
  previousWindowFlag?: boolean
  nextWindowFlag?: boolean
  mapping: number
  sampleOffset: number
  samplesPerChannel: number
  pcm: Int16Array
  spectra: Float64Array[]
  floors: VorbisFloorResult[]
  residues: Float64Array[]
  steps: DecodeStep[]
  /** Segment-local step range (the store adds scope.steps.length for MKV). */
  stepStart: number
  stepEnd: number
}

export interface VorbisSegment {
  kind: 'vorbisSegment'
  index: number
  packetStart: number
  packetCount: number
  sampleOffset: number
  sampleRateHz: number
  channels: number
  pcm: Int16Array
  packets: VorbisPcmPacket[]
  steps: DecodeStep[]
  packetStepIndex: number[]
}

interface VorbisTiming {
  blockSizes: number[]
  /** True for audio packets (reserved packet types are ignored). */
  isAudio: boolean[]
  /** Raw sample offset of each packet's output (sum of prior hops). */
  offsets: number[]
  /** Raw sample count before container trimming. */
  rawSamples: number
  /** PCM offset of the first sample, from the first audio page's
   *  granule (libvorbis's _initial_pcmoffset). */
  initialSampleOffset: number
}

const timingCache = new WeakMap<VorbisFileModel, VorbisTiming>()

/** Build the mode/blocksize timing table once (container load is the
 *  natural place); after that a segment seek reads only its own packets
 *  plus the one-packet overlap anchor. */
export function warmVorbisTiming(model: VorbisFileModel): void {
  timingOf(model)
}

/** Cheap mode/blocksize scan — no floor/residue decode. */
function timingOf(model: VorbisFileModel): VorbisTiming {
  const cached = timingCache.get(model)
  if (cached) return cached
  const blockSizes: number[] = []
  const isAudio: boolean[] = []
  const offsets: number[] = []
  for (let i = 0; i < model.audioPackets.length; i++) {
    const packet = model.audioPackets[i]!
    let blockSize = model.identification.blocksize0
    let audio = false
    try {
      const reader = new VorbisBitReader(packet.source.data, packet.source.bitAt)
      const packetType = reader.readBit()
      if (packetType === 0) {
        audio = true
        const mode = reader.readBits(model.setup.modeBits)
        const modeConfig = model.setup.modes[mode]
        if (modeConfig) {
          blockSize = modeConfig.blockFlag
            ? model.identification.blocksize1
            : model.identification.blocksize0
        }
      }
    } catch {
      // A malformed packet still gets a slot; decode will report it.
    }
    isAudio.push(audio)
    blockSizes.push(audio ? blockSize : 0)
  }
  // Packet 0 primes the overlap and returns nothing (libvorbis's
  // explicit pcm_returned = -1 path). Packet i>0 returns the
  // centre-to-centre hop from the previous AUDIO packet; reserved
  // packet types are skipped without advancing the PCM clock.
  let offset = 0
  let lastAudio = -1
  for (let i = 0; i < blockSizes.length; i++) {
    offsets.push(offset)
    if (isAudio[i]) {
      if (lastAudio >= 0) offset += (blockSizes[lastAudio]! + blockSizes[i]!) / 4
      lastAudio = i
    }
  }
  const timing: VorbisTiming = {
    blockSizes,
    isAudio,
    offsets,
    rawSamples: offset,
    initialSampleOffset: initialSampleOffset(model, blockSizes, isAudio),
  }
  timingCache.set(model, timing)
  return timing
}

/** The first audio page's granule minus the raw samples completed on
 *  that page (libvorbis's _initial_pcmoffset). A positive value means
 *  the stream starts later on the program timeline; negative values
 *  are clamped to zero, which is what libvorbisfile does. */
function initialSampleOffset(
  model: VorbisFileModel,
  blockSizes: number[],
  isAudio: boolean[],
): number {
  if (model.audioPackets.length === 0 || model.pages.length === 0) return 0
  const firstAudioPage = model.audioPackets[0]!.source.pageSpan[0]
  let packetIndex = 0
  let lastBlock = -1
  let accumulated = 0
  for (const page of model.pages) {
    if (page.index < firstAudioPage) continue
    while (
      packetIndex < model.audioPackets.length &&
      model.audioPackets[packetIndex]!.source.pageSpan[1] === page.index
    ) {
      if (isAudio[packetIndex]) {
        const block = blockSizes[packetIndex]!
        if (lastBlock !== -1) accumulated += (lastBlock + block) >> 2
        lastBlock = block
      }
      packetIndex++
    }
    // Header pages carry granule 0 but no completed audio packet;
    // libvorbis starts this scan after the headers, so ignore them.
    if (packetIndex > 0 && page.granulepos !== -1) {
      return Math.max(0, page.granulepos - accumulated)
    }
  }
  return 0
}

/** Read-only packet timing for navigation UI: raw sample offsets and
 *  block sizes in audio-packet order (reserved packet types keep a slot
 *  with block size 0). The arrays are the cached timing table; callers
 *  must not mutate them. */
export interface VorbisPacketTiming {
  blockSizes: readonly number[]
  offsets: readonly number[]
  isAudio: readonly boolean[]
}

export function vorbisPacketTiming(model: VorbisFileModel): VorbisPacketTiming {
  const timing = timingOf(model)
  return {
    blockSizes: timing.blockSizes,
    offsets: timing.offsets,
    isAudio: timing.isAudio,
  }
}

/** Raw decoded sample count before the container's granule trim. */
export function rawVorbisSampleCount(model: VorbisFileModel): number {
  return timingOf(model).rawSamples
}

/** The first audio page's PCM offset (libvorbis's initial pcm offset). */
export function vorbisInitialSampleOffset(model: VorbisFileModel): number {
  return timingOf(model).initialSampleOffset
}

function toInt16(sample: number): number {
  // libvorbisfile converts its float PCM with `vorbis_ftoi(x * 32768.f)`
  // (round-to-nearest-even on the SSE2 path), then saturates.
  const scaled = Math.max(-32768, Math.min(32767, sample * 32768))
  const floor = Math.floor(scaled)
  const fraction = scaled - floor
  const rounded =
    fraction > 0.5
      ? floor + 1
      : fraction < 0.5
        ? floor
        : floor % 2 === 0
          ? floor
          : floor + 1
  return Math.max(-32768, Math.min(32767, rounded))
}

/** The exact overlap formula, shared by the PCM renderer and the
 *  inspector: `out[0]` is the previous packet's windowed contribution,
 *  `out[1]` is the current packet's. `hop` is the centre-to-centre
 *  distance; the current head starts at `blockSize/2 − hop` and the
 *  previous tail at `previousBlockSize/2`. */
function vorbisOverlapSample(
  out: Float64Array,
  previous: VorbisDecodedPacket | null,
  current: VorbisDecodedPacket,
  channel: number,
  previousBlockSize: number,
  hop: number,
  t: number,
): void {
  const pi = previousBlockSize / 2 + t
  const ci = current.blockSize / 2 - hop + t
  const previousWindowed = previous?.channels[channel]?.windowed
  out[0] =
    previousWindowed && pi >= 0 && pi < previousBlockSize ? previousWindowed[pi]! : 0
  out[1] = ci >= 0 && ci < current.blockSize ? current.channels[channel]!.windowed[ci]! : 0
}

/** One channel's overlap-add decomposition for a decoded packet. */
export interface VorbisOverlapTrace {
  /** 0-based audio-packet position in the stream. */
  audioIndex: number
  /** Transport packet index (headers included in native Ogg). */
  packetIndex: number
  /** The previous AUDIO packet, or null for the priming packet. */
  previousAudioIndex: number | null
  previousPacketIndex: number | null
  channel: number
  blockSize: number
  previousBlockSize: number
  longBlock: boolean
  previousLongBlock: boolean | null
  previousWindowFlag?: boolean
  nextWindowFlag?: boolean
  /** Centre-to-centre hop: (previousBlockSize + blockSize) / 4. */
  hop: number
  /** Presented samples per channel (may be shorter than hop at the
   *  container's final trim). */
  samplesPerChannel: number
  /** Region where the previous tail is present at all (window support). */
  leftContextStart: number
  leftContextEnd: number
  /** Region where both packets' windows are present together. */
  overlapStart: number
  overlapEnd: number
  previous: Float64Array
  current: Float64Array
  mixed: Float64Array
}

/** The nonzero support of a Vorbis window. Region shading must follow
 *  window support, never sample magnitudes — a silent packet is still
 *  overlapped. */
function windowSupport(window: Float64Array): { start: number; end: number } {
  let start = 0
  while (start < window.length && window[start] === 0) start++
  let end = window.length
  while (end > start && window[end - 1] === 0) end--
  return { start, end }
}

export interface VorbisOverlapRegion {
  /** Samples where the previous tail is present at all. */
  leftContextStart: number
  leftContextEnd: number
  /** Samples where both windows are present together. */
  overlapStart: number
  overlapEnd: number
}

/** The overlap regions for one previous/current window pair. The
 *  indices are packet-output sample positions (0..samples). */
export function vorbisOverlapRegion(
  previousWindow: Float64Array | null,
  previousBlockSize: number,
  currentWindow: Float64Array,
  currentBlockSize: number,
  hop: number,
  samples: number,
): VorbisOverlapRegion {
  const currentSupport = windowSupport(currentWindow)
  const previousSupport = previousWindow ? windowSupport(previousWindow) : null
  let leftContextStart = -1
  let leftContextEnd = 0
  let overlapStart = -1
  let overlapEnd = 0
  for (let t = 0; t < samples; t++) {
    const pi = previousBlockSize / 2 + t
    const ci = currentBlockSize / 2 - hop + t
    const previousPresent =
      previousSupport !== null && pi >= previousSupport.start && pi < previousSupport.end
    const currentPresent = ci >= currentSupport.start && ci < currentSupport.end
    if (previousPresent) {
      if (leftContextStart < 0) leftContextStart = t
      leftContextEnd = t + 1
    }
    if (previousPresent && currentPresent) {
      if (overlapStart < 0) overlapStart = t
      overlapEnd = t + 1
    }
  }
  return {
    leftContextStart: Math.max(0, leftContextStart),
    leftContextEnd,
    overlapStart: Math.max(0, overlapStart),
    overlapEnd,
  }
}

/**
 * Re-decode one packet and its one-packet overlap anchor, then expose
 * the exact windowed contributions the PCM mixer adds. Computed on
 * demand: no overlap arrays are stored in the step log or the packet
 * model. `packet.samplesPerChannel` keeps the lanes aligned with the
 * presented PCM (including final-packet granule trimming).
 */
export function decodeVorbisPacketOverlaps(
  model: VorbisFileModel,
  packet: VorbisPcmPacket,
): VorbisOverlapTrace[] {
  const timing = timingOf(model)
  const audioIndex = packet.audioIndex
  if (audioIndex < 0 || audioIndex >= model.audioPackets.length) return []
  if (!timing.isAudio[audioIndex]) return []

  let previousAudioIndex: number | null = null
  for (let i = audioIndex - 1; i >= 0; i--) {
    if (timing.isAudio[i]) {
      previousAudioIndex = i
      break
    }
  }

  const currentInfo = model.audioPackets[audioIndex]!
  const current = decodeVorbisPacket(model.setup, model.identification, currentInfo.source, false)
  const previous =
    previousAudioIndex === null
      ? null
      : decodeVorbisPacket(
          model.setup,
          model.identification,
          model.audioPackets[previousAudioIndex]!.source,
          false,
        )
  const previousBlockSize = previous?.blockSize ?? 0
  const hop = previous ? (previousBlockSize + current.blockSize) / 4 : 0
  const samples = Math.max(0, Math.min(packet.samplesPerChannel, hop))
  // The first audio packet primes the overlap and emits no PCM; there
  // are no lanes to draw until the next packet produces output.
  if (samples === 0) return []
  // Region shading follows window support, not audio magnitudes.
  const region = vorbisOverlapRegion(
    previous?.window ?? null,
    previousBlockSize,
    current.window,
    current.blockSize,
    hop,
    samples,
  )

  const traces: VorbisOverlapTrace[] = []
  const terms = new Float64Array(2)
  for (let channel = 0; channel < current.channels.length; channel++) {
    const previousLane = new Float64Array(samples)
    const currentLane = new Float64Array(samples)
    const mixed = new Float64Array(samples)
    for (let t = 0; t < samples; t++) {
      vorbisOverlapSample(terms, previous, current, channel, previousBlockSize, hop, t)
      previousLane[t] = terms[0]!
      currentLane[t] = terms[1]!
      mixed[t] = terms[0]! + terms[1]!
    }
    traces.push({
      audioIndex,
      packetIndex: current.packetIndex,
      previousAudioIndex,
      previousPacketIndex: previous?.packetIndex ?? null,
      channel,
      blockSize: current.blockSize,
      previousBlockSize,
      longBlock: current.longBlock,
      previousLongBlock: previous?.longBlock ?? null,
      previousWindowFlag: current.previousWindowFlag,
      nextWindowFlag: current.nextWindowFlag,
      hop,
      samplesPerChannel: samples,
      leftContextStart: region.leftContextStart,
      leftContextEnd: region.leftContextEnd,
      overlapStart: region.overlapStart,
      overlapEnd: region.overlapEnd,
      previous: previousLane,
      current: currentLane,
      mixed,
    })
  }
  return traces
}

export function decodeVorbisSegment(
  model: VorbisFileModel,
  index: number,
  size: number,
): VorbisSegment | null {
  const start = index * size
  if (start >= model.audioPackets.length) return null
  const end = Math.min(start + size, model.audioPackets.length)
  const timing = timingOf(model)
  const channels = model.identification.channels
  const sampleRateHz = model.identification.sampleRate
  const rawOffset = timing.offsets[start] ?? 0
  const totalSamples = model.totalSamples

  // The previous AUDIO packet's windowed right tail is the only state
  // the first packet of this segment needs; it is independent of earlier
  // packets, so one silent packet is a complete anchor.
  let previous: VorbisDecodedPacket | null = null
  let previousAudioBlock = 0
  if (start > 0) {
    for (let i = start - 1; i >= 0; i--) {
      if (!timing.isAudio[i]) continue
      const prevInfo = model.audioPackets[i]!
      previous = decodeVorbisPacket(model.setup, model.identification, prevInfo.source, false)
      previousAudioBlock = previous.blockSize
      break
    }
  }

  const packets: VorbisPcmPacket[] = []
  const steps: DecodeStep[] = []
  const packetStepIndex: number[] = []
  const pcmChunks: Int16Array[] = []
  let segmentSamples = 0

  for (let i = start; i < end; i++) {
    const packetInfo = model.audioPackets[i]!
    if (!timing.isAudio[i]) {
      // Reserved packet type: no PCM, no state change, but keep the
      // packet index space aligned for the sidebar.
      packetStepIndex.push(steps.length + 1)
      continue
    }
    const decoded = decodeVorbisPacket(model.setup, model.identification, packetInfo.source, true)
    const hop = previousAudioBlock > 0 ? (previousAudioBlock + decoded.blockSize) / 4 : 0
    const globalSample = timing.offsets[i] ?? 0
    // totalSamples is always the presented length (0 for an empty or
    // fully trimmed stream); the container trim applies per packet.
    const samples = Math.max(0, Math.min(hop, totalSamples - globalSample))
    const pcm = new Int16Array(samples * channels)
    if (samples > 0) {
      const prevN = previous?.blockSize ?? 0
      const terms = new Float64Array(2)
      for (let c = 0; c < channels; c++) {
        for (let t = 0; t < samples; t++) {
          vorbisOverlapSample(terms, previous, decoded, c, prevN, hop, t)
          pcm[t * channels + c] = toInt16(terms[0]! + terms[1]!)
        }
      }
    }
    const localSampleOffset = segmentSamples
    const outputStart = localSampleOffset * channels * 2
    // The returned step list prepends the segment intro, so timeline
    // indices are one past this local counter.
    const packetStart = steps.length + 1
    packetStepIndex.push(packetStart)
    for (const step of decoded.steps) steps.push(step)
    const synthesis: DecodeStep = {
      type: 'vorbis:synthesis',
      category: 'vorbis',
      bitStart: decoded.steps[decoded.steps.length - 1]?.bitEnd ?? packetInfo.source.bitAt(0),
      bitEnd: decoded.steps[decoded.steps.length - 1]?.bitEnd ?? packetInfo.source.bitAt(0),
      packetIndex: packetInfo.source.index,
      blockSize: decoded.blockSize,
      channels,
      samplesPerChannel: samples,
      sampleRate: sampleRateHz,
      outputStart,
      pcm,
      spectra: decoded.channels.map((c) => c.spectrum),
      description: `Packet ${packetInfo.source.index} synthesis: ${samples} samples/channel (${decoded.blockSize}-sample ${decoded.longBlock ? 'long' : 'short'} block${previous ? `, overlap with packet ${previous.packetIndex}` : ', priming frame'})`,
    }
    steps.push(synthesis)
    const packetEnd = steps.length + 1
    const packet: VorbisPcmPacket = {
      kind: 'vorbisPacket',
      memberIndex: 0,
      index: packetInfo.source.index,
      audioIndex: i,
      mode: decoded.mode,
      blockSize: decoded.blockSize,
      longBlock: decoded.longBlock,
      previousWindowFlag: decoded.previousWindowFlag,
      nextWindowFlag: decoded.nextWindowFlag,
      mapping: decoded.mapping,
      sampleOffset: globalSample,
      samplesPerChannel: samples,
      pcm,
      spectra: decoded.channels.map((c) => c.spectrum),
      floors: decoded.channels.map((c) => c.floor),
      residues: decoded.channels.map((c) => c.residue),
      steps: [...decoded.steps, synthesis],
      stepStart: packetStart,
      stepEnd: packetEnd,
    }
    packets.push(packet)
    pcmChunks.push(pcm)
    segmentSamples += samples
    previous = decoded
    previousAudioBlock = decoded.blockSize
  }

  let pcm = new Int16Array(segmentSamples * channels)
  let offset = 0
  for (const chunk of pcmChunks) {
    pcm.set(chunk, offset)
    offset += chunk.length
  }
  if (rawOffset + segmentSamples > totalSamples) {
    const keep = Math.max(0, totalSamples - rawOffset) * channels
    pcm = pcm.slice(0, keep)
  }

  const intro: DecodeStep = {
    type: 'vorbis:segment',
    category: 'vorbisContainer',
    bitStart: model.audioPackets[start]?.source.bitAt(0) ?? 0,
    bitEnd: model.audioPackets[end - 1]
      ? model.audioPackets[end - 1]!.source.bitEndAt(model.audioPackets[end - 1]!.source.size * 8)
      : 0,
    segmentIndex: index,
    packetStart: start,
    packetCount: end - start,
    description: `Vorbis segment ${index}: packets ${start}–${end - 1} (${end - start} packets)`,
  }
  return {
    kind: 'vorbisSegment',
    index,
    packetStart: start,
    packetCount: end - start,
    sampleOffset: rawOffset,
    sampleRateHz,
    channels,
    pcm,
    packets,
    steps: [intro, ...steps],
    packetStepIndex,
  }
}