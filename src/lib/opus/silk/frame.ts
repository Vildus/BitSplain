/**
 * The SILK payload orchestrator (silk/dec_API.c's silk_Decode, the
 * normal-loss path): the opening flags, then — per SILK frame — the
 * stereo MS prediction and each channel's side information,
 * parameters, pulses and staged synthesis. The pulses land the moment
 * their bits are read; the synthesis stages (excitation → pitch →
 * LPC) follow at the frame's end, consuming no bits.
 */
import type { DecodeStep } from '../../steps'
import { EcDecoder } from '../ec'
import { decodeSilkIndices, type SilkFrameIndices } from './indices'
import { decodeSilkParameters, type SilkFrameParams } from './parameters'
import { decodeSilkPulses } from './pulses'
import { decodeSilkCore } from './core'
import { decodeStereoPred, decodeStereoMidOnly } from './stereo'
import {
  CODE_CONDITIONALLY,
  CODE_INDEPENDENTLY,
  CODE_INDEPENDENTLY_NO_LTP_SCALING,
  TYPE_NO_VOICE_ACTIVITY,
  SilkChannelState,
  type SilkStreamState,
} from './state'
import { silkFramesPerPacket } from './flags'

/** One frame's decode results (for the UI + tests). */
export interface SilkFrameResult {
  indices: SilkFrameIndices
  params: SilkFrameParams
  channel: number
  /** The synthesized speech, int16 at the internal rate. */
  pcm: number[]
  /** This frame's stereo MS prediction (Q13 pair), if stereo. */
  predQ13?: [number, number]
  /** The frame index within the payload. */
  frameIndex: number
}

/** The internal rate per TOC bandwidth (opus_decoder.c). */
export function silkFsKHz(bandwidth: string): number {
  if (bandwidth === 'NB') return 8
  if (bandwidth === 'MB') return 12
  return 16 // WB — and hybrid (later)
}

/** Extract the flags block onto a shared decoder (dec_API.c). */
function* decodeFlagsOnDec(
  dec: EcDecoder,
  channels: number,
  nFrames: number,
): Generator<DecodeStep, { vads: number[][]; lbrrFlags: number[][] }> {
  const vads: number[][] = []
  const lbrrFlags: number[][] = []
  const lbrrFlag: number[] = []
  for (let n = 0; n < channels; n++) {
    const vadsCh: number[] = []
    for (let i = 0; i < nFrames; i++) {
      vadsCh.push(yield* dec.decodeBitLogp(1, `VAD flag ch${n} frame ${i}`))
    }
    vads.push(vadsCh)
    lbrrFlag.push(yield* dec.decodeBitLogp(1, `LBRR flag ch${n}`))
  }
  for (let n = 0; n < channels; n++) {
    const flagsCh = new Array<number>(nFrames).fill(0)
    if (lbrrFlag[n] === 1) {
      if (nFrames === 1) {
        flagsCh[0] = 1
      } else {
        const symbol =
          (yield* dec.decodeIcdf(
            nFrames === 2
              ? new Uint8Array([203, 150, 0])
              : new Uint8Array([215, 195, 166, 125, 110, 82, 0]),
            8,
            `LBRR flags ch${n}`,
          )) + 1
        for (let i = 0; i < nFrames; i++) flagsCh[i] = (symbol >> i) & 1
      }
    }
    lbrrFlags.push(flagsCh)
  }
  return { vads, lbrrFlags }
}

/**
 * Decode one SILK payload (one TOC frame's bytes) with steps, threading
 * the stream state. Returns the decoded first frame per channel.
 */
export function* decodeSilkPayload(
  bytes: Uint8Array,
  start: number,
  end: number,
  channels: number,
  frameDurationMs: number,
  bandwidth: string,
  packetIndex: number,
  state: SilkStreamState,
  /** A shared range decoder (hybrid continues it with CELT). */
  sharedDec?: EcDecoder,
): Generator<DecodeStep, SilkFrameResult[]> {
  const dec = sharedDec ?? new EcDecoder(bytes, start, end, packetIndex, 'silk')
  if (!sharedDec) yield* dec.initStep()

  const fsKHz = silkFsKHz(bandwidth)
  const nFrames = silkFramesPerPacket(frameDurationMs)
  // ---- the channel reconfiguration (dec_API's setup) ----
  // The packet's channel count is the INTERNAL one; a mono packet
  // inside a stereo stream decodes one channel and outputs both.
  const prevInternal = state.nChannelsInternal
  const prevFs = state.channels[0]!.fs_kHz
  if (channels > prevInternal && state.channels[1]) {
    // Mono → stereo in the bitstream: the side channel starts fresh.
    state.channels[1] = new SilkChannelState()
  }
  // Stereo → mono at the same rate: the right channel continues
  // through its own resampler (not a hard copy) — one frame only.
  state.stereoToMono = channels === 1 && prevInternal === 2 && fsKHz === prevFs
  if (
    state.channels.length === 2 && channels === 2 && prevInternal === 1
  ) {
    // Mono → stereo with stereo output: reset the MS predictors and
    // give the side channel the mid's resampler state (dec_API).
    state.predPrevQ13 = [0, 0]
    state.sSide = [0, 0]
    state.channels[1]!.resampler = state.channels[0]!.resampler.clone()
  }
  for (let n = 0; n < channels; n++) {
    state.channels[n]!.setFs(fsKHz, frameDurationMs)
    state.channels[n]!.nFramesDecoded = 0
  }
  state.nChannelsInternal = channels

  // ---- the opening flags ----
  const { vads, lbrrFlags } = yield* decodeFlagsOnDec(dec, channels, nFrames)
  state.channels.forEach((ch, n) => {
    ch.vadFlags = vads[n] ?? []
    ch.lbrrFlags = lbrrFlags[n] ?? []
  })
  const vadCount = vads.reduce((a, ch) => a + ch.filter((v) => v === 1).length, 0)
  const lbrrCount = lbrrFlags.reduce((a, ch) => a + ch.filter((v) => v === 1).length, 0)
  yield {
    type: 'silk:flags',
    category: 'silk',
    bitStart: start * 8,
    bitEnd: dec.bitPos(),
    packetIndex,
    vads,
    lbrrFlags,
    nFramesPerPacket: nFrames,
    description: `SILK flags: ${vadCount}/${nFrames * channels} frames voiced (VAD=1), ${lbrrCount} frame${lbrrCount === 1 ? '' : 's'} carrying LBRR redundancy (a low-bitrate copy of the PREVIOUS frame, decoded only on loss)`,
  }

  const hasLbrr = lbrrFlags.some((ch) => ch.some((f) => f === 1))
  if (hasLbrr) {
    // ---- the LBRR payloads: decoded (skipped) to stay aligned ----
    for (let i = 0; i < nFrames; i++) {
      for (let n = 0; n < channels; n++) {
        const ch = state.channels[n]!
        if (ch.lbrrFlags[i] !== 1) continue
        if (channels === 2 && n === 0) {
          yield* decodeStereoPred(dec)
          if (state.channels[1]!.lbrrFlags[i] === 0) {
            yield* decodeStereoMidOnly(dec)
          }
        }
        const condCoding =
          i > 0 && ch.lbrrFlags[i - 1] === 1 ? CODE_CONDITIONALLY : CODE_INDEPENDENTLY
        // The LBRR indices + pulses are consumed and discarded — the
        // redundancy only matters when a frame is actually lost.
        const lbrrIndices = yield* decodeSilkIndices(dec, ch, i, condCoding, n, true)
        yield* decodeSilkPulses(
          dec, lbrrIndices.signalType, lbrrIndices.quantOffsetType, ch.frameLength, n,
        )
      }
    }
  }

  const results: SilkFrameResult[] = []

  // ---- the main frames: all of them, channels in bitstream order ----
  for (let frameIx = 0; frameIx < nFrames; frameIx++) {
    let decodeOnlyMiddle = 0
    let framePredQ13: [number, number] = [0, 0]
    if (channels === 2) {
      const predQ13 = yield* decodeStereoPred(dec)
      if (state.channels[1]!.vadFlags[frameIx] === 0) {
        decodeOnlyMiddle = yield* decodeStereoMidOnly(dec)
      }
      framePredQ13 = predQ13
      // NB: pred_prev_Q13 is ONLY updated by MS_to_LR (the audio
      // path) — not here.
      yield {
        type: 'silk:stereo',
        category: 'silk',
        bitStart: dec.bitPos(),
        bitEnd: dec.bitPos(),
        packetIndex,
        predQ13,
        midOnly: decodeOnlyMiddle === 1,
        description: `Stereo prediction: the side channel is ${(predQ13[0]! / 8192).toFixed(3)}·mid ${(predQ13[1]! / 8192).toFixed(3)}·side${decodeOnlyMiddle ? ' — mid-only this frame (the side channel is silent)' : ''}`,
      }
      if (decodeOnlyMiddle === 0 && state.prevDecodeOnlyMiddle === 1) {
        // Reset the side channel's prediction memory (dec_API.c).
        const side = state.channels[1]!
        side.lastGainIndex = 10
        side.ecPrevSignalType = TYPE_NO_VOICE_ACTIVITY
        side.firstFrameAfterReset = 1
      }
    }
    const hasSide = channels === 1 || decodeOnlyMiddle === 0

    for (let n = 0; n < channels; n++) {
      if (n > 0 && !hasSide) continue
      const ch = state.channels[n]!
      // dec_API.c: FrameIndex = channel_state[0].nFramesDecoded − n —
      // the MID channel's counter (already incremented when the side
      // channel decodes).
      const frameIndex = state.channels[0]!.nFramesDecoded - n
      let condCoding: number
      if (frameIndex <= 0) {
        condCoding = CODE_INDEPENDENTLY
      } else if (n > 0 && state.prevDecodeOnlyMiddle === 1) {
        condCoding = CODE_INDEPENDENTLY_NO_LTP_SCALING
      } else {
        condCoding = CODE_CONDITIONALLY
      }
      const indices = yield* decodeSilkIndices(dec, ch, frameIx, condCoding, n)
      const params = yield* decodeSilkParameters(dec, ch, indices, condCoding, n)
      const pulseBitStart = dec.bitPos()
      const pulses = yield* decodeSilkPulses(
        dec, indices.signalType, indices.quantOffsetType, ch.frameLength, n,
      )
      {
        // The pulse vector lands the moment its bits are read — well
        // before the synthesis runs (it consumes no bits), so the
        // excitation view fills mid-frame.
        yield {
          type: 'silk:pulses',
          category: 'silk',
          bitStart: pulseBitStart,
          bitEnd: dec.bitPos(),
          packetIndex,
          channel: n,
          pulses,
          description: `Excitation pulses (ch ${n === 0 ? 'mid' : 'side'}): ${pulses.filter((p) => p !== 0).length} non-zero of ${ch.frameLength} — the shape-encoded amplitudes, decoded shell by shell`,
        }
      }
      yield {
        type: 'silk:indices',
        category: 'silk',
        bitStart: dec.bitPos(),
        bitEnd: dec.bitPos(),
        packetIndex,
        channel: n,
        indices,
        description: `SILK indices (ch ${n === 0 ? 'mid' : 'side'}): ${['no-activity', 'unvoiced', 'voiced'][indices.signalType]} frame, quantizer offset ${indices.quantOffsetType}, seed ${indices.seed}`,
      }
      const pcm = yield* decodeSilkCore(dec, ch, indices, params, pulses, n, frameIx)
      results.push({ indices, params, channel: n, pcm, predQ13: framePredQ13, frameIndex: frameIx })
      ch.nFramesDecoded++
    }
    state.prevDecodeOnlyMiddle = decodeOnlyMiddle
  }
  return results
}
