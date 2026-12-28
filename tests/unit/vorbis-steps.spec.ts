import { describe, expect, it } from 'vitest'

import { replayOutput } from '@/lib/model'
import { fieldsOfStep } from '@/lib/bit-fields'
import { stepDescription } from '@/lib/step-description'
import { stepFields } from '@/lib/step-fields'
import type { DecodeStep } from '@/lib/steps'
import { decodeVorbis } from '@/lib/vorbis/vorbis-model'
import { decodeVorbisSegment } from '@/lib/vorbis/decode-pcm'
import { getSampleBytes } from '../helpers/sample-bytes'

function assertHonest(step: DecodeStep): void {
  expect(stepDescription(step), step.type).not.toBe(step.type)
  expect(stepFields(step).length, `${step.type} inspector rows`).toBeGreaterThan(2)
  let previous = step.bitStart
  for (const field of fieldsOfStep(step)) {
    expect(field.bitStart, `${step.type} field start`).toBeGreaterThanOrEqual(step.bitStart)
    expect(field.bitEnd, `${step.type} field end`).toBeLessThanOrEqual(step.bitEnd)
    expect(field.bitStart, `${step.type} field order`).toBeGreaterThanOrEqual(previous)
    expect(field.bitEnd, `${step.type} field non-empty`).toBeGreaterThan(field.bitStart)
    previous = field.bitEnd
  }
}

const model = decodeVorbis(getSampleBytes('vorbis-tone')!, 'sample-tone.ogg')
const segment = decodeVorbisSegment(model, 0, 20)!

describe('Vorbis steps', () => {
  it('every container and packet step has a real description and inspector rows', () => {
    expect(model.error).toBeUndefined()
    for (const step of model.steps) assertHonest(step)
    for (const step of segment.steps) assertHonest(step)
  })

  it('hot floor/residue reads derive their descriptions lazily', () => {
    let hot = 0
    for (const step of segment.steps) {
      if (step.type !== 'vorbis:floor-read' && step.type !== 'vorbis:residue') continue
      hot++
      expect(step.description).toBeUndefined()
      expect(stepDescription(step).length).toBeGreaterThan(10)
    }
    expect(hot).toBeGreaterThan(20)
  })

  it('the segment PCM is replayed from the step log itself', () => {
    const replayed = replayOutput(new Uint8Array(0), segment.steps)
    expect(replayed.length).toBe(segment.pcm.byteLength)
    const actual = new Uint8Array(
      segment.pcm.buffer,
      segment.pcm.byteOffset,
      segment.pcm.byteLength,
    )
    expect([...replayed]).toEqual([...actual])
  })
})