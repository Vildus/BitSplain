/**
 * The SILK payload's opening flags (RFC 6716 §4.1, silk dec_API.c):
 * every packet's first bits are the per-frame VAD (voice activity)
 * flags and the LBRR flag — the low-bitrate redundancy that carries a
 * description of the PREVIOUS frame for packet-loss recovery — per
 * internal channel, in a fixed order:
 *
 *   for each channel: [VAD bits (one per SILK frame)] [LBRR flag]
 *   for each channel: [LBRR symbol, if its flag is set]
 *
 * The LBRR symbol is an icdf-coded value whose bits ARE the per-frame
 * LBRR flags (nFrames > 1); a lone frame's flag needs no symbol.
 */
import type { DecodeStep } from '../../steps'
import { EcDecoder } from '../ec'

/** silk_LBRR_flags_iCDF (tables_other.c): 2- and 3-frame payloads. */
const LBRR_FLAGS_2_ICDF = new Uint8Array([203, 150, 0])
const LBRR_FLAGS_3_ICDF = new Uint8Array([215, 195, 166, 125, 110, 82, 0])

/** The SILK frames inside one packet payload, from the TOC's frame
 *  duration (dec_API.c's payloadSize_ms → nFramesPerPacket). */
export function silkFramesPerPacket(frameDurationMs: number): number {
  if (frameDurationMs <= 10) return 1
  if (frameDurationMs <= 20) return 1
  if (frameDurationMs <= 40) return 2
  return 3
}

/** The decoded flags of one SILK payload. */
export interface SilkFlags {
  /** VAD per SILK frame, per internal channel ([ch][frame]). */
  vads: number[][]
  /** LBRR presence per SILK frame, per channel ([ch][frame]). */
  lbrrFlags: number[][]
}

/**
 * Decode one SILK payload's opening flags through the shared range
 * coder — every read a step, the summary a `silk:flags` step.
 */
export function* decodeSilkFlags(
  bytes: Uint8Array,
  /** First payload byte (absolute file offset). */
  start: number,
  /** End of the payload (exclusive, absolute file offset). */
  end: number,
  /** The stream's internal channel count (the TOC's stereo flag). */
  channels: number,
  /** The TOC frame duration this payload covers (10/20/40/60 ms). */
  frameDurationMs: number,
  packetIndex: number,
): Generator<DecodeStep, SilkFlags> {
  const dec = new EcDecoder(bytes, start, end, packetIndex, 'silk')
  yield* dec.initStep()
  const nFrames = silkFramesPerPacket(frameDurationMs)
  const vads: number[][] = []
  const lbrrFlags: number[][] = []
  const lbrrFlag: number[] = []
  for (let n = 0; n < channels; n++) {
    const vadsCh: number[] = []
    for (let i = 0; i < nFrames; i++) {
      vadsCh.push(yield* dec.decodeBitLogp(1, `VAD flag ch${n} frame ${i}`, {
        bits: ['no voice activity', 'voice activity detected'],
        destination: 'the frame\'s DTX/discontinuity handling',
      }))
    }
    vads.push(vadsCh)
    lbrrFlag.push(yield* dec.decodeBitLogp(1, `LBRR flag ch${n}`, {
      bits: ['no redundancy present', 'LBRR redundancy follows the payload'],
      destination: 'whether the low-bitrate redundancy frame decodes',
    }))
  }
  for (let n = 0; n < channels; n++) {
    const flagsCh = new Array<number>(nFrames).fill(0)
    if (lbrrFlag[n] === 1) {
      if (nFrames === 1) {
        flagsCh[0] = 1
      } else {
        const symbol =
          (yield* dec.decodeIcdf(
            nFrames === 2 ? LBRR_FLAGS_2_ICDF : LBRR_FLAGS_3_ICDF,
            8,
            `LBRR flags ch${n}`,
            {
              valueLabel: 'the redundancy flags bit-packed as one symbol (+1 bias)',
              destination: 'which sub-frames carry LBRR redundancy',
            },
          )) + 1
        for (let i = 0; i < nFrames; i++) flagsCh[i] = (symbol >> i) & 1
      }
    }
    lbrrFlags.push(flagsCh)
  }
  const vadCount = vads.reduce((a, ch) => a + ch.filter((v) => v === 1).length, 0)
  const lbrrCount = lbrrFlags.reduce((a, ch) => a + ch.filter((v) => v === 1).length, 0)
  const pos = dec.bitPos()
  yield {
    type: 'silk:flags',
    category: 'silk',
    bitStart: start * 8,
    bitEnd: pos,
    packetIndex,
    vads,
    lbrrFlags,
    nFramesPerPacket: nFrames,
    description: `SILK flags: ${vadCount}/${nFrames * channels} frames voiced (VAD=1), ${lbrrCount} frame${lbrrCount === 1 ? '' : 's'} carrying LBRR redundancy (a low-bitrate copy of the PREVIOUS frame, decoded only on loss)`,
  }
  return { vads, lbrrFlags }
}
