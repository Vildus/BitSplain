/**
 * The SILK audio assembly (dec_API.c's output path): the decoded
 * frames' native-rate PCM through the stereo MS→LR conversion and
 * the per-channel resamplers, into interleaved 48 kHz PCM. Each
 * stage yields a silk:audio step so the path from the frame's speech
 * to the audio tab's output is visible — it consumes no bits, so the
 * steps anchor at the payload's last read position.
 */
import type { DecodeStep } from '../../steps'
import type { SilkFrameResult } from './frame'
import type { SilkStreamState } from './state'
import { msToLR } from './stereo'
import { resample } from './resampler'

/** What the audio steps need to know about where they land. */
export interface SilkAudioCtx {
  packetIndex: number
  /** The anchor bit position (the payload's last read). */
  bitPos: number
  /** This chunk's offset in the packet's output, in interchannel
   *  sample positions — advanced by the caller. */
  sampleStart: number
}

/**
 * One SILK frame's 48 kHz interleaved PCM: stereo frames go through
 * the MS→LR conversion first (with the 2-sample cross-frame buffers),
 * then each channel resamples through its own state, and the results
 * interleave. Yields the ms-lr (stereo) and resample steps.
 */
export function* silkFrameAudio(
  frameResults: SilkFrameResult[],
  channels: number,
  state: SilkStreamState,
  ctx?: SilkAudioCtx,
  frameIndex = 0,
): Generator<DecodeStep, number[]> {
  const frameLength = frameResults[0]?.pcm.length ?? 0
  if (frameLength === 0) return []
  // The OUTPUT channel count (decControl->nChannelsAPI): the stream's,
  // not the packet's — a mono packet in a stereo stream outputs both.
  const apiChannels = state.channels.length
  const emit = (stage: 'ms-lr' | 'resample', values: number[], description: string): DecodeStep => ({
    type: 'silk:audio',
    category: 'silk',
    bitStart: ctx?.bitPos ?? 0,
    bitEnd: ctx?.bitPos ?? 0,
    packetIndex: ctx?.packetIndex ?? 0,
    stage,
    frameIndex,
    values: [...values],
    sampleStart: ctx?.sampleStart ?? 0,
    fsKHz: state.channels[0]!.fs_kHz,
    channels: apiChannels,
    description,
  })
  // dec_API.c feeds the resampler from &buf[1] — a ONE-sample
  // delayed stream: [prevLast, frame[0..L-2)], the frame's last
  // sample deferring to the next call (the sMid/sSide machinery).
  const feed = (buf: number[]): number[] => buf.slice(1, 1 + frameLength)
  if (channels === 2) {
    const mid = frameResults.find((r) => r.channel === 0)
    const side = frameResults.find((r) => r.channel === 1)
    // The 2-sample MS→LR buffers (the previous frame's tail leads).
    const midBuf = [...state.sMid, ...(mid?.pcm ?? new Array<number>(frameLength).fill(0))]
    const sideBuf = [...state.sSide, ...(side?.pcm ?? new Array<number>(frameLength).fill(0))]
    const predQ13: [number, number] = mid?.predQ13 ?? [0, 0]
    msToLR(state, midBuf, sideBuf, predQ13, state.channels[0]!.fs_kHz, frameLength)
    const left = resample(state.channels[0]!.resampler, feed(midBuf))
    const right = resample(state.channels[1]!.resampler, feed(sideBuf))
    const out: number[] = []
    for (let i = 0; i < left.length; i++) {
      out.push(left[i]!, right[i]!)
    }
    if (ctx) {
      const lr: number[] = []
      for (let i = 0; i < frameLength; i++) lr.push(midBuf[1 + i]!, sideBuf[1 + i]!)
      yield emit(
        'ms-lr',
        lr,
        `Mid/side → left/right (frame ${frameIndex}): the side channel is steered by the predQ13 weights (${(predQ13[0]! / 8192).toFixed(3)}, ${(predQ13[1]! / 8192).toFixed(3)}), then L = mid + side, R = mid − side — the 2-sample buffers stitch the frame boundary`,
      )
    }
    if (ctx) {
      yield emit(
        'resample',
        out,
        `Resample (frame ${frameIndex}): mid/side ${state.channels[0]!.fs_kHz} kHz → L/R 48 kHz, ${left.length} samples each — what the audio tab receives (hybrid: before CELT's high band adds on)`,
      )
    }
    return out
  }
  const pcm = frameResults[0]!.pcm
  // The mono path keeps the same 2-sample buffer (sStereo.sMid).
  const midBuf = [...state.sMid, ...pcm]
  state.sMid = [midBuf[frameLength]!, midBuf[frameLength + 1]!]
  const mono = resample(state.channels[0]!.resampler, feed(midBuf))
  if (apiChannels === 2) {
    // A mono packet inside a stereo stream: two-channel output from
    // the mono decode (dec_API's closing block). Right after a
    // stereo→mono collapse the right channel continues through its
    // own resampler instead of a hard copy — one frame only.
    const stereoToMono = state.stereoToMono
    state.stereoToMono = false
    const right = stereoToMono
      ? resample(state.channels[1]!.resampler, feed(midBuf))
      : mono
    const out: number[] = []
    for (let i = 0; i < mono.length; i++) {
      out.push(mono[i]!, right[i]!)
    }
    if (ctx) {
      yield emit(
        'resample',
        out,
        `Resample (frame ${frameIndex}): mono ${state.channels[0]!.fs_kHz} kHz → stereo 48 kHz${stereoToMono ? ' (the right channel continues its own resampler after the stereo→mono collapse)' : ' (duplicated to both channels)'} — what the audio tab receives (hybrid: before CELT's high band adds on)`,
      )
    }
    return out
  }
  const out = mono
  if (ctx) {
    yield emit(
      'resample',
      out,
      `Resample (frame ${frameIndex}): ${state.channels[0]!.fs_kHz} kHz → 48 kHz (3:1 for wideband), ${out.length} samples — what the audio tab receives (hybrid: before CELT's high band adds on)`,
    )
  }
  return out
}

/**
 * Assemble one SILK payload's decoded frames into 48 kHz interleaved
 * PCM — one chunk per frame, yielding the per-frame audio steps.
 */
export function* silkPayloadAudio(
  results: SilkFrameResult[],
  channels: number,
  state: SilkStreamState,
  ctx?: SilkAudioCtx,
): Generator<DecodeStep, { pcm: Int16Array; frameChunks: number[][] }> {
  const chunks: number[][] = []
  const frameCount = results.length ? results[results.length - 1]!.frameIndex + 1 : 0
  let sampleStart = ctx?.sampleStart ?? 0
  for (let f = 0; f < frameCount; f++) {
    const frameResults = results.filter((r) => r.frameIndex === f)
    const chunk = yield* silkFrameAudio(
      frameResults, channels, state,
      ctx ? { ...ctx, sampleStart } : undefined,
      f,
    )
    chunks.push(chunk)
    sampleStart += chunk.length / state.channels.length
  }
  let length = 0
  for (const c of chunks) length += c.length
  const pcm = new Int16Array(length)
  let offset = 0
  for (const c of chunks) {
    pcm.set(c, offset)
    offset += c.length
  }
  return { pcm, frameChunks: chunks }
}
