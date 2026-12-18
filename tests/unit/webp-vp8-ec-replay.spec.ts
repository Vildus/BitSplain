/**
 * The EC re-derivation oracle: the on-demand replay (row snapshot +
 * quiet replay + recording of the target) must reproduce the REAL
 * decode's tokens exactly — same events, same byte windows — for
 * every sampled macroblock of every fixture. If the snapshot or
 * replay drifted, the EC tab would walk bools that never happened.
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeVp8Keyframe } from '@/lib/webp/vp8/mb-modes'
import { deriveVp8TokenBools } from '@/lib/webp/vp8/ec-replay'
import type { Vp8TokenEvent } from '@/lib/webp/vp8/tokens'

const dir = ensureCorpus('webp-lossy-corpus', () => {
  runScript('make-webp-lossy-corpus.py')
})

function readFixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(join(dir, name)))
}

/** Find the VP8 chunk payload bounds in a RIFF file. */
function vp8Payload(bytes: Uint8Array): { start: number; end: number } {
  let at = 12
  while (at + 8 <= bytes.length) {
    const cc = String.fromCharCode(bytes[at]!, bytes[at + 1]!, bytes[at + 2]!, bytes[at + 3]!)
    const size = bytes[at + 4]! | (bytes[at + 5]! << 8) | (bytes[at + 6]! << 16) | (bytes[at + 7]! << 24)
    if (cc === 'VP8 ') return { start: at + 8, end: at + 8 + size }
    at += 8 + size + (size % 2)
  }
  throw new Error('no VP8 chunk')
}

describe('VP8 EC re-derivation', () => {
  it('replays every sampled macroblock bit-exactly with the real decode', () => {
    for (const name of readdirSync(dir).filter((n) => n.endsWith('.webp')).sort()) {
      const bytes = readFixture(name)
      const { start, end } = vp8Payload(bytes)
      const gen = decodeVp8Keyframe(bytes, start, end)
      let result = gen.next()
      const steps: unknown[] = []
      while (!result.done) {
        steps.push(result.value)
        result = gen.next()
      }
      const kf = result.value
      const mbW = (kf.header.width + 15) >> 4
      const mbH = (kf.header.height + 15) >> 4

      // The real decode's token steps per MB, for comparison.
      const realTokens = new Map<string, { kind: string; position: number; value: number; plane: number; block: number; bitStart: number; bitEnd: number }[]>()
      for (const s of steps) {
        const step = s as { type: string; mbRow: number; mbCol: number; kind?: string; position?: number; value?: number; plane?: number; block?: number; bitStart: number; bitEnd: number }
        if (step.type !== 'vp8:token') continue
        const key = `${step.mbRow}:${step.mbCol}`
        const list = realTokens.get(key) ?? []
        list.push({ kind: step.kind!, position: step.position!, value: step.value!, plane: step.plane!, block: step.block!, bitStart: step.bitStart, bitEnd: step.bitEnd })
        realTokens.set(key, list)
      }

      // Sample macroblocks: the first, every 7th, and the last.
      let checked = 0
      for (let i = 0; i < mbW * mbH; i += Math.max(1, Math.floor((mbW * mbH) / 8))) {
        const mb = kf.mbs[i]!
        const real = realTokens.get(`${mb.mbRow}:${mb.mbCol}`)
        if (!real || real.length === 0) continue
        const snapshot = kf.rowSnapshots[mb.mbRow]
        expect(snapshot, `${name} MB ${i}: row snapshot`).toBeDefined()
        const derived = deriveVp8TokenBools(bytes, kf.header, kf.mbs, mbW, snapshot!, mb.mbCol)
        expect(derived, `${name} MB ${i}: derivation`).not.toBeNull()
        const events: Vp8TokenEvent[] = derived!.events
        // The events match the real decode's token steps.
        expect(events.length, `${name} MB ${i}: event count`).toBe(real.length)
        for (let k = 0; k < events.length; k++) {
          expect(
            {
              kind: events[k]!.kind,
              position: events[k]!.position,
              value: events[k]!.value,
              plane: events[k]!.plane,
              block: events[k]!.block,
            },
            `${name} MB ${i} event ${k}`,
          ).toEqual({
            kind: real[k]!.kind,
            position: real[k]!.position,
            value: real[k]!.value,
            plane: real[k]!.plane,
            block: real[k]!.block,
          })
          // The re-derived records anchor in the real byte window.
          for (const r of derived!.perEvent[k] ?? []) {
            expect(r.bitStart, `${name} MB ${i} event ${k} record start`).toBeGreaterThanOrEqual(real[k]!.bitStart - 8)
            expect(r.bitEnd, `${name} MB ${i} event ${k} record end`).toBeLessThanOrEqual(real[k]!.bitEnd + 8)
          }
        }
        // Every event's records are non-empty (bools were recorded).
        expect(derived!.perEvent.every((records) => records.length > 0), `${name} MB ${i}`).toBe(true)
        checked++
      }
      expect(checked, `${name}: sampled macroblocks`).toBeGreaterThan(0)
    }
  })
})
