/**
 * The SILK frame parameters — gains, LSFs, LPC coefficients, pitch
 * lags — verified against the instrumented libopus oracle, packet by
 * packet, with the true cross-frame state threading.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ensureCorpus, runScript } from '../helpers/corpus'

import { decodeOpus } from '@/lib/opus/opus-model'
import { parseOpusPacket, type OpusPacketToc } from '@/lib/opus/decode-packet'
import { decodeSilkPayload } from '@/lib/opus/silk/frame'
import { SilkStreamState } from '@/lib/opus/silk/state'
import type { DecodeStep } from '@/lib/steps'

// Self-generating: the corpus (and its instrumented-libopus oracle)
// builds itself under .corpus/ on the first run — nothing is
// expected to pre-exist, and a missing tool fails loudly.
const corpusDir = ensureCorpus('opus-corpus', () => runScript('make-opus-corpus.py'))

// Every fixture, every frame, every channel — the excitation decoder
// landed, so the bounds that used to apply (LBRR payloads, frames
// after the first of multi-frame payloads, stereo's side channel)
// are gone.
const FILES: {
  name: string
}[] = [
  'silk-nb-mono-10',
  'silk-nb-mono-20',
  'silk-nb-mono-40',
  'silk-nb-mono-60',
  'silk-mb-mono-20',
  'silk-wb-mono-20',
  'silk-wb-mono-fec-20',
  'silk-mb-stereo-20',
  'silk-wb-stereo-20',
  'silk-wb-stereo-60',
].map((name) => ({ name }))

/** One oracle "params" line. */
interface OracleParams {
  frame: number
  type: number
  offset: number
  interp: number
  seed: number
  lag?: number
  contour?: number
  per?: number
  ltpscale?: number
  ltpix: number[]
  cb1: number
  res: number[]
  nlsf: number[]
  a0: number[]
  a1: number[]
  gains: number[]
  pitchL: number[]
}

function parseDump(text: string): OracleParams[] {
  const out: OracleParams[] = []
  for (const line of text.split('\n')) {
    if (!line.startsWith('params ')) continue
    const get = (key: string): string | undefined => new RegExp(`(?:^| )${key} ?((?:-?\\d+ ?)*)`).exec(line)?.[1]
    const nums = (key: string): number[] => (get(key) ?? '').trim().split(' ').filter(Boolean).map(Number)
    const one = (key: string): number | undefined => {
      const m = new RegExp(` ${key}=(-?\\d+)`).exec(line)
      return m ? Number(m[1]) : undefined
    }
    out.push({
      frame: one('frame')!,
      type: one('type')!,
      offset: one('offset')!,
      interp: one('interp')!,
      seed: one('seed')!,
      lag: nums('lag')[0],
      contour: nums('contour')[0],
      per: nums('per')[0],
      ltpscale: nums('ltpscale')[0],
      ltpix: nums('ltpix'),
      cb1: nums('cb1')[0] ?? -1,
      res: nums('res'),
      nlsf: nums('nlsf'),
      a0: nums('a0'),
      a1: nums('a1'),
      gains: nums('gains'),
      pitchL: nums('pitchL'),
    })
  }
  return out
}

function drain<T>(gen: Generator<DecodeStep, T>): { steps: DecodeStep[]; value: T } {
  const steps: DecodeStep[] = []
  let next = gen.next()
  while (!next.done) {
    steps.push(next.value)
    next = gen.next()
  }
  return { steps, value: next.value }
}

function tocOf(bytes: Uint8Array, packet: { start: number; end: number }): {
  toc: OpusPacketToc | null
} {
  const gen = parseOpusPacket(bytes, packet as never)
  let pn = gen.next()
  while (!pn.done) {
    pn = gen.next()
  }
  return pn.value
}

describe('SILK frame parameters (corpus)', () => {
  it.each(FILES)('$name: every frame matches the oracle', ({ name }) => {
    const bytes = new Uint8Array(readFileSync(join(corpusDir, `${name}.opus`)))
    const model = decodeOpus(bytes, `${name}.opus`)
    const oracle = parseDump(readFileSync(join(corpusDir, `${name}-flags.txt`), 'utf8'))
    const stereo = name.includes('stereo')

    const state = new SilkStreamState(stereo ? 2 : 1)
    let compared = 0
    let voicedSeen = 0
    let interpSeen = 0
    // The oracle emits one line per FRAME PER CHANNEL, in decode
    // order — the same order our results come in.
    let oracleLine = 0
    model.container.audioPackets.forEach((packet, p) => {
      const { toc } = tocOf(bytes, packet)
      expect(toc!.mode).toBe('silk')
      const channels = toc!.stereo ? 2 : 1
      const decoded: {
        channel: number
        indices: import('@/lib/opus/silk/indices').SilkFrameIndices
        params: import('@/lib/opus/silk/parameters').SilkFrameParams
      }[] = []
      for (const frame of toc!.frames) {
        if (!frame.present || frame.end <= frame.start) continue
        const { value } = drain(
          decodeSilkPayload(
            bytes, frame.start, frame.end, channels, toc!.frameDurationMs, toc!.bandwidth,
            packet.index - 2, state,
          ),
        )
        for (const r of value) decoded.push({ channel: r.channel, indices: r.indices, params: r.params })
      }
      const lines = oracle.slice(oracleLine, oracleLine + decoded.length)
      oracleLine += decoded.length
      expect(decoded.length, `packet ${p}`).toBe(lines.length)
      decoded.forEach((d: (typeof decoded)[number], i: number) => {
        const want = lines[i]!
        expect(d.indices.signalType, `packet ${p} ch${i} type`).toBe(want.type)
        expect(d.indices.quantOffsetType, `packet ${p} ch${i} offset`).toBe(want.offset)
        expect(d.indices.nlsfInterpCoefQ2, `packet ${p} ch${i} interp`).toBe(want.interp)
        expect(d.indices.seed, `packet ${p} ch${i} seed`).toBe(want.seed)
        expect(d.indices.nlsfIndices[0], `packet ${p} ch${i} cb1`).toBe(want.cb1)
        expect(d.indices.nlsfIndices.slice(1), `packet ${p} ch${i} residuals`).toEqual(want.res)
        expect(d.params.nlsf, `packet ${p} ch${i} nlsf`).toEqual(want.nlsf)
        expect(d.params.predCoef[0], `packet ${p} ch${i} a0`).toEqual(want.a0)
        expect(d.params.predCoef[1], `packet ${p} ch${i} a1`).toEqual(want.a1)
        expect(d.params.gains, `packet ${p} ch${i} gains`).toEqual(want.gains)
        expect(d.params.pitchL, `packet ${p} ch${i} pitchL`).toEqual(want.pitchL)
        if (want.type === 2) {
          voicedSeen++
          expect(d.indices.lagIndex, `packet ${p} ch${i} lag`).toBe(want.lag)
          expect(d.indices.contourIndex, `packet ${p} ch${i} contour`).toBe(want.contour)
          expect(d.indices.perIndex, `packet ${p} ch${i} per`).toBe(want.per)
          expect(d.indices.ltpIndices, `packet ${p} ch${i} ltpix`).toEqual(want.ltpix)
        }
        if (want.interp < 4) interpSeen++
      })
      compared += decoded.length
    })
    // Every frame of every packet verified.
    expect(compared).toBe(oracle.length)
    if (compared > 20) expect(voicedSeen).toBeGreaterThan(20)
    if (compared > 20 && !name.includes('mono-10')) expect(interpSeen).toBeGreaterThan(0)
  })
})
