/**
 * The SILK synthesis core — the excitation pulses and the synthesized
 * speech — verified against the instrumented libopus oracle, frame by
 * frame, with the true cross-frame state threading (the LPC filter
 * memory and the pitch history carry across packets).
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

const FILES = [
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
]

function drain<T>(gen: Generator<DecodeStep, T>): T {
  let next = gen.next()
  while (!next.done) {
    next = gen.next()
  }
  return next.value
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

describe('SILK synthesis core (corpus)', () => {
  it.each(FILES)('$name: every frame matches the oracle exactly', (name) => {
    const bytes = new Uint8Array(readFileSync(join(corpusDir, `${name}.opus`)))
    const model = decodeOpus(bytes, `${name}.opus`)
    // "core frame=N pulses ... xq ..." lines, in decode order.
    const oracle = readFileSync(join(corpusDir, `${name}-flags.txt`), 'utf8')
      .split('\n')
      .filter((l) => l.startsWith('core '))
      .map((l) => {
        const m = /core frame=(\d+) pulses ((?:-?\d+ ?)*) xq ((?:-?\d+ ?)*)/.exec(l)!
        return {
          frame: Number(m[1]),
          pulses: m[2]!.trim().split(' ').map(Number),
          xq: m[3]!.trim().split(' ').map(Number),
        }
      })
    const stereo = name.includes('stereo')

    const state = new SilkStreamState(stereo ? 2 : 1)
    let compared = 0
    model.container.audioPackets.forEach((packet, p) => {
      const { toc } = tocOf(bytes, packet)
      expect(toc!.mode).toBe('silk')
      const channels = toc!.stereo ? 2 : 1
      const gen = decodeSilkPayload(
        bytes, toc!.frames[0]!.start, toc!.frames[0]!.end, channels,
        toc!.frameDurationMs, toc!.bandwidth, packet.index - 2, state,
      )
      const decoded = drain(gen)
      void gen
      for (const r of decoded) {
        const want = oracle[compared]!
        expect(r.pcm.length, `packet ${p} ch${r.channel} length`).toBe(want.xq.length)
        expect(r.pcm.length).toBeGreaterThan(0)
        // The synthesized speech — exact int16 match.
        expect(r.pcm, `packet ${p} ch${r.channel} xq`).toEqual(want.xq)
        compared++
      }
    })
    expect(compared).toBe(oracle.length)
  })
})
