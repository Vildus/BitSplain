import { brotliCompressSync, constants } from 'node:zlib'
import { describe, expect, it } from 'vitest'

import { decodeBrotli } from '@/lib/brotli/brotli-model'
import { BrotliRingReplay, type BrotliRingState } from '@/lib/brotli/replay'
import type { DecodeStep } from '@/lib/steps'

/**
 * The checkpointed ring replay must agree with a naive from-scratch
 * replay at every cursor position — forward, backward, and across
 * checkpoint boundaries.
 */

function lcgBytes(length: number, seed: number): Buffer {
  let state = seed
  const out = Buffer.alloc(length)
  for (let i = 0; i < length; i++) {
    state = (state * 1103515245 + 12345) & 0x7fffffff
    out[i] = state & 0xff
  }
  return out
}

const TEXT =
  'Hello brotli world, hello brotli world, hello. The quick brown fox jumps over the lazy dog. ' +
  'time down life left back code data show only site city open just like free work text year over '

/** Naive O(n) replay — the reference for the checkpointed one. */
import { CMD_LUT } from '@/lib/brotli/tables'

function naiveApply(steps: DecodeStep[], cursor: number): BrotliRingState {
  const rb: [number, number, number, number] = [16, 15, 11, 4]
  let idx = 0
  for (let i = 0; i < cursor && i < steps.length; i++) {
    const step = steps[i]!
    if (step.type === 'br:command') {
      if (CMD_LUT[step.cmdCode]!.distanceCode >= 0) idx--
    } else if (step.type === 'br:distance') {
      if (step.code <= 3) idx -= 1 >> step.code
    } else if (step.type === 'br:copy') {
      rb[idx & 3] = step.distance
      idx++
    } else if (step.type === 'br:dictionary') {
      idx += step.distanceContext
    }
  }
  return { rb, idx }
}

describe('brotli ring replay', () => {
  const fixtures: { name: string; steps: DecodeStep[] }[] = []

  {
    const inputs: [string, Buffer, number][] = [
      ['text q5', Buffer.from(TEXT), 5],
      ['text q11', Buffer.from(TEXT), 11],
      ['random q9', lcgBytes(3000, 12345), 9],
      [
        'runs q9',
        Buffer.concat([Buffer.alloc(5000, 0x78), Buffer.from('yz'.repeat(500))]),
        9,
      ],
    ]
    for (const [name, data, quality] of inputs) {
      const compressed = brotliCompressSync(data, {
        params: { [constants.BROTLI_PARAM_QUALITY]: quality, [constants.BROTLI_PARAM_LGWIN]: 22 },
      })
      const model = decodeBrotli(new Uint8Array(compressed), `${name}.br`)
      expect(model.error, name).toBeUndefined()
      fixtures.push({ name, steps: model.steps })
    }
  }

  it('has ring-relevant steps in the fixtures', () => {
    for (const fixture of fixtures) {
      const relevant = fixture.steps.filter(
        (s) =>
          s.type === 'br:copy' || s.type === 'br:distance' || s.type === 'br:command' || s.type === 'br:dictionary',
      )
      expect(relevant.length, fixture.name).toBeGreaterThan(0)
    }
  })

  for (const fixture of fixtures) {
    it(`matches the naive replay everywhere: ${fixture.name}`, () => {
      const replay = new BrotliRingReplay(fixture.steps)
      // Forward sweep.
      for (let i = 0; i <= fixture.steps.length; i++) {
        const expected = naiveApply(fixture.steps, i)
        const got = replay.at(i)
        expect([...got.rb], `${fixture.name} @ ${i}`).toEqual([...expected.rb])
        expect(got.idx, `${fixture.name} @ ${i}`).toBe(expected.idx)
      }
      // Backward jumps (the checkpoint path).
      for (let i = fixture.steps.length; i >= 0; i -= 97) {
        const expected = naiveApply(fixture.steps, i)
        const got = replay.at(i)
        expect([...got.rb], `${fixture.name} back @ ${i}`).toEqual([...expected.rb])
        expect(got.idx, `${fixture.name} back @ ${i}`).toBe(expected.idx)
      }
    })
  }

  it('ages the ring in read order', () => {
    const compressed = brotliCompressSync(Buffer.from(TEXT), {
      params: { [constants.BROTLI_PARAM_QUALITY]: 5 },
    })
    const model = decodeBrotli(new Uint8Array(compressed), 'age.br')
    const replay = new BrotliRingReplay(model.steps)
    const state = replay.at(model.steps.length)
    const ages = BrotliRingReplay.ageOrder(state)
    // The 4th-last slot still holds an initial seed unless ≥4 copies
    // happened; the last distance must equal the last br:copy's
    // distance (or the ring's initial value before any copy).
    const copies = model.steps.filter((s) => s.type === 'br:copy')
    if (copies.length > 0) {
      expect(ages[0]).toBe(copies.at(-1)!.distance)
    }
  })
})
