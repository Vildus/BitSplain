/** AAC syntax edge cases the user-facing honesty rules depend on:
 *  pulse positions start at pulse_start_sfb's band, SBR after a
 *  dynamic-range FIL payload is still caught, scalefactor offsets can
 *  not underflow, and a raw_data_block missing a channel element must
 *  not reuse the previous frame's ICS. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { parseAudioSpecificConfig, type AacConfig } from '@/lib/aac/config'
import { decodeRawDataBlock, initialAacDecodeState } from '@/lib/aac/syntax'
import { AAC_SCALEFACTOR_MAP, AAC_SPECTRAL_MAPS } from '@/lib/aac/huffman'
import { AAC_SWB_OFFSET_1024 } from '@/lib/aac/tables'
import { decodeAac } from '@/lib/aac/aac-model'
import { ensureCorpus, runScript } from '../helpers/corpus'

const dir = ensureCorpus('aac-corpus', () => runScript('make-aac-corpus.py'))

class BitWriter {
  bits: number[] = []
  write(value: number, width: number): void {
    for (let i = width - 1; i >= 0; i--) this.bits.push((value >> i) & 1)
  }
  bytes(): Uint8Array {
    while (this.bits.length % 8) this.bits.push(0)
    const out = new Uint8Array(this.bits.length / 8)
    for (let i = 0; i < this.bits.length; i++) out[i >> 3] |= this.bits[i]! << (7 - (i & 7))
    return out
  }
}

function config(channelConfiguration: number): AacConfig {
  const w = new BitWriter()
  w.write(2, 5) // AAC-LC
  w.write(4, 4) // 44100
  w.write(channelConfiguration, 4)
  w.write(0, 1) // frameLengthFlag
  w.write(0, 1) // dependsOnCoreCoder
  w.write(0, 1) // extensionFlag
  const parsed = parseAudioSpecificConfig(w.bytes(), 0, w.bytes().length)
  if (parsed.unsupported) throw new Error(parsed.unsupported)
  return parsed.config
}

function writeScalefactorSymbol(w: BitWriter, symbol: number): void {
  for (const entry of AAC_SCALEFACTOR_MAP.values()) {
    if (entry.symbol === symbol) {
      w.write(entry.code, entry.codeLen)
      return
    }
  }
  throw new Error(`no scalefactor code for symbol ${symbol}`)
}

function writeZeroSpectralQuad(w: BitWriter): void {
  for (const entry of AAC_SPECTRAL_MAPS[0]!.values()) {
    if (entry.vectorCode === 0) {
      w.write(entry.code, entry.codeLen)
      return
    }
  }
  throw new Error('no zero quad in spectral codebook 1')
}

/** One long-window SCE with maxSfb bands of spectral codebook 1, then
 *  optional pulse data, then END. */
function sceWithPulse(opts: {
  maxSfb: number
  globalGain: number
  scalefactorSymbol: number
  pulse?: { startSfb: number; offset: number; amplitude: number }
}): Uint8Array {
  const w = new BitWriter()
  w.write(0, 3) // ID_SCE
  w.write(0, 4) // element_instance_tag
  w.write(opts.globalGain, 8)
  w.write(0, 1) // ics_reserved
  w.write(0, 2) // ONLY_LONG_SEQUENCE
  w.write(0, 1) // sine window
  w.write(opts.maxSfb, 6)
  w.write(0, 1) // predictor_data_present (long windows)
  // One section covering every band with spectral codebook 1.
  w.write(1, 4) // sect_cb
  w.write(opts.maxSfb, 5) // sect_len (no escape for <= 30 bands)
  for (let sfb = 0; sfb < opts.maxSfb; sfb++) writeScalefactorSymbol(w, opts.scalefactorSymbol)
  if (opts.pulse) {
    w.write(1, 1) // pulse_data_present
    w.write(0, 2) // number_of_pulses - 1 = 0
    w.write(opts.pulse.startSfb, 6)
    w.write(opts.pulse.offset, 5)
    w.write(opts.pulse.amplitude, 4)
  } else {
    w.write(0, 1)
  }
  w.write(0, 1) // tns_data_present
  w.write(0, 1) // gain_control_data_present
  for (let sfb = 0; sfb < opts.maxSfb; sfb++) writeZeroSpectralQuad(w)
  w.write(7, 3) // ID_END
  return w.bytes()
}

describe('AAC syntax edge cases', () => {
  it('pulse positions start at pulse_start_sfb’s first spectral line', () => {
    const bytes = sceWithPulse({
      maxSfb: 2,
      globalGain: 100,
      scalefactorSymbol: 60,
      pulse: { startSfb: 1, offset: 0, amplitude: 1 },
    })
    const steps: import('@/lib/steps').DecodeStep[] = []
    const result = decodeRawDataBlock(
      bytes,
      0,
      bytes.length,
      config(1),
      initialAacDecodeState(),
      0,
      steps,
    )
    expect(result.outputChannels).toHaveLength(1)
    const pulse = steps.find((s) => s.type === 'aac:pulse')
    expect(pulse).toBeDefined()
    if (pulse?.type !== 'aac:pulse') throw new Error('expected pulse step')
    expect(pulse.pulseStartSfb).toBe(1)
    expect(AAC_SWB_OFFSET_1024[4]![1]).toBe(4)
    expect(pulse.positions).toEqual([4])
  })

  it('rejects a scalefactor offset that underflows below zero', () => {
    const bytes = sceWithPulse({ maxSfb: 1, globalGain: 0, scalefactorSymbol: 0 })
    expect(() =>
      decodeRawDataBlock(bytes, 0, bytes.length, config(1), initialAacDecodeState(), 0, []),
    ).toThrow(/outside 0\.\.255/)
  })

  it('catches SBR in a FIL payload after a dynamic-range extension', () => {
    const w = new BitWriter()
    w.write(6, 3) // ID_FIL
    w.write(3, 4) // count = 3 bytes of extension payload
    w.write(0xb, 4) // EXT_DYNAMIC_RANGE
    w.write(0, 1) // pce_tag_present
    w.write(0, 1) // excluded_chns_present
    w.write(0, 1) // drc_bands_present
    w.write(0, 1) // prog_ref_level_present
    w.write(0, 1) // dyn_rng_sgn
    w.write(0, 7) // dyn_rng_ctl — 12 bits, so the DRC payload is 2 bytes
    w.write(0xd, 4) // EXT_SBR_DATA in the third payload byte
    w.write(0, 4)
    w.write(7, 3) // ID_END
    const bytes = w.bytes()
    expect(() =>
      decodeRawDataBlock(bytes, 0, bytes.length, config(1), initialAacDecodeState(), 0, []),
    ).toThrow(/SBR extension data/)
  })

  it('does not reuse the previous frame’s ICS for a missing channel element', () => {
    const bytes = new Uint8Array(readFileSync(join(dir, 'tone-mono.aac')))
    const model = decodeAac(bytes, 'tone-mono.aac')
    const unit = model.accessUnits[0]!
    const state = initialAacDecodeState()
    decodeRawDataBlock(bytes, unit.byteStart, unit.byteEnd, unit.config, state, 0, [])
    const endOnly = Uint8Array.from([0xe0]) // ID_END + byte_alignment
    expect(() =>
      decodeRawDataBlock(endOnly, 0, endOnly.length, unit.config, state, 1, []),
    ).toThrow(/did not carry it/)
  })
})
