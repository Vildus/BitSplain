/**
 * The Opus range coder (RFC 6716 §4.1/§5.1): the decoder verified by
 * round-trips against the ported encoder — values must match, the rng
 * must track, and ec_tell must agree at every point (the encoder's tell
 * is exactly the decoder's after the same symbols, per the RFC).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { EcDecoder } from '@/lib/opus/ec'
import { EcEncoder } from '@/lib/opus/ec-encoder'
import { decodeOpus, openOpusPacket } from '@/lib/opus/opus-model'
import { decodeOpusPacketSteps, decodeOpusSegment, startOpusStreamDecode } from '@/lib/opus/decode-pcm'
import type { CeltEcStep, SilkEcStep } from '@/lib/steps'
import { ensureCorpus, runScript } from '../helpers/corpus'

/** Deterministic PRNG (mulberry32). */
function rng(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

type Op =
  | { kind: 'bit'; bit: 0 | 1; logp: number }
  | { kind: 'icdf'; symbol: number; icdf: Uint8Array; ftb: number }
  | { kind: 'uint'; value: number; ft: number }
  | { kind: 'bits'; value: number; bits: number }

/** A random icdf table: a partition of 2^ftb into n positive parts. */
function randomIcdf(random: () => number, ftb: number): { icdf: Uint8Array; symbolCount: number } {
  const ft = 1 << ftb
  const n = 1 + Math.floor(random() * 7)
  // Partition ft into n parts ≥ 1 (stars and bars with positivity).
  const cuts = new Set<number>()
  while (cuts.size < n - 1) cuts.add(1 + Math.floor(random() * (ft - 2)))
  const sorted = [0, ...[...cuts].sort((a, b) => a - b), ft]
  const counts: number[] = []
  for (let i = 0; i < n; i++) counts.push(sorted[i + 1]! - sorted[i]!)
  // icdf[k] = ft − fh[k]; the last entry is 0.
  const icdf = new Uint8Array(n)
  let cumulative = 0
  for (let i = 0; i < n; i++) {
    cumulative += counts[i]!
    icdf[i] = i === n - 1 ? 0 : ft - cumulative
  }
  return { icdf, symbolCount: n }
}

function randomOps(random: () => number, count: number): Op[] {
  const ops: Op[] = []
  for (let i = 0; i < count; i++) {
    const pick = random()
    if (pick < 0.3) {
      ops.push({ kind: 'bit', bit: random() < 0.5 ? 0 : 1, logp: 1 + Math.floor(random() * 10) })
    } else if (pick < 0.7) {
      const ftb = 5 + Math.floor(random() * 4)
      const { icdf } = randomIcdf(random, ftb)
      const symbol = Math.floor(random() * icdf.length)
      ops.push({ kind: 'icdf', symbol, icdf, ftb })
    } else if (pick < 0.85) {
      const ft = 2 + Math.floor(random() * 4000)
      ops.push({ kind: 'uint', value: Math.floor(random() * ft), ft })
    } else {
      const bits = 1 + Math.floor(random() * 12)
      ops.push({ kind: 'bits', value: Math.floor(random() * (1 << bits)), bits })
    }
  }
  return ops
}

function runEncode(enc: EcEncoder, ops: Op[]): void {
  for (const op of ops) {
    if (op.kind === 'bit') enc.encodeBitLogp(op.bit, op.logp)
    else if (op.kind === 'icdf') enc.encodeIcdf(op.symbol, op.icdf, op.ftb)
    else if (op.kind === 'uint') enc.encodeUint(op.value, op.ft)
    else enc.encodeBits(op.value, op.bits)
  }
}

/** One full round-trip: encode → finalize → decode → values match. */
function roundTrip(ops: Op[], frameSlack: number): void {
  // Pass 1: measure the minimum frame the encoder needs.
  const probe = new EcEncoder(new Uint8Array(4096))
  runEncode(probe, ops)
  probe.done()
  const frameSize = probe.minFrameBytes + frameSlack

  // Pass 2: encode into the exact frame, recording the tell after each op.
  const buf = new Uint8Array(frameSize)
  const enc = new EcEncoder(buf)
  const encTells: number[] = []
  for (const op of ops) {
    if (op.kind === 'bit') enc.encodeBitLogp(op.bit, op.logp)
    else if (op.kind === 'icdf') enc.encodeIcdf(op.symbol, op.icdf, op.ftb)
    else if (op.kind === 'uint') enc.encodeUint(op.value, op.ft)
    else enc.encodeBits(op.value, op.bits)
    encTells.push(enc.tell)
  }
  enc.done()
  expect(enc.minFrameBytes).toBe(probe.minFrameBytes)

  // Decode.
  const dec = new EcDecoder(buf, 0, frameSize, 0)
  const steps = []
  for (const step of dec.initStep()) steps.push(step)
  let opIndex = 0
  for (const op of ops) {
    if (op.kind === 'bit') {
      for (const step of dec.decodeBitLogp(op.logp, 'test')) steps.push(step)
      expect(dec.lastValue).toBe(op.bit)
    } else if (op.kind === 'icdf') {
      for (const step of dec.decodeIcdf(op.icdf, op.ftb, 'test')) steps.push(step)
      expect(dec.lastValue).toBe(op.symbol)
    } else if (op.kind === 'uint') {
      for (const step of dec.decodeUint(op.ft, 'test')) steps.push(step)
      expect(dec.lastValue).toBe(op.value)
    } else {
      for (const step of dec.decodeBits(op.bits, 'test')) steps.push(step)
      expect(dec.lastValue).toBe(op.value)
    }
    // ec_tell must agree exactly, encoder and decoder, after every op.
    expect(dec.tell, `tell after op ${opIndex}`).toBe(encTells[opIndex]!)
    opIndex++
  }
  expect(steps.length).toBeGreaterThan(0)
  // Every step sits inside the frame.
  for (const step of steps) {
    expect(step.bitStart).toBeGreaterThanOrEqual(0)
    expect(step.bitEnd).toBeLessThanOrEqual(frameSize * 8)
  }
}

describe('the Opus range coder (encoder/decoder round-trips)', () => {
  it('round-trips random symbol sequences (100 seeds × mixed ops)', () => {
    for (let seed = 1; seed <= 100; seed++) {
      const random = rng(seed)
      const ops = randomOps(random, 40 + Math.floor(random() * 120))
      roundTrip(ops, 0)
    }
  })

  it('anchors steps to the bytes actually consumed — no renormalization, no highlight', () => {
    // A read that triggered no renormalization consumed nothing from the
    // byte stream: its step must highlight nothing (bitEnd === bitStart).
    // A renormalizing step highlights exactly the bytes it pulled.
    for (let seed = 300; seed <= 310; seed++) {
      const random = rng(seed)
      const ops = randomOps(random, 80)
      // Encode.
      const probe = new EcEncoder(new Uint8Array(4096))
      runEncode(probe, ops)
      probe.done()
      const buf = new Uint8Array(probe.minFrameBytes)
      const enc = new EcEncoder(buf)
      runEncode(enc, ops)
      enc.done()
      // Decode, collecting steps.
      const dec = new EcDecoder(buf, 0, buf.length, 0)
      const steps: Array<{ bitStart: number; bitEnd: number; renormBytes?: number }> = []
      for (const step of dec.initStep()) steps.push(step)
      for (const op of ops) {
        if (op.kind === 'bit') {
          for (const step of dec.decodeBitLogp(op.logp, 'test')) steps.push(step)
        } else if (op.kind === 'icdf') {
          for (const step of dec.decodeIcdf(op.icdf, op.ftb, 'test')) steps.push(step)
        } else if (op.kind === 'uint') {
          for (const step of dec.decodeUint(op.ft, 'test')) steps.push(step)
        } else {
          for (const step of dec.decodeBits(op.bits, 'test')) steps.push(step)
        }
      }
      const ec = steps.filter((s) => 'renormBytes' in s && s.renormBytes !== undefined)
      expect(ec.length, `seed ${seed}`).toBeGreaterThan(20)
      let renormalized = 0
      let pending = 0
      for (const step of ec) {
        if (step.renormBytes === 0) {
          expect(step.bitEnd, `seed ${seed}`).toBe(step.bitStart)
          pending++
        } else {
          expect(step.bitEnd - step.bitStart, `seed ${seed}`).toBe(step.renormBytes! * 8)
          renormalized++
        }
      }
      // Both kinds occur on any substantial sequence: most reads wait for
      // their renormalization, some pull a byte.
      expect(pending, `seed ${seed}`).toBeGreaterThan(0)
      expect(renormalized, `seed ${seed}`).toBeGreaterThan(0)
    }
  })

  it('round-trips with padding between the range data and the raw bits', () => {
    // Slack bytes between the range coder's end and the raw bits: the
    // RFC pads with zero bits, and the decoder must cope.
    for (let seed = 200; seed <= 210; seed++) {
      const random = rng(seed)
      const ops = randomOps(random, 60)
      roundTrip(ops, 7)
    }
  })

  it('round-trips single ops (edge cases)', () => {
    roundTrip([{ kind: 'bit', bit: 1, logp: 1 }], 0)
    roundTrip([{ kind: 'bit', bit: 0, logp: 15 }], 0)
    roundTrip([{ kind: 'uint', value: 0, ft: 2 }], 0)
    roundTrip([{ kind: 'uint', value: 12345, ft: 12346 }], 0)
    roundTrip([{ kind: 'bits', value: 0b101101, bits: 6 }], 0)
    roundTrip(
      [
        { kind: 'bit', bit: 0, logp: 2 },
        { kind: 'bits', value: 0xff, bits: 8 },
        { kind: 'bit', bit: 1, logp: 2 },
      ],
      0,
    )
  })

  it('decodes the raw bits from the frame end, LSB-first', () => {
    // 12 raw bits packed by hand into a 3-byte frame: LSB of the value
    // in bit 0 of the LAST byte, growing toward the MSB and backward.
    const frame = new Uint8Array([0x00, 0x06, 0x84])
    // Bits: value bit 0 = last byte bit 0, ..., bit 7 = last byte bit 7,
    // bit 8 = middle byte bit 0, etc.
    const value = (0x84 >> 0) | (0x06 << 8)
    const dec = new EcDecoder(frame, 0, frame.length, 0)
    const steps = [...dec.decodeBits(12, 'hand-packed')]
    expect(steps.length).toBe(1)
    expect(dec.lastValue).toBe(value)
    // The step anchors at the raw-bit bytes (the last two).
    expect(steps[0]!.bitStart).toBe(1 * 8)
    expect(steps[0]!.bitEnd).toBe(3 * 8)
  })

  it('init renormalizes immediately (rng > 2^23 after construction)', () => {
    const frame = new Uint8Array([0x7f, 0xaa, 0x55, 0x33, 0x00])
    const dec = new EcDecoder(frame, 0, frame.length, 0)
    expect(dec.initRng).toBeGreaterThan(1 << 23)
    expect(dec.initBytes).toBe(4) // b0 + 3 renormalization bytes
  })
})

describe('EC step meanings (the caller semantics)', () => {
  const corpusDir = ensureCorpus('opus-corpus', () => runScript('make-opus-corpus.py'))
  const decode = (name: string): (CeltEcStep | SilkEcStep)[] => {
    const bytes = new Uint8Array(readFileSync(join(corpusDir, name)))
    const model = decodeOpus(bytes, name)
    const stream = startOpusStreamDecode(model.container)
    decodeOpusSegment(stream, bytes, model.container, 0, 20)
    const decoded = decodeOpusPacketSteps(bytes, model.container, stream, 0)
    const packet = openOpusPacket(bytes, model, 0, decoded)!
    return packet.steps.filter((s) => s.type === 'celt:ec' || s.type === 'silk:ec') as (CeltEcStep | SilkEcStep)[]
  }

  it('carries the semantics of the representative CELT decisions', () => {
    const steps = decode('tone-mono.opus')
    // The allocation trim: the 11-symbol alphabet table.
    const trim = steps.find((s) => s.context === 'allocation trim')
    expect(trim?.meaning?.alphabet?.length).toBe(11)
    expect(trim?.meaning?.alphabet?.[0]).toContain('low bands')
    expect(trim?.meaning?.destination).toContain('allocation')
    // A tf change bit: both outcome labels.
    const tf = steps.find((s) => s.context.startsWith('tf change band'))
    expect(tf?.meaning?.label).toMatch(/keep|flip/)
    // The coarse energy (laplace): the 6 dB delta explanation.
    const energy = steps.find((s) => s.context.startsWith('coarse energy'))
    expect(energy?.meaning?.label).toContain('6 dB')
    // The fine energy: the extra-bits explanation.
    const fine = steps.find((s) => s.context.startsWith('fine energy'))
    expect(fine?.meaning?.label).toContain('FINE energy')
    // The descriptions lead with semantics, no raw rng dump.
    expect(trim?.description).not.toContain('rng →')
    expect(trim?.description).toContain('trim')
  })

  it('carries the semantics of the SILK decisions', () => {
    const steps = decode('silk-nb-mono-20.opus')
    // The signal type: the 6-entry alphabet (the frame's first read).
    const type = steps.find((s) => s.context.startsWith('signal type'))
    expect(type?.meaning?.alphabet?.length).toBe(6)
    expect(type?.meaning?.alphabet?.[2]).toContain('unvoiced')
    // The LSF stage-2 residual: the residual explanation.
    const lsf = steps.find((s) => s.context.startsWith('LSF stage-2 residual'))
    expect(lsf?.meaning?.label).toContain('residual')
    expect(lsf?.meaning?.destination).toContain('nlsfIndices')
    // The pitch lag (voiced frames only — the corpus's first frame is
    // unvoiced, so scan several packets).
    const bytes = new Uint8Array(readFileSync(join(corpusDir, 'silk-nb-mono-20.opus')))
    const model = decodeOpus(bytes, 'silk-nb-mono-20.opus')
    const voiced: (CeltEcStep | SilkEcStep)[] = []
    for (let p = 0; p < 6 && voiced.length === 0; p++) {
      const stream = startOpusStreamDecode(model.container)
      decodeOpusSegment(stream, bytes, model.container, Math.floor(p / 20), 20)
      const decoded = decodeOpusPacketSteps(bytes, model.container, stream, p)
      const packet = openOpusPacket(bytes, model, p, decoded)!
      voiced.push(
        ...packet.steps.filter(
          (s) => s.type === 'silk:ec' && s.context.startsWith('pitch lag index'),
        ) as (CeltEcStep | SilkEcStep)[],
      )
    }
    expect(voiced.length).toBeGreaterThan(0)
    expect(voiced[0]!.meaning?.label).toContain('pitch period')
    // The excitation seed: the RNG shuffle explanation.
    const seed = steps.find((s) => s.context.startsWith('excitation seed'))
    expect(seed?.meaning?.label).toContain('RNG')
  })

  it('the PVQ codeword explains the low-bits split', () => {
    const steps = decode('tone-mono.opus')
    // The codeword's own step is the uint (its label names cwrsi);
    // a large codeword splits into a uint + LOW raw bits.
    const pvq = steps.find((s) => s.context.includes('PVQ') && s.method === 'uint')
    expect(pvq?.meaning?.label).toContain('cwrsi')
    const split = steps.find((s) => s.method === 'raw-bits' && s.context.includes('PVQ'))
    expect(split?.meaning?.label).toContain('LOW')
  })
})
