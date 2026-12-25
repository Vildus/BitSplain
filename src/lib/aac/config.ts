/**
 * MPEG-4 AudioSpecificConfig (ISO/IEC 14496-3) — the codec configuration
 * MP4 stores in esds DecoderSpecificInfo and Matroska stores in
 * CodecPrivate. ADTS carries the equivalent fields in each frame header.
 *
 * Only AAC-LC (audioObjectType 2) is decoded. SBR/PS/Main/SSR/LTP and
 * core-coder dependencies are recognized and named, never silently
 * reduced to the LC core.
 */
import { AAC_CHANNEL_COUNTS, AAC_CODED_LAYOUTS, AAC_OUTPUT_ORDERS, AAC_SAMPLE_RATES } from './tables'
import { AacBitReader } from './bit-reader'
import type { StepBitField } from '../steps'

export interface AacConfig {
  audioObjectType: number
  sampleRateHz: number
  sampleRateIndex: number
  channelConfiguration: number
  channels: number
  /** 1024 or 960 samples per raw data block (LC's frameLengthFlag). */
  frameLength: 960 | 1024
  frameLengthFlag: 0 | 1
  sbr: boolean
  ps: boolean
  dependsOnCoreCoder: boolean
  /** The SBR extension rate, when explicitly signalled. */
  extensionSampleRateHz: number
  extensionAudioObjectType: number
  /** Number of bits the specific config occupied. */
  configBits: number
  source: 'asc' | 'adts'
  /** Byte range of the configuration (for the step's anchor). */
  byteStart: number
  byteEnd: number
}

export interface ParsedAudioSpecificConfig {
  config: AacConfig
  bitFields: StepBitField[]
  /** A named reason the LC decoder cannot accept this config. */
  unsupported?: string
}

const AOT_AAC_MAIN = 1
const AOT_AAC_LC = 2
const AOT_AAC_SSR = 3
const AOT_AAC_LTP = 4
const AOT_SBR = 5
const AOT_PS = 29

function readObjectType(reader: AacBitReader): number {
  const first = reader.readBits(5)
  return first === 31 ? 32 + reader.readBits(6) : first
}

function readSampleRate(reader: AacBitReader): { hz: number; index: number } {
  const index = reader.readBits(4)
  const hz = index === 15 ? reader.readBits(24) : AAC_SAMPLE_RATES[index] ?? 0
  return { hz, index }
}

/**
 * Parse an AudioSpecificConfig from bytes. `at`/`byteEnd` delimit the
 * config payload (not including the descriptor header).
 */
export function parseAudioSpecificConfig(
  bytes: Uint8Array,
  at: number,
  byteEnd: number,
): ParsedAudioSpecificConfig {
  const reader = new AacBitReader(bytes, at, byteEnd, 'AudioSpecificConfig')
  const startBit = reader.pos
  const fields: StepBitField[] = []
  const mark = (from: number, label: string, group = 'aac-config'): void => {
    fields.push({
      group,
      role: 'structure',
      bitStart: from,
      bitEnd: reader.pos,
      label,
    })
  }

  let objectType = readObjectType(reader)
  const objectTypeEnd = reader.pos
  fields.push({
    group: 'aac-config',
    role: 'structure',
    bitStart: startBit,
    bitEnd: objectTypeEnd,
    label: `audioObjectType = ${objectType}${objectType === AOT_AAC_LC ? ' (AAC-LC)' : ''}`,
  })
  const sr = readSampleRate(reader)
  mark(objectTypeEnd, `samplingFrequencyIndex = ${sr.index} (${sr.hz.toLocaleString()} Hz)`)
  const channelConfiguration = reader.readBits(4)
  mark(objectTypeEnd + (sr.index === 15 ? 28 : 4), `channelConfiguration = ${channelConfiguration}`)

  let extensionAudioObjectType = 0
  let extensionSampleRateHz = 0
  let sbr = false
  let ps = false
  if (objectType === AOT_SBR || objectType === AOT_PS) {
    extensionAudioObjectType = AOT_SBR
    sbr = true
    if (objectType === AOT_PS) ps = true
    extensionSampleRateHz = readSampleRate(reader).hz
    objectType = readObjectType(reader)
    if (objectType === 22) reader.readBits(4) // extensionChannelConfiguration
  }

  let frameLengthFlag: 0 | 1 = 0
  let dependsOnCoreCoder = false
  if (
    objectType === AOT_AAC_MAIN ||
    objectType === AOT_AAC_LC ||
    objectType === AOT_AAC_SSR ||
    objectType === AOT_AAC_LTP ||
    objectType === 17
  ) {
    const gaStart = reader.pos
    frameLengthFlag = reader.readBit() as 0 | 1
    mark(gaStart, `frameLengthFlag = ${frameLengthFlag} (${frameLengthFlag ? 960 : 1024}-sample frames)`)
    const coreStart = reader.pos
    dependsOnCoreCoder = reader.readBit() === 1
    mark(coreStart, `dependsOnCoreCoder = ${dependsOnCoreCoder ? 1 : 0}`)
    if (dependsOnCoreCoder) {
      const coreDelayStart = reader.pos
      reader.readBits(14)
      mark(coreDelayStart, 'core coder delay (14 bits)')
    }
    const extStart = reader.pos
    reader.readBit() // extensionFlag (no payload for the AOTs above)
    mark(extStart, 'extensionFlag')
  }

  // Explicit backward-compatible SBR/PS signalling (the 0x2b7 sync
  // extension). The extension can sit after GA-specific fields; scan
  // bits the way FFmpeg does: peek 11 bits, skip ONE bit on a miss.
  // channelConfiguration 0's PCE is not parsed here, so scanning its
  // bits could invent an SBR/PS signature — leave that layout to the
  // named PCE rejection below.
  let configEndBit = reader.pos
  if (!sbr && channelConfiguration !== 0) {
    const probe = new AacBitReader(bytes, 0, byteEnd, 'AudioSpecificConfig')
    probe.pos = reader.pos
    while (probe.bitsRemaining > 15) {
      const at = probe.pos
      if (probe.readBits(11) !== 0x2b7) {
        probe.pos = at + 1
        continue
      }
      const extType = readObjectType(probe)
      extensionAudioObjectType = extType
      if (extType === AOT_SBR) {
        sbr = probe.readBit() === 1
        if (sbr) extensionSampleRateHz = readSampleRate(probe).hz
      }
      if (probe.bitsRemaining > 11 && probe.readBits(11) === 0x548) {
        ps = probe.readBit() === 1
      }
      configEndBit = probe.pos
      break
    }
  }

  const frameLength = frameLengthFlag ? 960 : 1024
  const channels = AAC_CHANNEL_COUNTS[channelConfiguration] ?? 0
  const config: AacConfig = {
    audioObjectType: objectType,
    sampleRateHz: sr.hz,
    sampleRateIndex: sr.index,
    channelConfiguration,
    channels,
    frameLength,
    frameLengthFlag,
    sbr,
    ps,
    dependsOnCoreCoder,
    extensionSampleRateHz,
    extensionAudioObjectType,
    configBits: Math.max(reader.pos, configEndBit) - startBit,
    source: 'asc',
    byteStart: at,
    byteEnd,
  }

  let unsupported: string | undefined
  if (sbr || ps) {
    unsupported = ps
      ? 'HE-AAC v2 (SBR + Parametric Stereo) is not decoded — the AAC-LC core alone would be a false picture'
      : 'HE-AAC (SBR) is not decoded — the AAC-LC core alone would be a false picture'
  } else if (objectType !== AOT_AAC_LC) {
    const names: Record<number, string> = {
      [AOT_AAC_MAIN]: 'AAC Main',
      [AOT_AAC_SSR]: 'AAC SSR',
      [AOT_AAC_LTP]: 'AAC LTP',
    }
    unsupported = `${names[objectType] ?? `AAC audio object type ${objectType}`} is not decoded — this build supports AAC-LC only`
  } else if (dependsOnCoreCoder) {
    unsupported = 'this AAC stream depends on a core coder (scalable AAC) and is not decoded'
  } else if (channelConfiguration === 0) {
    unsupported = 'AAC channelConfiguration 0 (PCE-defined channel layout) is not decoded'
  } else if (channels === 0) {
    unsupported = `AAC channel configuration ${channelConfiguration} is reserved/invalid`
  } else if (!AAC_CODED_LAYOUTS[channelConfiguration] || !AAC_OUTPUT_ORDERS[channelConfiguration]) {
    unsupported = `AAC channel configuration ${channelConfiguration} (${channels} channels) has no decodable default layout in this build`
  } else if (sr.index > 12) {
    unsupported = `AAC sampling-frequency-index ${sr.index} is not a standard table rate — explicit/reserved rates are not decoded`
  } else if (config.sampleRateHz === 0) {
    unsupported = 'AAC sampling frequency is zero'
  }

  return { config, bitFields: fields, unsupported }
}

/** Build the equivalent config from an ADTS header's fields. ADTS is
 *  the MPEG-2/4 LC transport: profile 1 = AAC LC, frameLength 1024. */
export function adtsConfig(
  profile: number,
  sampleRateIndex: number,
  channelConfiguration: number,
): ParsedAudioSpecificConfig {
  const sampleRateHz =
    sampleRateIndex >= 0 && sampleRateIndex < AAC_SAMPLE_RATES.length
      ? AAC_SAMPLE_RATES[sampleRateIndex]!
      : 0
  const channels = AAC_CHANNEL_COUNTS[channelConfiguration] ?? 0
  const objectType = profile + 1
  const config: AacConfig = {
    audioObjectType: objectType,
    sampleRateHz,
    sampleRateIndex,
    channelConfiguration,
    channels,
    frameLength: 1024,
    frameLengthFlag: 0,
    sbr: false,
    ps: false,
    dependsOnCoreCoder: false,
    extensionSampleRateHz: 0,
    extensionAudioObjectType: 0,
    configBits: 0,
    source: 'adts',
    byteStart: 0,
    byteEnd: 0,
  }
  let unsupported: string | undefined
  if (profile !== 1) {
    const name = profile === 0 ? 'AAC Main' : profile === 2 ? 'AAC SSR' : `AAC profile ${profile}`
    unsupported = `${name} is not decoded — this build supports AAC-LC only`
  } else if (channelConfiguration === 0) {
    unsupported = 'AAC channelConfiguration 0 (PCE-defined channel layout) is not decoded'
  } else if (channels === 0) {
    unsupported = `AAC channel configuration ${channelConfiguration} is reserved/invalid`
  } else if (sampleRateHz === 0) {
    unsupported = `ADTS sampling-frequency-index ${sampleRateIndex} is reserved`
  }
  return { config, bitFields: [], unsupported }
}

/** The AAC channel count for a config, including FFmpeg's channel map
 *  for configs 11/12/14 (the common 1–7 cases are identical). */
export function aacChannelCount(channelConfiguration: number): number {
  return [0, 1, 2, 3, 4, 5, 6, 8, 0, 0, 0, 7, 8, 24, 8, 0][channelConfiguration] ?? 0
}