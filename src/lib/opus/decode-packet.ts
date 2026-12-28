/**
 * The Opus packet layer (RFC 6716 §3): the TOC byte and frame packing.
 *
 * The TOC byte carries config (mode + bandwidth + frame duration),
 * stereo, and the frame-count code; codes 0-3 define how frames (and,
 * for code 3, Opus padding) are packed into the packet. Audio decoding
 * (the CELT machinery) works on the frames this layer carves out.
 */
import type { DecodeStep } from '../steps'
import {
  oggPacketBitToFileBit,
  oggPacketBitToFileBitEnd,
  type OggPacketLike,
} from '../ogg/packets'
import type { OpusPacketInfo } from './decode-opus'
import { decodeCeltOpening, initialEnergyState } from './celt/opening'
import { EcDecoder } from './ec'

/** Config number → mode, bandwidth, frame duration (RFC 6716 Table 2). */
export function opusConfig(config: number): {
  mode: 'silk' | 'hybrid' | 'celt'
  bandwidth: 'NB' | 'MB' | 'WB' | 'SWB' | 'FB'
  frameDurationMs: number
} {
  if (config <= 3) return { mode: 'silk', bandwidth: 'NB', frameDurationMs: [10, 20, 40, 60][config]! }
  if (config <= 7) return { mode: 'silk', bandwidth: 'MB', frameDurationMs: [10, 20, 40, 60][config - 4]! }
  if (config <= 11) return { mode: 'silk', bandwidth: 'WB', frameDurationMs: [10, 20, 40, 60][config - 8]! }
  if (config <= 13) return { mode: 'hybrid', bandwidth: 'SWB', frameDurationMs: [10, 20][config - 12]! }
  if (config <= 15) return { mode: 'hybrid', bandwidth: 'FB', frameDurationMs: [10, 20][config - 14]! }
  if (config <= 19) return { mode: 'celt', bandwidth: 'NB', frameDurationMs: [2.5, 5, 10, 20][config - 16]! }
  if (config <= 23) return { mode: 'celt', bandwidth: 'WB', frameDurationMs: [2.5, 5, 10, 20][config - 20]! }
  if (config <= 27) return { mode: 'celt', bandwidth: 'SWB', frameDurationMs: [2.5, 5, 10, 20][config - 24]! }
  return { mode: 'celt', bandwidth: 'FB', frameDurationMs: [2.5, 5, 10, 20][config - 28]! }
}

/** One frame carved out of a packet. */
export interface OpusFrameRange {
  index: number
  /** File byte offsets [start, end). */
  start: number
  end: number
  size: number
  /** Length 0 = no frame (DTX / lost). */
  present: boolean
}

export interface OpusPacketToc {
  config: number
  mode: 'silk' | 'hybrid' | 'celt'
  bandwidth: 'NB' | 'MB' | 'WB' | 'SWB' | 'FB'
  frameDurationMs: number
  stereo: boolean
  code: 0 | 1 | 2 | 3
  frameCount: number
  /** The frames' byte ranges (empty for DTX-only packets). */
  frames: OpusFrameRange[]
  paddingBytes: number
  vbr: boolean
  /** Total audio duration this packet covers, in ms. */
  durationMs: number
  /** Logical packet bytes when the packet spans Ogg pages. Frame
   *  offsets in this TOC are local to this buffer. */
  packetData?: Uint8Array
}

export interface OpusPacketResult {
  toc: OpusPacketToc | null
}

/** Read a one- or two-byte frame length (RFC 6716 §3.2.1). */
function readFrameLength(
  bytes: Uint8Array,
  at: number,
  end: number,
): { length: number; next: number } | null {
  if (at >= end) return null
  const first = bytes[at]!
  if (first < 252) return { length: first, next: at + 1 }
  if (at + 1 >= end) return null // needs a second byte
  return { length: first + bytes[at + 1]! * 4, next: at + 2 }
}

/**
 * Parse one packet's TOC + frame packing, yielding steps. `packet` gives
 * the file byte range; the audio frames are not decoded here.
 */
function* parseOpusPacketLocal(
  bytes: Uint8Array,
  packet: OpusPacketInfo,
): Generator<DecodeStep, OpusPacketResult> {
  const { start, end } = packet
  if (!packet.complete || end - start < 1) {
    yield {
      type: 'decode:error',
      category: 'error',
      bitStart: start * 8,
      bitEnd: end * 8,
      stage: 'opus packet',
      message: 'packet is truncated (empty or cut at EOF)',
      description: `Opus packet error: packet #${packet.index - 2} is truncated`,
    }
    return { toc: null }
  }

  const toc = bytes[start]!
  const config = toc >>> 3
  const stereo = ((toc >>> 2) & 1) === 1
  const code = (toc & 3) as 0 | 1 | 2 | 3
  const info = opusConfig(config)
  const packetIndex = packet.index - 2 // audio packet number (headers are 0-1)

  yield {
    type: 'opus:toc',
    category: 'oggContainer',
    bitStart: start * 8,
    bitEnd: (start + 1) * 8,
    packetIndex,
    config,
    mode: info.mode,
    bandwidth: info.bandwidth,
    frameDurationMs: info.frameDurationMs,
    stereo,
    code,
    localFieldColors: true,
    bitFields: [
      { group: 'opus-config', role: 'argument', bitStart: start * 8 + 3, bitEnd: (start + 1) * 8, label: `config = ${config} (${info.mode} ${info.bandwidth}, ${info.frameDurationMs} ms frames)` },
      { group: 'opus-stereo', role: 'structure', bitStart: start * 8 + 2, bitEnd: start * 8 + 3, label: `stereo flag = ${stereo ? 'stereo' : 'mono'}` },
      { group: 'opus-code', role: 'structure', bitStart: start * 8, bitEnd: start * 8 + 2, label: `frame count code ${code} (${codeName(code)})` },
    ],
    description: `Packet #${packetIndex} TOC: config ${config} → ${info.mode} ${info.bandwidth}, ${info.frameDurationMs} ms frames, ${stereo ? 'stereo' : 'mono'}, code ${code} (${codeName(code)})`,
  }

  const frames: OpusFrameRange[] = []
  let paddingBytes = 0
  let vbr = false

  const emitFrame = (frameStart: number, frameEnd: number) => {
    frames.push({
      index: frames.length,
      start: frameStart,
      end: frameEnd,
      size: frameEnd - frameStart,
      present: frameEnd > frameStart,
    })
  }

  if (code === 0) {
    // One frame: everything after the TOC byte.
    emitFrame(start + 1, end)
  } else if (code === 1) {
    // Two frames of equal size; N-1 must be even.
    const payload = end - start - 1
    if (payload % 2 !== 0) {
      yield {
        type: 'decode:error',
        category: 'error',
        bitStart: start * 8,
        bitEnd: end * 8,
        stage: 'opus packet',
        message: `code 1 packet with an odd payload (${payload} bytes)`,
        description: `Opus packet error: packet #${packetIndex} code 1 payload must be even`,
      }
      return { toc: null }
    }
    const half = payload / 2
    emitFrame(start + 1, start + 1 + half)
    emitFrame(start + 1 + half, end)
  } else if (code === 2) {
    // Two frames, first with an explicit length.
    const read = readFrameLength(bytes, start + 1, end)
    if (!read) {
      yield {
        type: 'decode:error',
        category: 'error',
        bitStart: start * 8,
        bitEnd: end * 8,
        stage: 'opus packet',
        message: 'code 2 packet without a valid frame length',
        description: `Opus packet error: packet #${packetIndex} code 2 needs a frame length byte`,
      }
      return { toc: null }
    }
    yield {
      type: 'opus:frame-size',
      category: 'oggContainer',
      bitStart: (start + 1) * 8,
      bitEnd: read.next * 8,
      packetIndex,
      frameIndex: 0,
      length: read.length,
      twoByte: read.next > start + 2,
      description: `Frame length: ${read.length.toLocaleString()} bytes${read.length === 0 ? ' (no frame — DTX or lost)' : ''}`,
    }
    const firstEnd = read.next + read.length
    if (firstEnd > end) {
      yield {
        type: 'decode:error',
        category: 'error',
        bitStart: start * 8,
        bitEnd: end * 8,
        stage: 'opus packet',
        message: `code 2 first frame (${read.length} bytes) overruns the packet`,
        description: `Opus packet error: packet #${packetIndex} frame 1 length overruns`,
      }
      return { toc: null }
    }
    emitFrame(read.next, firstEnd)
    emitFrame(firstEnd, end)
  } else {
    // Code 3: frame count byte — v (0x80) | p (0x40) | M (low 6 bits).
    if (end - start < 2) {
      yield {
        type: 'decode:error',
        category: 'error',
        bitStart: start * 8,
        bitEnd: end * 8,
        stage: 'opus packet',
        message: 'code 3 packet with no frame count byte',
        description: `Opus packet error: packet #${packetIndex} code 3 needs a second byte`,
      }
      return { toc: null }
    }
    const countByte = bytes[start + 1]!
    vbr = (countByte & 0x80) !== 0
    const hasPadding = (countByte & 0x40) !== 0
    const frameCount = countByte & 0x3f
    let cursor = start + 2

    // Opus padding: length bytes (255 chains), then the padding itself
    // at the end of the packet. Frames live between the header and the
    // padding.
    let frameEnd = end
    if (hasPadding) {
      let paddingLength = 0
      const paddingHeaderStart = cursor
      for (;;) {
        if (cursor >= end) {
          yield {
            type: 'decode:error',
            category: 'error',
            bitStart: start * 8,
            bitEnd: end * 8,
            stage: 'opus packet',
            message: 'padding length runs past the end of the packet',
            description: `Opus packet error: packet #${packetIndex} truncated padding length`,
          }
          return { toc: null }
        }
        const value = bytes[cursor]!
        cursor++
        if (value < 255) {
          paddingLength += value
          break
        }
        paddingLength += 254
      }
      const paddingHeaderEnd = cursor
      const paddingStart = end - paddingLength
      if (paddingStart < cursor) {
        yield {
          type: 'decode:error',
          category: 'error',
          bitStart: start * 8,
          bitEnd: end * 8,
          stage: 'opus packet',
          message: `padding (${paddingLength} bytes) overruns the packet`,
          description: `Opus packet error: packet #${packetIndex} padding overruns`,
        }
        return { toc: null }
      }
      paddingBytes = paddingLength
      frameEnd = paddingStart
      let zeroOk = true
      for (let i = paddingStart; i < end; i++) {
        if (bytes[i] !== 0) zeroOk = false
      }
      yield {
        type: 'opus:padding',
        category: 'oggContainer',
        bitStart: paddingHeaderStart * 8,
        bitEnd: end * 8,
        packetIndex,
        headerBytes: paddingHeaderEnd - paddingHeaderStart,
        paddingBytes,
        zeroOk,
        description: `Opus padding: ${paddingHeaderEnd - paddingHeaderStart} length byte(s) + ${paddingLength} zero bytes at the packet end${zeroOk ? '' : ' (NOT all zero — the encoder should zero them)'}`,
      }
    }

    // The 120 ms limit: M must not be zero and the packet's audio
    // duration must not exceed 5760 samples at 48 kHz.
    const frameSamples = (info.frameDurationMs * 48) | 0
    if (frameCount === 0 || frameSamples * frameCount > 5760) {
      yield {
        type: 'decode:error',
        category: 'error',
        bitStart: start * 8,
        bitEnd: end * 8,
        stage: 'opus packet',
        message: `frame count ${frameCount} is zero or exceeds the 120 ms packet limit`,
        description: `Opus packet error: packet #${packetIndex} invalid frame count`,
      }
      return { toc: null }
    }

    if (vbr) {
      // All M-1 frame lengths come FIRST (contiguous), then all the
      // frames — the last frame takes the remainder (RFC 6716 Figure 7,
      // matching libopus's opus_packet_parse_impl).
      const lengths: number[] = []
      for (let i = 0; i < frameCount - 1; i++) {
        const read = readFrameLength(bytes, cursor, frameEnd)
        if (!read) {
          yield {
            type: 'decode:error',
            category: 'error',
            bitStart: start * 8,
            bitEnd: end * 8,
            stage: 'opus packet',
            message: `VBR frame length #${i + 1} missing or truncated`,
            description: `Opus packet error: packet #${packetIndex} VBR lengths truncated`,
          }
          return { toc: null }
        }
        yield {
          type: 'opus:frame-size',
          category: 'oggContainer',
          bitStart: cursor * 8,
          bitEnd: read.next * 8,
          packetIndex,
          frameIndex: i,
          length: read.length,
          twoByte: read.next > cursor + 1,
          description: `Frame #${i} length: ${read.length.toLocaleString()} bytes${read.length === 0 ? ' (no frame — DTX or lost)' : ''}`,
        }
        lengths.push(read.length)
        cursor = read.next
      }
      // The frames, one after another.
      for (let i = 0; i < lengths.length; i++) {
        const frameStartByte = cursor
        cursor += lengths[i]!
        if (cursor > frameEnd) {
          yield {
            type: 'decode:error',
            category: 'error',
            bitStart: start * 8,
            bitEnd: end * 8,
            stage: 'opus packet',
            message: `frame #${i} (${lengths[i]} bytes) overruns the packet`,
            description: `Opus packet error: packet #${packetIndex} frame ${i} overruns`,
          }
          return { toc: null }
        }
        emitFrame(frameStartByte, cursor)
      }
      emitFrame(cursor, frameEnd)
    } else {
      // CBR: R = frameEnd - cursor, each frame R/M bytes.
      const remaining = frameEnd - cursor
      if (frameCount > 0 && remaining % frameCount !== 0) {
        yield {
          type: 'decode:error',
          category: 'error',
          bitStart: start * 8,
          bitEnd: end * 8,
          stage: 'opus packet',
          message: `CBR payload (${remaining} bytes) is not a multiple of the ${frameCount} frames`,
          description: `Opus packet error: packet #${packetIndex} CBR payload not divisible`,
        }
        return { toc: null }
      }
      const per = frameCount > 0 ? remaining / frameCount : 0
      for (let i = 0; i < frameCount; i++) {
        emitFrame(cursor + i * per, cursor + (i + 1) * per)
      }
    }

    return {
      toc: {
        config,
        mode: info.mode,
        bandwidth: info.bandwidth,
        frameDurationMs: info.frameDurationMs,
        stereo,
        code,
        frameCount: frames.length,
        frames,
        paddingBytes,
        vbr,
        durationMs: frameCount * info.frameDurationMs,
      },
    }
  }

  return {
    toc: {
      config,
      mode: info.mode,
      bandwidth: info.bandwidth,
      frameDurationMs: info.frameDurationMs,
      stereo,
      code,
      frameCount: frames.length,
      frames,
      paddingBytes,
      vbr,
      durationMs: frames.length * info.frameDurationMs,
    },
  }
}

/**
 * The first CELT frame's opening (silence/post-filter flags, transient,
 * intra, the coarse energy envelope, tf changes, spreading) — the energy
 * map view's data. Called by the packet model after the packing parse;
 * the per-packet scope uses a fresh energy state (the inter-frame
 * threading comes with synthesis).
 */
export function* decodeCeltFrameOpening(
  bytes: Uint8Array,
  packet: OpusPacketInfo,
  toc: OpusPacketToc,
): Generator<DecodeStep> {
  if (toc.mode !== 'celt' || toc.frames.length === 0) return
  const frame = toc.frames[0]!
  const lm = lmOf(toc.frameDurationMs)
  if (lm < 0 || !frame.present) return
  const channels = toc.stereo ? 2 : 1
  const data = toc.packetData ?? bytes
  const dec = new EcDecoder(data, frame.start, frame.end, packet.index - 2)
  const opening = (function* () {
    yield* dec.initStep()
    yield* decodeCeltOpening(dec, initialEnergyState(channels), lm, channels, /*end*/ 21)
  })()
  let next = opening.next()
  while (!next.done) {
    yield packet.data ? remapOpusStepBits(next.value, packet) : next.value
    next = opening.next()
  }
}

/** LM (the MDCT size selector) from the frame duration. */
function lmOf(frameDurationMs: number): number {
  return [2.5, 5, 10, 20].indexOf(frameDurationMs)
}

function codeName(code: 0 | 1 | 2 | 3): string {
  switch (code) {
    case 0:
      return 'one frame'
    case 1:
      return 'two frames, equal size'
    case 2:
      return 'two frames, different sizes'
    case 3:
      return 'signaled frame count'
  }
}


/** Remap a step's packet-local bit anchors to the real Ogg fragments.
 *  Packet data is only set when the packet spans pages, so ordinary
 *  contiguous packets never pay for this. */
export function remapOpusStepBits(step: DecodeStep, packet: OggPacketLike): DecodeStep {
  const start = (bit: number): number => oggPacketBitToFileBit(packet, bit)
  const end = (bit: number): number => oggPacketBitToFileBitEnd(packet, bit)
  const mapped = {
    ...step,
    bitStart: start(step.bitStart),
    bitEnd: end(step.bitEnd),
  } as DecodeStep
  if (step.bitFields) {
    mapped.bitFields = step.bitFields.map((field) => ({
      ...field,
      bitStart: start(field.bitStart),
      bitEnd: end(field.bitEnd),
    }))
  }
  return mapped
}

/**
 * Parse one packet's TOC + frame packing. For packets that span Ogg
 * pages, the logical packet bytes are parsed (page headers are not
 * audio), and the yielded steps' bit anchors are remapped to the real
 * file fragments. The TOC keeps packet-local frame offsets plus
 * `packetData`, so the audio decoders read the same logical bytes.
 */
export function* parseOpusPacket(
  bytes: Uint8Array,
  packet: OpusPacketInfo,
): Generator<DecodeStep, OpusPacketResult> {
  const data = packet.data
  const localPacket: OpusPacketInfo = data
    ? { ...packet, start: 0, end: packet.size }
    : packet
  const gen = parseOpusPacketLocal(data ?? bytes, localPacket)
  let next = gen.next()
  while (!next.done) {
    yield data ? remapOpusStepBits(next.value, packet) : next.value
    next = gen.next()
  }
  const result = next.value
  if (result.toc && data) result.toc.packetData = data
  return result
}
