/**
 * The Ogg Opus container (RFC 7845): Ogg pages assembled into packets,
 * the OpusHead/OpusTags header packets, and the audio packet index.
 *
 * Eager and cheap by design — no audio decoding happens here. Packet
 * contents decode lazily (the CELT machinery, stage by stage).
 */
import type { DecodeStep, OpusHeadField } from '../steps'
import type { OggPageInfo } from '../ogg/decode-ogg'
import {
  walkOggPackets,
  readOggPacketBytes,
  oggPacketBitToFileBit,
  oggPacketBitToFileBitEnd,
  type OggPacketInfo,
  type OggPacketPart,
} from '../ogg/packets'

export interface OpusHeadInfo {
  version: number
  channels: number
  /** Samples discarded at the decoder start (decoder delay). */
  preSkip: number
  /** The input (original) sample rate — informational only. */
  inputSampleRate: number
  /** Output gain in Q7.8 dB, applied by the decoder. */
  outputGain: number
  mappingFamily: number
  /** Family 1: stream count / coupled count / per-channel mapping. */
  streamCount?: number
  coupledCount?: number
  channelMapping?: number[]
}

/** The honest scope limit for multistream Opus. Mapping family 0
 *  (mono/stereo, one coded stream) is fully decoded; families 1/2
 *  need per-stream decode + channel mapping, which is not implemented
 *  — decoding them as independent channels would be a lie. */
export function opusMappingSupportError(head: OpusHeadInfo): string | null {
  if (head.mappingFamily !== 1 && head.mappingFamily !== 2) return null
  const streams = head.streamCount ?? '?'
  const coupled = head.coupledCount ?? '?'
  return `Opus mapping family ${head.mappingFamily} (multistream: ${streams} coded streams, ${coupled} coupled) is not decoded yet — only family 0 (mono/stereo) is supported`
}

export interface OpusPacketInfo extends Omit<OggPacketInfo, 'parts' | 'serial'> {
  /** Real payload fragments (present for packets from the Ogg walker). */
  parts?: OggPacketPart[]
  serial?: number
  /** Logical packet bytes, set only when the packet spans Ogg pages.
   *  Frame offsets are then local to this buffer (0..size). */
  data?: Uint8Array
}

export interface OpusContainer {
  pages: OggPageInfo[]
  head: OpusHeadInfo
  vendor: string
  comments: string[]
  /** ALL packets (0 = OpusHead, 1 = OpusTags, 2+ = audio). */
  packets: OpusPacketInfo[]
  /** The audio packets (indices match `packets` — headers excluded). */
  audioPackets: OpusPacketInfo[]
  /** Total samples at 48 kHz (last granulepos − pre-skip, best effort). */
  totalSamples: number
  /** Header packet sizes, for the overview. */
  headPacketSize: number
  tagsPacketSize: number
}

export interface OpusContainerResult {
  container: OpusContainer
}

function readUInt16LE(b: Uint8Array, offset: number): number {
  return (b[offset]! | (b[offset + 1]! << 8)) >>> 0
}

function readUInt32LE(b: Uint8Array, offset: number): number {
  return (b[offset]! | (b[offset + 1]! << 8) | (b[offset + 2]! << 16) | (b[offset + 3]! << 24)) >>> 0
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
  // A comment can be a multi-megabyte cover-art payload
  // (METADATA_BLOCK_PICTURE). Spreading it into String.fromCharCode
  // exceeds the engine's argument limit — convert in bounded chunks.
  const part = bytes.subarray(start, start + length)
  const chunks: string[] = []
  const CHUNK = 0x8000
  for (let i = 0; i < part.length; i += CHUNK) {
    chunks.push(String.fromCharCode(...part.subarray(i, i + CHUNK)))
  }
  return chunks.join('')
}

/** Walk every Ogg page, yielding a step per page and collecting packets. */
function* walkPages(
  bytes: Uint8Array,
): Generator<
  DecodeStep,
  { pages: OggPageInfo[]; packets: OpusPacketInfo[]; serials: number[]; selectedSerial: number }
> {
  // The shared Ogg walker owns page/packet framing now (it records the
  // real payload fragments of packets that span pages). Opus keeps its
  // own header/audio semantics above it.
  const gen = walkOggPackets(bytes)
  let next = gen.next()
  while (!next.done) {
    yield next.value
    next = gen.next()
  }
  return {
    pages: next.value.pages,
    packets: next.value.packets,
    serials: next.value.serials,
    selectedSerial: next.value.selectedSerial,
  }
}

export function* parseOpusContainer(bytes: Uint8Array): Generator<DecodeStep, OpusContainerResult> {
  const { pages, packets, serials, selectedSerial } = yield* walkPages(bytes)

  if (pages.length === 0) {
    return { container: emptyContainer() }
  }
  if (serials.length > 1) {
    throw new Error(
      `multiplexed Ogg (${serials.length} logical streams) is not supported — only single-stream Ogg is decoded`,
    )
  }
  // Attach logical bytes to packets that span pages. Frame offsets in
  // the TOC are then packet-local; the decoder remaps step anchors back
  // to the real file fragments.
  for (const packet of packets) {
    const parts = packet.parts ?? []
    let fragmented = false
    for (let i = 1; i < parts.length; i++) {
      if (parts[i]!.start !== parts[i - 1]!.end) {
        fragmented = true
        break
      }
    }
    if (fragmented) packet.data = readOggPacketBytes(bytes, packet)
  }

  // ---- packet #0 must be OpusHead ----
  const head = packets[0]
  const headInfo: OpusHeadInfo = {
    version: 1,
    channels: 0,
    preSkip: 0,
    inputSampleRate: 48000,
    outputGain: 0,
    mappingFamily: 0,
  }
  if (!head || head.size < 19) {
    yield {
      type: 'decode:error',
      category: 'error',
      bitStart: pages[0]!.payloadOffset * 8,
      bitEnd: bytes.length * 8,
      stage: 'opus header',
      message: 'the first packet is not a valid OpusHead',
      description: 'Opus container error: the first packet must be an OpusHead of at least 19 bytes',
    }
    return { container: { ...emptyContainer(), pages } }
  }
  // The packet is a logical byte string: page headers between its
  // fragments are NOT part of OpusHead.
  const headData = readOggPacketBytes(bytes, head)
  const h = 0
  const hbit = (localByte: number): number => oggPacketBitToFileBit(head, localByte * 8)
  const hbitEnd = (localByte: number): number => oggPacketBitToFileBitEnd(head, localByte * 8)
  const field = (
    fld: OpusHeadField,
    raw: number[],
    value: number | string,
    meaning: string,
    byteOffset: number,
  ) => {
    const step: DecodeStep = {
      type: 'opus:head-field',
      category: 'oggContainer',
      bitStart: hbit(byteOffset),
      bitEnd: hbitEnd(byteOffset + raw.length),
      field: fld,
      raw,
      value,
      meaning,
      description: `OpusHead: ${meaning}`,
    }
    return step
  }

  const magic = ascii(headData, h, 8)
  yield field('magic', [...headData.subarray(h, h + 8)], magic, magic === 'OpusHead' ? 'the OpusHead magic signature' : `NOT the OpusHead magic ("${magic}")`, h)
  headInfo.version = headData[h + 8]!
  yield field('version', [headData[h + 8]!], headInfo.version, `version ${headInfo.version} (only 1 is defined)`, h + 8)
  headInfo.channels = headData[h + 9]!
  yield field('channels', [headData[h + 9]!], headInfo.channels, `${headInfo.channels} channel${headInfo.channels === 1 ? '' : 's'}`, h + 9)
  headInfo.preSkip = readUInt16LE(headData, h + 10)
  yield field('pre-skip', [...headData.subarray(h + 10, h + 12)], headInfo.preSkip, `${headInfo.preSkip.toLocaleString()} samples of decoder delay discarded at the start`, h + 10)
  headInfo.inputSampleRate = readUInt32LE(headData, h + 12)
  yield field('sample-rate', [...headData.subarray(h + 12, h + 16)], headInfo.inputSampleRate, `original input was ${headInfo.inputSampleRate.toLocaleString()} Hz (informational — Opus always decodes at 48 kHz)`, h + 12)
  headInfo.outputGain = (readUInt16LE(headData, h + 16) << 16) >> 16
  yield field('gain', [...headData.subarray(h + 16, h + 18)], headInfo.outputGain, `output gain ${(headInfo.outputGain / 256).toFixed(2)} dB (Q7.8, applied by the decoder)`, h + 16)
  headInfo.mappingFamily = headData[h + 18]!
  yield field('mapping-family', [headData[h + 18]!], headInfo.mappingFamily, headInfo.mappingFamily === 0 ? 'mapping family 0 (mono/stereo, one stream)' : `mapping family ${headInfo.mappingFamily} (multistream)`, h + 18)
  if (headInfo.mappingFamily === 1 || headInfo.mappingFamily === 2) {
    if (head.size >= 21) {
      headInfo.streamCount = headData[h + 19]!
      yield field('stream-count', [headData[h + 19]!], headInfo.streamCount, `${headInfo.streamCount} coded streams`, h + 19)
      headInfo.coupledCount = headData[h + 20]!
      yield field('coupled-count', [headData[h + 20]!], headInfo.coupledCount, `${headInfo.coupledCount} coupled (stereo) streams`, h + 20)
      const mappingBytes = head.size - 21
      if (mappingBytes >= headInfo.channels) {
        headInfo.channelMapping = [...headData.subarray(h + 21, h + 21 + headInfo.channels)]
        yield field('channel-mapping', [...headData.subarray(h + 21, h + 21 + headInfo.channels)], headInfo.channelMapping.join(' '), `channel → stream mapping (${mappingBytes} bytes)`, h + 21)
      }
    }
  }

  // ---- packet #1: OpusTags ----
  const tags = packets[1]
  let vendor = ''
  const comments: string[] = []
  let tagsPacketSize = 0
  if (tags) {
    const tagsData = readOggPacketBytes(bytes, tags)
    const t = 0
    const tbit = (localByte: number): number => oggPacketBitToFileBit(tags, localByte * 8)
    const tbitEnd = (localByte: number): number => oggPacketBitToFileBitEnd(tags, localByte * 8)
    if (ascii(tagsData, t, 8) === 'OpusTags') {
      tagsPacketSize = tags.size
      yield {
        type: 'opus:tags',
        category: 'oggContainer',
        bitStart: tbit(t),
        bitEnd: tbitEnd(t + 8),
        field: 'magic',
        value: 'OpusTags',
        description: 'OpusTags: the comment header magic',
      }
      const vendorLength = readUInt32LE(tagsData, t + 8)
      yield {
        type: 'opus:tags',
        category: 'oggContainer',
        bitStart: tbit(t + 8),
        bitEnd: tbitEnd(t + 12),
        field: 'vendor-length',
        byteLength: vendorLength,
        description: `OpusTags: vendor string length ${vendorLength} bytes`,
      }
      vendor = ascii(tagsData, t + 12, vendorLength)
      yield {
        type: 'opus:tags',
        category: 'oggContainer',
        bitStart: tbit(t + 12),
        bitEnd: tbitEnd(t + 12 + vendorLength),
        field: 'vendor',
        value: vendor,
        description: `OpusTags: vendor "${vendor}"`,
      }
      let cursor = t + 12 + vendorLength
      const commentCount = readUInt32LE(tagsData, cursor)
      yield {
        type: 'opus:tags',
        category: 'oggContainer',
        bitStart: tbit(cursor),
        bitEnd: tbitEnd(cursor + 4),
        field: 'comment-count',
        value: String(commentCount),
        description: `OpusTags: ${commentCount} comment${commentCount === 1 ? '' : 's'}`,
      }
      cursor += 4
      for (let i = 0; i < commentCount && cursor + 4 <= tagsData.length; i++) {
        const length = readUInt32LE(tagsData, cursor)
        const comment = ascii(tagsData, cursor + 4, length)
        comments.push(comment)
        yield {
          type: 'opus:tags',
          category: 'oggContainer',
          bitStart: tbit(cursor),
          bitEnd: tbitEnd(Math.min(cursor + 4 + length, tagsData.length)),
          field: 'comment',
          commentIndex: i,
          value: comment,
          description: `OpusTags: comment "${comment.length > 60 ? comment.slice(0, 60) + '…' : comment}"`,
        }
        cursor += 4 + length
      }
    }
  }

  // ---- duration from the last granulepos ----
  let totalSamples = 0
  for (let i = pages.length - 1; i >= 0; i--) {
    const page = pages[i]!
    if (page.serial !== selectedSerial) continue
    const granulepos = page.granulepos
    if (granulepos !== -1) {
      totalSamples = Math.max(0, granulepos - headInfo.preSkip)
      break
    }
  }

  return {
    container: {
      pages,
      head: headInfo,
      vendor,
      comments,
      // ALL packets (0 = OpusHead, 1 = OpusTags, 2+ = audio) — indices
      // match the ogg:packet steps; the model slices the audio ones.
      packets,
      audioPackets: packets.slice(2),
      totalSamples,
      headPacketSize: head.size,
      tagsPacketSize,
    },
  }
}

function emptyContainer(): OpusContainer {
  return {
    pages: [],
    head: { version: 0, channels: 0, preSkip: 0, inputSampleRate: 0, outputGain: 0, mappingFamily: 0 },
    vendor: '',
    comments: [],
    packets: [],
    audioPackets: [],
    totalSamples: 0,
    headPacketSize: 0,
    tagsPacketSize: 0,
  }
}
