/**
 * The stream-level Opus → PCM decode: walks the Ogg container's audio
 * packets, decodes every CELT frame with the threading stream state
 * (energies, overlap history, postfilter, de-emphasis), and applies
 * the container-level trimming (pre-skip + the last page's granule).
 *
 * SILK packets decode fully (gains, LSF, LTP, excitation, synthesis)
 * and hybrid shares the range coder with CELT; mode-transition
 * redundancy decodes in both directions. Multistream (mapping
 * families 1/2) is rejected by name rather than decoded as
 * independent channels.
 */
import { parseOpusPacket, remapOpusStepBits, type OpusPacketToc } from './decode-packet'
import type { DecodeStep } from '../steps'
import { opusMappingSupportError, type OpusContainer, type OpusPacketInfo } from './decode-opus'
import { decodeCeltFrame, CeltStreamState, type CeltFrameResult, type CeltOverlapTrace } from './celt/frame'
import { decodeSilkPayload, type SilkFrameResult } from './silk/frame'
import { decodeHybridPayload } from './silk/hybrid'
import { SilkStreamState } from './silk/state'
import { silkPayloadAudio, type SilkAudioCtx } from './silk/audio'

/** Remap decoder steps produced while reading a page-spanning packet's
 *  logical bytes back to the real Ogg file fragments. */
function remapPacketSteps(steps: DecodeStep[], from: number, packet: OpusPacketInfo): void {
  if (!packet.data) return
  for (let i = from; i < steps.length; i++) {
    steps[i] = remapOpusStepBits(steps[i]!, packet)
  }
}

/** The payload's end bit — where the bitless audio steps anchor. */
function payloadEndBits(toc: { frames: { end: number }[] }): number {
  const last = toc.frames[toc.frames.length - 1]
  return (last?.end ?? 0) * 8
}

/** The bandwidth code → the CELT end band (opus_decoder.c). */
function endBandOf(bandwidth: string): number {
  switch (bandwidth) {
    case 'NB':
      return 13
    case 'MB':
      return 15
    case 'WB':
      return 17
    case 'SWB':
      return 19
    default:
      return 21
  }
}

function lmOf(frameDurationMs: number): number {
  return [2.5, 5, 10, 20].indexOf(frameDurationMs)
}

/** One decoded audio packet's summary (for the energy-map UI). */
export interface OpusPcmPacket {
  packetIndex: number
  /** Sample offset of this packet in the trimmed output. */
  sampleOffset: number
  frames: CeltFrameResult[]
  mode: 'celt' | 'silk' | 'hybrid'
}

export interface OpusPcmResult {
  /** Interleaved int16 PCM at 48 kHz, after trimming. */
  pcm: Int16Array
  channels: number
  samples: number
  perPacket: OpusPcmPacket[]
}

/** Run the TOC parse and return its result, discarding the steps. */
function tocOf(bytes: Uint8Array, packet: OpusPacketInfo): { toc: OpusPacketToc | null } {
  const gen = parseOpusPacket(bytes, packet)
  let next = gen.next()
  while (!next.done) {
    next = gen.next()
  }
  return next.value
}

/** One decoded window of packets (the Audio tab's unit, like FLAC's segments). */
export interface OpusSegment {
  /** Segment number (0-based). */
  index: number
  /** First/last+1 audio-packet positions in the stream. */
  packetStart: number
  packetEnd: number
  /** This segment's interleaved int16 PCM. */
  pcm: Int16Array
  /** First sample offset in the TRIMMED stream (≥ 0). */
  sampleOffset: number
  /** Per-packet decode info (energies for the map). */
  perPacket: OpusPcmPacket[]
  /** The stream state at the segment's first packet — re-decoding any
   *  packet in this segment starts here (a clone). */
  entryState: CeltStreamState
  /** The SILK state at the segment's first packet (same model). */
  silkEntryState: SilkStreamState
  /** True when the segment decoded from a FRESH state (a far seek, not
   *  threaded through its predecessor): the first ~1–2 frames' energies
   *  are approximate until the prediction converges — like a real
   *  player seeking. */
  approximate: boolean
}

/** The decoded stream: segments cached by index, decoded on demand. */
export interface OpusStreamDecode {
  channels: number
  /** Decoded segments by index (sparse: far jumps decode fresh). */
  segments: Map<number, OpusSegment>
  /** The exit state of the most recently decoded segment — the next
   *  ADJACENT segment continues from it (exact threading when the chain
   *  started at 0, converged-exact after a seek). */
  state: CeltStreamState
  /** The SILK state after the most recent segment (same model). */
  silkState: SilkStreamState
  /** The index of the most recently decoded segment (−1 = none). */
  lastSegment: number
}

function assertOpusMappingSupported(container: OpusContainer): void {
  const error = opusMappingSupportError(container.head)
  if (error) throw new Error(error)
}

/** Begin a stream decode: no segments decoded yet. */
export function startOpusStreamDecode(container: OpusContainer): OpusStreamDecode {
  assertOpusMappingSupported(container)
  return {
    channels: container.head.channels,
    segments: new Map(),
    state: new CeltStreamState(container.head.channels),
    silkState: new SilkStreamState(container.head.channels),
    lastSegment: -1,
  }
}

/** A packet's per-channel sample count from its TOC (no decode). */
function tocSamples(toc: OpusPacketToc | null): number {
  return toc ? toc.frames.length * toc.frameDurationMs * 48 : 0
}

/** Apply OpusHead's Q7.8 dB output gain to interleaved int16 PCM.
 *  libopus: gain = 10^(gainQ8 / (20·256)), then each sample is
 *  rounded and saturated to int16. A zero gain is the identity (and
 *  the common case, so the hot path stays allocation-free). */
export function applyOpusOutputGain(pcm: Int16Array, gainQ8: number): Int16Array {
  if (gainQ8 === 0) return pcm
  const factor = Math.pow(10, gainQ8 / (20 * 256))
  const out = new Int16Array(pcm.length)
  for (let i = 0; i < pcm.length; i++) {
    const v = Math.floor(pcm[i]! * factor + 0.5)
    out[i] = v > 32767 ? 32767 : v < -32768 ? -32768 : v
  }
  return out
}

/** The trimmed sample offset of a raw (pre-skip included) position. */
function trimmed(container: OpusContainer, raw: number): number {
  return Math.max(0, Math.min(raw - container.head.preSkip, container.totalSamples))
}

/** The trimmed sample offset of a packet position (TOC durations only —
 *  no decoding; O(position) TOC parses, cached by the caller). */
function sampleOffsetOfPosition(
  bytes: Uint8Array,
  container: OpusContainer,
  position: number,
): number {
  let raw = 0
  for (let p = 0; p < position; p++) {
    const packet = container.audioPackets[p]!
    raw += tocSamples(tocOf(bytes, packet).toc)
  }
  return trimmed(container, raw)
}

/**
 * Decode one segment (cached). Uniform cost regardless of position:
 * - segment 0: the initial state;
 * - the segment right after the most recent decode: continues from its
 *   exit state (exact threading when walked from 0);
 * - anything else: a FRESH state — a seek. The first ~1–2 frames'
 *   energies are approximate until the prediction converges (libopus
 *   does the same when seeking); the segment is marked approximate.
 */
export function decodeOpusSegment(
  decode: OpusStreamDecode,
  bytes: Uint8Array,
  container: OpusContainer,
  index: number,
  size: number,
): OpusSegment | null {
  assertOpusMappingSupported(container)
  const cached = decode.segments.get(index)
  if (cached) return cached
  const packets = container.audioPackets
  const start = index * size
  if (start >= packets.length) return null
  const end = Math.min(start + size, packets.length)

  const adjacent = index === decode.lastSegment + 1
  // A non-adjacent segment is a SEEK: it must start from a fresh
  // state, not from whatever segment happened to decode last (that
  // leaked an unrelated overlap tail and energy history into the
  // first packet). SILK already did this; CELT now matches. Adjacent
  // segments still thread the previous segment's exit state exactly.
  const entryState =
    index === 0 || !adjacent ? new CeltStreamState(decode.channels) : decode.state.clone()
  const silkEntryState =
    index === 0 || !adjacent
      ? new SilkStreamState(decode.channels)
      : decode.silkState.clone()
  const approximate = index !== 0 && !adjacent
  const state = entryState.clone()
  const silkState = silkEntryState.clone()
  const chunks: Int16Array[] = []
  const perPacket: OpusPcmPacket[] = []
  const sampleOffset = sampleOffsetOfPosition(bytes, container, start)
  let raw = 0
  /** opus_decoder.c's stream state: the previous packet's mode + its
   *  redundancy (mode switches reset the decoder states). */
  let prevMode: 'silk' | 'hybrid' | 'celt' | null = null
  let prevRedundancy = false
  for (let p = start; p < end; p++) {
    const packet = packets[p]!
    if (!packet.complete) break
    const { toc } = tocOf(bytes, packet)
    const packetBytes = toc?.packetData ?? bytes
    const entry: OpusPcmPacket = {
      packetIndex: packet.index,
      sampleOffset: Math.min(container.totalSamples, sampleOffset + raw),
      frames: [],
      mode: toc ? toc.mode : 'celt',
    }
    if (!toc || toc.frames.length === 0) {
      perPacket.push(entry)
      continue
    }
    // opus_decoder.c: a mode change (from hybrid or celt) discards the
    // previous CELT state; entering silk/hybrid from celt resets the
    // SILK decoder. (SILK→other keeps the CELT state — every silk
    // packet carries a redundant CELT frame that kept it warm.)
    const priorMode: 'silk' | 'hybrid' | 'celt' | null = prevMode
    const priorRedundancy: boolean = prevRedundancy
    const resetForMode =
      priorMode !== null && toc.mode !== priorMode && priorMode !== 'silk' && !priorRedundancy
    // A hybrid packet's CELT→SILK redundancy must decode with the
    // PREVIOUS CELT state, so the reset moves inside the hybrid
    // decoder (after the redundant frame, before the main one).
    if (resetForMode && toc.mode !== 'hybrid') state.reset()
    if (priorMode === 'celt' && toc.mode !== 'celt') {
      silkState.reset()
    }
    prevMode = toc.mode
    prevRedundancy = false
    if (toc.mode !== 'celt') {
      // SILK: decode the payload (advancing the stream state) and
      // resample to 48 kHz — the CELT-shaped pseudo-frames carry the
      // audio for the map (the SILK tab owns the real analysis).
      // Hybrid is still ahead.
      if (toc.mode === 'silk') {
        const c = toc.stereo ? 2 : 1
        const results: SilkFrameResult[] = []
        for (const frame of toc.frames) {
          if (!frame.present || frame.end <= frame.start) continue
          const gen = decodeSilkPayload(
            packetBytes, frame.start, frame.end, c, toc.frameDurationMs, toc.bandwidth,
            packet.index - 2, silkState,
          )
          let next = gen.next()
          while (!next.done) {
            next = gen.next()
          }
          results.push(...next.value)
        }
        const audioCtx: SilkAudioCtx = {
          packetIndex: packet.index - 2,
          bitPos: payloadEndBits(toc),
          sampleStart: 0,
        }
        const audioGen = silkPayloadAudio(results, c, silkState, audioCtx)
        let an = audioGen.next()
        while (!an.done) {
          an = audioGen.next()
        }
        const { pcm, frameChunks } = an.value
        chunks.push(pcm)
        raw += pcm.length / decode.channels
        for (const fc of frameChunks) {
          entry.frames.push({
            pcm: Int16Array.from(fc),
            energies: new Float64Array(0),
            collapseMasks: [],
            isTransient: false,
            silence: false,
            allocationBits: [],
            tell: 0,
          })
        }
        perPacket.push(entry)
        continue
      }
      if (toc.mode === 'hybrid') {
        // SILK's speech band + CELT's high band, summed (both states
        // thread across packets). The CELT frame result carries the
        // real per-band energies for the audio tab's map.
        const c = toc.stereo ? 2 : 1
        let hybridPcm: Int16Array | null = null
        const gen = decodeHybridPayload(
          packetBytes, toc.frames[0]!.start, toc.frames[0]!.end, c, toc.frameDurationMs,
          toc.bandwidth, packet.index - 2, silkState, state, priorMode, priorRedundancy, resetForMode,
        )
        let next = gen.next()
        while (!next.done) {
          next = gen.next()
        }
        hybridPcm = next.value.pcm
        chunks.push(hybridPcm)
        raw += hybridPcm.length / decode.channels
        if (next.value.celt) entry.frames.push(next.value.celt)
        prevRedundancy = next.value.redundancy === 1 && next.value.celtToSilk === 0
        perPacket.push(entry)
        continue
      }
      const n = toc.frames.length * toc.frameDurationMs * 48
      chunks.push(new Int16Array(n * decode.channels))
      raw += n
      perPacket.push(entry)
      continue
    }
    const c = toc.stereo ? 2 : 1
    const endBand = endBandOf(toc.bandwidth)
    const lm = lmOf(toc.frameDurationMs)
    for (const frame of toc.frames) {
      if (lm < 0 || !frame.present || frame.end <= frame.start) continue
      const gen = decodeCeltFrame(packetBytes, frame.start, frame.end, lm, c, endBand, state, packet.index - 2)
      let next = gen.next()
      while (!next.done) {
        next = gen.next()
      }
      const result = next.value
      entry.frames.push(result)
      chunks.push(result.pcm)
      raw += result.pcm.length / decode.channels
    }
    perPacket.push(entry)
  }
  let length = 0
  for (const chunk of chunks) length += chunk.length
  const pcm = new Int16Array(length)
  let offset = 0
  for (const chunk of chunks) {
    pcm.set(chunk, offset)
    offset += chunk.length
  }
  const segment: OpusSegment = {
    index,
    packetStart: start,
    packetEnd: end,
    pcm: applyOpusOutputGain(pcm, container.head.outputGain),
    sampleOffset,
    perPacket,
    entryState,
    silkEntryState,
    approximate,
  }
  decode.segments.set(index, segment)
  decode.state = state
  decode.silkState = silkState
  decode.lastSegment = index
  return segment
}

/** Every decoded segment in index order (for the energy map). */
export function opusDecodedSegments(decode: OpusStreamDecode): OpusSegment[] {
  return [...decode.segments.entries()].filter(([i]) => decode.segments.get(i) !== undefined)
    .sort((a, b) => a[0] - b[0])
    .map(([, seg]) => seg)
}

/** Total decoded seconds across segments (for the coverage readout). */
export function opusDecodedSamples(decode: OpusStreamDecode): number {
  let total = 0
  for (const seg of decode.segments.values()) total += seg.pcm.length / decode.channels
  return total
}

/** One packet's decode with its steps and results, threaded correctly. */
export interface OpusPacketDecode {
  /** The decode steps (opening + bands + synthesis). */
  steps: DecodeStep[]
  /** The frame results (PCM, energies, norms, collapse masks). */
  frames: CeltFrameResult[]
  /** The target packet's MDCT overlap decomposition (the Audio tab's
   *  three-lane inspector): previous tail, current head, mixed output. */
  overlaps: CeltOverlapTrace[]
}

/** A segment as the timeline scope: every packet's steps, in order. */
export interface OpusSegmentScope {
  segment: OpusSegment
  /** All packets' steps concatenated: TOC + decode, packet by packet. */
  steps: DecodeStep[]
  /** The index into `steps` where each packet's steps start. */
  packetStepIndex: number[]
}

/** The packet a timeline position sits in, within a segment scope. */
export function opusScopeCursorPacket(
  scope: OpusSegmentScope,
  stepIndex: number,
): {
  /** The packet's index within the segment (0-based). */
  localIndex: number
  /** The packet's steps (TOC + decode), a slice of the scope's. */
  steps: DecodeStep[]
  /** The packet's decode info (frames, sample offset). */
  entry: OpusPcmPacket
} | null {
  const { packetStepIndex, steps, segment } = scope
  if (packetStepIndex.length === 0) return null
  let local = 0
  for (let i = packetStepIndex.length - 1; i >= 0; i--) {
    if (stepIndex >= packetStepIndex[i]!) {
      local = i
      break
    }
  }
  const from = packetStepIndex[local]!
  const to = packetStepIndex[local + 1] ?? steps.length
  const entry = segment.perPacket[local]
  if (!entry) return null
  return { localIndex: local, steps: steps.slice(from, to), entry }
}

/** The global audio-packet position whose byte range contains `byte`
 *  (the packet start is the TOC byte). Binary search over the sorted
 *  packet table — a flat index into the DECODED segments is not a global
 *  position once a seek makes the decoded set sparse. */
export function opusPacketPositionAtByte(
  container: OpusContainer,
  byte: number,
): number | null {
  const packets = container.audioPackets
  let lo = 0
  let hi = packets.length - 1
  let found = -1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (packets[mid]!.start <= byte) {
      found = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }
  return found >= 0 ? found : null
}

/** The global audio-packet position a timeline step belongs to within
 *  an open segment scope. The scope's packetStepIndex is segment-local,
 *  so this adds the segment's packetStart — the mapping that broke when
 *  the panel used the flattened decoded-segment index instead. */
export function opusScopePacketPosition(
  scope: OpusSegmentScope,
  stepIndex: number,
): number | null {
  if (scope.steps.length === 0) return null
  const cursor = opusScopeCursorPacket(
    scope,
    Math.max(0, Math.min(stepIndex, scope.steps.length - 1)),
  )
  if (!cursor) return null
  return scope.segment.packetStart + cursor.localIndex
}

/**
 * Generate a segment's timeline steps — the TOC + full decode of every
 * packet, replayed from the segment's entry snapshot (the same state the
 * audio decode used, so the steps match the waveform exactly). Cached by
 * the caller (steps are ~500/packet).
 */
export function decodeOpusSegmentSteps(
  decode: OpusStreamDecode,
  bytes: Uint8Array,
  container: OpusContainer,
  index: number,
): OpusSegmentScope | null {
  assertOpusMappingSupported(container)
  const segment = decode.segments.get(index)
  if (!segment) return null
  const packets = container.audioPackets
  const state = segment.entryState.clone()
  const silkState = segment.silkEntryState.clone()
  const steps: DecodeStep[] = []
  const packetStepIndex: number[] = []
  let prevMode: 'silk' | 'hybrid' | 'celt' | null = null
  let prevRedundancy = false
  for (let p = segment.packetStart; p < segment.packetEnd; p++) {
    const packet = packets[p]!
    packetStepIndex.push(steps.length)
    // The packing steps (TOC + frame table).
    const parseGen = parseOpusPacket(bytes, packet)
    let pn = parseGen.next()
    while (!pn.done) {
      steps.push(pn.value)
      pn = parseGen.next()
    }
    const toc = pn.value.toc
    const packetBytes = toc?.packetData ?? bytes
    const decodeStart = steps.length
    if (!toc || toc.frames.length === 0) continue
    const priorMode: 'silk' | 'hybrid' | 'celt' | null = prevMode
    const priorRedundancy: boolean = prevRedundancy
    const resetForMode =
      priorMode !== null && toc.mode !== priorMode && priorMode !== 'silk' && !priorRedundancy
    // A hybrid packet's CELT→SILK redundancy must decode with the
    // PREVIOUS CELT state, so the reset moves inside the hybrid
    // decoder (after the redundant frame, before the main one).
    if (resetForMode && toc.mode !== 'hybrid') state.reset()
    if (priorMode === 'celt' && toc.mode !== 'celt') {
      silkState.reset()
    }
    prevMode = toc.mode
    prevRedundancy = false
    if (toc.mode === 'hybrid') {
      const c = toc.stereo ? 2 : 1
      const gen = decodeHybridPayload(
        packetBytes, toc.frames[0]!.start, toc.frames[0]!.end, c, toc.frameDurationMs,
        toc.bandwidth, packet.index - 2, silkState, state, priorMode, priorRedundancy, resetForMode,
      )
      let next = gen.next()
      while (!next.done) {
        steps.push(next.value)
        next = gen.next()
      }
      prevRedundancy = next.value.redundancy === 1 && next.value.celtToSilk === 0
      remapPacketSteps(steps, decodeStart, packet)
      continue
    }
    if (toc.mode === 'silk') {
      // The full SILK decode with steps: flags, per-frame side info,
      // pulses, the staged synthesis — and the audio path (MS→LR +
      // resample) anchoring at the payload's end.
      const c = toc.stereo ? 2 : 1
      const results: SilkFrameResult[] = []
      for (const frame of toc.frames) {
        if (!frame.present || frame.end <= frame.start) continue
        const gen = decodeSilkPayload(
          packetBytes, frame.start, frame.end, c, toc.frameDurationMs, toc.bandwidth,
          packet.index - 2, silkState,
        )
        let next = gen.next()
        while (!next.done) {
          steps.push(next.value)
          next = gen.next()
        }
        results.push(...next.value)
      }
      const audioGen = silkPayloadAudio(results, c, silkState, {
        packetIndex: packet.index - 2,
        bitPos: payloadEndBits(toc),
        sampleStart: 0,
      })
      let an = audioGen.next()
      while (!an.done) {
        steps.push(an.value)
        an = audioGen.next()
      }
      remapPacketSteps(steps, decodeStart, packet)
      continue
    }
    if (toc.mode !== 'celt') continue
    const c = toc.stereo ? 2 : 1
    const endBand = endBandOf(toc.bandwidth)
    const lm = lmOf(toc.frameDurationMs)
    for (const frame of toc.frames) {
      if (lm < 0 || !frame.present || frame.end <= frame.start) continue
      const gen = decodeCeltFrame(packetBytes, frame.start, frame.end, lm, c, endBand, state, packet.index - 2)
      let next = gen.next()
      while (!next.done) {
        steps.push(next.value)
        next = gen.next()
      }
    }
    remapPacketSteps(steps, decodeStart, packet)
  }
  return { segment, steps, packetStepIndex }
}

/**
 * Decode one packet's CELT frames WITH steps, using the true threaded
 * state: the packet's segment must already be decoded (decodeOpusSegments
 * reached it); we replay from the segment's entry state — decoding the
 * packets from the segment start up to (not including) the target, then
 * keeping the target's steps. At segment size 20 that replays at most 19
 * frames (~10 ms) for a fully correct, in-stream decode.
 */
export function decodeOpusPacketSteps(
  bytes: Uint8Array,
  container: OpusContainer,
  decode: OpusStreamDecode,
  position: number,
): OpusPacketDecode {
  const segment = [...decode.segments.values()].find(
    (s) => position >= s.packetStart && position < s.packetEnd,
  )
  if (!segment) throw new Error(`packet ${position} is outside the decoded stream`)
  const state = segment.entryState.clone()
  const silkState = segment.silkEntryState.clone()
  const steps: DecodeStep[] = []
  const frames: CeltFrameResult[] = []
  const overlaps: CeltOverlapTrace[] = []
  const packets = container.audioPackets
  let prevMode: 'silk' | 'hybrid' | 'celt' | null = null
  let prevRedundancy = false
  for (let p = segment.packetStart; p <= position; p++) {
    const packet = packets[p]!
    const { toc } = tocOf(bytes, packet)
    const packetBytes = toc?.packetData ?? bytes
    const decodeStart = steps.length
    if (!toc || toc.frames.length === 0) continue
    const priorMode: 'silk' | 'hybrid' | 'celt' | null = prevMode
    const priorRedundancy: boolean = prevRedundancy
    const resetForMode =
      priorMode !== null && toc.mode !== priorMode && priorMode !== 'silk' && !priorRedundancy
    // A hybrid packet's CELT→SILK redundancy must decode with the
    // PREVIOUS CELT state, so the reset moves inside the hybrid
    // decoder (after the redundant frame, before the main one).
    if (resetForMode && toc.mode !== 'hybrid') state.reset()
    if (priorMode === 'celt' && toc.mode !== 'celt') {
      silkState.reset()
    }
    prevMode = toc.mode
    prevRedundancy = false
    if (toc.mode === 'hybrid') {
      const c = toc.stereo ? 2 : 1
      const gen = decodeHybridPayload(
        packetBytes, toc.frames[0]!.start, toc.frames[0]!.end, c, toc.frameDurationMs,
        toc.bandwidth, packet.index - 2, silkState, state, priorMode, priorRedundancy, resetForMode,
        p === position ? overlaps : undefined,
      )
      let next = gen.next()
      while (!next.done) {
        if (p === position) steps.push(next.value)
        next = gen.next()
      }
      prevRedundancy = next.value.redundancy === 1 && next.value.celtToSilk === 0
      remapPacketSteps(steps, decodeStart, packet)
      continue
    }
    if (toc.mode === 'silk') {
      const c = toc.stereo ? 2 : 1
      const results: SilkFrameResult[] = []
      for (const frame of toc.frames) {
        if (!frame.present || frame.end <= frame.start) continue
        const gen = decodeSilkPayload(
          packetBytes, frame.start, frame.end, c, toc.frameDurationMs, toc.bandwidth,
          packet.index - 2, silkState,
        )
        let next = gen.next()
        while (!next.done) {
          if (p === position) steps.push(next.value)
          next = gen.next()
        }
        results.push(...next.value)
      }
      const audioGen = silkPayloadAudio(results, c, silkState, {
        packetIndex: packet.index - 2,
        bitPos: payloadEndBits(toc),
        sampleStart: 0,
      })
      let an = audioGen.next()
      while (!an.done) {
        if (p === position) steps.push(an.value)
        an = audioGen.next()
      }
      remapPacketSteps(steps, decodeStart, packet)
      continue
    }
    if (toc.mode !== 'celt') continue
    const c = toc.stereo ? 2 : 1
    const endBand = endBandOf(toc.bandwidth)
    const lm = lmOf(toc.frameDurationMs)
    for (const frame of toc.frames) {
      if (lm < 0 || !frame.present || frame.end <= frame.start) continue
      const gen = decodeCeltFrame(
        packetBytes, frame.start, frame.end, lm, c, endBand, state, packet.index - 2,
        { overlapTrace: p === position ? overlaps : undefined },
      )
      let next = gen.next()
      while (!next.done) {
        if (p === position) steps.push(next.value)
        next = gen.next()
      }
      if (p === position) frames.push(next.value)
    }
    remapPacketSteps(steps, decodeStart, packet)
  }
  return { steps, frames, overlaps }
}

/**
 * Decode a whole Ogg Opus stream to PCM. Every read still flows
 * through the step-emitting machinery; the steps are dropped here
 * (the UI re-decodes the packet it wants to show).
 */
export function decodeOpusPcm(bytes: Uint8Array, container: OpusContainer): OpusPcmResult {
  assertOpusMappingSupported(container)
  const channels = container.head.channels
  const state = new CeltStreamState(channels)
  const silkState = new SilkStreamState(channels)
  const chunks: Int16Array[] = []
  const perPacket: OpusPcmPacket[] = []
  let totalSamples = 0
  let prevMode: 'silk' | 'hybrid' | 'celt' | null = null
  let prevRedundancy = false

  for (const packet of container.audioPackets) {
    if (!packet.complete) break
    const { toc } = tocOf(bytes, packet)
    const packetBytes = toc?.packetData ?? bytes
    const entry: OpusPcmPacket = {
      packetIndex: packet.index,
      sampleOffset: totalSamples,
      frames: [],
      mode: toc ? toc.mode : 'celt',
    }
    const priorMode: 'silk' | 'hybrid' | 'celt' | null = prevMode
    const priorRedundancy: boolean = prevRedundancy
    const resetForMode =
      !!toc && priorMode !== null && toc.mode !== priorMode && priorMode !== 'silk' && !priorRedundancy
    if (toc && toc.frames.length > 0) {
      // The hybrid reset moves inside decodeHybridPayload (after its
      // CELT→SILK redundant frame).
      if (resetForMode && toc.mode !== 'hybrid') state.reset()
      if (priorMode === 'celt' && toc.mode !== 'celt') {
        silkState.reset()
      }
    }
    prevMode = toc ? toc.mode : null
    prevRedundancy = false
    if (toc && toc.mode === 'hybrid' && toc.frames.length > 0) {
      const c = toc.stereo ? 2 : 1
      const gen = decodeHybridPayload(
        packetBytes, toc.frames[0]!.start, toc.frames[0]!.end, c, toc.frameDurationMs,
        toc.bandwidth, packet.index - 2, silkState, state, priorMode, priorRedundancy, resetForMode,
      )
      let next = gen.next()
      while (!next.done) {
        next = gen.next()
      }
      chunks.push(next.value.pcm)
      totalSamples += next.value.pcm.length / channels
      if (next.value.celt) entry.frames.push(next.value.celt)
      prevRedundancy = next.value.redundancy === 1 && next.value.celtToSilk === 0
      perPacket.push(entry)
      continue
    }
    if (toc && toc.mode === 'silk' && toc.frames.length > 0) {
      // The full SILK decode + resample, threaded through the state.
      const c = toc.stereo ? 2 : 1
      const results: SilkFrameResult[] = []
      for (const frame of toc.frames) {
        if (!frame.present || frame.end <= frame.start) continue
        const gen = decodeSilkPayload(
          packetBytes, frame.start, frame.end, c, toc.frameDurationMs, toc.bandwidth,
          packet.index - 2, silkState,
        )
        let next = gen.next()
        while (!next.done) {
          next = gen.next()
        }
        results.push(...next.value)
      }
      const audioGen = silkPayloadAudio(results, c, silkState, {
        packetIndex: packet.index - 2,
        bitPos: payloadEndBits(toc),
        sampleStart: 0,
      })
      let an = audioGen.next()
      while (!an.done) {
        an = audioGen.next()
      }
      const { pcm } = an.value
      chunks.push(pcm)
      totalSamples += pcm.length / channels
      perPacket.push(entry)
      continue
    }
    if (!toc || toc.mode !== 'celt' || toc.frames.length === 0) {
      // Outside the decoded scope: zero-fill to keep the alignment.
      const n = toc ? toc.frames.length * toc.frameDurationMs * 48 : 0
      chunks.push(new Int16Array(n * channels))
      totalSamples += n
      perPacket.push(entry)
      continue
    }
    const c = toc.stereo ? 2 : 1
    const end = endBandOf(toc.bandwidth)
    const lm = lmOf(toc.frameDurationMs)
    for (const frame of toc.frames) {
      if (lm < 0 || !frame.present || frame.end <= frame.start) continue
      const gen = decodeCeltFrame(packetBytes, frame.start, frame.end, lm, c, end, state, packet.index - 2)
      let next = gen.next()
      while (!next.done) {
        next = gen.next()
      }
      const result = next.value
      entry.frames.push(result)
      chunks.push(result.pcm)
      totalSamples += result.pcm.length / channels
    }
    perPacket.push(entry)
  }

  // Assemble and trim: drop the pre-skip, cut to the last granule.
  const all = new Int16Array(totalSamples * channels)
  let offset = 0
  for (const chunk of chunks) {
    all.set(chunk, offset)
    offset += chunk.length
  }
  const skip = Math.min(container.head.preSkip, totalSamples)
  const keep = Math.max(0, Math.min(container.totalSamples, totalSamples - skip))
  const pcm = applyOpusOutputGain(
    all.subarray(skip * channels, (skip + keep) * channels).slice(),
    container.head.outputGain,
  )
  return {
    pcm,
    channels,
    samples: keep,
    perPacket: perPacket.map((p) => ({
      ...p,
      sampleOffset: Math.max(0, p.sampleOffset - skip),
    })),
  }
}
