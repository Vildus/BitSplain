/**
 * The Ogg Opus container (RFC 7845): Ogg pages assembled into packets,
 * the OpusHead/OpusTags header packets, and the audio packet index.
 *
 * Eager and cheap by design — no audio decoding happens here. Packet
 * contents decode lazily (the CELT machinery, stage by stage).
 */
import type { DecodeStep, OpusHeadField } from '../steps'
import { OGG_CAPTURE, OGG_HEADER_SIZE, oggCrc32, type OggPageInfo } from '../ogg/decode-ogg'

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

export interface OpusPacketInfo {
  index: number
  /** First byte of the packet (its first page part). */
  start: number
  /** End of the packet (exclusive). */
  end: number
  size: number
  /** Pages this packet spans (inclusive both ends). */
  pageSpan: [number, number]
  /** False when EOF cut the packet mid-way (a lacing-255 run that never ended). */
  complete: boolean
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

/** int64 granulepos as a Number (-1 = none). Safe below 2^53 samples (~136 years). */
function readGranulepos(b: Uint8Array, offset: number): number {
  let value = 0
  for (let i = 7; i >= 0; i--) {
    value = value * 256 + b[offset + i]!
  }
  if (value >= Number.MAX_SAFE_INTEGER) return -1
  return value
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
function* walkPages(bytes: Uint8Array): Generator<DecodeStep, { pages: OggPageInfo[]; packets: OpusPacketInfo[] }> {
  const pages: OggPageInfo[] = []
  const packets: OpusPacketInfo[] = []
  let offset = 0
  let pageIndex = 0
  /** The packet currently being assembled across pages (null = none open). */
  let openPacket: { index: number; start: number; pageStart: number; size: number; lastLacing: number } | null = null

  while (offset < bytes.length) {
    const remaining = bytes.length - offset
    const short = remaining < OGG_HEADER_SIZE
    const captureOk = !short && OGG_CAPTURE.every((c, i) => bytes[offset + i] === c)
    if (!captureOk) {
      yield {
        type: 'decode:error',
        category: 'error',
        bitStart: offset * 8,
        bitEnd: bytes.length * 8,
        stage: 'ogg framing',
        message: `not an Ogg page at byte ${offset} (expected the "OggS" capture pattern)`,
        description: `Ogg framing error: expected "OggS" at byte ${offset}`,
      }
      break
    }
    const version = bytes[offset + 4]!
    if (version !== 0) {
      yield {
        type: 'decode:error',
        category: 'error',
        bitStart: offset * 8,
        bitEnd: bytes.length * 8,
        stage: 'ogg framing',
        message: `unsupported Ogg page version ${version}`,
        description: `Ogg framing error: page version ${version} (only 0 is defined)`,
      }
      break
    }
    const headerType = bytes[offset + 5]!
    const segmentCount = bytes[offset + 26]!
    const pageEnd = offset + OGG_HEADER_SIZE + segmentCount
    if (pageEnd > bytes.length) {
      yield {
        type: 'decode:error',
        category: 'error',
        bitStart: offset * 8,
        bitEnd: bytes.length * 8,
        stage: 'ogg framing',
        message: `page at byte ${offset} declares ${segmentCount} segments but the file ends first`,
        description: `Ogg framing error: truncated segment table at byte ${offset}`,
      }
      break
    }
    const lacing = [...bytes.subarray(offset + OGG_HEADER_SIZE, pageEnd)]
    let payloadSize = 0
    for (const value of lacing) payloadSize += value
    if (pageEnd + payloadSize > bytes.length) {
      yield {
        type: 'decode:error',
        category: 'error',
        bitStart: offset * 8,
        bitEnd: bytes.length * 8,
        stage: 'ogg framing',
        message: `page at byte ${offset} declares ${payloadSize} payload bytes but the file ends first`,
        description: `Ogg framing error: truncated page payload at byte ${offset}`,
      }
      break
    }

    // CRC over the whole page with the checksum field zeroed (a copy —
    // the file bytes are shared, never mutated).
    const view = bytes.subarray(offset, pageEnd + payloadSize)
    const crcStored = readUInt32LE(bytes, offset + 22)
    const crcView = view.slice()
    crcView[22] = 0
    crcView[23] = 0
    crcView[24] = 0
    crcView[25] = 0
    const crcActual = oggCrc32(crcView)
    const crcOk = crcActual === crcStored

    const granulepos = readGranulepos(bytes, offset + 6)
    const continued = (headerType & 0x01) !== 0
    const bos = (headerType & 0x02) !== 0
    const eos = (headerType & 0x04) !== 0

    const page: OggPageInfo = {
      index: pageIndex,
      offset,
      continued,
      bos,
      eos,
      granulepos,
      serial: readUInt32LE(bytes, offset + 14),
      sequence: readUInt32LE(bytes, offset + 18),
      crcOk,
      segmentCount,
      payloadSize,
      payloadOffset: pageEnd,
      end: pageEnd + payloadSize,
      lacing,
    }
    pages.push(page)

    const flagNames = [
      ...(continued ? ['continued'] : []),
      ...(bos ? ['first page'] : []),
      ...(eos ? ['last page'] : []),
    ].join(', ')
    yield {
      type: 'ogg:page',
      category: 'oggContainer',
      bitStart: offset * 8,
      bitEnd: pageEnd * 8,
      pageIndex,
      continued,
      bos,
      eos,
      granulepos,
      serial: page.serial,
      sequence: page.sequence,
      crcOk,
      segmentCount,
      payloadSize,
      payloadOffset: pageEnd,
      description: `Ogg page #${pageIndex}: ${flagNames || 'plain data page'}${granulepos >= 0 ? `, granulepos ${granulepos.toLocaleString()}` : ', no granulepos'}, ${segmentCount} segment(s) → ${payloadSize.toLocaleString()} payload bytes, CRC-32 ${crcOk ? 'matches' : 'MISMATCHES'} (stored ${crcStored.toString(16).padStart(8, '0')}, computed ${crcActual.toString(16).padStart(8, '0')})`,
    }

    // ---- assemble packets from the lacing values ----
    let payloadCursor = pageEnd
    for (const value of lacing) {
      const partStart = payloadCursor
      payloadCursor += value
      if (openPacket === null) {
        openPacket = { index: packets.length, start: partStart, pageStart: pageIndex, size: value, lastLacing: value }
      } else {
        openPacket.size += value
        openPacket.lastLacing = value
      }
      if (value < 255) {
        // The packet ends here.
        const p = openPacket
        const packet: OpusPacketInfo = {
          index: p.index,
          start: p.start,
          end: partStart + value,
          size: p.size,
          pageSpan: [p.pageStart, pageIndex],
          complete: true,
        }
        packets.push(packet)
        yield {
          type: 'ogg:packet',
          category: 'oggContainer',
          bitStart: packet.start * 8,
          bitEnd: packet.end * 8,
          packetIndex: packet.index,
          size: packet.size,
          pageSpan: packet.pageSpan,
          complete: true,
          description: `Packet #${packet.index}: ${packet.size.toLocaleString()} bytes${packet.pageSpan[1] > packet.pageSpan[0] ? ` (spans pages ${packet.pageSpan[0]}–${packet.pageSpan[1]})` : ` (page ${packet.pageSpan[0]})`}`,
        }
        openPacket = null
      }
    }
    // A page whose last lacing is 255 leaves the packet open for the next
    // page; the next page must be flagged "continued".

    offset = pageEnd + payloadSize
    pageIndex++
  }

  // A packet still open at EOF is truncated.
  if (openPacket !== null) {
    const p = openPacket
    packets.push({
      index: p.index,
      start: p.start,
      end: bytes.length,
      size: p.size,
      pageSpan: [p.pageStart, pageIndex - 1],
      complete: false,
    })
  }

  return { pages, packets }
}

/**
 * Parse the Opus container: Ogg pages, the two header packets, and the
 * audio packet index. Audio packets are NOT decoded here.
 */
export function* parseOpusContainer(bytes: Uint8Array): Generator<DecodeStep, OpusContainerResult> {
  const { pages, packets } = yield* walkPages(bytes)

  if (pages.length === 0) {
    return { container: emptyContainer() }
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
  const h = head.start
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
      bitStart: byteOffset * 8,
      bitEnd: (byteOffset + raw.length) * 8,
      field: fld,
      raw,
      value,
      meaning,
      description: `OpusHead: ${meaning}`,
    }
    return step
  }

  const magic = ascii(bytes, h, 8)
  yield field('magic', [...bytes.subarray(h, h + 8)], magic, magic === 'OpusHead' ? 'the OpusHead magic signature' : `NOT the OpusHead magic ("${magic}")`, h)
  headInfo.version = bytes[h + 8]!
  yield field('version', [bytes[h + 8]!], headInfo.version, `version ${headInfo.version} (only 1 is defined)`, h + 8)
  headInfo.channels = bytes[h + 9]!
  yield field('channels', [bytes[h + 9]!], headInfo.channels, `${headInfo.channels} channel${headInfo.channels === 1 ? '' : 's'}`, h + 9)
  headInfo.preSkip = readUInt16LE(bytes, h + 10)
  yield field('pre-skip', [...bytes.subarray(h + 10, h + 12)], headInfo.preSkip, `${headInfo.preSkip.toLocaleString()} samples of decoder delay discarded at the start`, h + 10)
  headInfo.inputSampleRate = readUInt32LE(bytes, h + 12)
  yield field('sample-rate', [...bytes.subarray(h + 12, h + 16)], headInfo.inputSampleRate, `original input was ${headInfo.inputSampleRate.toLocaleString()} Hz (informational — Opus always decodes at 48 kHz)`, h + 12)
  headInfo.outputGain = (readUInt16LE(bytes, h + 16) << 16) >> 16
  yield field('gain', [...bytes.subarray(h + 16, h + 18)], headInfo.outputGain, `output gain ${(headInfo.outputGain / 256).toFixed(2)} dB (Q7.8, applied by the decoder)`, h + 16)
  headInfo.mappingFamily = bytes[h + 18]!
  yield field('mapping-family', [bytes[h + 18]!], headInfo.mappingFamily, headInfo.mappingFamily === 0 ? 'mapping family 0 (mono/stereo, one stream)' : `mapping family ${headInfo.mappingFamily} (multistream)`, h + 18)
  if (headInfo.mappingFamily === 1 || headInfo.mappingFamily === 2) {
    if (head.size >= 21) {
      headInfo.streamCount = bytes[h + 19]!
      yield field('stream-count', [bytes[h + 19]!], headInfo.streamCount!, `${headInfo.streamCount} coded streams`, h + 19)
      headInfo.coupledCount = bytes[h + 20]!
      yield field('coupled-count', [bytes[h + 20]!], headInfo.coupledCount!, `${headInfo.coupledCount} coupled (stereo) streams`, h + 20)
      const mappingBytes = head.size - 21
      if (mappingBytes >= headInfo.channels) {
        headInfo.channelMapping = [...bytes.subarray(h + 21, h + 21 + headInfo.channels)]
        yield field('channel-mapping', [...bytes.subarray(h + 21, h + 21 + headInfo.channels)], headInfo.channelMapping.join(' '), `channel → stream mapping (${mappingBytes} bytes)`, h + 21)
      }
    }
  }

  // ---- packet #1: OpusTags ----
  const tags = packets[1]
  let vendor = ''
  const comments: string[] = []
  let tagsPacketSize = 0
  if (tags && ascii(bytes, tags.start, 8) === 'OpusTags') {
    tagsPacketSize = tags.size
    yield {
      type: 'opus:tags',
      category: 'oggContainer',
      bitStart: tags.start * 8,
      bitEnd: (tags.start + 8) * 8,
      field: 'magic',
      value: 'OpusTags',
      description: 'OpusTags: the comment header magic',
    }
    const t = tags.start
    const vendorLength = readUInt32LE(bytes, t + 8)
    yield {
      type: 'opus:tags',
      category: 'oggContainer',
      bitStart: (t + 8) * 8,
      bitEnd: (t + 12) * 8,
      field: 'vendor-length',
      byteLength: vendorLength,
      description: `OpusTags: vendor string length ${vendorLength} bytes`,
    }
    vendor = ascii(bytes, t + 12, vendorLength)
    yield {
      type: 'opus:tags',
      category: 'oggContainer',
      bitStart: (t + 12) * 8,
      bitEnd: (t + 12 + vendorLength) * 8,
      field: 'vendor',
      value: vendor,
      description: `OpusTags: vendor "${vendor}"`,
    }
    let cursor = t + 12 + vendorLength
    const commentCount = readUInt32LE(bytes, cursor)
    yield {
      type: 'opus:tags',
      category: 'oggContainer',
      bitStart: cursor * 8,
      bitEnd: (cursor + 4) * 8,
      field: 'comment-count',
      value: String(commentCount),
      description: `OpusTags: ${commentCount} comment${commentCount === 1 ? '' : 's'}`,
    }
    cursor += 4
    for (let i = 0; i < commentCount && cursor + 4 <= tags.end; i++) {
      const length = readUInt32LE(bytes, cursor)
      const comment = ascii(bytes, cursor + 4, length)
      comments.push(comment)
      yield {
        type: 'opus:tags',
        category: 'oggContainer',
        bitStart: cursor * 8,
        bitEnd: Math.min(cursor + 4 + length, tags.end) * 8,
        field: 'comment',
        commentIndex: i,
        value: comment,
        description: `OpusTags: comment "${comment.length > 60 ? comment.slice(0, 60) + '…' : comment}"`,
      }
      cursor += 4 + length
    }
  }

  // ---- duration from the last granulepos ----
  let totalSamples = 0
  for (let i = pages.length - 1; i >= 0; i--) {
    const granulepos = pages[i]!.granulepos
    if (granulepos >= 0) {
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
