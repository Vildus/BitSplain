/**
 * Ogg page framing (RFC 3533): capture pattern, header flags, granulepos,
 * serial, sequence, CRC-32 (the MPEG-2 polynomial — 0x04C11DB7, MSB-first,
 * init 0, no reflection, no final xor), and the segment/lacing table that
 * packets are assembled from.
 */

/** CRC-32/MPEG-2 lookup table (the Ogg checksum). */
const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let r = i << 24
    for (let k = 0; k < 8; k++) {
      r = (r << 1) ^ (r & 0x80000000 ? 0x04c11db7 : 0)
    }
    table[i] = r >>> 0
  }
  return table
})()

/**
 * The Ogg page checksum over `bytes` — computed with the CRC field (bytes
 * 22-25) ZEROED, as the spec requires.
 */
export function oggCrc32(bytes: Uint8Array): number {
  let crc = 0
  for (let i = 0; i < bytes.length; i++) {
    crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ bytes[i]!) & 0xff]!) >>> 0
  }
  return crc >>> 0
}

export const OGG_CAPTURE = [0x4f, 0x67, 0x67, 0x53] as const // "OggS"

/** Fixed page header size: capture + version + flags + 20 bytes + seg count. */
export const OGG_HEADER_SIZE = 27

export interface OggPageInfo {
  index: number
  offset: number
  continued: boolean
  bos: boolean
  eos: boolean
  /** -1 when the page carries no granulepos. */
  granulepos: number
  serial: number
  sequence: number
  crcOk: boolean
  segmentCount: number
  /** Total payload bytes the segment table declares. */
  payloadSize: number
  /** File offset of the payload (just past the segment table). */
  payloadOffset: number
  /** End of the page's payload (exclusive file offset). */
  end: number
  /** Lacing values < 255 terminate a packet at this page. */
  lacing: number[]
}
