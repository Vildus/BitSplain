/**
 * The SILK frame parameters — gains, LSFs, LPC coefficients, pitch
 * lags — verified against the instrumented libopus oracle, packet by
 * packet, with the true cross-frame state threading.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { decodeOpus } from '@/lib/opus/opus-model'
import { parseOpusPacket, type OpusPacketToc } from '@/lib/opus/decode-packet'
import { decodeSilkPayload } from '@/lib/opus/silk/frame'
import { SilkStreamState } from '@/lib/opus/silk/state'
import type { DecodeStep } from '@/lib/steps'

const corpusDir = '/tmp/opencode/opus-corpus'

// What each fixture can verify at this stage: the excitation (pulse)
// decoder is still ahead, which bounds the decode —
// - LBRR-bearing payloads (the FEC file) stop after their flags;
// - multi-frame payloads (40/60 ms) decode frame 0 only, so the
//   cross-frame NLSF memory is only correct for the FIRST packet;
// - stereo: the side channel's indices sit after the MID channel's
//   pulses, so only the mid channel decodes.
const FILES: {
  name: string
  /** Packets to verify (default: all). */
  packets?: number
  /** Channels to verify (default: all). */
  channels?: number
}[] = [
  { name: 'silk-nb-mono-10' },
  { name: 'silk-nb-mono-20' },
  { name: 'silk-mb-mono-20' },
  { name: 'silk-wb-mono-20' },
  { name: 'silk-nb-mono-40', packets: 1 },
  { name: 'silk-nb-mono-60', packets: 1 },
  { name: 'silk-mb-stereo-20', channels: 1 },
  { name: 'silk-wb-stereo-20', channels: 1 },
  { name: 'silk-wb-stereo-60', packets: 1, channels: 1 },
]

function corpusAvailable(): boolean {
  try {
    return readFileSync(join(corpusDir, 'silk-wb-mono-20.opus')).length > 0
  } catch {
    return false
  }
}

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

function keep_count(verifyChannels: number | undefined, stereo: boolean): number {
  return verifyChannels ?? (stereo ? 2 : 1)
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

describe.skipIf(!corpusAvailable())('SILK frame parameters (corpus)', () => {
  it.each(FILES)('$name: frame 0 matches the oracle', ({ name, packets, channels: verifyChannels }) => {
    const bytes = new Uint8Array(readFileSync(join(corpusDir, `${name}.opus`)))
    const model = decodeOpus(bytes, `${name}.opus`)
    const oracle = parseDump(readFileSync(join(corpusDir, `${name}-flags.txt`), 'utf8'))
    const frame0Oracle = oracle.filter((p) => p.frame === 0)
    const stereo = name.includes('stereo')

    const state = new SilkStreamState(stereo ? 2 : 1)
    let compared = 0
    let voicedSeen = 0
    let interpSeen = 0
    const maxPacket = packets ?? model.container.audioPackets.length
    // The oracle emits one frame-0 line per PACKET PER CHANNEL — the
    // line cursor advances by the packet's channel count even when
    // only some channels are verified.
    let oracleLine = 0
    model.container.audioPackets.forEach((packet, p) => {
      if (p >= maxPacket) return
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
      // The oracle's frame-0 lines for this packet (channels in order).
      const keep = decoded.filter((d) => d.channel < (verifyChannels ?? channels))
      const lines = frame0Oracle.slice(oracleLine, oracleLine + keep.length)
      oracleLine += stereo ? 2 : 1
      expect(keep.length, `packet ${p}`).toBe(lines.length)
      keep.forEach((d: (typeof decoded)[number], i: number) => {
        const want = lines[i]!
        expect(d.channel, `packet ${p} ch order`).toBe(i)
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
      compared += keep.length
    })
    // Every decodable packet/channel's frame 0 verified.
    expect(compared).toBe(
      Math.min(maxPacket, Math.ceil(frame0Oracle.length / (stereo ? 2 : 1))) * keep_count(verifyChannels, stereo),
    )
    if (compared > 20) expect(voicedSeen).toBeGreaterThan(20)
    if (compared > 20 && !name.includes('mono-10')) expect(interpSeen).toBeGreaterThan(0)
  })
})
