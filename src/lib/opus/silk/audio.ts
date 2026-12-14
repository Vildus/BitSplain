/**
 * The SILK audio assembly (dec_API.c's output path): the decoded
 * frames' native-rate PCM through the stereo MS→LR conversion and
 * the per-channel resamplers, into interleaved 48 kHz PCM.
 */
import type { SilkFrameResult } from './frame'
import type { SilkStreamState } from './state'
import { msToLR } from './stereo'
import { resample } from './resampler'

/**
 * One SILK frame's 48 kHz interleaved PCM: stereo frames go through
 * the MS→LR conversion first (with the 2-sample cross-frame buffers),
 * then each channel resamples through its own state, and the results
 * interleave.
 */
export function silkFrameAudio(
  frameResults: SilkFrameResult[],
  channels: number,
  state: SilkStreamState,
): number[] {
  const frameLength = frameResults[0]?.pcm.length ?? 0
  if (frameLength === 0) return []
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
    return out
  }
  const pcm = frameResults[0]!.pcm
  // The mono path keeps the same 2-sample buffer (sStereo.sMid).
  const midBuf = [...state.sMid, ...pcm]
  state.sMid = [midBuf[frameLength]!, midBuf[frameLength + 1]!]
  return resample(state.channels[0]!.resampler, feed(midBuf))
}

/**
 * Assemble one SILK payload's decoded frames into 48 kHz interleaved
 * PCM — one chunk per frame.
 */
export function silkPayloadAudio(
  results: SilkFrameResult[],
  channels: number,
  state: SilkStreamState,
): { pcm: Int16Array; frameChunks: number[][] } {
  const chunks: number[][] = []
  const frameCount = results.length ? results[results.length - 1]!.frameIndex + 1 : 0
  for (let f = 0; f < frameCount; f++) {
    const frameResults = results.filter((r) => r.frameIndex === f)
    chunks.push(silkFrameAudio(frameResults, channels, state))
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

