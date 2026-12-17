/**
 * The SILK opening flags (VAD + LBRR), verified against the
 * instrumented libopus oracle: every corpus packet's flags decode must
 * match the decoder's own values, byte-for-byte in the range coder.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ensureCorpus, runScript } from '../helpers/corpus'

import { decodeOpus } from '@/lib/opus/opus-model'
import { parseOpusPacket, type OpusPacketToc } from '@/lib/opus/decode-packet'
import { decodeSilkFlags, silkFramesPerPacket } from '@/lib/opus/silk/flags'
import {
  startOpusStreamDecode,
  decodeOpusSegment,
  decodeOpusSegmentSteps,
} from '@/lib/opus/decode-pcm'
import type { DecodeStep, SilkFlagsStep } from '@/lib/steps'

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

/** One oracle dump line: "flags nframes=N nch=C ch0 vad 1 0 lbrr 0 1 ..." */
interface OracleFlags {
  nFrames: number
  channels: number
  vads: number[][]
  lbrrFlags: number[][]
}

function parseDump(text: string): OracleFlags[] {
  const out: OracleFlags[] = []
  for (const line of text.split('\n')) {
    if (!line.startsWith('flags ')) continue
    const head = /^flags nframes=(\d+) nch=(\d+)/.exec(line)!
    const channels = Number(head[2])
    const vads: number[][] = []
    const lbrrFlags: number[][] = []
    for (let n = 0; n < channels; n++) {
      const vadM = new RegExp(`ch${n} vad ((?:[01] ?)*) lbrr ((?:[01] ?)*)`).exec(line)!
      vads.push(vadM[1]!.trim().split(' ').map(Number))
      lbrrFlags.push(vadM[2]!.trim().split(' ').map(Number))
    }
    out.push({ nFrames: Number(head[1]), channels, vads, lbrrFlags })
  }
  return out
}

/** Run a generator to completion, collecting its steps. */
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
  const { value } = drain(parseOpusPacket(bytes, packet as never))
  return value
}

describe('SILK opening flags (corpus)', () => {
  it.each(FILES)('%s: every packet matches the oracle dump', (name) => {
    const bytes = new Uint8Array(readFileSync(join(corpusDir, `${name}.opus`)))
    const model = decodeOpus(bytes, `${name}.opus`)
    const oracle = parseDump(readFileSync(join(corpusDir, `${name}-flags.txt`), 'utf8'))
    expect(model.container.audioPackets.length).toBe(oracle.length)

    let compared = 0
    let lbrrSeen = 0
    model.container.audioPackets.forEach((packet, p) => {
      const { toc } = tocOf(bytes, packet)
      expect(toc).not.toBeNull()
      expect(toc!.mode).toBe('silk')
      const channels = toc!.stereo ? 2 : 1
      const flagsSteps: SilkFlagsStep[] = []
      for (const frame of toc!.frames) {
        if (!frame.present || frame.end <= frame.start) continue
        const { steps } = drain(
          decodeSilkFlags(
            bytes, frame.start, frame.end, channels, toc!.frameDurationMs, packet.index - 2,
          ),
        )
        flagsSteps.push(...steps.filter((s): s is SilkFlagsStep => s.type === 'silk:flags'))
      }
      // The whole packet is ONE SILK payload (opus_demo uses code 0/1
      // TOCs; every TOC frame carries its own flags block).
      const totalFrames = silkFramesPerPacket(toc!.frameDurationMs) * toc!.frames.length
      for (const step of flagsSteps) {
        const want = oracle[p]!
        expect(step.nFramesPerPacket * toc!.frames.length).toBe(totalFrames)
        // The dump is per payload; code-0 packets have one payload.
        if (toc!.frames.length === 1) {
          expect(step.vads, `packet ${p} vads`).toEqual(want.vads)
          expect(step.lbrrFlags, `packet ${p} lbrr`).toEqual(want.lbrrFlags)
          if (want.lbrrFlags.some((ch) => ch.some((f) => f === 1))) lbrrSeen++
          compared++
        }
      }
    })
    expect(compared).toBeGreaterThan(50) // essentially every packet
    if (name.includes('fec')) expect(lbrrSeen).toBeGreaterThan(10)
  })

  it('the segment scope wires the silk steps: TOC → EC init → flags', () => {
    const bytes = new Uint8Array(readFileSync(join(corpusDir, 'silk-wb-stereo-20.opus')))
    const model = decodeOpus(bytes, 's.opus')
    const decode = startOpusStreamDecode(model.container)
    decodeOpusSegment(decode, bytes, model.container, 0, 20)
    const scope = decodeOpusSegmentSteps(decode, bytes, model.container, 0)!
    expect(scope).not.toBeNull()

    const types = scope.steps.map((s) => s.type)
    // Every packet opens with its TOC steps, then the SILK EC init +
    // flags + EC bit steps (interleaved before the flags summary).
    expect(types).toContain('silk:ec-init')
    expect(types).toContain('silk:flags')
    expect(types.filter((t) => t === 'silk:ec').length).toBeGreaterThan(70)
    // The first flags step follows the packet's first silk EC steps.
    const firstFlags = types.indexOf('silk:flags')
    expect(types.indexOf('silk:ec-init')).toBeLessThan(firstFlags)
    // All silk steps carry the silk category (the timeline filter).
    for (const step of scope.steps) {
      if (step.type.startsWith('silk:')) expect(step.category).toBe('silk')
    }
  })
})
