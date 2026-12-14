/**
 * The SILK resampler (silk/resampler.c + resampler_private_up2_HQ.c
 * + resampler_private_IIR_FIR.c + resampler_rom.h) — the decode-side
 * path from the internal rate (8/12/16 kHz) to the API rate. All our
 * cases (×3/4/6 up) use the "UF" method: an allpass-based 2×
 * upsampling followed by fractional FIR interpolation. Int arithmetic
 * throughout — including the SMULWW quirks with Fs = 48000 (the int16
 * cast inside the macro), replicated exactly.
 */
import { i16, i32, rshiftRound, smlawb, smulbb, smulwb, smulww, sat16 } from './sigproc'

/** silk_resampler_up2_hq_0/1 (resampler_rom.h), Q15 — the negative
 *  third coefficient wrapped exactly as the C's int16 literal. */
const UP2_HQ_0 = [1746, 14986, 39083 - 65536]
const UP2_HQ_1 = [6854, 25769, 55542 - 65536]

/** silk_resampler_frac_FIR_12 (resampler_rom.c): the interpolation
 *  fractions 1/24, 3/24, … 23/24. */
const FRAC_FIR_12: readonly number[][] = [
  [189, -600, 617, 30567],
  [117, -159, -1070, 29704],
  [52, 221, -2392, 28276],
  [-4, 529, -3350, 26341],
  [-48, 758, -3956, 23973],
  [-80, 905, -4235, 21254],
  [-99, 972, -4222, 18278],
  [-107, 967, -3957, 15143],
  [-103, 896, -3487, 11950],
  [-91, 773, -2865, 8798],
  [-71, 611, -2143, 5784],
  [-46, 425, -1375, 2996],
]

/** RESAMPLER_ORDER_FIR_12 (resampler_rom.h). */
const ORDER_FIR_12 = 8
/** RESAMPLER_MAX_BATCH_SIZE_MS (resampler_private.h). */
const MAX_BATCH_MS = 10

/** delay_matrix_dec (resampler.c): the per-rate input delays. */
const DELAY_MATRIX_DEC: readonly number[][] = [
  /* in\out  8  12  16  24  48  96 */
  /*  8 */ [4, 0, 2, 0, 0, 0],
  /* 12 */ [0, 9, 4, 7, 4, 4],
  /* 16 */ [0, 3, 12, 7, 7, 7],
]

/** rateID (resampler.c). */
function rateID(r: number): number {
  return Math.min(5, (((r >> 12) - (r > 16000 ? 1 : 0)) >> (r > 24000 ? 1 : 0)) - 1)
}

/** The resampler state (silk_resampler_state_struct, decode side). */
export class SilkResamplerState {
  /** The allpass 2× upscaler's state, Q10. */
  sIIR = new Array<number>(6).fill(0)
  /** The interpolation FIR's input history. */
  sFIR = new Array<number>(ORDER_FIR_12).fill(0)
  /** The 1 ms input delay buffer. */
  delayBuf = new Array<number>(96).fill(0)
  batchSize = 0
  invRatioQ16 = 0
  fsInKHz = 0
  fsOutKHz = 0
  inputDelay = 0

  clone(): SilkResamplerState {
    const s = new SilkResamplerState()
    s.sIIR = [...this.sIIR]
    s.sFIR = [...this.sFIR]
    s.delayBuf = [...this.delayBuf]
    s.batchSize = this.batchSize
    s.invRatioQ16 = this.invRatioQ16
    s.fsInKHz = this.fsInKHz
    s.fsOutKHz = this.fsOutKHz
    s.inputDelay = this.inputDelay
    return s
  }
}

/** silk_resampler_init (the decode directions we need). */
export function resamplerInit(
  state: SilkResamplerState,
  fsHzIn: number,
  fsHzOut: number,
): void {
  state.sIIR.fill(0)
  state.sFIR.fill(0)
  state.delayBuf.fill(0)
  state.fsInKHz = Math.floor(fsHzIn / 1000)
  state.fsOutKHz = Math.floor(fsHzOut / 1000)
  state.batchSize = state.fsInKHz * MAX_BATCH_MS
  state.inputDelay = DELAY_MATRIX_DEC[rateID(fsHzIn)]![rateID(fsHzOut)]!
  // invRatio_Q16, with the C's round-up loop (and its SMULWW quirk).
  const up2x = fsHzOut > fsHzIn && fsHzOut !== fsHzIn * 2 ? 1 : 0
  state.invRatioQ16 = (Math.floor((fsHzIn << (14 + up2x)) / fsHzOut) << 2) | 0
  while (smulww(state.invRatioQ16, fsHzOut) < fsHzIn << up2x) {
    state.invRatioQ16++
  }
}

/** silk_resampler_private_up2_HQ: the allpass 2× upsampler. */
function up2Hq(s: number[], out: number[], outOffset: number, input: number[], inOffset: number, len: number): void {
  for (let k = 0; k < len; k++) {
    const in32 = input[inOffset + k]! << 10

    // Even output sample: three allpass sections.
    let y = i32(in32 - s[0]!)
    let x = smulwb(y, UP2_HQ_0[0]!)
    let out32_1 = i32(s[0]! + x)
    s[0] = i32(in32 + x)

    y = i32(out32_1 - s[1]!)
    x = smulwb(y, UP2_HQ_0[1]!)
    let out32_2 = i32(s[1]! + x)
    s[1] = i32(out32_1 + x)

    y = i32(out32_2 - s[2]!)
    x = smlawb(y, y, UP2_HQ_0[2]!)
    out32_1 = i32(s[2]! + x)
    s[2] = i32(out32_2 + x)

    out[outOffset + 2 * k] = i16(sat16(rshiftRound(out32_1, 10)))

    // Odd output sample: three allpass sections.
    y = i32(in32 - s[3]!)
    x = smulwb(y, UP2_HQ_1[0]!)
    out32_1 = i32(s[3]! + x)
    s[3] = i32(in32 + x)

    y = i32(out32_1 - s[4]!)
    x = smulwb(y, UP2_HQ_1[1]!)
    out32_2 = i32(s[4]! + x)
    s[4] = i32(out32_1 + x)

    y = i32(out32_2 - s[5]!)
    x = smlawb(y, y, UP2_HQ_1[2]!)
    out32_1 = i32(s[5]! + x)
    s[5] = i32(out32_2 + x)

    out[outOffset + 2 * k + 1] = i16(sat16(rshiftRound(out32_1, 10)))
  }
}

/**
 * silk_resampler: 8/12/16 kHz → 48 kHz. The output length is
 * inLen × fsOut/fsIn (exact for our frame sizes).
 */
export function resample(state: SilkResamplerState, input: number[]): number[] {
  const inLen = input.length
  const nSamples = state.fsInKHz - state.inputDelay

  // The 1 ms delay buffer: previous tail + this call's start.
  for (let i = 0; i < nSamples; i++) {
    state.delayBuf[state.inputDelay + i] = input[i]!
  }

  const out: number[] = []
  const process = (inp: number[], from: number, len: number, outAt: number): void => {
    // silk_resampler_private_IIR_FIR: up2 + fractional interpolation,
    // in batchSize chunks.
    let inDone = 0
    while (true) {
      const nSamplesIn = Math.min(len - inDone, state.batchSize)
      // The buffer: the FIR history + the 2× upsampled block.
      const buf = new Array<number>(ORDER_FIR_12 + 2 * nSamplesIn)
      for (let i = 0; i < ORDER_FIR_12; i++) buf[i] = state.sFIR[i]!
      up2Hq(state.sIIR, buf, ORDER_FIR_12, inp, from + inDone, nSamplesIn)

      const maxIndexQ16 = nSamplesIn << (16 + 1)
      for (let indexQ16 = 0; indexQ16 < maxIndexQ16; indexQ16 += state.invRatioQ16) {
        const tableIndex = smulwb(indexQ16 & 0xffff, 12)
        const bufPtr = indexQ16 >> 16
        let resQ15 = smulbb(buf[bufPtr]!, FRAC_FIR_12[tableIndex]![0]!)
        resQ15 = i32(resQ15 + i16(buf[bufPtr + 1]!) * i16(FRAC_FIR_12[tableIndex]![1]!))
        resQ15 = i32(resQ15 + i16(buf[bufPtr + 2]!) * i16(FRAC_FIR_12[tableIndex]![2]!))
        resQ15 = i32(resQ15 + i16(buf[bufPtr + 3]!) * i16(FRAC_FIR_12[tableIndex]![3]!))
        resQ15 = i32(resQ15 + i16(buf[bufPtr + 4]!) * i16(FRAC_FIR_12[11 - tableIndex]![3]!))
        resQ15 = i32(resQ15 + i16(buf[bufPtr + 5]!) * i16(FRAC_FIR_12[11 - tableIndex]![2]!))
        resQ15 = i32(resQ15 + i16(buf[bufPtr + 6]!) * i16(FRAC_FIR_12[11 - tableIndex]![1]!))
        resQ15 = i32(resQ15 + i16(buf[bufPtr + 7]!) * i16(FRAC_FIR_12[11 - tableIndex]![0]!))
        out[outAt++] = i16(sat16(rshiftRound(resQ15, 15)))
      }
      inDone += nSamplesIn
      if (inDone >= len) {
        // Save the FIR history for the next call.
        for (let i = 0; i < ORDER_FIR_12; i++) {
          state.sFIR[i] = buf[(nSamplesIn << 1) + i]!
        }
        break
      }
      // Multi-chunk frames: shift the history (a fresh buf each
      // chunk would lose it — carry it explicitly).
      for (let i = 0; i < ORDER_FIR_12; i++) {
        state.sFIR[i] = buf[(nSamplesIn << 1) + i]!
      }
    }
  }

  // First the delay buffer's 1 ms, then the rest of the input.
  process(state.delayBuf, 0, state.fsInKHz, 0)
  process(input, nSamples, inLen - state.fsInKHz, state.fsOutKHz)

  // Keep the tail for the next call.
  for (let i = 0; i < state.inputDelay; i++) {
    state.delayBuf[i] = input[inLen - state.inputDelay + i]!
  }
  return out
}
