/**
 * Shared Ogg page/packet framing (RFC 3533), extracted from the Opus
 * container so every Ogg codec sees the same honest packet model.
 *
 * A packet is NOT necessarily contiguous in the file: when its lacing
 * continues onto another page, the next page's header + segment table sit
 * between the packet's parts. `parts` records the real payload fragments;
 * `readOggPacketBytes` assembles the logical packet, and
 * `oggPacketBitToFileBit` maps packet-local bit positions back to file
 * positions for the bit-stream view.
 */
import type { DecodeStep } from '../steps'
import {
  OGG_CAPTURE,
  OGG_HEADER_SIZE,
  oggCrc32,
  type OggPageInfo,
} from './decode-ogg'

export interface OggPacketPart {
  pageIndex: number
  /** First payload byte of this fragment. */
  start: number
  /** Exclusive end of this fragment. */
  end: number
}

export interface OggPacketInfo {
  /** Packet index within the selected logical stream (headers included). */
  index: number
  /** First payload byte of the first fragment (for display only). */
  start: number
  /** Exclusive end of the last fragment (for display only). */
  end: number
  /** Sum of fragment sizes — page headers are NOT part of the packet. */
  size: number
  /** Pages this packet spans (inclusive both ends). */
  pageSpan: [number, number]
  /** False when EOF cut the packet mid-lacing. */
  complete: boolean
  /** The real payload fragments, in order. */
  parts: OggPacketPart[]
  /** The logical stream serial this packet belongs to. */
  serial: number
}

export interface OggWalkResult {
  pages: OggPageInfo[]
  packets: OggPacketInfo[]
  /** Every serial seen on a BOS page (multiplexed streams have >1). */
  serials: number[]
  /** The serial whose packets were assembled. */
  selectedSerial: number
}

function readUInt32LE(b: Uint8Array, offset: number): number {
  return (b[offset]! | (b[offset + 1]! << 8) | (b[offset + 2]! << 16) | (b[offset + 3]! << 24)) >>> 0
}

/** int64 granulepos as a Number (-1 = no position). Ogg stores a
 *  signed 64-bit value; negative values other than -1 are meaningful
 *  for streams whose first PCM sample sits before time zero. */
function readGranulepos(b: Uint8Array, offset: number): number {
  let raw = 0n
  for (let i = 7; i >= 0; i--) raw = (raw << 8n) | BigInt(b[offset + i]!)
  if (raw >= 1n << 63n) raw -= 1n << 64n
  if (raw > BigInt(Number.MAX_SAFE_INTEGER) || raw < BigInt(Number.MIN_SAFE_INTEGER)) return -1
  return Number(raw)
}

/**
 * Walk every Ogg page, yielding one step per page and one per completed
 * packet of the selected logical stream. The selected serial defaults to
 * the first BOS page's serial (or the first page's serial when no BOS is
 * present), matching the single-stream assumption of the existing app.
 */
export function* walkOggPackets(
  bytes: Uint8Array,
  options: { serial?: number } = {},
): Generator<DecodeStep, OggWalkResult> {
  const pages: OggPageInfo[] = []
  const packets: OggPacketInfo[] = []
  const serials: number[] = []
  let selectedSerial = options.serial ?? -1
  const lastSequence = new Map<number, number>()
  let offset = 0
  let pageIndex = 0
  // After a sequence gap, a continued page's first packet began in the
  // missing page; skip its lacing until a fresh (non-continued) page.
  let skipSelectedPackets = false
  let openPacket:
    | {
        index: number
        serial: number
        parts: OggPacketPart[]
        size: number
        pageStart: number
      }
    | null = null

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
    const serial = readUInt32LE(bytes, offset + 14)
    if (bos && !serials.includes(serial)) serials.push(serial)
    if (selectedSerial < 0 && (bos || pageIndex === 0)) selectedSerial = serial
    const sequence = readUInt32LE(bytes, offset + 18)
    const previousSequence = lastSequence.get(serial)
    const sequenceGap =
      previousSequence !== undefined && sequence !== ((previousSequence + 1) >>> 0)
    lastSequence.set(serial, sequence)
    if (sequenceGap) {
      yield {
        type: 'decode:error',
        category: 'error',
        bitStart: offset * 8,
        bitEnd: pageEnd * 8,
        stage: 'ogg framing',
        message: `page ${pageIndex} has sequence ${sequence} after ${previousSequence} — a page is missing`,
        description: `Ogg framing error: page ${pageIndex} sequence jumps ${previousSequence} → ${sequence}`,
      }
      if (serial === selectedSerial) {
        // The packet bytes are no longer trustworthy across the gap.
        if (openPacket !== null) {
          const dataParts = openPacket.parts.filter((part) => part.end > part.start)
          const firstPart = openPacket.parts[0]!
          const partial: OggPacketInfo = {
            index: openPacket.index,
            start: firstPart.start,
            end: dataParts[dataParts.length - 1]?.end ?? firstPart.end,
            size: openPacket.size,
            pageSpan: [openPacket.pageStart, pageIndex - 1],
            complete: false,
            parts: openPacket.parts,
            serial,
          }
          packets.push(partial)
          yield {
            type: 'ogg:packet',
            category: 'oggContainer',
            bitStart: partial.start * 8,
            bitEnd: partial.end * 8,
            packetIndex: partial.index,
            size: partial.size,
            pageSpan: partial.pageSpan,
            complete: false,
            description: `Packet #${partial.index}: TRUNCATED by a page sequence gap (${partial.size.toLocaleString()} bytes present)`,
          }
          openPacket = null
        }
        skipSelectedPackets = continued
      }
    }

    const page: OggPageInfo = {
      index: pageIndex,
      offset,
      continued,
      bos,
      eos,
      granulepos,
      serial,
      sequence,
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
      description: `Ogg page #${pageIndex}: ${flagNames || 'plain data page'}${granulepos !== -1 ? `, granulepos ${granulepos.toLocaleString()}` : ', no granulepos'}, ${segmentCount} segment(s) → ${payloadSize.toLocaleString()} payload bytes, CRC-32 ${crcOk ? 'matches' : 'MISMATCHES'} (stored ${crcStored.toString(16).padStart(8, '0')}, computed ${crcActual.toString(16).padStart(8, '0')})`,
    }

    if (serial === selectedSerial) {
      if (skipSelectedPackets) {
        if (continued) {
          offset = pageEnd + payloadSize
          pageIndex++
          continue
        }
        skipSelectedPackets = false
      }
      if (continued && openPacket === null) {
        yield {
          type: 'decode:error',
          category: 'error',
          bitStart: offset * 8,
          bitEnd: pageEnd * 8,
          stage: 'ogg framing',
          message: `page ${pageIndex} is marked continued but no packet is open`,
          description: `Ogg framing error: page ${pageIndex} continues a packet that was never started`,
        }
        skipSelectedPackets = true
      } else if (!continued && openPacket !== null) {
        yield {
          type: 'decode:error',
          category: 'error',
          bitStart: offset * 8,
          bitEnd: pageEnd * 8,
          stage: 'ogg framing',
          message: `page ${pageIndex} does not continue the packet left open by the previous page`,
          description: `Ogg framing error: page ${pageIndex} should carry the continued-packet flag`,
        }
        // Keep the bytes that did arrive as an explicitly incomplete
        // packet — silently dropping them loses data the user can see.
        const dataParts = openPacket.parts.filter((part) => part.end > part.start)
        const firstPart = openPacket.parts[0]!
        const partial: OggPacketInfo = {
          index: openPacket.index,
          start: firstPart.start,
          end: dataParts[dataParts.length - 1]?.end ?? firstPart.end,
          size: openPacket.size,
          pageSpan: [openPacket.pageStart, pageIndex - 1],
          complete: false,
          parts: openPacket.parts,
          serial,
        }
        packets.push(partial)
        yield {
          type: 'ogg:packet',
          category: 'oggContainer',
          bitStart: partial.start * 8,
          bitEnd: partial.end * 8,
          packetIndex: partial.index,
          size: partial.size,
          pageSpan: partial.pageSpan,
          complete: false,
          description: `Packet #${partial.index}: TRUNCATED (${partial.size.toLocaleString()} bytes present)`,
        }
        openPacket = null
      }

      if (skipSelectedPackets) {
        offset = pageEnd + payloadSize
        pageIndex++
        continue
      }

      let payloadCursor = pageEnd
      for (const value of lacing) {
        const partStart = payloadCursor
        payloadCursor += value
        if (openPacket === null) {
          openPacket = { index: packets.length, serial, parts: [], size: 0, pageStart: pageIndex }
        }
        openPacket.parts.push({ pageIndex, start: partStart, end: partStart + value })
        openPacket.size += value
        if (value < 255) {
          // A zero lacing value on a fresh page ends the packet at the
          // previous page's payload end, not after this page's header.
          const dataParts = openPacket.parts.filter((part) => part.end > part.start)
          const firstPart = openPacket.parts[0]!
          const packet: OggPacketInfo = {
            index: openPacket.index,
            start: firstPart.start,
            end: dataParts[dataParts.length - 1]?.end ?? firstPart.end,
            size: openPacket.size,
            pageSpan: [openPacket.pageStart, pageIndex],
            complete: true,
            parts: openPacket.parts,
            serial,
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
    }

    offset = pageEnd + payloadSize
    pageIndex++
  }

  if (openPacket !== null) {
    const dataParts = openPacket.parts.filter((part) => part.end > part.start)
    const firstPart = openPacket.parts[0]!
    const packet: OggPacketInfo = {
      index: openPacket.index,
      start: firstPart.start,
      end: dataParts[dataParts.length - 1]?.end ?? firstPart.end,
      size: openPacket.size,
      pageSpan: [openPacket.pageStart, pageIndex - 1],
      complete: false,
      parts: openPacket.parts,
      serial: openPacket.serial,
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
      complete: false,
      description: `Packet #${packet.index}: TRUNCATED at EOF (${packet.size.toLocaleString()} bytes present)`,
    }
  }

  return { pages, packets, serials, selectedSerial }
}

/** The logical packet bytes (page headers are removed). Zero-copy when
 *  the packet occupies one contiguous fragment, which is the common case. */
export type OggPacketLike = Omit<OggPacketInfo, 'parts' | 'serial'> & {
  parts?: OggPacketPart[]
  serial?: number
}

function partsOf(packet: OggPacketLike): OggPacketPart[] {
  return packet.parts && packet.parts.length > 0
    ? packet.parts
    : [{ pageIndex: packet.pageSpan[0], start: packet.start, end: packet.end }]
}

export function readOggPacketBytes(bytes: Uint8Array, packet: OggPacketLike): Uint8Array {
  const parts = partsOf(packet)
  if (parts.length === 1) {
    const part = parts[0]!
    return bytes.subarray(part.start, part.end)
  }
  const out = new Uint8Array(packet.size)
  let at = 0
  for (const part of parts) {
    out.set(bytes.subarray(part.start, part.end), at)
    at += part.end - part.start
  }
  return out
}

/** Map a packet-local bit position (LSB-first numbering) to the file bit
 *  position of the fragment that contains it. Positions exactly at the
 *  packet end map just past its last fragment. */
export function oggPacketBitToFileBit(packet: OggPacketLike, localBit: number): number {
  const parts = partsOf(packet)
  let base = 0
  for (const part of parts) {
    const bits = (part.end - part.start) * 8
    if (localBit < base + bits) return part.start * 8 + (localBit - base)
    base += bits
  }
  const last = [...parts].reverse().find((part) => part.end > part.start) ?? parts[0]
  return last ? last.end * 8 : 0
}

/** Map an EXCLUSIVE packet-local bit end to a file bit. The bit before
 *  `localBit` is located first, so an end exactly at a fragment boundary
 *  lands at the end of the previous fragment — not after the next page's
 *  header. */
export function oggPacketBitToFileBitEnd(
  packet: OggPacketLike,
  localBit: number,
): number {
  if (localBit <= 0) return oggPacketBitToFileBit(packet, 0)
  return oggPacketBitToFileBit(packet, localBit - 1) + 1
}
