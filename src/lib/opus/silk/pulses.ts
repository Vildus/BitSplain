/**
 * The SILK excitation decoder (silk/decode_pulses.c +
 * shell_coder.c + code_signs.c): the quantized excitation — a sparse
 * pulse signal. The frame is cut into 16-sample blocks; each block's
 * PULSE COUNT is decoded first (an icdf per rate level, with escape
 * codes extending the range by left-shifts), the counts are then
 * split down a binary tree (the shell coder) to individual sample
 * amplitudes, low bits refine large amplitudes and finally each
 * non-zero amplitude gets a sign.
 */
import type { DecodeStep } from '../../steps'
import type { EcDecoder } from '../ec'
import {
  LSB_ICDF,
  N_RATE_LEVELS,
  PULSES_PER_BLOCK_ICDF,
  RATE_LEVELS_ICDF,
  SHELL_CODE_TABLE0,
  SHELL_CODE_TABLE1,
  SHELL_CODE_TABLE2,
  SHELL_CODE_TABLE3,
  SHELL_CODE_TABLE_OFFSETS,
  SIGN_ICDF,
  SILK_MAX_PULSES,
} from './tables'

/** SHELL_CODEC_FRAME_LENGTH (define.h). */
export const SHELL_CODEC_FRAME_LENGTH = 16

/**
 * One shell split: divide a parent's pulse count between two
 * children, coded against the shell table for that amplitude —
 * a zero parent reads NOTHING (decode_split's p > 0 guard).
 */
function* shellRead(
  dec: EcDecoder,
  p: number,
  table: readonly number[],
): Generator<DecodeStep, number> {
  if (p <= 0) return 0
  const offs = SHELL_CODE_TABLE_OFFSETS[p]!
  return yield* dec.decodeIcdf(new Uint8Array(table.slice(offs, offs + p + 1)), 8, 'shell split', {
    valueLabel: 'this subtree\'s pulse count split between its two halves',
    destination: 'the block\'s per-sample amplitudes',
  })
}

/**
 * silk_shell_decoder: one 16-sample block's amplitudes from its
 * total pulse count — a binary tree of icdf splits, in the C's
 * exact order.
 */
function* decodeShellBlock(
  dec: EcDecoder,
  pulses: number[],
  offset: number,
  pulses4: number,
): Generator<DecodeStep, void> {
  const p0 = (i: number, v: number) => {
    pulses[offset + i] = v
  }
  const pulses3: number[] = new Array(2)
  const pulses2: number[] = new Array(4)
  const pulses1: number[] = new Array(8)

  pulses3[0] = yield* shellRead(dec, pulses4, SHELL_CODE_TABLE3)
  pulses3[1] = pulses4 - pulses3[0]!

  pulses2[0] = yield* shellRead(dec, pulses3[0]!, SHELL_CODE_TABLE2)
  pulses2[1] = pulses3[0]! - pulses2[0]!

  pulses1[0] = yield* shellRead(dec, pulses2[0]!, SHELL_CODE_TABLE1)
  pulses1[1] = pulses2[0]! - pulses1[0]!
  p0(0, yield* shellRead(dec, pulses1[0]!, SHELL_CODE_TABLE0))
  p0(1, pulses1[0]! - pulses[0 + offset]!)
  p0(2, yield* shellRead(dec, pulses1[1]!, SHELL_CODE_TABLE0))
  p0(3, pulses1[1]! - pulses[2 + offset]!)

  pulses1[2] = yield* shellRead(dec, pulses2[1]!, SHELL_CODE_TABLE1)
  pulses1[3] = pulses2[1]! - pulses1[2]!
  p0(4, yield* shellRead(dec, pulses1[2]!, SHELL_CODE_TABLE0))
  p0(5, pulses1[2]! - pulses[4 + offset]!)
  p0(6, yield* shellRead(dec, pulses1[3]!, SHELL_CODE_TABLE0))
  p0(7, pulses1[3]! - pulses[6 + offset]!)

  pulses2[2] = yield* shellRead(dec, pulses3[1]!, SHELL_CODE_TABLE2)
  pulses2[3] = pulses3[1]! - pulses2[2]!

  pulses1[4] = yield* shellRead(dec, pulses2[2]!, SHELL_CODE_TABLE1)
  pulses1[5] = pulses2[2]! - pulses1[4]!
  p0(8, yield* shellRead(dec, pulses1[4]!, SHELL_CODE_TABLE0))
  p0(9, pulses1[4]! - pulses[8 + offset]!)
  p0(10, yield* shellRead(dec, pulses1[5]!, SHELL_CODE_TABLE0))
  p0(11, pulses1[5]! - pulses[10 + offset]!)

  pulses1[6] = yield* shellRead(dec, pulses2[3]!, SHELL_CODE_TABLE1)
  pulses1[7] = pulses2[3]! - pulses1[6]!
  p0(12, yield* shellRead(dec, pulses1[6]!, SHELL_CODE_TABLE0))
  p0(13, pulses1[6]! - pulses[12 + offset]!)
  p0(14, yield* shellRead(dec, pulses1[7]!, SHELL_CODE_TABLE0))
  p0(15, pulses1[7]! - pulses[14 + offset]!)
}

/**
 * silk_decode_pulses: the excitation of one frame — the signed pulse
 * vector (one amplitude per sample). The amplitudes land one 16-sample
 * block at a time (a step per block); the sign pass completes the
 * signed vector at the end.
 */
export function* decodeSilkPulses(
  dec: EcDecoder,
  signalType: number,
  quantOffsetType: number,
  frameLength: number,
  channelIx: number,
  decodeLbrr = false,
): Generator<DecodeStep, number[]> {
  const sub = channelIx === 0 ? 'mid' : 'side'
  /** One block's amplitudes landing (or refining). */
  const emitBlock = function* (blockIndex: number, pulses: number[], offset: number, desc: string): Generator<DecodeStep, void> {
    if (decodeLbrr) return
    yield {
      type: 'silk:pulses',
      category: 'silk',
      bitStart: dec.bitPos(),
      bitEnd: dec.bitPos(),
      packetIndex: dec.packetIndex,
      channel: channelIx,
      stage: 'block',
      blockIndex,
      pulses: pulses.slice(offset, offset + SHELL_CODEC_FRAME_LENGTH),
      description: desc,
    }
  }

  // ---- the rate level ----
  const rateLevelIndex = yield* dec.decodeIcdf(
    new Uint8Array(RATE_LEVELS_ICDF.slice((signalType >> 1) * 9, (signalType >> 1) * 9 + 9)),
    8,
    `excitation rate level (ch ${sub})`,
    {
      valueLabel: 'the pulse-count distribution\'s rate level (how dense the excitation is)',
      destination: 'which per-block pulse-count table applies',
    },
  )

  // ---- the per-block pulse counts, with LSB escapes ----
  let iter = frameLength >> 4
  if (iter * SHELL_CODEC_FRAME_LENGTH < frameLength) iter++ // 10 ms @ 12 kHz
  const sumPulses = new Array<number>(iter)
  const nLshifts = new Array<number>(iter)
  const cdfBase = PULSES_PER_BLOCK_ICDF.slice(rateLevelIndex * 18, rateLevelIndex * 18 + 18)
  const cdfLast = PULSES_PER_BLOCK_ICDF.slice(
    (N_RATE_LEVELS - 1) * 18,
    (N_RATE_LEVELS - 1) * 18 + 18,
  )
  for (let i = 0; i < iter; i++) {
    nLshifts[i] = 0
    let sum = yield* dec.decodeIcdf(
      new Uint8Array(cdfBase),
      8,
      `pulse count block ${i} (ch ${sub})`,
      {
        valueLabel: `block ${i}\'s total pulses (${SILK_MAX_PULSES + 1} = escape: more, read the next level)`,
        destination: `sumPulses[${i}] — the block\'s excitation density`,
      },
    )
    while (sum === SILK_MAX_PULSES + 1) {
      nLshifts[i]!++
      // At 10 shifts the table no longer offers the escape value.
      const table =
        nLshifts[i] === 10 ? new Uint8Array(cdfLast.slice(0, -1)) : new Uint8Array(cdfLast)
      sum = yield* dec.decodeIcdf(table, 8, `pulse count escape block ${i} (ch ${sub})`, {
        valueLabel: 'the escaped count\'s continuation (shifted one level up)',
        destination: `sumPulses[${i}] with ${'nLshifts'} extra LSB passes`,
      })
    }
    sumPulses[i] = sum
  }

  // ---- the shell decoder: counts → amplitudes ----
  const pulses = new Array<number>(iter * SHELL_CODEC_FRAME_LENGTH).fill(0)
  for (let i = 0; i < iter; i++) {
    if (sumPulses[i]! > 0) {
      yield* decodeShellBlock(dec, pulses, i * SHELL_CODEC_FRAME_LENGTH, sumPulses[i]!)
    }
    yield* emitBlock(
      i, pulses, i * SHELL_CODEC_FRAME_LENGTH,
      `Excitation block ${i + 1}/${iter} (ch ${sub}): ${sumPulses[i]!} pulses split over 16 samples${sumPulses[i]! === 0 ? ' (all zero — nothing was read)' : ''}`,
    )
  }

  // ---- the LSB refinement (large amplitudes carry extra bits) ----
  for (let i = 0; i < iter; i++) {
    if (nLshifts[i]! > 0) {
      const nLS = nLshifts[i]!
      const base = i * SHELL_CODEC_FRAME_LENGTH
      for (let k = 0; k < SHELL_CODEC_FRAME_LENGTH; k++) {
        let absQ = pulses[base + k]!
        for (let j = 0; j < nLS; j++) {
          absQ <<= 1
          absQ += yield* dec.decodeIcdf(
            new Uint8Array(LSB_ICDF),
            8,
            `pulse LSB block ${i} sample ${k} (ch ${sub})`,
            {
              valueLabel: 'one low bit of the amplitude (large pulses carry extra LSBs)',
              destination: `pulses[${i}·16+${k}]\'s magnitude`,
            },
          )
        }
        pulses[base + k] = absQ
      }
      yield* emitBlock(
        i, pulses, base,
        `Excitation block ${i + 1}/${iter} refined (ch ${sub}): ${nLS} LSB passes sharpen the large amplitudes`,
      )
      // Mark the block's pulse count non-zero for sign decoding.
      sumPulses[i] = sumPulses[i]! | (nLS << 5)
    }
  }

  // ---- the signs ----
  {
    const icdfBase = 7 * (quantOffsetType + (signalType << 1))
    const blocks = (frameLength + SHELL_CODEC_FRAME_LENGTH / 2) >> 4
    for (let i = 0; i < blocks; i++) {
      const p = sumPulses[i]!
      if (p > 0) {
        const icdf = new Uint8Array([SIGN_ICDF[icdfBase + Math.min(p & 0x1f, 6)]!, 0])
        const base = i * SHELL_CODEC_FRAME_LENGTH
        for (let j = 0; j < SHELL_CODEC_FRAME_LENGTH; j++) {
          if (pulses[base + j]! > 0) {
            const s = yield* dec.decodeIcdf(icdf, 8, `pulse sign block ${i} sample ${j} (ch ${sub})`, {
              alphabet: ['negative', 'positive'],
              destination: `pulses[${i}·16+${j}]\'s sign`,
            })
            pulses[base + j] = pulses[base + j]! * (s === 0 ? -1 : 1)
          }
        }
      }
    }
  }
  if (!decodeLbrr) {
    const nonZero = pulses.filter((p) => p !== 0).length
    yield {
      type: 'silk:pulses',
      category: 'silk',
      bitStart: dec.bitPos(),
      bitEnd: dec.bitPos(),
      packetIndex: dec.packetIndex,
      channel: channelIx,
      stage: 'signed',
      pulses,
      description: `Sign pass (ch ${sub}): the ${nonZero} non-zero amplitudes get their signs — the excitation is complete`,
    }
  }

  return pulses
}
