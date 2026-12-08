import { describe, expect, it } from 'vitest'

import { jpegDecodeOrder, replayJpegCursor, replayJpegCursorNaive } from '@/lib/jpeg/replay'
import type { DecodeStep } from '@/lib/steps'
import { getSampleBytes } from '../helpers/sample-bytes'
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
      al: 0,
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
        al: 0,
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

describe('jpegDecodeOrder (the mask unhide order)', () => {
  it('matches the actual DC-step decode sequence of the interleaved scan', () => {
    // 4:2:0 photo: Y blocks decode 0, 1, W, W+1 per MCU, then chroma.
    const bytes = getSampleBytes('jpeg-photo')!
    const model = decodeJpeg(bytes, 'photo.jpg')
    const scan = openJpegScan(bytes, model, 0)!
    const scanInfo = model.container.scans[0]!
    const orders = jpegDecodeOrder(
      model.container.components,
      scanInfo.interleaved,
      scanInfo.mcusPerRow,
      scanInfo.mcuCount,
    )
    // The true sequence of (component, block) from the scan's steps:
    const actual = scan.steps
      .filter((s) => s.type === 'jpeg:dc')
      .map((s) => (s.type === 'jpeg:dc' ? { componentIndex: s.componentIndex, block: s.block } : null))
      .filter((x): x is { componentIndex: number; block: number } => x !== null)
    const cursors = new Map<number, number>()
    for (const step of actual) {
      const at = cursors.get(step.componentIndex) ?? 0
      const expected = orders.get(step.componentIndex)![at]!
      expect(step.block, `component ${step.componentIndex} #${at} decoded`).toBe(expected)
      cursors.set(step.componentIndex, at + 1)
    }
    // Every block covered exactly once.
    for (const [comp, order] of orders) {
      expect(cursors.get(comp)).toBe(order.length)
    }
  })

  it('the first MCU decodes TL, TR, BL, BR — not the raster first row', () => {
    const bytes = getSampleBytes('jpeg-photo')!
    const model = decodeJpeg(bytes, 'photo.jpg')
    const scanInfo = model.container.scans[0]!
    const y = model.container.components[0]!
    const orders = jpegDecodeOrder(
      model.container.components,
      scanInfo.interleaved,
      scanInfo.mcusPerRow,
      scanInfo.mcuCount,
    )
    const order = orders.get(0)!
    const w = y.blocksWide
    // MCU 0: Y blocks (0,0), (0,1), (1,0), (1,1) = 0, 1, W, W+1.
    expect(order.slice(0, 4)).toEqual([0, 1, w, w + 1])
    // MCU 1 continues after the chroma blocks, in the same row.
    expect(order.slice(4, 8)).toEqual([2, 3, w + 2, w + 3])
  })
})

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
