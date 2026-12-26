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
  type CeltOverlapTrace,
  type CeltStreamState,
} from '../celt/frame'
import { decodeSilkPayload, type SilkFrameResult } from './frame'
import { silkFrameAudio } from './audio'
import { window120 } from '../celt/tables'
import type { SilkStreamState } from './state'

/** One hybrid payload's decode results. */
export interface HybridPayloadResult {
  silk: SilkFrameResult[]
  celt: CeltFrameResult | null
  /** The redundancy flag (a CELT redundancy frame follows, if 1). */
  redundancy: number
  /** The transition direction when redundancy is present: 0 =
   *  SILK→CELT, 1 = CELT→SILK (libopus's celt_to_silk). */
  celtToSilk: number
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
  /** The previous packet's mode/redundancy — the CELT→SILK
   *  transition's redundant frame is only used when the previous
   *  packet actually used CELT (libopus's prev_mode/prev_redundancy). */
  previousMode: 'silk' | 'hybrid' | 'celt' | null = null,
  previousRedundancy = false,
  /** The caller's mode-change reset condition. For CELT→SILK the
   *  redundant frame must decode with the OLD CELT state, so the
   *  reset happens here, after it and before the main frame. */
  resetForMode = false,
  /** Collect the CELT MDCT overlap decomposition (the Audio tab's
   *  overlap inspector) for the frames decoded here. */
  overlapTrace?: CeltOverlapTrace[],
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
    sampleStart += chunk.length / silkState.channels.length
  }

  // ---- the redundancy flag (and, when set, the transition data) ----
  let redundancy = 0
  let celtToSilk = 0
  let redundancyBytes = 0
  if (dec.tell + 17 + 20 <= (end - start) * 8) {
    redundancy = yield* dec.decodeBitLogp(12, 'hybrid: CELT redundancy frame present')
    if (redundancy === 1) {
      // The transition direction + the redundancy frame's byte count.
      // The redundant frame's bytes sit at the packet's END — shrink
      // the main decoder's storage so the CELT part's bit budget and
      // raw-bit reads exclude them (opus_decoder.c).
      celtToSilk = yield* dec.decodeBitLogp(1, 'hybrid: redundancy direction (celt→silk)')
      redundancyBytes = (yield* dec.decodeUint(256, 'hybrid: redundancy byte count (+2)')) + 2
      dec.shrinkEnd(end - redundancyBytes)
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
  // CELT→SILK: the redundant 5 ms frame is decoded BEFORE the main
  // CELT frame, with the CURRENT (previous-packet) CELT state —
  // libopus decodes it before setting the hybrid start band. The
  // following main decode continues from that state.
  let celtToSilkAudio: Int16Array | null = null
  if (redundancy === 1 && celtToSilk === 1 && lm >= 0) {
    const redGen = decodeCeltFrame(
      bytes, end - redundancyBytes, end, 1, channels, celtEnd, celtState, packetIndex,
      { overlapTrace },
    )
    let red = redGen.next()
    while (!red.done) {
      yield red.value
      red = redGen.next()
    }
    celtToSilkAudio = red.value.pcm
  }
  // The caller deferred its mode-change reset to here: for
  // CELT→SILK the redundant frame above needed the OLD state; for
  // SILK→CELT the reset belongs before the main frame.
  if (resetForMode) celtState.reset()
  let celt: CeltFrameResult | null = null
  if (lm >= 0) {
    const gen = decodeCeltFrame(
      bytes, start, end - redundancyBytes, lm, channels, celtEnd, celtState, packetIndex,
      { dec, start: 17, accumulate: silkAudio, overlapTrace },
    )
    let next = gen.next()
    while (!next.done) {
      yield next.value
      next = gen.next()
    }
    celt = next.value
  }

  // ---- the redundant 5 ms CELT frame (a mode transition's bridge) ----
  let pcm = celt?.pcm ?? Int16Array.from(silkAudio)
  const cc = celtState.channels
  const f25 = 120 // 2.5 ms at 48 kHz — the fade length
  if (redundancy === 1 && celtToSilk === 0 && lm >= 0) {
    // SILK→CELT: the redundant frame is decoded AFTER the main one
    // with a RESET state; the packet's last 2.5 ms cross-fades into
    // it (the next packet, the new CELT mode, continues from it).
    celtState.reset()
    const redGen = decodeCeltFrame(
      bytes, end - redundancyBytes, end, 1, channels, celtEnd, celtState, packetIndex,
      { overlapTrace },
    )
    let red = redGen.next()
    while (!red.done) {
      yield red.value
      red = redGen.next()
    }
    const redundantAudio = red.value.pcm
    const frameSize = pcm.length / cc
    if (frameSize > f25 && redundantAudio.length >= 2 * f25 * cc) {
      const out = Int16Array.from(pcm)
      for (let ch = 0; ch < cc; ch++) {
        for (let i = 0; i < f25; i++) {
          // smooth_fade: w = window[i]²; out = (1−w)·main + w·redundant.
          const w = window120[i]! * window120[i]!
          const pos = ((frameSize - f25 + i) * cc + ch) | 0
          const main = pcm[pos]!
          const red2 = redundantAudio[((f25 + i) * cc + ch) | 0]!
          out[pos] = Math.round((1 - w) * main + w * red2)
        }
      }
      pcm = out
    }
  } else if (celtToSilkAudio && lm >= 0) {
    // CELT→SILK: the redundant frame's first 2.5 ms replaces the
    // main's, then the next 2.5 ms fades from the redundant frame
    // into the main CELT/SILK output. libopus only uses it when the
    // previous packet really was CELT (prev_mode != SILK_ONLY or
    // prev_redundancy) — a stale CELT state must not leak in.
    const usable = (previousMode !== null && previousMode !== 'silk') || previousRedundancy
    if (usable && celtToSilkAudio.length >= 2 * f25 * cc) {
      const frameSize = pcm.length / cc
      if (frameSize > f25) {
        const out = Int16Array.from(pcm)
        for (let ch = 0; ch < cc; ch++) {
          for (let i = 0; i < f25; i++) {
            out[(i * cc + ch) | 0] = celtToSilkAudio[(i * cc + ch) | 0]!
          }
          for (let i = 0; i < f25; i++) {
            const w = window120[i]! * window120[i]!
            const pos = ((f25 + i) * cc + ch) | 0
            const red2 = celtToSilkAudio[pos]!
            const main = pcm[pos]!
            out[pos] = Math.round((1 - w) * red2 + w * main)
          }
        }
        pcm = out
      }
    }
  }
  return {
    silk,
    celt,
    redundancy,
    celtToSilk,
    pcm,
  }
}
