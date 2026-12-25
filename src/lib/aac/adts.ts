/**
 * ADTS (ISO/IEC 13818-7 §6 / 14496-3) framing for AAC. The header is
 * parsed field-by-field into steps; raw_data_blocks stay as byte ranges
 * so the same AAC core decoder can serve ADTS and MP4/MKV access units.
 */
import type { DecodeStep, StepBitField } from '../steps'
import { AAC_SAMPLE_RATES } from './tables'
import { AacBitReader } from './bit-reader'
import { adtsConfig, type AacConfig, type ParsedAudioSpecificConfig } from './config'
import { decodeRawDataBlock, initialAacDecodeState } from './syntax'

export interface AdtsHeader {
  frameIndex: number
  byteStart: number
  /** First payload byte after the header (including positions/CRC). */
  payloadStart: number
  byteEnd: number
  mpegId: number
  protectionAbsent: boolean
  profile: number
  sampleRateIndex: number
  sampleRateHz: number
  channelConfiguration: number
  frameLengthBytes: number
  bufferFullness: number
  numRawDataBlocks: number
  /** Byte offsets of each additional raw_data_block (protected streams). */
  blockPositions: number[]
  parsedConfig: ParsedAudioSpecificConfig
}

export interface AdtsFrame {
  header: AdtsHeader
  /** The raw_data_block byte ranges (without transport CRC words).
   *  `byteStart` is the block's first byte. */
  blocks: { byteStart: number; byteEnd: number; blockIndex: number }[]
}

export interface ParsedAdts {
  frames: AdtsFrame[]
  steps: DecodeStep[]
  config: AacConfig | null
  error?: string
  /** Non-fatal resynchronization / trailing-junk notes. */
  warning?: string
}

function headerStep(h: AdtsHeader): DecodeStep {
  const at = h.byteStart * 8
  const fields: StepBitField[] = [
    { group: 'adts', role: 'structure', bitStart: at, bitEnd: at + 12, label: 'syncword = 0xFFF' },
    { group: 'adts', role: 'structure', bitStart: at + 12, bitEnd: at + 13, label: `ID = ${h.mpegId}` },
    { group: 'adts', role: 'structure', bitStart: at + 15, bitEnd: at + 16, label: `protection_absent = ${h.protectionAbsent ? 1 : 0}` },
    { group: 'adts', role: 'argument', bitStart: at + 16, bitEnd: at + 18, label: `profile = ${h.profile} (AAC object type ${h.profile + 1})` },
    { group: 'adts', role: 'argument', bitStart: at + 18, bitEnd: at + 22, label: `sampling_frequency_index = ${h.sampleRateIndex} (${h.sampleRateHz.toLocaleString()} Hz)` },
    { group: 'adts', role: 'structure', bitStart: at + 22, bitEnd: at + 23, label: 'private_bit (ignored)' },
    { group: 'adts', role: 'argument', bitStart: at + 23, bitEnd: at + 26, label: `channel_configuration = ${h.channelConfiguration}` },
    { group: 'adts', role: 'structure', bitStart: at + 26, bitEnd: at + 27, label: 'original/copy' },
    { group: 'adts', role: 'structure', bitStart: at + 27, bitEnd: at + 28, label: 'home' },
    { group: 'adts', role: 'structure', bitStart: at + 28, bitEnd: at + 29, label: 'copyright_identification_bit' },
    { group: 'adts', role: 'structure', bitStart: at + 29, bitEnd: at + 30, label: 'copyright_identification_start' },
    { group: 'adts', role: 'argument', bitStart: at + 30, bitEnd: at + 43, label: `aac_frame_length = ${h.frameLengthBytes} bytes` },
    { group: 'adts', role: 'argument', bitStart: at + 43, bitEnd: at + 54, label: `adts_buffer_fullness = ${h.bufferFullness}` },
    { group: 'adts', role: 'argument', bitStart: at + 54, bitEnd: at + 56, label: `number_of_raw_data_blocks_in_frame = ${h.numRawDataBlocks - 1}` },
  ]
  if (!h.protectionAbsent) {
    // Protected multi-block frames carry raw_data_block_position[i]
    // words before the header CRC; single-block frames carry only the
    // header CRC (adts_error_check).
    for (let i = 0; i < h.blockPositions.length; i++) {
      const start = at + 56 + i * 16
      fields.push({
        group: 'adts',
        role: 'argument',
        bitStart: start,
        bitEnd: start + 16,
        label: `raw_data_block_position[${i + 1}] = ${h.blockPositions[i]} B from the first raw_data_block`,
      })
    }
    const crcStart = at + 56 + h.blockPositions.length * 16
    fields.push({
      group: 'adts',
      role: 'structure',
      bitStart: crcStart,
      bitEnd: crcStart + 16,
      label: 'header crc_check (16 bits, not verified)',
    })
  }
  return {
    type: 'aac:adts-header',
    category: 'aacContainer',
    bitStart: at,
    bitEnd: h.payloadStart * 8,
    frameIndex: h.frameIndex,
    mpegId: h.mpegId,
    profile: h.profile,
    sampleRateIndex: h.sampleRateIndex,
    sampleRateHz: h.sampleRateHz,
    channelConfiguration: h.channelConfiguration,
    frameLengthBytes: h.frameLengthBytes,
    protectionAbsent: h.protectionAbsent,
    numRawDataBlocks: h.numRawDataBlocks,
    bufferFullness: h.bufferFullness,
    localFieldColors: true,
    bitFields: fields,
    description: `ADTS frame ${h.frameIndex}: profile ${h.profile} (AAC object type ${h.profile + 1}), ${h.sampleRateHz.toLocaleString()} Hz, channel config ${h.channelConfiguration}, ${h.frameLengthBytes} bytes, ${h.numRawDataBlocks} raw data block${h.numRawDataBlocks === 1 ? '' : 's'}`,
  }
}

function parseHeaderAt(bytes: Uint8Array, at: number, frameIndex: number): AdtsHeader | null {
  if (at + 7 > bytes.length) return null
  const r = new AacBitReader(bytes, at, Math.min(bytes.length, at + 16), 'ADTS header')
  if (r.readBits(12) !== 0xfff) return null
  const mpegId = r.readBit()
  const layer = r.readBits(2)
  if (layer !== 0) return null
  const protectionAbsent = r.readBit() === 1
  const profile = r.readBits(2)
  const sampleRateIndex = r.readBits(4)
  if (sampleRateIndex >= AAC_SAMPLE_RATES.length) return null
  r.readBit() // private
  const channelConfiguration = r.readBits(3)
  r.readBit() // original/copy
  r.readBit() // home
  r.readBit() // copyright id bit
  r.readBit() // copyright id start
  const frameLengthBytes = r.readBits(13)
  const bufferFullness = r.readBits(11)
  const numRawDataBlocks = r.readBits(2) + 1
  if (frameLengthBytes < 7 + (protectionAbsent ? 0 : 2)) return null
  if (at + frameLengthBytes > bytes.length) return null

  // Multi-block protected frames carry a position word for every block
  // AFTER the first, then the header CRC. Unprotected frames have none.
  let headerExtra = 0
  if (numRawDataBlocks > 1 && !protectionAbsent) headerExtra = (numRawDataBlocks - 1) * 2
  const payloadStart = at + 7 + (protectionAbsent ? 0 : 2) + headerExtra
  if (payloadStart > at + frameLengthBytes) return null

  const blockPositions: number[] = []
  if (!protectionAbsent) {
    // raw_data_block_position[i] (i = 1..N) sits directly after the
    // 56-bit fixed+variable header, BEFORE the header CRC. It is the
    // i-th block's byte offset from the FIRST raw_data_block (the
    // payload start), not from the start of the ADTS frame.
    for (let i = 1; i < numRawDataBlocks; i++) {
      const posAt = at + 7 + (i - 1) * 2
      blockPositions.push((bytes[posAt]! << 8) | bytes[posAt + 1]!)
    }
  }

  const parsedConfig = adtsConfig(profile, sampleRateIndex, channelConfiguration)
  parsedConfig.config.byteStart = at
  parsedConfig.config.byteEnd = payloadStart
  return {
    frameIndex,
    byteStart: at,
    payloadStart,
    byteEnd: at + frameLengthBytes,
    mpegId,
    protectionAbsent,
    profile,
    sampleRateIndex,
    sampleRateHz: AAC_SAMPLE_RATES[sampleRateIndex]!,
    channelConfiguration,
    frameLengthBytes,
    bufferFullness,
    numRawDataBlocks,
    blockPositions,
    parsedConfig,
  }
}

/** Cheap header probe for format detection and tests. */
export function probeAdtsHeader(bytes: Uint8Array, at: number): AdtsHeader | null {
  return parseHeaderAt(bytes, at, 0)
}

/** Parse every ADTS frame and its raw_data_block ranges. */
export function scanAdts(bytes: Uint8Array): ParsedAdts {
  const frames: AdtsFrame[] = []
  const steps: DecodeStep[] = []
  let at = id3v2PrefixLength(bytes)
  let frameIndex = 0
  let firstConfig: AacConfig | null = null
  let error: string | undefined
  let warning: string | undefined

  while (at < bytes.length) {
    // Tolerate a trailing ID3v1 tag (128 bytes) or zero padding.
    if (isAdtsTrailingMetadata(bytes, at)) break
    const header = parseHeaderAt(bytes, at, frameIndex)
    if (!header) {
      if (frames.length === 0) {
        error = `ADTS sync/header invalid at byte ${at}`
        break
      }
      // A damaged/truncated frame after valid audio: resynchronize to
      // the next structurally valid header when there is one, else keep
      // the valid prefix and name the dropped tail.
      let next = -1
      for (let candidate = at + 1; candidate + 7 <= bytes.length; candidate++) {
        if (parseHeaderAt(bytes, candidate, frameIndex)) {
          next = candidate
          break
        }
      }
      if (next >= 0) {
        warning = `ADTS resynchronized at byte ${next.toLocaleString()} after ${next - at} damaged/truncated byte${next - at === 1 ? '' : 's'}`
        at = next
        continue
      }
      warning = `ADTS trailing ${bytes.length - at} byte${bytes.length - at === 1 ? '' : 's'} ignored (damaged or truncated final frame)`
      break
    }
    firstConfig ??= header.parsedConfig.config
    if (header.parsedConfig.unsupported) {
      error = header.parsedConfig.unsupported
    }
    steps.push(headerStep(header))

    if (header.parsedConfig.unsupported) {
      // The named config error is the useful one; do not let a
      // boundary-probing decode replace it with a downstream symptom.
      frames.push({ header, blocks: [] })
      error = header.parsedConfig.unsupported
      break
    }

    const blocks: AdtsFrame['blocks'] = []
    if (header.numRawDataBlocks === 1) {
      // adts_error_check() is in the HEADER (payloadStart already
      // skips it); a single-block frame's raw_data_block runs to the
      // frame end with no trailing CRC.
      const end = header.byteEnd
      if (end <= header.payloadStart) {
        error = `ADTS frame ${frameIndex} has no room for its raw_data_block`
        break
      }
      blocks.push({ byteStart: header.payloadStart, byteEnd: end, blockIndex: 0 })
    } else if (header.protectionAbsent) {
      // Raw data blocks are self-delimiting (each ends with ID_END and
      // byte_alignment), so the next block follows the previous one.
      let blockAt = header.payloadStart
      for (let b = 0; b < header.numRawDataBlocks; b++) {
        // Unprotected multi-block frames have no position table; each
        // raw_data_block is self-delimiting (ID_END + byte_alignment),
        // so decode the block's syntax once to find its boundary.
        try {
          const parsed = decodeRawDataBlock(
            bytes,
            blockAt,
            header.byteEnd,
            header.parsedConfig.config,
            initialAacDecodeState(),
            b,
            [],
          )
          if (parsed.bitEnd <= blockAt || parsed.bitEnd > header.byteEnd) {
            error = `ADTS frame ${frameIndex} raw_data_block ${b} has an invalid length`
            break
          }
          blocks.push({ byteStart: blockAt, byteEnd: parsed.bitEnd, blockIndex: b })
          blockAt = parsed.bitEnd
        } catch (caught) {
          error = `ADTS frame ${frameIndex} raw_data_block ${b}: ${
            caught instanceof Error ? caught.message : String(caught)
          }`
          break
        }
      }
      if (!error && blockAt !== header.byteEnd) {
        error = `ADTS frame ${frameIndex} has ${header.byteEnd - blockAt} trailing byte${header.byteEnd - blockAt === 1 ? '' : 's'} after its ${header.numRawDataBlocks} raw data blocks`
      }
    } else {
      // Protected multi-block: positions are relative to the first raw
      // data block; each block is followed by its own 16-bit CRC.
      const base = header.payloadStart
      for (let b = 0; b < header.numRawDataBlocks; b++) {
        const blockAt = b === 0 ? base : base + header.blockPositions[b - 1]!
        const nextAt =
          b + 1 < header.numRawDataBlocks ? base + header.blockPositions[b]! : header.byteEnd
        if (blockAt >= nextAt - 2 || nextAt > header.byteEnd) {
          error = `ADTS frame ${frameIndex} has an invalid raw_data_block position`
          break
        }
        blocks.push({ byteStart: blockAt, byteEnd: nextAt - 2, blockIndex: b })
      }
    }
    if (error) break
    frames.push({ header, blocks })
    at = header.byteEnd
    frameIndex++
  }
  if (frames.length === 0 && !error) {
    error = 'no AAC frames found (the ADTS stream is empty or only carries metadata)'
  }
  return { frames, steps, config: firstConfig, error, warning }
}

/** ID3v2 tag length at the start of a file (0 when absent). ADTS audio
 *  is often shipped with an ID3 tag; the tag is metadata, not audio,
 *  so the scan starts after it (and keeps the audio's real offsets). */
export function id3v2PrefixLength(bytes: Uint8Array): number {
  if (bytes.length < 10) return 0
  if (bytes[0] !== 0x49 || bytes[1] !== 0x44 || bytes[2] !== 0x33) return 0 // "ID3"
  const flags = bytes[5]!
  const size =
    ((bytes[6]! & 0x7f) << 21) |
    ((bytes[7]! & 0x7f) << 14) |
    ((bytes[8]! & 0x7f) << 7) |
    (bytes[9]! & 0x7f)
  // The footer flag exists only in ID3v2.4; v2.2/v2.3 use that bit
  // as a reserved flag.
  const footer = bytes[3] === 4 && (flags & 0x10) !== 0 ? 10 : 0
  const total = 10 + size + footer
  return total <= bytes.length ? total : 0
}

/** Bytes after the last ADTS frame that are metadata/padding rather
 *  than a new frame: an ID3v1 tag (128 bytes) or all-zero padding. */
export function isAdtsTrailingMetadata(bytes: Uint8Array, at: number): boolean {
  const remaining = bytes.length - at
  if (remaining <= 0) return true
  if (
    remaining === 128 &&
    bytes[at] === 0x54 &&
    bytes[at + 1] === 0x41 &&
    bytes[at + 2] === 0x47
  ) {
    return true
  }
  for (let i = at; i < bytes.length; i++) if (bytes[i] !== 0) return false
  return true
}

/** ADIF (the Audio Data Interchange Format) — AAC's other, non-ADTS
 *  transport. It is recognized so the app can reject it BY NAME rather
 *  than reporting "unknown format". */
export function probeAdif(bytes: Uint8Array, at = 0): boolean {
  return (
    at + 4 <= bytes.length &&
    bytes[at] === 0x41 &&
    bytes[at + 1] === 0x44 &&
    bytes[at + 2] === 0x49 &&
    bytes[at + 3] === 0x46
  )
}

/** LOAS/LATM framing: the 11-bit syncword 0x2B7, a 13-bit
 *  AudioMuxElement length, and the useSameStreamMux flag. LATM is a
 *  different, more involved transport than ADTS; recognizing it lets
 *  the app say so instead of misdetecting an AAC-LC payload. */
export function probeLatm(bytes: Uint8Array, at = 0): { frameBytes: number } | null {
  if (at + 3 > bytes.length) return null
  const r = new AacBitReader(bytes, at, Math.min(bytes.length, at + 8), 'LATM')
  if (r.readBits(11) !== 0x2b7) return null
  const frameBytes = r.readBits(13)
  // The 3-byte sync/length prefix plus the declared AudioMuxElement.
  if (frameBytes === 0 || at + 3 + frameBytes > bytes.length) return null
  r.readBit() // useSameStreamMux — valid either way; the transport is named
  return { frameBytes: frameBytes + 3 }
}
