/**
 * AV1CodecConfigurationRecord (`av1C`) — the configuration record MP4
 * stores in an `av01` sample entry and Matroska stores as the
 * CodecPrivate of a V_AV1 track. It is the AV1 analog of avcC: codec
 * identity plus optional config OBUs (normally a sequence header).
 *
 * This module is core-safe: it parses bytes and produces cold config
 * steps, but never imports the decoder.
 */
import type { DecodeStep } from '../steps'

export interface Av1CodecConfig {
  marker: number
  version: number
  profile: number
  level: number
  tier: number
  highBitDepth: boolean
  twelveBit: boolean
  monochrome: boolean
  chromaSubsamplingX: number
  chromaSubsamplingY: number
  chromaSamplePosition: number
  initialPresentationDelayPresent: boolean
  initialPresentationDelayMinusOne: number
  /** Absolute file range of the config OBU bytes (after the 4-byte record). */
  configObusStart: number
  configObusEnd: number
  configObus: Uint8Array
}

export interface Av1ConfigParse {
  config: Av1CodecConfig
  steps: DecodeStep[]
}

export const av1ProfileLabel = (profile: number): string =>
  profile === 0 ? 'Main' : profile === 1 ? 'High' : profile === 2 ? 'Professional' : `profile ${profile}`

export const av1BitDepth = (config: Av1CodecConfig): number =>
  config.highBitDepth ? (config.twelveBit ? 12 : 10) : 8

export const av1ChromaLabel = (config: Av1CodecConfig): string => {
  if (config.monochrome) return 'monochrome'
  if (config.chromaSubsamplingX && config.chromaSubsamplingY) return '4:2:0'
  if (!config.chromaSubsamplingX && !config.chromaSubsamplingY) return '4:4:4'
  if (config.chromaSubsamplingX && !config.chromaSubsamplingY) return '4:2:2'
  return '4:4:0'
}

const field = (
  name: string,
  value: number | string,
  bitStart: number,
  bitEnd: number,
  description: string,
): DecodeStep => ({
  type: 'av1:config',
  category: 'av1Header',
  bitStart,
  bitEnd,
  field: name,
  value: String(value),
  description,
})

/** Parse one av1C record. `start`/`end` are absolute file offsets. */
export function parseAv1C(bytes: Uint8Array, start: number, end: number): Av1ConfigParse {
  if (end - start < 4) throw new Error('the av1C record is truncated (needs 4 bytes)')
  const b0 = bytes[start]!
  const b1 = bytes[start + 1]!
  const b2 = bytes[start + 2]!
  const b3 = bytes[start + 3]!
  const marker = b0 >> 7
  const version = b0 & 0x7f
  if (marker !== 1) throw new Error(`the av1C marker is ${marker}, expected 1`)
  if (version !== 1) throw new Error(`the av1C version is ${version}, expected 1`)

  const profile = (b1 >> 5) & 0x07
  const level = b1 & 0x1f
  const tier = (b2 >> 7) & 1
  const highBitDepth = ((b2 >> 6) & 1) === 1
  const twelveBit = ((b2 >> 5) & 1) === 1
  const monochrome = ((b2 >> 4) & 1) === 1
  const chromaSubsamplingX = (b2 >> 3) & 1
  const chromaSubsamplingY = (b2 >> 2) & 1
  const chromaSamplePosition = b2 & 0x03
  const initialPresentationDelayPresent = ((b3 >> 4) & 1) === 1
  const initialPresentationDelayMinusOne = initialPresentationDelayPresent ? b3 & 0x0f : 0
  const configObusStart = start + 4
  const configObus = bytes.subarray(configObusStart, end)

  const steps: DecodeStep[] = [
    field('av1C.marker', marker, start * 8, start * 8 + 1, 'av1C marker — must be 1'),
    field('av1C.version', version, start * 8 + 1, start * 8 + 8, 'av1C version — must be 1'),
    field('av1C.seq_profile', profile, (start + 1) * 8, (start + 1) * 8 + 3,
      `AV1 sequence profile ${profile}${profile === 0 ? ' (Main)' : profile === 1 ? ' (High)' : ' (Professional)'}`),
    field('av1C.seq_level_idx_0', level, (start + 1) * 8 + 3, (start + 2) * 8,
      `operating point 0 level index ${level}`),
    field('av1C.seq_tier_0', tier, (start + 2) * 8, (start + 2) * 8 + 1,
      `operating point 0 tier ${tier}`),
    field('av1C.high_bitdepth', highBitDepth ? 1 : 0, (start + 2) * 8 + 1, (start + 2) * 8 + 2,
      highBitDepth ? 'high bit depth (10/12-bit)' : '8-bit samples'),
    field('av1C.twelve_bit', twelveBit ? 1 : 0, (start + 2) * 8 + 2, (start + 2) * 8 + 3,
      twelveBit ? '12-bit samples' : 'not 12-bit'),
    field('av1C.monochrome', monochrome ? 1 : 0, (start + 2) * 8 + 3, (start + 2) * 8 + 4,
      monochrome ? 'monochrome (no chroma planes)' : 'color (three planes)'),
    field('av1C.chroma_subsampling_x', chromaSubsamplingX, (start + 2) * 8 + 4, (start + 2) * 8 + 5,
      `chroma subsampling X = ${chromaSubsamplingX}`),
    field('av1C.chroma_subsampling_y', chromaSubsamplingY, (start + 2) * 8 + 5, (start + 2) * 8 + 6,
      `chroma subsampling Y = ${chromaSubsamplingY}`),
    field('av1C.chroma_sample_position', chromaSamplePosition, (start + 2) * 8 + 6, (start + 3) * 8,
      `chroma sample position ${chromaSamplePosition}`),
    field('av1C.initial_presentation_delay_present', initialPresentationDelayPresent ? 1 : 0,
      (start + 3) * 8 + 3, (start + 3) * 8 + 4,
      initialPresentationDelayPresent ? 'initial presentation delay is signaled' : 'no initial presentation delay'),
  ]
  if (initialPresentationDelayPresent) {
    steps.push(field('av1C.initial_presentation_delay_minus_one', initialPresentationDelayMinusOne,
      (start + 3) * 8 + 4, (start + 4) * 8,
      `initial presentation delay minus one = ${initialPresentationDelayMinusOne}`))
  }
  steps.push(field('av1C.config_obus', configObus.length, configObusStart * 8, end * 8,
    `${configObus.length} byte${configObus.length === 1 ? '' : 's'} of config OBUs (normally the sequence header)`))

  return {
    config: {
      marker, version, profile, level, tier, highBitDepth, twelveBit, monochrome,
      chromaSubsamplingX, chromaSubsamplingY, chromaSamplePosition,
      initialPresentationDelayPresent, initialPresentationDelayMinusOne,
      configObusStart, configObusEnd: end, configObus,
    },
    steps,
  }
}