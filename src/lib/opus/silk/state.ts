/**
 * The SILK decoder state — the cross-frame predictors and flags that
 * persist between payloads (silk's channel_state + the stereo state).
 * Structured like libopus's: one SilkChannelState per internal channel
 * plus the shared stereo prediction state, cloned for the segment
 * snapshots (the same threading model the CELT decode uses).
 */
import { nlsfCodebookFor } from './tables'
import { SilkResamplerState, resamplerInit } from './resampler'

export const TYPE_NO_VOICE_ACTIVITY = 0
export const TYPE_UNVOICED = 1
export const TYPE_VOICED = 2

export const CODE_INDEPENDENTLY = 0
export const CODE_INDEPENDENTLY_NO_LTP_SCALING = 1
export const CODE_CONDITIONALLY = 2

/** The signal types as the UI shows them. */
export const SIGNAL_TYPE_NAMES = ['no voice activity', 'unvoiced', 'voiced'] as const

/** One internal channel's state (silk_decoder_state, decode-relevant). */
export class SilkChannelState {
  /** The internal sampling rate in kHz (8/12/16) — 0 until set. */
  fs_kHz = 0
  /** The LPC filter order (10 at 8/12 kHz, 16 at 16 kHz). */
  lpcOrder = 16
  /** 5 ms subframes per SILK frame (2 for 10 ms payloads, else 4). */
  nbSubfr = 4
  /** The SILK frames inside the current packet. */
  nFramesPerPacket = 1
  /** The frame within the packet being decoded. */
  nFramesDecoded = 0
  /** The frame length in samples (fs_kHz × the frame duration). */
  frameLength = 320

  /** The gain quantizer's hysteresis (silk's LastGainIndex). */
  lastGainIndex = 10
  /** The previous frame's NLSFs (the interpolation source). */
  prevNLSF = new Array<number>(16).fill(0)
  /** Set after a state reset: LSF interpolation is disabled. */
  firstFrameAfterReset = 1
  /** The entropy coder's cross-frame type memory. */
  ecPrevSignalType = TYPE_NO_VOICE_ACTIVITY
  /** The entropy coder's cross-frame pitch-lag memory. */
  ecPrevLagIndex = 0
  /** The synthesis state (decode_core): the previous frame's gain. */
  prevGainQ16 = 65536
  /** The LPC filter memory (sLPC_Q14_buf). */
  sLPCQ14Buf = new Array<number>(16).fill(0)
  /** The pitch/LTP history (outBuf) — ltp_mem_length + 2 subframes. */
  outBuf: number[] = []
  /** The previous frame's lag (the LTP fallback) — set to 100 on reset. */
  lagPrev = 100
  /** The previous frame's signal type. */
  prevSignalType = TYPE_NO_VOICE_ACTIVITY
  /** The resampler to the API rate (48 kHz), per channel. */
  resampler = new SilkResamplerState()

  /** The current packet's flags (decoded before the frames). */
  vadFlags: number[] = []
  lbrrFlags: number[] = []

  /** silk_decoder_set_fs: the rate-dependent tables and resets. */
  setFs(fs_kHz: number, frameDurationMs: number): void {
    const nbSubfr = frameDurationMs <= 10 ? 2 : 4
    const nFramesPerPacket = frameDurationMs <= 20 ? 1 : frameDurationMs <= 40 ? 2 : 3
    const changed = fs_kHz !== this.fs_kHz || nbSubfr !== this.nbSubfr
    this.fs_kHz = fs_kHz
    this.nbSubfr = nbSubfr
    this.nFramesPerPacket = nFramesPerPacket
    this.frameLength = (frameDurationMs / this.nFramesPerPacket) * fs_kHz
    // The pitch buffer's size only changes with the frame shape —
    // its CONTENTS persist across packets (only a rate switch wipes
    // it, below).
    const outBufLen = 20 * fs_kHz + 2 * (frameDurationMs / Math.max(this.nFramesPerPacket, 1)) * fs_kHz
    if (this.outBuf.length !== outBufLen) {
      this.outBuf = new Array<number>(outBufLen).fill(0)
    }
    if (changed) {
      // decoder_set_fs.c's reset (a rate switch invalidates the
      // predictors) + the resampler re-init.
      resamplerInit(this.resampler, fs_kHz * 1000, 48000)
      this.lpcOrder = fs_kHz === 16 ? 16 : 10
      this.firstFrameAfterReset = 1
      this.lastGainIndex = 10
      this.ecPrevSignalType = TYPE_NO_VOICE_ACTIVITY
      this.lagPrev = 100
      this.prevSignalType = TYPE_NO_VOICE_ACTIVITY
      this.outBuf.fill(0)
    }
  }

  clone(): SilkChannelState {
    const s = new SilkChannelState()
    s.fs_kHz = this.fs_kHz
    s.lpcOrder = this.lpcOrder
    s.nbSubfr = this.nbSubfr
    s.nFramesPerPacket = this.nFramesPerPacket
    s.nFramesDecoded = this.nFramesDecoded
    s.frameLength = this.frameLength
    s.lastGainIndex = this.lastGainIndex
    s.prevNLSF = [...this.prevNLSF]
    s.firstFrameAfterReset = this.firstFrameAfterReset
    s.ecPrevSignalType = this.ecPrevSignalType
    s.ecPrevLagIndex = this.ecPrevLagIndex
    s.prevGainQ16 = this.prevGainQ16
    s.sLPCQ14Buf = [...this.sLPCQ14Buf]
    s.outBuf = [...this.outBuf]
    s.lagPrev = this.lagPrev
    s.prevSignalType = this.prevSignalType
    s.resampler = this.resampler.clone()
    s.vadFlags = [...this.vadFlags]
    s.lbrrFlags = [...this.lbrrFlags]
    return s
  }

  /** The NLSF codebook for this channel's rate. */
  get nlsfCodebook() {
    return nlsfCodebookFor(this.fs_kHz)
  }
}

/** The stream-level SILK state (per channel + the stereo prediction). */
export class SilkStreamState {
  channels: SilkChannelState[]
  /** The stereo predictors' previous values (sStereo.pred_prev_Q13). */
  predPrevQ13: [number, number] = [0, 0]
  /** The stereo MS→LR frame buffers' tails (sStereo.sMid/sSide). */
  sMid = [0, 0]
  sSide = [0, 0]
  /** Whether the previous frame decoded only the middle channel. */
  prevDecodeOnlyMiddle = 0
  /** The previous payload's INTERNAL channel count (the packet's — a
   *  mono packet inside a stereo stream decodes one internal channel
   *  but outputs both). 0 until the first payload. */
  nChannelsInternal = 0
  /** Transient (this payload only): the stream just collapsed from
   *  stereo to mono — the right channel continues through channel 1's
   *  resampler instead of a hard copy (dec_API's stereo_to_mono). */
  stereoToMono = false

  constructor(channelCount: number) {
    this.channels = Array.from({ length: channelCount }, () => new SilkChannelState())
  }

  clone(): SilkStreamState {
    const s = new SilkStreamState(this.channels.length)
    s.channels = this.channels.map((c) => c.clone())
    s.predPrevQ13 = [...this.predPrevQ13] as [number, number]
    s.sMid = [...this.sMid]
    s.sSide = [...this.sSide]
    s.prevDecodeOnlyMiddle = this.prevDecodeOnlyMiddle
    s.nChannelsInternal = this.nChannelsInternal
    return s
  }

  /** silk_ResetDecoder (mode switches): a full reset of every channel
   *  and the stereo prediction state. */
  reset(channelCount = this.channels.length): void {
    this.channels = Array.from({ length: channelCount }, () => new SilkChannelState())
    this.predPrevQ13 = [0, 0]
    this.sMid = [0, 0]
    this.sSide = [0, 0]
    this.prevDecodeOnlyMiddle = 0
    this.nChannelsInternal = 0
    this.stereoToMono = false
  }
}
