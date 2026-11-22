import { describe, expect, it } from 'vitest'

import { replayJpegCursor, replayJpegCursorNaive } from '@/lib/jpeg/replay'
import type { DecodeStep } from '@/lib/steps'
import { getSampleBytes } from '@/samples'
import { decodeJpeg, openJpegScan } from '@/lib/jpeg/jpeg-model'

/** A synthetic step log exercising every replay-relevant step type. */
function syntheticSteps(): DecodeStep[] {
  const steps: DecodeStep[] = []
  const base = { category: 'table' as const, description: '' }
  for (let i = 0; i < 100; i++) {
    steps.push({
      ...base,
      type: 'jpeg:quant-value',
      bitStart: i * 8,
      bitEnd: i * 8 + 8,
      tableId: i % 64,
      zigzagIndex: i,
      naturalIndex: i,
      value: i,
    })
  }
  for (let i = 0; i < 50; i++) {
    steps.push({
      ...base,
      type: 'jpeg:huffman-symbol',
      bitStart: 0,
      bitEnd: 0,
      tc: 0,
      th: 0,
      symbolIndex: i,
      length: 4,
      code: i,
      symbol: i,
    })
  }
  const blockCount = 600
  for (let b = 0; b < blockCount; b++) {
    steps.push({
      ...base,
      type: 'jpeg:dc',
      category: 'literal',
      bitStart: b * 64,
      bitEnd: b * 64 + 8,
      scanIndex: 0,
      componentIndex: b % 3,
      block: b,
      magnitudeCategory: 3,
      bits: 5,
      diff: 5,
      value: b * 7,
      coefficientAt: b * 128,
    })
    for (let a = 1; a <= 5; a++) {
      steps.push({
        ...base,
        type: 'jpeg:ac',
        category: 'sequence',
        bitStart: b * 64 + a * 8,
        bitEnd: b * 64 + a * 8 + 8,
        scanIndex: 0,
        componentIndex: b % 3,
        block: b,
        run: 0,
        size: 2,
        bits: 1,
        value: a * b,
        coefficientAt: b * 128 + a * 2,
        natural: a * 7,
      })
    }
    steps.push({
      ...base,
      type: 'jpeg:eob',
      category: 'structure',
      bitStart: 0,
      bitEnd: 0,
      scanIndex: 0,
      componentIndex: b % 3,
      block: b,
      coefficientCount: 6,
    })
  }
  return steps
}

describe('JpegCursorReplay (checkpointed)', () => {
  it('matches the naive replay at every position (forward, backward, jumps)', () => {
    const steps = syntheticSteps()
    // Forward sweep.
    for (let i = 0; i < steps.length; i += 97) {
      expect(replayJpegCursor(steps, i)).toEqual(replayJpegCursorNaive(steps, i))
    }
    // Backward sweep.
    for (let i = steps.length - 1; i >= 0; i -= 131) {
      expect(replayJpegCursor(steps, i)).toEqual(replayJpegCursorNaive(steps, i))
    }
    // Random-ish jumps (deterministic).
    let seed = 42
    for (let trial = 0; trial < 50; trial++) {
      seed = (seed * 48271) % 2147483647
      const upto = seed % steps.length
      expect(replayJpegCursor(steps, upto)).toEqual(replayJpegCursorNaive(steps, upto))
    }
  })

  it('the checkpoint walk stays bounded: long jumps then small steps', () => {
    const steps = syntheticSteps()
    // Jump to the end, then walk back one step at a time — every call
    // must still produce correct states (and quickly: the checkpoints
    // from the first jump make each call O(STRIDE)).
    const end = steps.length - 1
    expect(replayJpegCursor(steps, end)).toEqual(replayJpegCursorNaive(steps, end))
    for (let i = 0; i < 30; i++) {
      expect(replayJpegCursor(steps, end - i)).toEqual(replayJpegCursorNaive(steps, end - i))
    }
  })

  it('an empty range and position -1 give empty states', () => {
    const steps = syntheticSteps()
    expect(replayJpegCursor(steps, -1).currentBlock).toBeNull()
    expect(replayJpegCursor(steps, 0).decodedBlocks.size).toBe(0)
  })

  it('the real photo sample: replay states match the naive walk at depth', () => {
    const bytes = getSampleBytes('jpeg-photo')!
    const model = decodeJpeg(bytes, 'photo.jpg')
    const scan = openJpegScan(bytes, model, 0)!
    const total = scan.steps.length
    for (const at of [0, Math.floor(total / 3), Math.floor(total / 2), total - 1]) {
      const engine = replayJpegCursor(scan.steps, at)
      const naive = replayJpegCursorNaive(scan.steps, at)
      expect(engine.decodedBlocks).toEqual(naive.decodedBlocks)
      expect(engine.quantRevealed).toEqual(naive.quantRevealed)
      expect(engine.huffmanRevealed).toEqual(naive.huffmanRevealed)
      expect(engine.currentBlock?.block).toBe(naive.currentBlock?.block)
      expect(engine.currentBlock?.coeffs).toEqual(naive.currentBlock?.coeffs)
      expect(engine.currentBlock?.decodedNaturals).toEqual(naive.currentBlock?.decodedNaturals)
    }
  })
})
