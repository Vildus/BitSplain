/**
 * The stream-level Opus → PCM decode: walks the Ogg container's audio
 * packets, decodes every CELT frame with the threading stream state
 * (energies, overlap history, postfilter, de-emphasis), and applies
 * the container-level trimming (pre-skip + the last page's granule).
 *
 * SILK/hybrid packets are outside the CELT scope and decode to
 * silence (kept for sample alignment); the corpus is CELT-only.
 */
import { parseOpusPacket, type OpusPacketToc } from './decode-packet'
import type { OpusContainer, OpusPacketInfo } from './decode-opus'
import { decodeCeltFrame, CeltStreamState, type CeltFrameResult } from './celt/frame'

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

/**
 * Decode a whole Ogg Opus stream to PCM. Every read still flows
 * through the step-emitting machinery; the steps are dropped here
 * (the UI re-decodes the packet it wants to show).
 */
export function decodeOpusPcm(bytes: Uint8Array, container: OpusContainer): OpusPcmResult {
  const channels = container.head.channels
  const state = new CeltStreamState(channels)
  const chunks: Int16Array[] = []
  const perPacket: OpusPcmPacket[] = []
  let totalSamples = 0

  for (const packet of container.audioPackets) {
    if (!packet.complete) break
    const { toc } = tocOf(bytes, packet)
    const entry: OpusPcmPacket = {
      packetIndex: packet.index,
      sampleOffset: totalSamples,
      frames: [],
      mode: toc ? toc.mode : 'celt',
    }
    if (!toc || toc.mode !== 'celt' || toc.frames.length === 0) {
      // Outside the CELT scope: zero-fill to keep the alignment.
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
      const gen = decodeCeltFrame(bytes, frame.start, frame.end, lm, c, end, state, packet.index - 2)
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
  const pcm = all.subarray(skip * channels, (skip + keep) * channels).slice()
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
