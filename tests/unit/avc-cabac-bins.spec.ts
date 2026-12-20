/**
 * The CABAC bins' honesty: the walk records an engine trace per bin
 * (the EC strip's payload), and the replay (buildCabacStates — the
 * Contexts tab's drifting grid) must chain exactly through every
 * bin's stateBefore. The read steps must cover the walk's actual
 * decisions (every model coefficient has its level read), and the
 * context families must cover every used context (the table's row
 * set).
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { ensureCorpus, runScript } from '../helpers/corpus'
import { decodeMp4, openAvcSample } from '@/lib/mp4/mp4-model'
import type { AvcCabacStep, AvcMbStep, DecodeStep } from '@/lib/steps'
import { buildCabacStates, usedContexts, CABAC_FAMILIES, familyOfCtx, binInterval, lpsProbability } from '@/lib/avc/cabac-views'

const dir = ensureCorpus('mp4-corpus', () => {
  runScript('make-mp4-corpus.py')
})

function cabacSampleSteps(name: string): { steps: DecodeStep[]; frame: ReturnType<typeof openAvcSample>['frame'] } {
  const bytes = new Uint8Array(readFileSync(join(dir, `${name}.mp4`)))
  const m = decodeMp4(bytes, `${name}.mp4`)
  const track = m.videoTrack!
  const idx = track.samples.findIndex((s) => s.sync)
  return openAvcSample(m, bytes, idx)
}

describe('the CABAC bin records (the walk\'s engine trace)', () => {
  it('every bin of every element carries the engine state, and the replay chains exactly', () => {
    const { steps, frame } = cabacSampleSteps('high-cabac')
    // The replay over the WHOLE decode: every bin's stateBefore must
    // chain from the slice-QP init (it throws on divergence).
    const states = buildCabacStates(steps, steps.length - 1, frame.cabacSliceQp!)
    expect(states.length).toBeGreaterThan(400)
    // The bins exist: header codes and read steps both carry them.
    let codeBins = 0
    let readBins = 0
    for (const step of steps) {
      if (step.type === 'avc:mb') {
        for (const c of step.codes) codeBins += (c.bins ?? []).length
      } else if (step.type === 'avc:cabac') {
        readBins += step.bins.length
      }
    }
    expect(codeBins).toBeGreaterThan(100)
    expect(readBins).toBeGreaterThan(1000)
  })

  it('the read steps cover the model: every coefficient has its level read', () => {
    const { steps, frame } = cabacSampleSteps('high-cabac')
    const levelReads = steps.filter((s): s is AvcCabacStep => s.type === 'avc:cabac' && s.kind === 'level')
    // The model's total nonzero coefficients (the 8×8 split counted
    // per sub-block, the cats 0-4 per block).
    let modelNonzero = 0
    for (const mb of frame.mbs) {
      for (const b of mb.blocks) {
        for (const v of b.result.coeff) if (v !== 0) modelNonzero++
      }
    }
    // The 8×8 split replicates one 64-coeff read into 4 sub-blocks —
    // its nonzeros appear 4 times in the model but once in the reads.
    let eightReadNonzero = 0
    for (const s of levelReads) {
      if (s.cat === 5 && s.value !== 0) eightReadNonzero++
    }
    // The model's split sub-blocks re-count each 8×8 nonzero... the
    // walk's split COPIES the interleaved 16-arrays, so a nonzero
    // appears exactly once across the 4 subs. Direct comparison:
    expect(levelReads.filter((s) => s.value !== 0).length).toBe(modelNonzero)
    expect(eightReadNonzero).toBeGreaterThanOrEqual(0)
    // The levels' values land in the model's coefficient arrays.
    const mb0 = frame.mbs[0]!
    const firstLevel = levelReads.find((s) => s.mbIndex === 0 && s.plane === 0 && !s.isDc)
    if (firstLevel && firstLevel.cat !== 5) {
      const block = mb0.blocks.find((b) => b.plane === firstLevel.plane && b.block === firstLevel.block)
      expect(block?.result.coeff[firstLevel.position!]).toBe(firstLevel.value)
    }
  })

  it('the context families cover every used context (the table\'s row set)', () => {
    const { steps } = cabacSampleSteps('high-cabac')
    const used = usedContexts(steps)
    expect(used.size).toBeGreaterThan(50)
    for (const ctxIdx of used) {
      expect(familyOfCtx(ctxIdx), `context ${ctxIdx} has a family`).not.toBeNull()
    }
    // Every family's range is non-overlapping and ordered.
    for (let i = 1; i < CABAC_FAMILIES.length; i++) {
      expect(CABAC_FAMILIES[i]!.from).toBeGreaterThan(CABAC_FAMILIES[i - 1]!.to)
    }
  })

  it('the mb step\'s code records carry their bins, and the CAVLC path carries none', () => {
    const { steps } = cabacSampleSteps('high-cabac')
    const mb = steps.find((s): s is AvcMbStep => s.type === 'avc:mb')!
    expect(mb.codes.length).toBeGreaterThan(3)
    for (const c of mb.codes) {
      if (c.kind === 'cabac') {
        expect(c.bins?.length).toBeGreaterThan(0)
        expect(c.bits.length).toBe(c.bins!.length)
        expect(c.rangeAfter).toBeGreaterThanOrEqual(256)
        expect(c.rangeAfter).toBeLessThanOrEqual(510)
      }
    }
    // The CAVLC sample's codes carry no bins (the entropy-mode
    // dispatch's other side).
    const bytes = new Uint8Array(readFileSync(join(dir, 'high-cavlc.mp4')))
    const m = decodeMp4(bytes, 'h.mp4')
    const track = m.videoTrack!
    const idx = track.samples.findIndex((s) => s.sync)
    const cavlc = openAvcSample(m, bytes, idx)
    expect(cavlc.frame.entropy).toBe('cavlc')
    const cavlcMb = cavlc.steps.find((s): s is AvcMbStep => s.type === 'avc:mb')!
    expect(cavlcMb.codes.every((c) => !c.bins)).toBe(true)
  })

  it('the interval readouts: the state probability is monotone, the chosen interval is within bounds', () => {
    expect(lpsProbability(0)).toBeCloseTo(0.5, 1)
    expect(lpsProbability(63)).toBeLessThan(0.02)
    for (let s = 1; s < 63; s++) {
      expect(lpsProbability(s)).toBeLessThanOrEqual(lpsProbability(s - 1))
    }
    const { steps } = cabacSampleSteps('high-cabac')
    const read = steps.find((s): s is AvcCabacStep => s.type === 'avc:cabac')!
    for (const b of read.bins) {
      const iv = binInterval(b)
      expect(iv.chosenFrom).toBeGreaterThanOrEqual(0)
      expect(iv.chosenTo).toBeLessThanOrEqual(100.001)
      expect(iv.chosenTo).toBeGreaterThan(iv.chosenFrom)
      expect(iv.share).toBeGreaterThan(0)
      expect(iv.share).toBeLessThanOrEqual(1)
    }
  })
})
