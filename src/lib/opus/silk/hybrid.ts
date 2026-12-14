/**
 * The hybrid payload orchestrator (opus_decoder.c's MODE_HYBRID path):
 * SILK codes the speech band (0–8 kHz, at 16 kHz internal) and CELT
 * codes the rest (bands 17+, to the bandwidth's end) — on the SAME
 * range coder, in that bit order:
 *
 *   [SILK: flags + all frames] [redundancy flag] [CELT: the high band]
 *
 * The redundancy flag (a logp-12 bit) marks packets that carry a
 * 5 ms CELT redundancy frame for mode transitions — constant-mode
 * streams (our corpus) simply carry 0. The outputs sum: SILK's
 * resampled 48 kHz audio + CELT's high band (the celt_accum path).
 */
import type { DecodeStep } from '../../steps'
import { EcDecoder } from '../ec'
import {
  decodeCeltFrame,
  type CeltFrameResult,
  type CeltStreamState,
} from '../celt/frame'
import { decodeSilkPayload, type SilkFrameResult } from './frame'
import { silkFrameAudio } from './audio'
import type { SilkStreamState } from './state'

/** One hybrid payload's decode results. */
export interface HybridPayloadResult {
  silk: SilkFrameResult[]
  celt: CeltFrameResult | null
  /** The redundancy flag (a CELT redundancy frame follows, if 1). */
  redundancy: number
  /** The summed audio: SILK's speech band + CELT's high band, 48 kHz
   *  interleaved (the CELT frame's pcm — it accumulated onto SILK's). */
  pcm: Int16Array
}

/**
 * Decode one hybrid payload with steps: the SILK part (on the shared
 * EC), its audio assembled (MS→LR + resample, per frame), the
 * redundancy reads, then the CELT high band — accumulating onto the
 * SILK audio. Returns the summed PCM (the CELT frame's — it added
 * onto SILK's output, the celt_accum path).
 */
export function* decodeHybridPayload(
  bytes: Uint8Array,
  start: number,
  end: number,
  channels: number,
  frameDurationMs: number,
  bandwidth: string,
  packetIndex: number,
  silkState: SilkStreamState,
  celtState: CeltStreamState,
): Generator<DecodeStep, HybridPayloadResult> {
  // One range coder for the whole payload — SILK first.
  const dec = new EcDecoder(bytes, start, end, packetIndex, 'silk')
  yield* dec.initStep()

  const silk = yield* decodeSilkPayload(
    bytes, start, end, channels, frameDurationMs, bandwidth, packetIndex, silkState, dec,
  )

  // ---- the SILK audio (MS→LR + resample, per frame, in order) ----
  const frameCount = silk.length ? silk[silk.length - 1]!.frameIndex + 1 : 0
  const silkAudio: number[] = []
  let sampleStart = 0
  for (let f = 0; f < frameCount; f++) {
    const frameResults = silk.filter((r) => r.frameIndex === f)
    const chunk = yield* silkFrameAudio(
      frameResults, channels, silkState,
      { packetIndex, bitPos: dec.bitPos(), sampleStart },
      f,
    )
    silkAudio.push(...chunk)
    sampleStart += chunk.length / channels
  }

  // ---- the redundancy flag (and, when set, the transition data) ----
  let redundancy = 0
  if (dec.tell + 17 + 20 <= (end - start) * 8) {
    redundancy = yield* dec.decodeBitLogp(12, 'hybrid: CELT redundancy frame present')
    if (redundancy === 1) {
      // A 5 ms CELT redundancy frame for mode transitions + its byte
      // count. Constant-mode streams never set the flag; we still
      // consume the reads to stay aligned (and honest about them).
      yield* dec.decodeBitLogp(1, 'hybrid: redundancy direction (celt→silk)')
      yield* dec.decodeUint(256, 'hybrid: redundancy byte count (+2)')
    }
  } else {
    yield {
      type: 'silk:pending',
      category: 'silk',
      bitStart: dec.bitPos(),
      bitEnd: dec.bitPos(),
      packetIndex,
      description:
        'Hybrid: no room for the redundancy flag — the payload is SILK + CELT only.',
    }
  }

  // ---- the CELT high band, on the same range coder ----
  const lm = [2.5, 5, 10, 20].indexOf(frameDurationMs)
  const celtEnd = bandwidth === 'SWB' ? 19 : 21
  let celt: CeltFrameResult | null = null
  if (lm >= 0) {
    const gen = decodeCeltFrame(
      bytes, start, end, lm, channels, celtEnd, celtState, packetIndex,
      { dec, start: 17, accumulate: silkAudio },
    )
    let next = gen.next()
    while (!next.done) {
      yield next.value
      next = gen.next()
    }
    celt = next.value
  }
  return {
    silk,
    celt,
    redundancy,
    pcm: celt?.pcm ?? Int16Array.from(silkAudio),
  }
}
