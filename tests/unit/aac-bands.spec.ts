/** AAC band/scalefactor derivation: the window-group labels the Codes
 *  tab shows, the per-band read state at a timeline position, and the
 *  short-window group geometry. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  aacBandAtSlot,
  aacBandLayout,
  aacChannelLabel,
  aacGroupWindows,
  aacScalefactorDb,
  aacScalefactorsAt,
  aacWindowGroupLabel,
  type AacIcsStep,
  type AacScalefactorStep,
} from '@/lib/aac/aac-bands'
import { decodeAac, openAacSegment, type AacSegmentModel } from '@/lib/aac/aac-model'
import type { AacFrameModel } from '@/lib/aac/aac-model'
import { ensureCorpus, runScript } from '../helpers/corpus'
import { getSampleBytes } from '../helpers/sample-bytes'

const corpus = ensureCorpus('aac-corpus', () => runScript('make-aac-corpus.py'))

function firstStep<T extends { type: string }>(
  segment: AacSegmentModel,
  frame: AacFrameModel,
  type: T['type'],
): { step: T; index: number } | null {
  for (let i = frame.stepStart; i < frame.stepEnd; i++) {
    const step = segment.steps[i - segment.stepStart]
    if (step?.type === type) return { step: step as unknown as T, index: i }
  }
  return null
}

function frameWithStep(segment: AacSegmentModel, type: string): AacFrameModel {
  for (const frame of segment.frames) {
    for (let i = frame.stepStart; i < frame.stepEnd; i++) {
      if (segment.steps[i - segment.stepStart]?.type === type) return frame
    }
  }
  throw new Error(`no frame with ${type}`)
}

describe('AAC band geometry and labels', () => {
  it('long windows have one group and are labelled as long, not group 0', () => {
    const bytes = getSampleBytes('aac-tone')!
    const model = decodeAac(bytes, 'sample-tone.aac')
    const segment = openAacSegment(bytes, model, 0, 8)!
    const frame = frameWithStep(segment, 'aac:ics')
    const ics = firstStep<AacIcsStep>(segment, frame, 'aac:ics')!.step
    const layout = aacBandLayout(ics, frame.config.frameLength, frame.config.sampleRateIndex)!
    expect(layout.short).toBe(false)
    expect(layout.slotCount).toBe(1024)
    expect(layout.windowGroup).toEqual([0])
    expect(layout.groupStartWindow).toEqual([0])
    expect(aacWindowGroupLabel(layout, 0)).toBe('long window')
    expect(aacGroupWindows(layout, 0)).toEqual([0])
    expect(aacChannelLabel(1, frame.config)).toBe('out 1 · coded 1')
  })

  it('short windows map groups to their window runs', () => {
    const bytes = new Uint8Array(readFileSync(join(corpus, 'short-forced.aac')))
    const model = decodeAac(bytes, 'short-forced.aac')
    const segment = openAacSegment(bytes, model, 0, 1000)!
    const frame = segment.frames.find((f) => f.windowSequences.includes(2))!
    const coded = frame.windowSequences.indexOf(2)
    const ics = segment.steps
      .slice(frame.stepStart - segment.stepStart, frame.stepEnd - segment.stepStart)
      .find((s): s is AacIcsStep => s.type === 'aac:ics' && s.channel === coded)!
    const layout = aacBandLayout(ics, frame.config.frameLength, frame.config.sampleRateIndex)!
    expect(layout.short).toBe(true)
    expect(layout.slotCount).toBe(1024)
    expect(layout.windowGroup).toHaveLength(8)
    expect(layout.groupLengths.reduce((a, b) => a + b, 0)).toBe(8)
    const label = aacWindowGroupLabel(layout, 0)
    expect(label).toMatch(/^g0 · windows? /)
    expect(label).not.toBe('0')
    expect(aacBandAtSlot(layout, 0)).toBe(0)
    expect(aacBandAtSlot(layout, layout.offsets[1]! - 1)).toBe(0)
    expect(aacBandAtSlot(layout, layout.offsets[1]!)).toBe(1)
  })
})

describe('AAC scalefactor state at the timeline', () => {
  it('reads values only when their scalefactor step is reached', () => {
    const bytes = getSampleBytes('aac-tone')!
    const model = decodeAac(bytes, 'sample-tone.aac')
    const segment = openAacSegment(bytes, model, 0, 8)!
    const frame = frameWithStep(segment, 'aac:scalefactor')
    const hit = firstStep<AacScalefactorStep>(segment, frame, 'aac:scalefactor')!

    const before = aacScalefactorsAt(segment, frame, hit.step.channel, hit.index - 1)
    const bandBefore = before.bands.find((b) => b.group === hit.step.group && b.sfb === hit.step.sfb)!
    expect(bandBefore.read).toBe(false)
    expect(bandBefore.value).toBeNull()
    expect(before.current).toBeNull()

    const at = aacScalefactorsAt(segment, frame, hit.step.channel, hit.index)
    const bandAt = at.bands.find((b) => b.group === hit.step.group && b.sfb === hit.step.sfb)!
    expect(bandAt.read).toBe(true)
    expect(bandAt.value).toBe(hit.step.value)
    expect(bandAt.code).toBe(hit.step.code)
    expect(at.current?.sfb).toBe(hit.step.sfb)
    expect(aacWindowGroupLabel(at.layout, hit.step.group)).toBe('long window')
  })

  it('has a dB value for ordinary scalefactors', () => {
    expect(aacScalefactorDb(0)).toBe(0)
    expect(aacScalefactorDb(4)).toBeCloseTo(6.0206, 3)
    expect(aacScalefactorDb(-4)).toBeCloseTo(-6.0206, 3)
  })
})
