/** One AAC access unit: raw_data_block decode → interleaved s16le PCM. */
import type { DecodeStep } from '../steps'
import type { AacConfig } from './config'
import { decodeRawDataBlock, type AacDecodeState } from './syntax'
import type { AacOverlapTrace } from './filterbank'

export interface AacFramePcm {
  pcm: Int16Array
  samplesPerChannel: number
  channels: number
  windowSequences: number[]
  /** The exact per-coded-channel coefficient buffers the filterbank
   *  reads, after PNS/stereo/intensity/pulse/TNS — the Spectrum tab's
   *  final (synthesis-step) view. Indexed like AAC_CODED_LAYOUTS. */
  spectra: Float64Array[]
  /** Each coded channel's previous-window sequence before this frame. */
  previousWindowSequences: number[]
  /** Populated only when the caller supplied an overlap collector. */
  overlaps?: AacOverlapTrace[]
}

/** Convert the filterbank's normalized float output to the s16le stream
 *  the rest of the app uses. The reference's PCM conversion clips to
 *  [-1,1] and scales by 32768; small rounding differences are expected
 *  and covered by the AAC oracle's ±2 LSB gate. */
export function floatToPcm16(
  channels: Float64Array[],
  channelsOut: number,
  startSample = 0,
  sampleCount = channels[0]?.length ?? 0,
): Int16Array {
  const out = new Int16Array(sampleCount * channelsOut)
  let at = 0
  for (let i = startSample; i < startSample + sampleCount; i++) {
    for (let c = 0; c < channelsOut; c++) {
      const v = channels[c]?.[i] ?? 0
      const clipped = Math.max(-1, Math.min(1, v))
      out[at++] = Math.max(-32768, Math.min(32767, Math.round(clipped * 32768)))
    }
  }
  return out
}

export function decodeAacFramePcm(
  bytes: Uint8Array,
  byteStart: number,
  byteEnd: number,
  config: AacConfig,
  state: AacDecodeState,
  frameIndex: number,
  steps: DecodeStep[],
  overlapTrace?: AacOverlapTrace[],
): AacFramePcm {
  const result = decodeRawDataBlock(
    bytes, byteStart, byteEnd, config, state, frameIndex, steps, overlapTrace,
  )
  if (result.outputChannels.length !== config.channels) {
    throw new Error(
      `AAC channel configuration ${config.channelConfiguration} expects ${config.channels} output channels, got ${result.outputChannels.length}`,
    )
  }
  const pcm = floatToPcm16(result.outputChannels, config.channels)
  return {
    pcm,
    samplesPerChannel: config.frameLength,
    channels: config.channels,
    windowSequences: result.windowSequences,
    previousWindowSequences: result.previousWindowSequences,
    spectra: result.codedChannels.map((ch) => new Float64Array(ch.coeffs)),
    ...(result.overlaps ? { overlaps: result.overlaps } : {}),
  }
}