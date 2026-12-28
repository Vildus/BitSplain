/** A Vorbis packet's logical bytes plus the map from packet-local bits
 *  to absolute file bits (Ogg packets can span page headers). */
import {
  readOggPacketBytes,
  oggPacketBitToFileBit,
  oggPacketBitToFileBitEnd,
  type OggPacketInfo,
} from '../ogg/packets'

export interface VorbisPacketSource {
  /** Transport packet index (headers included for native Ogg). */
  index: number
  data: Uint8Array
  byteStart: number
  size: number
  complete: boolean
  pageSpan: [number, number]
  /** File bit position of a packet-local bit (the first bit of a field). */
  bitAt: (localBit: number) => number
  /** File bit position just past a packet-local bit range's last bit. */
  bitEndAt: (localBit: number) => number
}

export function sourceFromOggPacket(bytes: Uint8Array, packet: OggPacketInfo): VorbisPacketSource {
  return {
    index: packet.index,
    data: readOggPacketBytes(bytes, packet),
    byteStart: packet.start,
    size: packet.size,
    complete: packet.complete,
    pageSpan: packet.pageSpan,
    bitAt: (localBit) => oggPacketBitToFileBit(packet, localBit),
    bitEndAt: (localBit) => oggPacketBitToFileBitEnd(packet, localBit),
  }
}

export function sourceFromRange(
  bytes: Uint8Array,
  start: number,
  end: number,
  index: number,
): VorbisPacketSource {
  return {
    index,
    data: bytes.subarray(start, end),
    byteStart: start,
    size: end - start,
    complete: true,
    pageSpan: [0, 0],
    bitAt: (localBit) => start * 8 + localBit,
    bitEndAt: (localBit) => start * 8 + localBit,
  }
}
