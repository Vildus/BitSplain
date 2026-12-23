/**
 * FLAC frame header parsing (RFC 9639 §9.1), shared by the eager frame
 * index scan (validation only) and the step-logged segment decoder.
 */
import { MsbBitReader } from './bit-reader'
import { crc8 } from './crc'

export const FLAC_SYNC_FIRST = 0xff

export interface ParsedFrameHeader {
  blockingStrategy: 0 | 1
  blockSize: number
  blockSizeCode: number
  sampleRate: number
  sampleRateCode: number
  channelAssignment: number
  channels: number
  bitDepth: number
  bitDepthCode: number
  /** Frame number (fixed blocking) or first sample number (variable). */
  codedNumber: number
  /** Byte offset just past the header (where subframes begin). */
  headerEnd: number
  /** Header bit length (for step anchoring): end bit position. */
  headerEndBit: number
  crc8Ok: boolean
}

const BLOCK_SIZES: Record<number, number | 'streaminfo' | 'u8' | 'u16'> = {
  0b0000: 'streaminfo',
  0b0001: 192,
  0b0010: 576,
  0b0011: 1152,
  0b0100: 2304,
  0b0101: 4608,
  0b0110: 'u8',
  0b0111: 'u16',
  0b1000: 256,
  0b1001: 512,
  0b1010: 1024,
  0b1011: 2048,
  0b1100: 4096,
  0b1101: 8192,
  0b1110: 16384,
  0b1111: 32768,
}

const SAMPLE_RATES: Record<number, number | 'streaminfo' | 'u8khz' | 'u16hz' | 'u16x10hz'> = {
  0b0000: 'streaminfo',
  0b0001: 88200,
  0b0010: 176400,
  0b0011: 192000,
  0b0100: 8000,
  0b0101: 16000,
  0b0110: 22050,
  0b0111: 24000,
  0b1000: 32000,
  0b1001: 44100,
  0b1010: 48000,
  0b1011: 96000,
  0b1100: 'u8khz',
  0b1101: 'u16hz',
  0b1110: 'u16x10hz',
  // 0b1111 is forbidden.
}

const BIT_DEPTHS: Record<number, number | 'streaminfo'> = {
  0b000: 'streaminfo',
  0b001: 8,
  0b010: 12,
  0b011: -1, // reserved
  0b100: 16,
  0b101: 20,
  0b110: 24,
  0b111: 32,
}

/** UTF-8-like coded number (frame or sample number, up to 36 bits).
 *  The lead byte's leading one bits give the total byte count, so a
 *  110xxxxx lead reads ONE continuation. (The earlier version read one too
 *  many, eating the CRC-8 byte and rejecting every frame whose number
 *  needs two or more bytes — i.e., every file longer than 128 frames.)
 */
export function readCodedNumber(reader: MsbBitReader): number {
  const first = reader.readBits(8)
  if (first < 0x80) return first
  let leadingOnes = 0
  let mask = 0x80
  while (first & mask) {
    leadingOnes++
    mask >>= 1
  }
  if (leadingOnes === 1) throw new Error('invalid coded number lead byte')
  let value = first & (0xff >> (leadingOnes + 1))
  for (let i = 0; i < leadingOnes - 1; i++) {
    const cont = reader.readBits(8)
    if ((cont & 0xc0) !== 0x80) throw new Error('invalid coded number continuation byte')
    value = value * 64 + (cont & 0x3f)
  }
  return value
}

export class FrameHeaderError extends Error {}

/**
 * Parse and CRC-validate a frame header starting at `startByte`.
 * `streamInfo` supplies values the header may refer to.
 * Throws FrameHeaderError on any invalid structure (used to reject false
 * sync candidates during the index scan).
 */
export function parseFrameHeader(
  bytes: Uint8Array,
  startByte: number,
  endByte: number,
  streamInfo: { sampleRate: number; bitDepth: number; channels: number; maxBlockSize: number },
): ParsedFrameHeader {
  const reader = new MsbBitReader(bytes, startByte, endByte, 'FLAC')

  const sync = reader.readBits(14)
  if (sync !== 0b11111111111110) throw new FrameHeaderError('sync code mismatch')
  const reserved = reader.readBit()
  if (reserved !== 0) throw new FrameHeaderError('reserved header bit set')
  const blockingStrategy = reader.readBit() as 0 | 1

  const blockSizeCode = reader.readBits(4)
  const sampleRateCode = reader.readBits(4)
  const channelAssignment = reader.readBits(4)
  if (channelAssignment >= 0b1011) throw new FrameHeaderError('invalid channel assignment')
  const channels =
    channelAssignment <= 7 ? channelAssignment + 1 : 2
  const bitDepthCode = reader.readBits(3)
  const reserved2 = reader.readBit()
  if (reserved2 !== 0) throw new FrameHeaderError('reserved header bit set')

  const codedNumber = readCodedNumber(reader)

  let blockSize = BLOCK_SIZES[blockSizeCode]
  if (blockSize === 'streaminfo') {
    blockSize = streamInfo.maxBlockSize
    if (!blockSize) throw new FrameHeaderError('block size refers to an unknown streaminfo value')
  } else if (blockSize === 'u8') {
    blockSize = reader.readBits(8) + 1
  } else if (blockSize === 'u16') {
    blockSize = reader.readBits(16) + 1
  }

  const rate = SAMPLE_RATES[sampleRateCode] as number | string
  let sampleRate: number
  if (typeof rate === 'number') {
    sampleRate = rate
  } else if (rate === 'streaminfo') {
    sampleRate = streamInfo.sampleRate
    if (!sampleRate) throw new FrameHeaderError('sample rate refers to an unknown streaminfo value')
  } else if (rate === 'u8khz') {
    sampleRate = reader.readBits(8) * 1000
  } else if (rate === 'u16hz') {
    sampleRate = reader.readBits(16)
  } else {
    sampleRate = reader.readBits(16) * 10
  }

  const depth = BIT_DEPTHS[bitDepthCode] as number | string
  let bitDepth: number
  if (depth === 'streaminfo') {
    bitDepth = streamInfo.bitDepth
    if (!bitDepth) throw new FrameHeaderError('bit depth refers to an unknown streaminfo value')
  } else if (depth === -1) {
    throw new FrameHeaderError('reserved bit depth code')
  } else {
    bitDepth = depth as number
  }

  const headerEndBit = reader.position
  const headerEnd = (headerEndBit + 7) >> 3
  const expected = bytes[headerEnd]!
  const actual = crc8(bytes, startByte, headerEnd)

  return {
    blockingStrategy,
    blockSize,
    blockSizeCode,
    sampleRate,
    sampleRateCode,
    channelAssignment,
    channels,
    bitDepth,
    bitDepthCode,
    codedNumber,
    headerEnd,
    headerEndBit,
    crc8Ok: expected === actual,
  }
}
