/**
 * One full CELT frame decode (libopus celt_decoder.c
 * celt_decode_with_ec, decode path): the opening + energies + the
 * band shapes (PVQ) + anti-collapse + synthesis (denormalisation,
 * inverse MDCT with overlap-add, the decoded postfilter) and the
 * de-emphasis — producing final PCM. The stream state (energies,
 * overlap history, postfilter, de-emphasis memory, folding seed)
 * threads across frames.
 */
import type { DecodeStep } from '../../steps'
import { EcDecoder } from '../ec'
import { NB_EBANDS, window120 } from './tables'
import { decodeCeltOpening, type CeltEnergyState } from './opening'
import { antiCollapse, denormaliseBands, quantAllBands } from './bands'
import { BITRES } from './rate'
import { OVERLAP, SHORT_MDCT_SIZE, cltMdctBackward, type MdctOverlapTrace } from './mdct'

const DECODE_BUFFER_SIZE = 2048
const COMBFILTER_MINPERIOD = 15
/** The 48 kHz mode's de-emphasis coefficient (static_modes_float.h). */
const PREEMPH = 0.8500061

/** One MDCT block's overlap decomposition, tagged with its channel and
 *  block index (transient frames have several blocks). */
export interface CeltOverlapTrace extends MdctOverlapTrace {
  channel: number
  block: number
}

/** The gains table for the three postfilter tapsets (celt.c). */
const PF_GAINS = [
  [0.306640625, 0.2170410156, 0.1296386719],
  [0.4638671875, 0.2680664062, 0],
  [0.7998046875, 0.1000976562, 0],
]

/** The per-stream CELT decoder state (zero-initialised, like libopus). */
export class CeltStreamState {
  /** Overlap + history buffer per stream channel. */
  readonly decodeMem: Float64Array[]
  /** Coarse+fine energy per 2 × band (log2 amplitude units). */
  oldBandE = new Float64Array(2 * NB_EBANDS)
  /** The previous frames' energies (the anti-collapse reference) —
   * initialised to −28 by OPUS_RESET_STATE. */
  oldLogE = new Float64Array(2 * NB_EBANDS).fill(-28)
  oldLogE2 = new Float64Array(2 * NB_EBANDS).fill(-28)
  /** De-emphasis filter memory per stream channel. */
  preemphMem: number[]
  /** The folding PRNG seed — the previous frame's final EC rng. */
  rng = 0
  /** The decoded postfilter parameters, current + previous. */
  pfPeriod = 0
  pfGain = 0
  pfTapset = 0
  pfPeriodOld = 0
  pfGainOld = 0
  pfTapsetOld = 0

  constructor(public channels: number) {
    this.decodeMem = Array.from(
      { length: channels },
      () => new Float64Array(DECODE_BUFFER_SIZE + OVERLAP),
    )
    this.preemphMem = new Array<number>(channels).fill(0)
  }

  /** A deep copy — snapshots for re-decoding from a mid-stream point. */
  clone(): CeltStreamState {
    const copy = new CeltStreamState(this.channels)
    for (let c = 0; c < this.channels; c++) copy.decodeMem[c]!.set(this.decodeMem[c]!)
    copy.oldBandE.set(this.oldBandE)
    copy.oldLogE.set(this.oldLogE)
    copy.oldLogE2.set(this.oldLogE2)
    copy.preemphMem = [...this.preemphMem]
    copy.rng = this.rng
    copy.pfPeriod = this.pfPeriod
    copy.pfGain = this.pfGain
    copy.pfTapset = this.pfTapset
    copy.pfPeriodOld = this.pfPeriodOld
    copy.pfGainOld = this.pfGainOld
    copy.pfTapsetOld = this.pfTapsetOld
    return copy
  }

  /** OPUS_RESET_STATE (mode switches): back to the fresh-state values
   *  — the memories cleared, oldLogE back to −28. */
  reset(): void {
    for (const mem of this.decodeMem) mem.fill(0)
    this.oldBandE.fill(0)
    this.oldLogE.fill(-28)
    this.oldLogE2.fill(-28)
    this.preemphMem.fill(0)
    this.rng = 0
    this.pfPeriod = 0
    this.pfGain = 0
    this.pfTapset = 0
    this.pfPeriodOld = 0
    this.pfGainOld = 0
    this.pfTapsetOld = 0
  }

  /** The energy state the opening reads (views, not copies). */
  energyState(): CeltEnergyState {
    return {
      oldBandE: [
        this.oldBandE.subarray(0, NB_EBANDS),
        this.oldBandE.subarray(NB_EBANDS, 2 * NB_EBANDS),
      ],
    }
  }
}

/** comb_filter_const (celt.c, float): the constant-coefficient part. */
function combFilterConst(
  x: Float64Array,
  offset: number,
  t: number,
  n: number,
  g10: number,
  g11: number,
  g12: number,
): void {
  let x4 = x[offset - t - 2]!
  let x3 = x[offset - t - 1]!
  let x2 = x[offset - t]!
  let x1 = x[offset - t + 1]!
  for (let i = 0; i < n; i++) {
    const x0 = x[offset + i - t + 2]!
    x[offset + i] = x[offset + i]! + g10 * x2 + g11 * (x1 + x3) + g12 * (x0 + x4)
    x4 = x3
    x3 = x2
    x2 = x1
    x1 = x0
  }
}

/** comb_filter (celt.c, float): the decoded running postfilter. */
function combFilter(
  x: Float64Array,
  offset: number,
  t0: number,
  t1: number,
  n: number,
  g0: number,
  g1: number,
  tapset0: number,
  tapset1: number,
): void {
  if (g0 === 0 && g1 === 0) return
  t0 = Math.max(t0, COMBFILTER_MINPERIOD)
  t1 = Math.max(t1, COMBFILTER_MINPERIOD)
  const g00 = g0 * PF_GAINS[tapset0]![0]!
  const g01 = g0 * PF_GAINS[tapset0]![1]!
  const g02 = g0 * PF_GAINS[tapset0]![2]!
  const g10 = g1 * PF_GAINS[tapset1]![0]!
  const g11 = g1 * PF_GAINS[tapset1]![1]!
  const g12 = g1 * PF_GAINS[tapset1]![2]!
  let x1 = x[offset - t1 + 1]!
  let x2 = x[offset - t1]!
  let x3 = x[offset - t1 - 1]!
  let x4 = x[offset - t1 - 2]!
  let overlapN = OVERLAP
  if (g0 === g1 && t0 === t1 && tapset0 === tapset1) overlapN = 0
  for (let i = 0; i < overlapN; i++) {
    const x0 = x[offset + i - t1 + 2]!
    const f = window120[i]! * window120[i]!
    x[offset + i] =
      x[offset + i]! +
      (1 - f) * g00 * x[offset + i - t0]! +
      (1 - f) * g01 * (x[offset + i - t0 + 1]! + x[offset + i - t0 - 1]!) +
      (1 - f) * g02 * (x[offset + i - t0 + 2]! + x[offset + i - t0 - 2]!) +
      f * g10 * x2 +
      f * g11 * (x1 + x3) +
      f * g12 * (x0 + x4)
    x4 = x3
    x3 = x2
    x2 = x1
    x1 = x0
  }
  if (g1 === 0) return
  combFilterConst(x, offset + overlapN, t1, n - overlapN, g10, g11, g12)
}

/** The frame decode's result. */
export interface CeltFrameResult {
  /** Interleaved PCM, N·streamChannels samples, int16 scale. */
  pcm: Int16Array
  /** The final per-band energies (2 × bands, log2 amplitude). */
  energies: Float64Array
  /** The collapse masks per channel × band. */
  collapseMasks: number[]
  isTransient: boolean
  silence: boolean
  /** The allocation's PVQ bits per band, for the UI. */
  allocationBits: number[]
  /** The decoded shape vectors per channel (the norms, pre-gain). */
  norms?: number[][]
  tell: number
}

/**
 * Decode one CELT frame: `frameStart..frameEnd` is the frame's byte
 * range (no TOC), `lm` the size, `c` the packet's channel count,
 * `end` the end band. Mutates `state`.
 */
/** Hybrid frame options: a shared range coder (the SILK part decoded
 *  before it on the same payload), the first coded band (hybrid starts
 *  at 17 — SILK owns 0–16), and an interleaved PCM buffer to
 *  ACCUMULATE onto (hybrid adds its high band to SILK's output). */
export interface CeltFrameOptions {
  /** An existing range decoder (hybrid); omit to create one over the
   *  frame's bytes. */
  dec?: EcDecoder
  /** The first coded band (0 normally, 17 for hybrid). */
  start?: number
  /** Existing interleaved PCM to add into (hybrid accumulation). */
  accumulate?: number[]
  /** Collect the TDAC overlap decomposition per channel/block (the
   *  Audio tab's overlap inspector). Omitted on the audio-decode path. */
  overlapTrace?: CeltOverlapTrace[]
}

/** One MDCT block, optionally recording its overlap decomposition. */
function mdctBlock(
  freq: number[],
  blk: number,
  out: Float64Array,
  shift: number,
  b: number,
  channel: number,
  options: CeltFrameOptions,
): void {
  if (!options.overlapTrace) {
    cltMdctBackward(freq, blk, out, shift, b)
    return
  }
  const trace: MdctOverlapTrace = {
    previous: new Float64Array(),
    current: new Float64Array(),
    mixed: new Float64Array(),
    previousContribution: new Float64Array(),
    currentContribution: new Float64Array(),
  }
  cltMdctBackward(freq, blk, out, shift, b, trace)
  options.overlapTrace.push({ channel, block: blk, ...trace })
}

export function* decodeCeltFrame(
  bytes: Uint8Array,
  frameStart: number,
  frameEnd: number,
  lm: number,
  c: number,
  end: number,
  state: CeltStreamState,
  packetIndex: number,
  options: CeltFrameOptions = {},
): Generator<DecodeStep, CeltFrameResult> {
  const start = options.start ?? 0
  const cc = state.channels
  const n = SHORT_MDCT_SIZE << lm
  const m = 1 << lm
  const frameBits = (frameEnd - frameStart) * 8

  // A mono packet after stereo: keep the max energy per band.
  if (c === 1) {
    for (let i = 0; i < NB_EBANDS; i++) {
      state.oldBandE[i] = Math.max(state.oldBandE[i]!, state.oldBandE[NB_EBANDS + i]!)
    }
  }

  const dec = options.dec ?? new EcDecoder(bytes, frameStart, frameEnd, packetIndex)
  if (!options.dec) yield* dec.initStep()

  // ---- the opening: flags, energies, allocation, fine energy ----
  const opening = yield* decodeCeltOpening(dec, state.energyState(), lm, c, end, start)
  const { isTransient, silence, spread, tfRes, allocation } = opening
  const energies: Float64Array[] = opening.fineEnergies ?? opening.energies

  // ---- the band shapes (skipped for silence — the folded result is
  // discarded and no EC bits remain; libopus's walk consumes none) ----
  const xChannels: number[][] = Array.from({ length: c }, () => new Array<number>(n).fill(0))
  let collapseMasks: number[] = new Array<number>(c * NB_EBANDS).fill(0)
  if (!silence) {
    const totalBitsQ3 = frameBits * (1 << BITRES) - allocation.antiCollapseRsv
    const qab = yield* quantAllBands(
      {
        dec,
        lm,
        channels: c,
        start,
        end,
        codedBands: allocation.codedBands,
        intensity: allocation.intensity,
        dualStereo: allocation.dualStereo,
        spread,
        isTransient,
        tfRes,
        pulses: allocation.bits,
        totalBits: totalBitsQ3,
        balance: allocation.balance,
        seed: state.rng,
      },
      xChannels,
    )
    collapseMasks = qab.collapseMasks
    

    // The anti-collapse bit + the final energy refinement.
    let antiCollapseOn = false
    if (allocation.antiCollapseRsv > 0) {
      antiCollapseOn =
        (yield* dec.decodeBits(1, 'anti-collapse', {
          valueLabel: 'transient frames only: force energy into collapsed (all-zero) bands to avoid the gap clapping shut',
          destination: 'the post-energy floor of collapsed bands',
        })) === 1
    }
    
    yield* unquantEnergyFinalise(
      energies, allocation.ebits, allocation.finePriority, frameBits - dec.tell, c, end, dec, start,
    )
    if (antiCollapseOn) {
      antiCollapse(
        lm, c, start, end,
        toFlat(energies), state.oldLogE, state.oldLogE2,
        allocation.bits, qab.seed, xChannels, collapseMasks,
      )
    }
  }

  // Write the final energies into the stream state.
  for (let ch = 0; ch < c; ch++) {
    for (let i = 0; i < end; i++) {
      state.oldBandE[ch * NB_EBANDS + i] = energies[ch]![i]!
    }
    for (let i = end; i < NB_EBANDS; i++) {
      state.oldBandE[ch * NB_EBANDS + i] = 0
    }
  }
  if (silence) {
    for (let i = 0; i < 2 * NB_EBANDS; i++) state.oldBandE[i] = -28
  }

  // ---- synthesis: shift the history, denormalise, IMDCT ----
  const outSyn: Float64Array[] = []
  for (let ch = 0; ch < cc; ch++) {
    const mem = state.decodeMem[ch]!
    mem.copyWithin(0, n, DECODE_BUFFER_SIZE + OVERLAP)
    outSyn.push(mem.subarray(DECODE_BUFFER_SIZE - n))
  }

  let b: number
  let nb: number
  let shift: number
  if (isTransient) {
    b = m
    nb = SHORT_MDCT_SIZE
    shift = 3
  } else {
    b = 1
    nb = n
    shift = 3 - lm
  }

  const freq = new Array<number>(n).fill(0)
  /** Emit a synthesis step. These stages consume no bitstream bytes (the
   *  spectrum and time samples derive from what the EC reads produced),
   *  so they anchor at the frame's end. */
  const emitSyn = (stage: 'denormalise' | 'imdct', channel: number, values: number[]): DecodeStep => ({
    type: 'celt:synthesis',
    category: 'celt',
    bitStart: frameEnd * 8,
    bitEnd: frameEnd * 8,
    packetIndex,
    stage,
    channel,
    values: [...values],
    description:
      stage === 'denormalise'
        ? `Synthesis: the band gains turn channel ${channel}'s unit norms into the MDCT spectrum`
        : `Synthesis: the inverse MDCT turns channel ${channel}'s spectrum into ${n} time samples (overlap-add included)`,
  })
  if (cc === 2 && c === 1) {
    // Mono → stereo: decode once, synthesise both channels.
    denormaliseBands(xChannels[0]!, freq, state.oldBandE, start, end, m, SHORT_MDCT_SIZE, silence)
    yield emitSyn('denormalise', 0, freq)
    for (let ch = 0; ch < cc; ch++) {
      for (let blk = 0; blk < b; blk++) {
        mdctBlock(freq, blk, outSyn[ch]!.subarray(nb * blk), shift, b, ch, options)
      }
      yield emitSyn('imdct', ch, Array.from(outSyn[ch]!.subarray(0, n)))
    }
  } else if (cc === 1 && c === 2) {
    // Stereo → mono: downmix in the frequency domain.
    const freq2 = new Array<number>(n).fill(0)
    denormaliseBands(xChannels[0]!, freq, state.oldBandE, start, end, m, SHORT_MDCT_SIZE, silence)
    denormaliseBands(xChannels[1]!, freq2, state.oldBandE.subarray(NB_EBANDS), start, end, m, SHORT_MDCT_SIZE, silence)
    for (let i = 0; i < n; i++) freq[i] = (freq[i]! + freq2[i]!) / 2
    yield emitSyn('denormalise', 0, freq)
    for (let blk = 0; blk < b; blk++) {
      mdctBlock(freq, blk, outSyn[0]!.subarray(nb * blk), shift, b, 0, options)
    }
    yield emitSyn('imdct', 0, Array.from(outSyn[0]!.subarray(0, n)))
  } else {
    for (let ch = 0; ch < cc; ch++) {
      denormaliseBands(
        xChannels[ch]!, freq, state.oldBandE.subarray(ch * NB_EBANDS), start, end, m, SHORT_MDCT_SIZE, silence,
      )
      yield emitSyn('denormalise', ch, freq)
      for (let blk = 0; blk < b; blk++) {
        mdctBlock(freq, blk, outSyn[ch]!.subarray(nb * blk), shift, b, ch, options)
      }
      yield emitSyn('imdct', ch, Array.from(outSyn[ch]!.subarray(0, n)))
    }
  }
  

  // ---- the decoded postfilter ----
  const pitch = opening.postfilter ? opening.postfilter.pitch : 0
  const gain = opening.postfilter ? 0.09375 * (opening.postfilter.gain + 1) : 0
  const tapset = opening.postfilter ? opening.postfilter.tapset : 0
  for (let ch = 0; ch < cc; ch++) {
    // The comb filter reads back up to COMBFILTER_MAXPERIOD samples of
    // history before the frame start — operate on the full decode memory
    // with the frame's base offset (C: out_syn[c] points into decode_mem).
    const out = state.decodeMem[ch]!
    const base = DECODE_BUFFER_SIZE - n
    combFilter(
      out, base, state.pfPeriodOld, state.pfPeriod, SHORT_MDCT_SIZE,
      state.pfGainOld, state.pfGain, state.pfTapsetOld, state.pfTapset,
    )
    if (lm !== 0) {
      combFilter(
        out, base + SHORT_MDCT_SIZE, state.pfPeriod, pitch, n - SHORT_MDCT_SIZE,
        state.pfGain, gain, state.pfTapset, tapset,
      )
    }
  }
  state.pfPeriodOld = state.pfPeriod
  state.pfGainOld = state.pfGain
  state.pfTapsetOld = state.pfTapset
  state.pfPeriod = pitch
  state.pfGain = gain
  state.pfTapset = tapset
  if (lm !== 0) {
    state.pfPeriodOld = state.pfPeriod
    state.pfGainOld = state.pfGain
    state.pfTapsetOld = state.pfTapset
  }

  

  // ---- the energy history (anti-collapse reference) ----
  if (!isTransient) {
    state.oldLogE2.set(state.oldLogE)
    state.oldLogE.set(state.oldBandE)
  } else {
    for (let i = 0; i < 2 * NB_EBANDS; i++) {
      state.oldLogE[i] = Math.min(state.oldLogE[i]!, state.oldBandE[i]!)
    }
  }
  for (let ch = 0; ch < 2; ch++) {
    for (let i = end; i < NB_EBANDS; i++) {
      state.oldBandE[ch * NB_EBANDS + i] = 0
      state.oldLogE[ch * NB_EBANDS + i] = -28
      state.oldLogE2[ch * NB_EBANDS + i] = -28
    }
  }
  if (c === 1) {
    // libopus (celt_decoder.c): after every mono frame the channel-2 slots
    // mirror channel 1, so the max-combining above is a no-op for mono
    // streams and picks the stronger prediction after stereo→mono switches.
    state.oldBandE.copyWithin(NB_EBANDS, 0, NB_EBANDS)
    state.oldLogE.copyWithin(NB_EBANDS, 0, NB_EBANDS)
    state.oldLogE2.copyWithin(NB_EBANDS, 0, NB_EBANDS)
  }
  state.rng = dec.rng

  // ---- de-emphasis → PCM ----
  const pcm = new Int16Array(n * cc)
  for (let ch = 0; ch < cc; ch++) {
    const out = outSyn[ch]!
    let memI = state.preemphMem[ch]!
    for (let i = 0; i < n; i++) {
      const tmp = out[i]! + 1e-30 + memI
      memI = PREEMPH * tmp
      if (options.accumulate) {
        // Hybrid: ADD onto the SILK output (celt_decode_with_ec's
        // accum path — a FLOAT add, converted to int16 once here,
        // matching the reference build's single final conversion).
        const existing = options.accumulate[i * cc + ch] ?? 0
        pcm[i * cc + ch] = float2int16(existing + tmp)
      } else {
        pcm[i * cc + ch] = float2int16(tmp)
      }
    }
    state.preemphMem[ch] = memI
    const channelPcm: number[] = []
    for (let i = 0; i < n; i++) channelPcm.push(pcm[i * cc + ch]!)
    yield {
      type: 'celt:synthesis',
      category: 'celt',
      bitStart: frameEnd * 8,
      bitEnd: frameEnd * 8,
      packetIndex,
      stage: 'pcm',
      channel: ch,
      values: channelPcm,
      description: `Synthesis: the de-emphasis filter produces channel ${ch}'s ${n} output samples`,
    }
  }

  return {
    pcm,
    energies: state.oldBandE.slice(),
    collapseMasks,
    isTransient,
    silence,
    allocationBits: allocation.bits,
    norms: xChannels,
    tell: dec.tell,
  }
}

/** unquant_energy_finalise (quant_bands.c) — the leftover fine bits. */
function* unquantEnergyFinalise(
  energies: Float64Array[],
  fineQuant: number[],
  finePriority: number[],
  bitsLeftIn: number,
  c: number,
  end: number,
  dec: EcDecoder,
  start = 0,
): Generator<DecodeStep> {
  let bitsLeft = bitsLeftIn
  for (let prio = 0; prio < 2; prio++) {
    for (let i = start; i < end && bitsLeft >= c; i++) {
      if (fineQuant[i]! >= 8 || finePriority[i]! !== prio) continue
      for (let ch = 0; ch < c; ch++) {
        const q2 = yield* dec.decodeBits(1, `final energy ch${ch} band ${i}`, {
          valueLabel: 'the fine-energy bit — one extra bit of precision on this band\'s energy (±1/2 dB)',
          destination: `band ${i}\'s final energy`,
        })
        const offset = (q2 - 0.5) * (1 << (14 - fineQuant[i]! - 1)) * (1 / 16384)
        energies[ch]![i] = energies[ch]![i]! + offset
        bitsLeft--
      }
    }
  }
}

function toFlat(energies: Float64Array[]): Float64Array {
  const flat = new Float64Array(2 * NB_EBANDS)
  for (let ch = 0; ch < energies.length; ch++) {
    flat.set(energies[ch]!.subarray(0, NB_EBANDS), ch * NB_EBANDS)
  }
  return flat
}

/** The float2int16 round-half-to-even trick (lrintf's default mode). */
const f64Buf = new Float64Array(1)
const i32Buf = new Int32Array(f64Buf.buffer)
function float2int16(x: number): number {
  f64Buf[0] = x + 6755399441055744.0
  let v = i32Buf[0]!
  if (v > 32767) v = 32767
  if (v < -32768) v = -32768
  return v
}
